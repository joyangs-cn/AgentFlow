package delta

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"index/suffixarray"
	"io"
	"math"
	"os"
	"path/filepath"
)

const (
	// Magic identifies AFD1 binary delta patches.
	Magic = "AFD1"
	// HeaderSize is the fixed byte size of the AFD1 binary header.
	HeaderSize = 4 + 8 + 8 + 32 + 32 + 8 + 8 + 8 // 108 bytes

	ctrlTupleSize      = 24
	minFuzzyMatchScore = 8
	maxOutputSize      = 512 << 20 // 512 MiB anti-OOM guard
	maxCtrlSize        = 128 << 20 // 128 MiB anti-OOM guard for decompressed control stream
	streamChunkSize    = 64 * 1024
)

var (
	errInvalidMagic      = errors.New("delta: invalid patch magic (expected AFD1)")
	errTruncatedPatch    = errors.New("delta: patch data is truncated")
	errCorruptPatch      = errors.New("delta: patch framing or payload is corrupt")
	errOldSizeMismatch   = errors.New("delta: old file size mismatch")
	errOldSHA256Mismatch = errors.New("delta: old file sha256 mismatch")
	errNewSizeMismatch   = errors.New("delta: reconstructed file size mismatch")
	errNewSHA256Mismatch = errors.New("delta: reconstructed file sha256 mismatch")
	errOutputTooLarge    = errors.New("delta: patch output exceeds safety limit")
)

// Header describes the parsed metadata of an AFD1 delta patch.
type Header struct {
	OldSize   uint64
	NewSize   uint64
	OldSHA256 string
	NewSHA256 string
	CtrlLen   uint64
	DiffLen   uint64
	ExtraLen  uint64
}

type ctrlTuple struct {
	addLen  uint64
	copyLen uint64
	seek    int64
}

// Inspect parses and validates the AFD1 header and framing lengths of patchData.
func Inspect(patchData []byte) (Header, error) {
	hdr, _, _, err := parseHeader(patchData)
	return hdr, err
}

func parseHeader(patchData []byte) (Header, [32]byte, [32]byte, error) {
	var oldRaw, newRaw [32]byte
	if len(patchData) < HeaderSize {
		return Header{}, oldRaw, newRaw, errTruncatedPatch
	}
	if string(patchData[0:4]) != Magic {
		return Header{}, oldRaw, newRaw, errInvalidMagic
	}

	oldSize := binary.LittleEndian.Uint64(patchData[4:12])
	newSize := binary.LittleEndian.Uint64(patchData[12:20])
	copy(oldRaw[:], patchData[20:52])
	copy(newRaw[:], patchData[52:84])
	ctrlLen := binary.LittleEndian.Uint64(patchData[84:92])
	diffLen := binary.LittleEndian.Uint64(patchData[92:100])
	extraLen := binary.LittleEndian.Uint64(patchData[100:108])

	payloadAvail := uint64(len(patchData) - HeaderSize)
	if ctrlLen > payloadAvail {
		return Header{}, oldRaw, newRaw, errTruncatedPatch
	}
	rem := payloadAvail - ctrlLen
	if diffLen > rem {
		return Header{}, oldRaw, newRaw, errTruncatedPatch
	}
	rem -= diffLen
	if extraLen > rem {
		return Header{}, oldRaw, newRaw, errTruncatedPatch
	}
	if extraLen != rem {
		return Header{}, oldRaw, newRaw, errCorruptPatch
	}

	hdr := Header{
		OldSize:   oldSize,
		NewSize:   newSize,
		OldSHA256: hex.EncodeToString(oldRaw[:]),
		NewSHA256: hex.EncodeToString(newRaw[:]),
		CtrlLen:   ctrlLen,
		DiffLen:   diffLen,
		ExtraLen:  extraLen,
	}
	return hdr, oldRaw, newRaw, nil
}

// Diff computes an AFD1 binary delta transforming oldData into newData.
func Diff(oldData, newData []byte) ([]byte, error) {
	oldSum := sha256.Sum256(oldData)
	newSum := sha256.Sum256(newData)

	var ctrlRaw bytes.Buffer
	var diffRaw bytes.Buffer
	var extraRaw bytes.Buffer

	switch {
	case len(newData) == 0:
		// Empty target needs no control tuples.
	case len(oldData) == 0:
		appendCtrlTuple(&ctrlRaw, 0, uint64(len(newData)), 0)
		extraRaw.Write(newData)
	case bytes.Equal(oldData, newData):
		appendCtrlTuple(&ctrlRaw, uint64(len(newData)), 0, 0)
		writeZeroBytes(&diffRaw, len(newData))
	default:
		computeBsdiff(oldData, newData, &ctrlRaw, &diffRaw, &extraRaw)
	}

	ctrlGZ, err := gzipCompress(ctrlRaw.Bytes())
	if err != nil {
		return nil, fmt.Errorf("delta: compress ctrl: %w", err)
	}
	diffGZ, err := gzipCompress(diffRaw.Bytes())
	if err != nil {
		return nil, fmt.Errorf("delta: compress diff: %w", err)
	}
	extraGZ, err := gzipCompress(extraRaw.Bytes())
	if err != nil {
		return nil, fmt.Errorf("delta: compress extra: %w", err)
	}

	totalLen := HeaderSize + len(ctrlGZ) + len(diffGZ) + len(extraGZ)
	out := make([]byte, totalLen)
	copy(out[0:4], Magic)
	binary.LittleEndian.PutUint64(out[4:12], uint64(len(oldData)))
	binary.LittleEndian.PutUint64(out[12:20], uint64(len(newData)))
	copy(out[20:52], oldSum[:])
	copy(out[52:84], newSum[:])
	binary.LittleEndian.PutUint64(out[84:92], uint64(len(ctrlGZ)))
	binary.LittleEndian.PutUint64(out[92:100], uint64(len(diffGZ)))
	binary.LittleEndian.PutUint64(out[100:108], uint64(len(extraGZ)))

	off := HeaderSize
	copy(out[off:], ctrlGZ)
	off += len(ctrlGZ)
	copy(out[off:], diffGZ)
	off += len(diffGZ)
	copy(out[off:], extraGZ)

	return out, nil
}

func computeBsdiff(oldData, newData []byte, ctrlOut, diffOut, extraOut *bytes.Buffer) {
	sa := suffixarray.New(oldData)
	oldSize := len(oldData)
	newSize := len(newData)

	scan := 0
	length := 0
	pos := 0
	lastscan := 0
	lastpos := 0
	lastoffset := 0

	for scan < newSize {
		oldscore := 0
		scan += length
		scsc := scan

		for ; scan < newSize; scan++ {
			pos, length = searchMatch(sa, oldData, newData[scan:], scan+lastoffset, oldscore)
			for ; scsc < scan+length; scsc++ {
				oldIdx := scsc + lastoffset
				if oldIdx >= 0 && oldIdx < oldSize && oldData[oldIdx] == newData[scsc] {
					oldscore++
				}
			}
			if (length == oldscore && length != 0) || length > oldscore+minFuzzyMatchScore {
				break
			}
			oldIdx := scan + lastoffset
			if oldIdx >= 0 && oldIdx < oldSize && oldData[oldIdx] == newData[scan] {
				oldscore--
			}
		}

		if length != oldscore || scan == newSize {
			s := 0
			sf := 0
			lenf := 0
			for i := 0; (lastscan+i < scan) && (lastpos+i < oldSize); {
				if oldData[lastpos+i] == newData[lastscan+i] {
					s++
				}
				i++
				if s*2-i > sf*2-lenf {
					sf = s
					lenf = i
				}
			}

			lenb := 0
			if scan < newSize {
				s = 0
				sb := 0
				for i := 1; (scan >= lastscan+i) && (pos >= i); i++ {
					if oldData[pos-i] == newData[scan-i] {
						s++
					}
					if s*2-i > sb*2-lenb {
						sb = s
						lenb = i
					}
				}
			} else {
				pos = lastpos + lenf
			}

			if lastscan+lenf > scan-lenb {
				overlap := (lastscan + lenf) - (scan - lenb)
				s = 0
				ss := 0
				lens := 0
				for i := 0; i < overlap; i++ {
					if newData[lastscan+lenf-overlap+i] == oldData[lastpos+lenf-overlap+i] {
						s++
					}
					if newData[scan-lenb+i] == oldData[pos-lenb+i] {
						s--
					}
					if s > ss {
						ss = s
						lens = i + 1
					}
				}
				lenf += lens - overlap
				lenb -= lens
			}

			for i := 0; i < lenf; i++ {
				diffOut.WriteByte(newData[lastscan+i] - oldData[lastpos+i])
			}
			copyLen := (scan - lenb) - (lastscan + lenf)
			if copyLen > 0 {
				extraOut.Write(newData[lastscan+lenf : scan-lenb])
			}

			seek := int64(pos-lenb) - int64(lastpos+lenf)
			appendCtrlTuple(ctrlOut, uint64(lenf), uint64(copyLen), seek)

			lastscan = scan - lenb
			lastpos = pos - lenb
			lastoffset = lastpos - lastscan
		}
	}
}

func searchMatch(sa *suffixarray.Index, oldData, target []byte, guessOldPos, oldscore int) (int, int) {
	guessLen := 0
	if guessOldPos >= 0 && guessOldPos < len(oldData) {
		guessLen = matchLen(oldData[guessOldPos:], target)
	}

	minWanted := minFuzzyMatchScore + 1
	if guessLen > 0 {
		base := guessLen
		if oldscore > base {
			base = oldscore
		}
		minWanted = base + minFuzzyMatchScore + 1
	} else if oldscore > 0 {
		minWanted = oldscore + minFuzzyMatchScore + 1
	}

	if bestPos, bestLen, ok := searchLongestAtLeast(sa, oldData, target, minWanted); ok {
		return bestPos, bestLen
	}
	if guessLen > 0 {
		return guessOldPos, guessLen
	}
	return 0, 0
}

func searchLongestAtLeast(sa *suffixarray.Index, oldData, target []byte, minLen int) (int, int, bool) {
	if minLen <= 0 || len(target) < minLen {
		return 0, 0, false
	}
	hits := sa.Lookup(target[:minLen], 1)
	if len(hits) == 0 {
		return 0, 0, false
	}

	bestPos := hits[0]
	bestLen := minLen + matchLen(oldData[bestPos+minLen:], target[minLen:])
	if bestLen >= len(target) {
		return bestPos, bestLen, true
	}

	// Exponential probe followed by binary search to find the longest prefix match.
	lo := bestLen
	hi := bestLen * 2
	for lo < len(target) {
		probe := hi
		if probe > len(target) {
			probe = len(target)
		}
		h := sa.Lookup(target[:probe], 1)
		if len(h) > 0 {
			p := h[0]
			m := probe + matchLen(oldData[p+probe:], target[probe:])
			bestPos = p
			bestLen = m
			lo = m
			if lo >= len(target) {
				break
			}
			hi = lo * 2
			continue
		}

		l := lo + 1
		r := probe - 1
		for l <= r {
			mid := l + (r-l)/2
			h2 := sa.Lookup(target[:mid], 1)
			if len(h2) > 0 {
				p := h2[0]
				m := mid + matchLen(oldData[p+mid:], target[mid:])
				bestPos = p
				bestLen = m
				l = m + 1
				if bestLen >= r {
					break
				}
			} else {
				r = mid - 1
			}
		}
		break
	}

	return bestPos, bestLen, true
}

func matchLen(a, b []byte) int {
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	i := 0
	for i+8 <= n {
		if binary.LittleEndian.Uint64(a[i:i+8]) != binary.LittleEndian.Uint64(b[i:i+8]) {
			break
		}
		i += 8
	}
	for i < n && a[i] == b[i] {
		i++
	}
	return i
}

func appendCtrlTuple(buf *bytes.Buffer, addLen, copyLen uint64, seek int64) {
	var rec [ctrlTupleSize]byte
	binary.LittleEndian.PutUint64(rec[0:8], addLen)
	binary.LittleEndian.PutUint64(rec[8:16], copyLen)
	binary.LittleEndian.PutUint64(rec[16:24], uint64(seek))
	buf.Write(rec[:])
}

func writeZeroBytes(buf *bytes.Buffer, count int) {
	var zeros [4096]byte
	for count > 0 {
		n := count
		if n > len(zeros) {
			n = len(zeros)
		}
		buf.Write(zeros[:n])
		count -= n
	}
}

func gzipCompress(data []byte) ([]byte, error) {
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	if len(data) > 0 {
		if _, err := gw.Write(data); err != nil {
			_ = gw.Close()
			return nil, err
		}
	}
	if err := gw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// Apply reconstructs the new byte slice from oldData and an AFD1 patchData.
// All sizes, offsets, and hashes are strictly validated to prevent panics or OOMs.
func Apply(oldData, patchData []byte) ([]byte, error) {
	hdr, oldRaw, newRaw, err := parseHeader(patchData)
	if err != nil {
		return nil, err
	}

	if uint64(len(oldData)) != hdr.OldSize {
		return nil, fmt.Errorf("%w: got %d, want %d", errOldSizeMismatch, len(oldData), hdr.OldSize)
	}
	actualOldSum := sha256.Sum256(oldData)
	if !bytes.Equal(actualOldSum[:], oldRaw[:]) {
		return nil, errOldSHA256Mismatch
	}

	if hdr.NewSize > maxOutputSize || hdr.NewSize > uint64(math.MaxInt) {
		return nil, fmt.Errorf("%w: new size %d", errOutputTooLarge, hdr.NewSize)
	}

	ctrlOff := uint64(HeaderSize)
	diffOff := ctrlOff + hdr.CtrlLen
	extraOff := diffOff + hdr.DiffLen

	tuples, totalDiff, totalExtra, err := decodeAndValidateCtrl(
		patchData[ctrlOff:diffOff],
		hdr.OldSize,
		hdr.NewSize,
	)
	if err != nil {
		return nil, err
	}

	gzDiff, err := gzip.NewReader(bytes.NewReader(patchData[diffOff:extraOff]))
	if err != nil {
		return nil, fmt.Errorf("%w: open diff stream: %v", errCorruptPatch, err)
	}
	defer gzDiff.Close()

	gzExtra, err := gzip.NewReader(bytes.NewReader(patchData[extraOff : extraOff+hdr.ExtraLen]))
	if err != nil {
		return nil, fmt.Errorf("%w: open extra stream: %v", errCorruptPatch, err)
	}
	defer gzExtra.Close()

	// Defer full allocation until streams deliver data; start with modest capacity.
	initCap := int(hdr.NewSize)
	if initCap > 4<<20 {
		initCap = 4 << 20
	}
	newData := make([]byte, 0, initCap)
	scratch := make([]byte, streamChunkSize)

	var oldPos int64
	var consumedDiff uint64
	var consumedExtra uint64

	for _, t := range tuples {
		if t.addLen > 0 {
			rem := t.addLen
			for rem > 0 {
				chunk := len(scratch)
				if uint64(chunk) > rem {
					chunk = int(rem)
				}
				if _, err := io.ReadFull(gzDiff, scratch[:chunk]); err != nil {
					return nil, fmt.Errorf("%w: read diff stream: %v", errCorruptPatch, err)
				}
				pos := int(oldPos)
				for i := 0; i < chunk; i++ {
					scratch[i] = oldData[pos+i] + scratch[i]
				}
				newData = append(newData, scratch[:chunk]...)
				oldPos += int64(chunk)
				rem -= uint64(chunk)
				consumedDiff += uint64(chunk)
			}
		}

		if t.copyLen > 0 {
			rem := t.copyLen
			for rem > 0 {
				chunk := len(scratch)
				if uint64(chunk) > rem {
					chunk = int(rem)
				}
				if _, err := io.ReadFull(gzExtra, scratch[:chunk]); err != nil {
					return nil, fmt.Errorf("%w: read extra stream: %v", errCorruptPatch, err)
				}
				newData = append(newData, scratch[:chunk]...)
				rem -= uint64(chunk)
				consumedExtra += uint64(chunk)
			}
		}

		oldPos += t.seek
	}

	if consumedDiff != totalDiff || consumedExtra != totalExtra {
		return nil, errCorruptPatch
	}
	if err := ensureGzipEOF(gzDiff); err != nil {
		return nil, fmt.Errorf("%w: diff stream trailing/crc: %v", errCorruptPatch, err)
	}
	if err := ensureGzipEOF(gzExtra); err != nil {
		return nil, fmt.Errorf("%w: extra stream trailing/crc: %v", errCorruptPatch, err)
	}

	if uint64(len(newData)) != hdr.NewSize {
		return nil, fmt.Errorf("%w: got %d, want %d", errNewSizeMismatch, len(newData), hdr.NewSize)
	}
	actualNewSum := sha256.Sum256(newData)
	if !bytes.Equal(actualNewSum[:], newRaw[:]) {
		return nil, errNewSHA256Mismatch
	}

	return newData, nil
}

func decodeAndValidateCtrl(ctrlGZ []byte, oldSize, newSize uint64) ([]ctrlTuple, uint64, uint64, error) {
	gzCtrl, err := gzip.NewReader(bytes.NewReader(ctrlGZ))
	if err != nil {
		return nil, 0, 0, fmt.Errorf("%w: open ctrl stream: %v", errCorruptPatch, err)
	}
	defer gzCtrl.Close()

	limited := io.LimitReader(gzCtrl, maxCtrlSize+1)
	var tuples []ctrlTuple
	var rec [ctrlTupleSize]byte
	var totalOut uint64
	var totalDiff uint64
	var totalExtra uint64
	var oldPos int64
	var readBytes uint64

	for {
		n, err := io.ReadFull(limited, rec[:])
		if err == io.EOF && n == 0 {
			break
		}
		if err != nil {
			return nil, 0, 0, fmt.Errorf("%w: read ctrl tuple: %v", errCorruptPatch, err)
		}
		readBytes += ctrlTupleSize
		if readBytes > maxCtrlSize {
			return nil, 0, 0, fmt.Errorf("%w: ctrl stream exceeds limit", errOutputTooLarge)
		}

		addLen := binary.LittleEndian.Uint64(rec[0:8])
		copyLen := binary.LittleEndian.Uint64(rec[8:16])
		seek := int64(binary.LittleEndian.Uint64(rec[16:24]))

		// Reject unbounded no-op tuple floods.
		if addLen == 0 && copyLen == 0 && seek == 0 && len(tuples) > 0 {
			return nil, 0, 0, fmt.Errorf("%w: redundant zero ctrl tuple", errCorruptPatch)
		}

		if addLen > newSize-totalOut {
			return nil, 0, 0, fmt.Errorf("%w: addLen overflows newSize", errCorruptPatch)
		}
		totalOut += addLen
		if copyLen > newSize-totalOut {
			return nil, 0, 0, fmt.Errorf("%w: copyLen overflows newSize", errCorruptPatch)
		}
		totalOut += copyLen

		if oldPos < 0 || uint64(oldPos) > oldSize || addLen > oldSize-uint64(oldPos) {
			return nil, 0, 0, fmt.Errorf("%w: ctrl oldPos/addLen out of bounds", errCorruptPatch)
		}

		// Guard int64 addition overflow for oldPos + int64(addLen) + seek.
		if addLen > uint64(math.MaxInt64-oldPos) {
			return nil, 0, 0, fmt.Errorf("%w: oldPos overflow", errCorruptPatch)
		}
		afterAdd := oldPos + int64(addLen)
		if (seek > 0 && afterAdd > math.MaxInt64-seek) || (seek < 0 && afterAdd < math.MinInt64-seek) {
			return nil, 0, 0, fmt.Errorf("%w: seek overflow", errCorruptPatch)
		}
		nextOldPos := afterAdd + seek
		if totalOut < newSize && (nextOldPos < 0 || uint64(nextOldPos) > oldSize) {
			return nil, 0, 0, fmt.Errorf("%w: seek moves oldPos out of bounds", errCorruptPatch)
		}

		tuples = append(tuples, ctrlTuple{addLen: addLen, copyLen: copyLen, seek: seek})
		totalDiff += addLen
		totalExtra += copyLen
		oldPos = nextOldPos
	}

	if err := gzCtrl.Close(); err != nil {
		return nil, 0, 0, fmt.Errorf("%w: ctrl crc/trailer: %v", errCorruptPatch, err)
	}
	if totalOut != newSize {
		return nil, 0, 0, fmt.Errorf("%w: ctrl total bytes %d != newSize %d", errCorruptPatch, totalOut, newSize)
	}
	return tuples, totalDiff, totalExtra, nil
}

func ensureGzipEOF(gz *gzip.Reader) error {
	var b [1]byte
	n, err := gz.Read(b[:])
	if n != 0 || err != io.EOF {
		if err == nil {
			return errors.New("unexpected trailing compressed bytes")
		}
		return err
	}
	return gz.Close()
}

// DiffFiles reads oldPath and newPath, computes the AFD1 delta, writes patchPath atomically,
// and returns the resulting patch Header.
func DiffFiles(oldPath, newPath, patchPath string) (Header, error) {
	oldData, err := os.ReadFile(oldPath)
	if err != nil {
		return Header{}, fmt.Errorf("delta: read old file %s: %w", oldPath, err)
	}
	newData, err := os.ReadFile(newPath)
	if err != nil {
		return Header{}, fmt.Errorf("delta: read new file %s: %w", newPath, err)
	}

	patchData, err := Diff(oldData, newData)
	if err != nil {
		return Header{}, err
	}
	hdr, err := Inspect(patchData)
	if err != nil {
		return Header{}, err
	}

	if err := writeFileAtomic(patchPath, patchData, 0o644); err != nil {
		return Header{}, fmt.Errorf("delta: write patch %s: %w", patchPath, err)
	}
	return hdr, nil
}

// ApplyFiles reads oldPath and patchPath, verifies and applies the AFD1 delta,
// writes newPath atomically, and returns the patch Header.
func ApplyFiles(oldPath, patchPath, newPath string) (Header, error) {
	oldInfo, err := os.Stat(oldPath)
	if err != nil {
		return Header{}, fmt.Errorf("delta: stat old file %s: %w", oldPath, err)
	}
	oldData, err := os.ReadFile(oldPath)
	if err != nil {
		return Header{}, fmt.Errorf("delta: read old file %s: %w", oldPath, err)
	}
	patchData, err := os.ReadFile(patchPath)
	if err != nil {
		return Header{}, fmt.Errorf("delta: read patch file %s: %w", patchPath, err)
	}

	hdr, err := Inspect(patchData)
	if err != nil {
		return Header{}, err
	}
	newData, err := Apply(oldData, patchData)
	if err != nil {
		return Header{}, err
	}

	mode := oldInfo.Mode().Perm()
	if mode == 0 {
		mode = 0o755
	}
	if err := writeFileAtomic(newPath, newData, mode); err != nil {
		return Header{}, fmt.Errorf("delta: write new file %s: %w", newPath, err)
	}
	return hdr, nil
}

func writeFileAtomic(dst string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(dst)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".afd-tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpPath, mode); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dst); err != nil {
		return err
	}
	cleanup = false
	return nil
}
