package queue

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"modelreporter/agent-reporter/internal/config"
	"modelreporter/agent-reporter/internal/model"
)

// Item represents one queued event file on disk.
type Item struct {
	Path  string
	Event model.Event
}

// Queue manages persistent local event files awaiting upload.
type Queue struct {
	dir      string
	lockPath string
}

// New creates a Queue under homeDir (or default config.HomeDir if empty).
func New(homeDir string) (*Queue, error) {
	dir, err := config.QueueDir(homeDir)
	if err != nil {
		return nil, err
	}
	lockPath, err := config.LockFilePath(homeDir)
	if err != nil {
		return nil, err
	}
	return &Queue{
		dir:      dir,
		lockPath: lockPath,
	}, nil
}

// Dir returns the queue directory path.
func (q *Queue) Dir() string {
	return q.dir
}

// Enqueue writes an event atomically to the local queue directory.
func (q *Queue) Enqueue(ev model.Event) (string, error) {
	if err := os.MkdirAll(q.dir, 0o700); err != nil {
		return "", err
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	name := fmt.Sprintf("%020d-%s.json", time.Now().UTC().UnixNano(), hex.EncodeToString(rnd[:]))
	target := filepath.Join(q.dir, name)
	tmp := filepath.Join(q.dir, "."+name+".tmp")

	data, err := json.Marshal(ev)
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	return target, nil
}

// List returns queued items sorted oldest-first. Corrupted JSON files are quarantined.
func (q *Queue) List() ([]Item, error) {
	entries, err := os.ReadDir(q.dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}

	var names []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if strings.HasPrefix(name, ".") || !strings.HasSuffix(name, ".json") {
			continue
		}
		names = append(names, name)
	}
	sort.Strings(names)

	items := make([]Item, 0, len(names))
	for _, name := range names {
		p := filepath.Join(q.dir, name)
		data, readErr := os.ReadFile(p)
		if readErr != nil {
			continue
		}
		var ev model.Event
		if json.Unmarshal(data, &ev) != nil {
			_ = os.Rename(p, p+".corrupt")
			continue
		}
		items = append(items, Item{Path: p, Event: ev})
	}
	return items, nil
}

// Count returns the number of pending event files in the queue.
func (q *Queue) Count() (int, error) {
	entries, err := os.ReadDir(q.dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, err
	}
	count := 0
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if !strings.HasPrefix(name, ".") && strings.HasSuffix(name, ".json") {
			count++
		}
	}
	return count, nil
}

// Remove deletes uploaded queue files.
func (q *Queue) Remove(paths []string) error {
	var firstErr error
	for _, p := range paths {
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}
