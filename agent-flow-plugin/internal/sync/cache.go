package sync

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"modelreporter/agent-flow/internal/config"
	"modelreporter/agent-flow/internal/model"
	"modelreporter/agent-flow/internal/parser"
	"modelreporter/agent-flow/internal/project"
)

const (
	maxParsedTranscriptCacheEntries = 2048
	maxMetadataCacheEntries         = 32
	cacheFreshnessGuard             = 1 * time.Second
)

type parsedCacheKey struct {
	Agent model.AgentType
	Path  string
}

type parsedCacheEntry struct {
	fileSize            int64
	modTimeNano         int64
	metaFingerprint     string
	cfgKey              string
	cutoffUnix          int64
	minTurnTime         time.Time
	skippedBeforeCutoff bool
	result              parsedFileResult
	lastUsed            int64
}

type antigravityMetaCacheEntry struct {
	fingerprint string
	meta        *parser.AntigravityMetadata
}

type codexMetaCacheEntry struct {
	fingerprint string
	meta        *parser.CodexMetadata
}

type workBuddyMetaCacheEntry struct {
	fingerprint string
	meta        *parser.WorkBuddyMetadata
}

var (
	parsedCacheMu      sync.RWMutex
	parsedCacheEntries = make(map[parsedCacheKey]parsedCacheEntry)
	parsedCacheSeq     int64

	metaCacheMu         sync.RWMutex
	antigravityMetaCache = make(map[string]antigravityMetaCacheEntry)
	codexMetaCache       = make(map[string]codexMetaCacheEntry)
	workBuddyMetaCache   = make(map[string]workBuddyMetaCacheEntry)
)

func configCacheKey(cfg config.Config) string {
	return strings.Join([]string{
		cfg.Org,
		cfg.Employee.ID,
		cfg.Employee.Name,
		cfg.Employee.Email,
		cfg.Employee.Department,
		cfg.Employee.Org,
	}, "\x00")
}

func cloneParsedFileResult(res parsedFileResult) parsedFileResult {
	out := res
	if len(res.Session.Events) > 0 {
		eventsCopy := make([]model.Event, len(res.Session.Events))
		copy(eventsCopy, res.Session.Events)
		out.Session.Events = eventsCopy
	}
	if res.Session.LastCodexTotal != nil {
		copied := *res.Session.LastCodexTotal
		out.Session.LastCodexTotal = &copied
	}
	return out
}

func canReuseCachedCutoff(entry parsedCacheEntry, requestedCutoff time.Time) bool {
	reqUnix := requestedCutoff.UTC().Unix()
	if entry.cutoffUnix == reqUnix {
		return true
	}
	if entry.skippedBeforeCutoff {
		return false
	}
	if len(entry.result.Session.Events) > 0 {
		return !entry.minTurnTime.IsZero() && !requestedCutoff.After(entry.minTurnTime)
	}
	entryCutoff := time.Unix(entry.cutoffUnix, 0).UTC()
	return !requestedCutoff.Before(entryCutoff)
}

func lookupParsedTranscriptCache(
	agent model.AgentType,
	path string,
	fileSize int64,
	modTime time.Time,
	metaFingerprint string,
	cfgKey string,
	requestedCutoff time.Time,
) (parsedFileResult, bool) {
	if !modTime.IsZero() && time.Since(modTime) < cacheFreshnessGuard {
		return parsedFileResult{}, false
	}

	key := parsedCacheKey{Agent: agent, Path: filepath.Clean(path)}
	modNano := modTime.UTC().UnixNano()

	parsedCacheMu.RLock()
	entry, ok := parsedCacheEntries[key]
	parsedCacheMu.RUnlock()
	if !ok {
		return parsedFileResult{}, false
	}
	if entry.fileSize != fileSize ||
		entry.modTimeNano != modNano ||
		entry.metaFingerprint != metaFingerprint ||
		entry.cfgKey != cfgKey ||
		!canReuseCachedCutoff(entry, requestedCutoff) {
		return parsedFileResult{}, false
	}

	parsedCacheMu.Lock()
	if cur, exists := parsedCacheEntries[key]; exists &&
		cur.fileSize == fileSize &&
		cur.modTimeNano == modNano &&
		cur.metaFingerprint == metaFingerprint &&
		cur.cfgKey == cfgKey {
		parsedCacheSeq++
		cur.lastUsed = parsedCacheSeq
		parsedCacheEntries[key] = cur
	}
	parsedCacheMu.Unlock()

	return cloneParsedFileResult(entry.result), true
}

func storeParsedTranscriptCache(
	agent model.AgentType,
	path string,
	fileSize int64,
	modTime time.Time,
	metaFingerprint string,
	cfgKey string,
	requestedCutoff time.Time,
	res parsedFileResult,
) {
	if modTime.IsZero() || time.Since(modTime) < cacheFreshnessGuard {
		return
	}

	key := parsedCacheKey{Agent: agent, Path: filepath.Clean(path)}
	stored := cloneParsedFileResult(res)
	entry := parsedCacheEntry{
		fileSize:            fileSize,
		modTimeNano:         modTime.UTC().UnixNano(),
		metaFingerprint:     metaFingerprint,
		cfgKey:              cfgKey,
		cutoffUnix:          requestedCutoff.UTC().Unix(),
		minTurnTime:         res.MinTurnTime.UTC(),
		skippedBeforeCutoff: res.SkippedBeforeCutoff,
		result:              stored,
	}

	parsedCacheMu.Lock()
	defer parsedCacheMu.Unlock()

	if len(parsedCacheEntries) >= maxParsedTranscriptCacheEntries {
		if _, exists := parsedCacheEntries[key]; !exists {
			evictHalfParsedCacheLocked()
		}
	}
	parsedCacheSeq++
	entry.lastUsed = parsedCacheSeq
	parsedCacheEntries[key] = entry
}

func evictHalfParsedCacheLocked() {
	n := len(parsedCacheEntries)
	if n == 0 {
		return
	}
	type kv struct {
		key      parsedCacheKey
		lastUsed int64
	}
	items := make([]kv, 0, n)
	for k, v := range parsedCacheEntries {
		items = append(items, kv{key: k, lastUsed: v.lastUsed})
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].lastUsed < items[j].lastUsed
	})
	toRemove := n / 2
	if toRemove < 1 {
		toRemove = 1
	}
	for i := 0; i < toRemove; i++ {
		delete(parsedCacheEntries, items[i].key)
	}
}

func parseTranscriptCached(
	agent model.AgentType,
	fInfo discoveredFile,
	cfg config.Config,
	cfgKey string,
	cutoff time.Time,
	metaFingerprint string,
	agMeta *parser.AntigravityMetadata,
	wbMeta *parser.WorkBuddyMetadata,
	codexMeta *parser.CodexMetadata,
	parseCtx *scanParseContext,
) (parsedFileResult, error) {
	if cached, ok := lookupParsedTranscriptCache(agent, fInfo.Path, fInfo.Size, fInfo.ModTime, metaFingerprint, cfgKey, cutoff); ok {
		return cached, nil
	}
	res, err := parseTranscriptFileWithContext(agent, fInfo.Path, cfg, cutoff, fInfo.ModTime, agMeta, wbMeta, codexMeta, parseCtx)
	if err != nil {
		return parsedFileResult{}, err
	}
	storeParsedTranscriptCache(agent, fInfo.Path, fInfo.Size, fInfo.ModTime, metaFingerprint, cfgKey, cutoff, res)
	return res, nil
}

type fpBuilder struct {
	parts        []string
	stableWindow bool
	guardCutoff  time.Time
}

func newFPBuilder(now time.Time) *fpBuilder {
	return &fpBuilder{
		stableWindow: true,
		guardCutoff:  now.Add(-cacheFreshnessGuard),
	}
}

func (b *fpBuilder) recordStat(label string, info fs.FileInfo, err error) {
	if err != nil || info == nil {
		b.parts = append(b.parts, label+"|missing")
		return
	}
	mt := info.ModTime()
	if mt.After(b.guardCutoff) {
		b.stableWindow = false
	}
	b.parts = append(b.parts, fmt.Sprintf("%s|%d|%d|%t", label, info.Size(), mt.UTC().UnixNano(), info.IsDir()))
}

func (b *fpBuilder) statPath(p string) {
	info, err := os.Stat(p)
	b.recordStat(p, info, err)
}

func (b *fpBuilder) statWithWAL(dbPath string) {
	b.statPath(dbPath)
	b.statPath(dbPath + "-wal")
}

func (b *fpBuilder) sum() (string, bool) {
	h := sha256.New()
	for _, p := range b.parts {
		h.Write([]byte(p))
		h.Write([]byte{'\n'})
	}
	return hex.EncodeToString(h.Sum(nil)), b.stableWindow
}

func antigravityGeminiRootsForCache(userHome, customDir string) []string {
	var raw []string
	if strings.TrimSpace(customDir) != "" {
		clean := filepath.Clean(customDir)
		if strings.EqualFold(filepath.Base(clean), "config") {
			clean = filepath.Dir(clean)
		}
		raw = append(raw, clean)
	}
	if strings.TrimSpace(userHome) != "" {
		raw = append(raw, filepath.Join(userHome, ".gemini"))
	}
	return dedupStrings(raw)
}

func computeAntigravityMetaFingerprint(userHome, customDir string, now time.Time) (string, bool) {
	b := newFPBuilder(now)
	geminiRoots := antigravityGeminiRootsForCache(userHome, customDir)
	if len(geminiRoots) == 0 {
		return "", false
	}

	projectsDir := filepath.Join(geminiRoots[0], "config", "projects")
	for _, gr := range geminiRoots {
		cand := filepath.Join(gr, "config", "projects")
		if _, err := os.Stat(cand); err == nil {
			projectsDir = cand
			break
		}
	}
	b.statPath(projectsDir)
	if entries, err := os.ReadDir(projectsDir); err == nil {
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
		for _, entry := range entries {
			if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".json") {
				info, infoErr := entry.Info()
				b.recordStat(filepath.Join(projectsDir, entry.Name()), info, infoErr)
			}
		}
	}

	for _, gr := range geminiRoots {
		for _, sub := range []string{"antigravity", "antigravity-cli", "antigravity-ide"} {
			root := filepath.Join(gr, sub)
			b.statWithWAL(filepath.Join(root, "conversation_summaries.db"))

			brainDir := filepath.Join(root, "brain")
			b.statPath(brainDir)
			convEntries, err := os.ReadDir(brainDir)
			if err != nil {
				continue
			}
			sort.Slice(convEntries, func(i, j int) bool { return convEntries[i].Name() < convEntries[j].Name() })
			for _, convEntry := range convEntries {
				if !convEntry.IsDir() && convEntry.Type()&fs.ModeSymlink == 0 {
					continue
				}
				subDir := filepath.Join(brainDir, convEntry.Name(), ".system_generated", "subagents")
				info, statErr := os.Stat(subDir)
				if statErr != nil || !info.IsDir() {
					continue
				}
				b.recordStat(subDir, info, nil)
				if subEntries, readErr := os.ReadDir(subDir); readErr == nil {
					sort.Slice(subEntries, func(i, j int) bool { return subEntries[i].Name() < subEntries[j].Name() })
					for _, se := range subEntries {
						if !se.IsDir() && strings.HasSuffix(se.Name(), ".json") {
							seInfo, seErr := se.Info()
							b.recordStat(filepath.Join(subDir, se.Name()), seInfo, seErr)
						}
					}
				}
			}
		}
	}
	return b.sum()
}

func findLatestSQLiteForFP(dir, prefix string) string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	bestNum := -1
	bestPath := ""
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if !strings.HasPrefix(name, prefix) || !strings.HasSuffix(name, ".sqlite") {
			continue
		}
		numStr := strings.TrimSuffix(strings.TrimPrefix(name, prefix), ".sqlite")
		if numStr == "" {
			continue
		}
		n, err := strconv.Atoi(numStr)
		if err != nil {
			continue
		}
		if n > bestNum {
			bestNum = n
			bestPath = filepath.Join(dir, name)
		}
	}
	return bestPath
}

func computeCodexMetaFingerprint(userHome, customDir string, now time.Time) (string, bool) {
	b := newFPBuilder(now)
	var rawDirs []string
	if strings.TrimSpace(customDir) != "" {
		rawDirs = append(rawDirs, customDir)
	}
	if strings.TrimSpace(userHome) != "" {
		rawDirs = append(rawDirs, filepath.Join(userHome, ".codex"))
	}
	dirs := dedupStrings(rawDirs)
	if len(dirs) == 0 {
		return "", false
	}

	codexDir := dirs[0]
	var stateDB, historyDB string
	for _, d := range dirs {
		if stateDB == "" {
			stateDB = findLatestSQLiteForFP(d, "state_")
		}
		if historyDB == "" {
			historyDB = findLatestSQLiteForFP(d, "thread_history_")
		}
		if _, err := os.Stat(filepath.Join(d, ".codex-global-state.json")); err == nil && codexDir == dirs[0] {
			codexDir = d
		}
	}
	b.statPath(filepath.Join(codexDir, ".codex-global-state.json"))
	b.statPath(filepath.Join(codexDir, "session_index.jsonl"))
	if stateDB != "" {
		b.statWithWAL(stateDB)
	}
	if historyDB != "" {
		b.statWithWAL(historyDB)
	}
	return b.sum()
}

func computeWorkBuddyMetaFingerprint(userHome, customDir string, now time.Time) (string, bool) {
	b := newFPBuilder(now)
	var rawDirs []string
	if strings.TrimSpace(customDir) != "" {
		rawDirs = append(rawDirs, customDir)
	}
	if strings.TrimSpace(userHome) != "" {
		rawDirs = append(rawDirs,
			filepath.Join(userHome, ".workbuddy-ai"),
			filepath.Join(userHome, ".workbuddy"),
			filepath.Join(userHome, ".codebuddy"),
		)
	}
	dirs := dedupStrings(rawDirs)
	if len(dirs) == 0 {
		return "", false
	}
	for _, d := range dirs {
		b.statPath(filepath.Join(d, "workspace-display-names.json"))
		b.statWithWAL(filepath.Join(d, "workbuddy.db"))
	}
	return b.sum()
}

func metaCacheKey(userHome, customDir string) string {
	return filepath.Clean(userHome) + "\x00" + strings.TrimSpace(customDir)
}

func loadAntigravityMetadataCached(userHome, customDir string, projCache *project.Cache) (*parser.AntigravityMetadata, string) {
	fp, stable := computeAntigravityMetaFingerprint(userHome, customDir, time.Now())
	key := metaCacheKey(userHome, customDir)

	if stable {
		metaCacheMu.RLock()
		entry, ok := antigravityMetaCache[key]
		metaCacheMu.RUnlock()
		if ok && entry.fingerprint == fp && entry.meta != nil {
			copied := *entry.meta
			copied.ProjectCache = projCache
			return &copied, fp
		}
	}

	loaded := parser.LoadAntigravityMetadata(userHome, customDir)
	if loaded == nil {
		return nil, fp
	}
	if stable {
		metaCacheMu.Lock()
		if len(antigravityMetaCache) >= maxMetadataCacheEntries {
			antigravityMetaCache = make(map[string]antigravityMetaCacheEntry)
		}
		cachedCopy := *loaded
		cachedCopy.ProjectCache = nil
		antigravityMetaCache[key] = antigravityMetaCacheEntry{fingerprint: fp, meta: &cachedCopy}
		metaCacheMu.Unlock()
	}

	retCopy := *loaded
	retCopy.ProjectCache = projCache
	return &retCopy, fp
}

func loadCodexMetadataCached(userHome, customDir string, projCache *project.Cache) (*parser.CodexMetadata, string) {
	fp, stable := computeCodexMetaFingerprint(userHome, customDir, time.Now())
	key := metaCacheKey(userHome, customDir)

	if stable {
		metaCacheMu.RLock()
		entry, ok := codexMetaCache[key]
		metaCacheMu.RUnlock()
		if ok && entry.fingerprint == fp && entry.meta != nil {
			copied := *entry.meta
			copied.ProjectCache = projCache
			return &copied, fp
		}
	}

	loaded := parser.LoadCodexMetadata(userHome, customDir)
	if loaded == nil {
		return nil, fp
	}
	if stable {
		metaCacheMu.Lock()
		if len(codexMetaCache) >= maxMetadataCacheEntries {
			codexMetaCache = make(map[string]codexMetaCacheEntry)
		}
		cachedCopy := *loaded
		cachedCopy.ProjectCache = nil
		codexMetaCache[key] = codexMetaCacheEntry{fingerprint: fp, meta: &cachedCopy}
		metaCacheMu.Unlock()
	}

	retCopy := *loaded
	retCopy.ProjectCache = projCache
	return &retCopy, fp
}

func loadWorkBuddyMetadataCached(userHome, customDir string, projCache *project.Cache) (*parser.WorkBuddyMetadata, string) {
	fp, stable := computeWorkBuddyMetaFingerprint(userHome, customDir, time.Now())
	key := metaCacheKey(userHome, customDir)

	if stable {
		metaCacheMu.RLock()
		entry, ok := workBuddyMetaCache[key]
		metaCacheMu.RUnlock()
		if ok && entry.fingerprint == fp && entry.meta != nil {
			copied := *entry.meta
			copied.ProjectCache = projCache
			return &copied, fp
		}
	}

	loaded := parser.LoadWorkBuddyMetadata(userHome, customDir)
	if loaded == nil {
		return nil, fp
	}
	if stable {
		metaCacheMu.Lock()
		if len(workBuddyMetaCache) >= maxMetadataCacheEntries {
			workBuddyMetaCache = make(map[string]workBuddyMetaCacheEntry)
		}
		cachedCopy := *loaded
		cachedCopy.ProjectCache = nil
		workBuddyMetaCache[key] = workBuddyMetaCacheEntry{fingerprint: fp, meta: &cachedCopy}
		metaCacheMu.Unlock()
	}

	retCopy := *loaded
	retCopy.ProjectCache = projCache
	return &retCopy, fp
}
