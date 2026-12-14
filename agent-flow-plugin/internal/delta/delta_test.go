package delta

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func shaHex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func assertRoundTrip(t *testing.T, name string, oldData, newData []byte) []byte {
	t.Helper()
	patch, err := Diff(oldData, newData)
	if err != nil {
		t.Fatalf("%s: Diff failed: %v", name, err)
	}
	hdr, err := Inspect(patch)
	if err != nil {
		t.Fatalf("%s: Inspect failed: %v", name, err)
	}
	if hdr.OldSize != uint64(len(oldData)) {
		t.Fatalf("%s: hdr.OldSize=%d, want %d", name, hdr.OldSize, len(oldData))
	}
	if hdr.NewSize != uint64(len(newData)) {
		t.Fatalf("%s: hdr.NewSize=%d, want %d", name, hdr.NewSize, len(newData))
	}
	if hdr.OldSHA256 != shaHex(oldData) {
		t.Fatalf("%s: hdr.OldSHA256=%s, want %s", name, hdr.OldSHA256, shaHex(oldData))
	}
	if hdr.NewSHA256 != shaHex(newData) {
		t.Fatalf("%s: hdr.NewSHA256=%s, want %s", name, hdr.NewSHA256, shaHex(newData))
	}
	if uint64(HeaderSize)+hdr.CtrlLen+hdr.DiffLen+hdr.ExtraLen != uint64(len(patch)) {
		t.Fatalf("%s: header lengths do not sum to patch size", name)
	}

	got, err := Apply(oldData, patch)
	if err != nil {
		t.Fatalf("%s: Apply failed: %v", name, err)
	}
	if !bytes.Equal(got, newData) {
		t.Fatalf("%s: reconstructed bytes mismatch (got %d bytes, want %d bytes)", name, len(got), len(newData))
	}
	return patch
}

func TestDiffApplyEmptyAndIdentical(t *testing.T) {
	assertRoundTrip(t, "both-empty", []byte{}, []byte{})
	assertRoundTrip(t, "empty-to-data", []byte{}, []byte("hello agentflow delta"))
	assertRoundTrip(t, "data-to-empty", []byte("hello agentflow delta"), []byte{})

	small := []byte("identical-payload-1234567890")
	assertRoundTrip(t, "identical-small", small, small)

	largeIdentical := bytes.Repeat([]byte("AFD1-IDENTICAL-BLOCK-0123456789!"), 32*1024) // 1 MiB
	patch := assertRoundTrip(t, "identical-1mb", largeIdentical, largeIdentical)
	if len(patch) > 4096 {
		t.Fatalf("expected tiny patch for identical 1MB input, got %d bytes", len(patch))
	}
}

func TestDiffApplySmallEditsAndRelocation(t *testing.T) {
	base := bytes.Repeat([]byte("func handler() { return 42 }\n"), 200)

	// Single-byte mutation.
	mutated := append([]byte(nil), base...)
	mutated[len(mutated)/2] ^= 0x55
	assertRoundTrip(t, "single-byte", base, mutated)

	// Prefix + suffix + middle insert.
	inserted := make([]byte, 0, len(base)+128)
	inserted = append(inserted, []byte("PREAMBLE:")...)
	mid := len(base) / 2
	inserted = append(inserted, base[:mid]...)
	inserted = append(inserted, []byte("---INSERTED-MIDDLE-SECTION---")...)
	inserted = append(inserted, base[mid:]...)
	inserted = append(inserted, []byte(":EPILOGUE")...)
	assertRoundTrip(t, "insertions", base, inserted)

	// Deletion + block swap (relocated code).
	reordered := append([]byte(nil), base[mid:]...)
	reordered = append(reordered, base[:mid/2]...)
	assertRoundTrip(t, "relocated-and-deleted", base, reordered)
}

func TestDiffApplyLargeBinaryMutationsRatio(t *testing.T) {
	const size = 2*1024*1024 + 137 // >= 2 MiB
	rng := rand.New(rand.NewSource(42))

	oldBuf := make([]byte, size)
	rng.Read(oldBuf)

	// Simulate realistic binary update: ~0.8% scattered mutations + a 2KB insertion shifting offsets.
	newBuf := make([]byte, 0, size+2048)
	insertAt := size / 3
	newBuf = append(newBuf, oldBuf[:insertAt]...)
	ins := make([]byte, 2048)
	rng.Read(ins)
	newBuf = append(newBuf, ins...)
	newBuf = append(newBuf, oldBuf[insertAt:]...)

	// Apply ~1% scattered byte edits (grouped in realistic 4-byte instruction/offset clusters).
	mutations := (len(newBuf) / 100) / 4
	for i := 0; i < mutations; i++ {
		pos := rng.Intn(len(newBuf) - 4)
		for j := 0; j < 4; j++ {
			newBuf[pos+j] += byte(1 + rng.Intn(16))
		}
	}

	start := time.Now()
	patch := assertRoundTrip(t, "2mb-1pct-mutations", oldBuf, newBuf)
	elapsed := time.Since(start)

	ratio := float64(len(patch)) / float64(len(newBuf))
	t.Logf("2MB binary diff+apply elapsed=%s old=%d new=%d patch=%d ratio=%.2f%%",
		elapsed, len(oldBuf), len(newBuf), len(patch), ratio*100)

	if ratio >= 0.25 {
		t.Fatalf("patch size ratio %.2f%% exceeds 25%% limit (patch=%d, new=%d)", ratio*100, len(patch), len(newBuf))
	}
}

func TestApplyRejectsCorruptTruncatedWrongSHAAndAntiOOM(t *testing.T) {
	oldData := bytes.Repeat([]byte("AgentFlow-Binary-Segment-ABCD-1234!"), 1024)
	newData := append([]byte(nil), oldData...)
	newData[100] = 'X'
	newData[900] = 'Y'

	validPatch, err := Diff(oldData, newData)
	if err != nil {
		t.Fatalf("Diff failed: %v", err)
	}

	// Empty / short header.
	if _, err := Inspect(nil); err == nil {
		t.Fatal("expected Inspect(nil) to fail")
	}
	if _, err := Apply(oldData, validPatch[:HeaderSize-1]); err == nil {
		t.Fatal("expected truncated header rejection")
	}

	// Invalid magic.
	badMagic := append([]byte(nil), validPatch...)
	copy(badMagic[0:4], "NOPE")
	if _, err := Inspect(badMagic); err == nil {
		t.Fatal("expected invalid magic rejection in Inspect")
	}
	if _, err := Apply(oldData, badMagic); err == nil {
		t.Fatal("expected invalid magic rejection in Apply")
	}

	// Truncated payload & trailing junk.
	if _, err := Apply(oldData, validPatch[:len(validPatch)-1]); err == nil {
		t.Fatal("expected truncated payload rejection")
	}
	if _, err := Apply(oldData, append(append([]byte(nil), validPatch...), 0x00)); err == nil {
		t.Fatal("expected trailing byte rejection")
	}

	// Malicious huge lengths in header (must never panic or OOM).
	maliciousLen := append([]byte(nil), validPatch...)
	binary.LittleEndian.PutUint64(maliciousLen[84:92], math.MaxUint64)
	if _, err := Inspect(maliciousLen); err == nil {
		t.Fatal("expected overflow CtrlLen rejection")
	}

	maliciousNewSize := append([]byte(nil), validPatch...)
	binary.LittleEndian.PutUint64(maliciousNewSize[12:20], 1<<45) // 32 TiB
	if _, err := Apply(oldData, maliciousNewSize); err == nil {
		t.Fatal("expected malicious NewSize rejection")
	}

	// Forged NewSize within maxOutputSize (e.g. 256 MiB) with tiny truncated diff stream: must fail fast without allocating 256MB.
	forgedMidSize := buildCustomPatch(oldData, 256<<20, sha256.Sum256(newData),
		[]ctrlTuple{{addLen: 256 << 20, copyLen: 0, seek: 0}}, []byte{1, 2, 3}, nil)
	if _, err := Apply(oldData, forgedMidSize); err == nil {
		t.Fatal("expected forged NewSize with short diff stream rejection")
	}

	// Wrong oldData size or SHA-256.
	if _, err := Apply(oldData[:len(oldData)-1], validPatch); err == nil {
		t.Fatal("expected old size mismatch rejection")
	}
	wrongOld := append([]byte(nil), oldData...)
	wrongOld[0] ^= 0xFF
	if _, err := Apply(wrongOld, validPatch); err == nil {
		t.Fatal("expected old sha256 mismatch rejection")
	}

	// Tampered NewSHA256.
	badNewSHA := append([]byte(nil), validPatch...)
	badNewSHA[52] ^= 0xFF
	if _, err := Apply(oldData, badNewSHA); err == nil {
		t.Fatal("expected new sha256 mismatch rejection")
	}

	// Corrupt gzip payload.
	badGzip := append([]byte(nil), validPatch...)
	badGzip[HeaderSize+1] ^= 0xFF
	if _, err := Apply(oldData, badGzip); err == nil {
		t.Fatal("expected corrupt gzip stream rejection")
	}

	// Out-of-bounds ctrl oldPos via negative seek.
	badSeek := buildCustomPatch(oldData, 4, sha256.Sum256([]byte("test")),
		[]ctrlTuple{
			{addLen: 2, copyLen: 0, seek: -100},
			{addLen: 2, copyLen: 0, seek: 0},
		}, []byte{0, 0, 0, 0}, nil)
	if _, err := Apply(oldData, badSeek); err == nil {
		t.Fatal("expected out-of-bounds seek rejection")
	}
}

func buildCustomPatch(oldData []byte, newSize uint64, newSum [32]byte, tuples []ctrlTuple, diffBytes, extraBytes []byte) []byte {
	var ctrlRaw bytes.Buffer
	for _, tp := range tuples {
		appendCtrlTuple(&ctrlRaw, tp.addLen, tp.copyLen, tp.seek)
	}
	mustGZ := func(b []byte) []byte {
		var out bytes.Buffer
		gw := gzip.NewWriter(&out)
		_, _ = gw.Write(b)
		_ = gw.Close()
		return out.Bytes()
	}
	cGZ := mustGZ(ctrlRaw.Bytes())
	dGZ := mustGZ(diffBytes)
	eGZ := mustGZ(extraBytes)

	oldSum := sha256.Sum256(oldData)
	out := make([]byte, HeaderSize+len(cGZ)+len(dGZ)+len(eGZ))
	copy(out[0:4], Magic)
	binary.LittleEndian.PutUint64(out[4:12], uint64(len(oldData)))
	binary.LittleEndian.PutUint64(out[12:20], newSize)
	copy(out[20:52], oldSum[:])
	copy(out[52:84], newSum[:])
	binary.LittleEndian.PutUint64(out[84:92], uint64(len(cGZ)))
	binary.LittleEndian.PutUint64(out[92:100], uint64(len(dGZ)))
	binary.LittleEndian.PutUint64(out[100:108], uint64(len(eGZ)))
	off := HeaderSize
	copy(out[off:], cGZ)
	off += len(cGZ)
	copy(out[off:], dGZ)
	off += len(dGZ)
	copy(out[off:], eGZ)
	return out
}

func TestDiffFilesAndApplyFiles(t *testing.T) {
	dir := t.TempDir()
	oldPath := filepath.Join(dir, "old.bin")
	newPath := filepath.Join(dir, "new.bin")
	patchPath := filepath.Join(dir, "nested", "update.afpatch")
	outPath := filepath.Join(dir, "reconstructed.bin")

	oldData := bytes.Repeat([]byte("binary-payload-v1\n"), 4096)
	newData := append([]byte("HEADER-V2\n"), bytes.Repeat([]byte("binary-payload-v2\n"), 4096)...)

	if err := os.WriteFile(oldPath, oldData, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newPath, newData, 0o755); err != nil {
		t.Fatal(err)
	}

	diffHdr, err := DiffFiles(oldPath, newPath, patchPath)
	if err != nil {
		t.Fatalf("DiffFiles failed: %v", err)
	}
	applyHdr, err := ApplyFiles(oldPath, patchPath, outPath)
	if err != nil {
		t.Fatalf("ApplyFiles failed: %v", err)
	}
	if diffHdr != applyHdr {
		t.Fatalf("headers mismatch: diff=%+v apply=%+v", diffHdr, applyHdr)
	}

	got, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, newData) {
		t.Fatalf("reconstructed file mismatch")
	}
}
