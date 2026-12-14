package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestHelperProcess(t *testing.T) {
	mode := os.Getenv("AGENT_FLOW_PATCH_TEST_HELPER")
	if mode == "" {
		return
	}
	switch mode {
	case "sleep-exit":
		d, err := time.ParseDuration(os.Getenv("AGENT_FLOW_PATCH_TEST_SLEEP"))
		if err != nil {
			d = 300 * time.Millisecond
		}
		time.Sleep(d)
		os.Exit(0)
	case "relaunch-marker":
		markerPath := os.Getenv("AGENT_FLOW_PATCH_TEST_MARKER")
		args := []string{}
		for i, a := range os.Args {
			if a == "--" && i+1 < len(os.Args) {
				args = os.Args[i+1:]
				break
			}
		}
		// Write arguments received after "--" (or os.Args[1:] if invoked directly).
		if len(args) == 0 && len(os.Args) > 1 {
			args = os.Args[1:]
		}
		_ = os.WriteFile(markerPath, []byte(strings.Join(args, "|")), 0o644)
		os.Exit(0)
	default:
		os.Exit(2)
	}
}

func sha256HexBytes(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// makeMinimalPE32PlusGUI constructs a minimal valid unsigned PE32+ executable
// with IMAGE_SUBSYSTEM_WINDOWS_GUI (2) for testing PE subsystem console patching.
func makeMinimalPE32PlusGUI(payload []byte) []byte {
	const peOff = 0x80
	const optOff = peOff + 24
	const totalHeader = optOff + 112 + 16*8 // standard PE32+ optional header + 16 data directories
	size := totalHeader + len(payload)
	buf := make([]byte, size)
	buf[0] = 'M'
	buf[1] = 'Z'
	binary.LittleEndian.PutUint32(buf[0x3C:0x40], peOff)
	buf[peOff] = 'P'
	buf[peOff+1] = 'E'
	binary.LittleEndian.PutUint16(buf[optOff:optOff+2], 0x020b)   // PE32+
	binary.LittleEndian.PutUint16(buf[optOff+68:optOff+70], 2)   // IMAGE_SUBSYSTEM_WINDOWS_GUI
	binary.LittleEndian.PutUint32(buf[optOff+108:optOff+112], 5) // NumberOfRvaAndSizes (> 4, security dir stays 0)
	copy(buf[totalHeader:], payload)
	return buf
}

func readPESubsystem(data []byte) uint16 {
	peOff := binary.LittleEndian.Uint32(data[0x3C:0x40])
	optOff := int(peOff) + 24
	return binary.LittleEndian.Uint16(data[optOff+68 : optOff+70])
}

func TestCLIDiffAndApply(t *testing.T) {
	dir := t.TempDir()
	oldPath := filepath.Join(dir, "old.bin")
	newPath := filepath.Join(dir, "new.bin")
	patchPath := filepath.Join(dir, "delta.afpatch")
	outPath := filepath.Join(dir, "rebuilt.bin")

	oldData := bytes.Repeat([]byte("agent-flow-old-segment-001122334455\n"), 512)
	newData := append([]byte(nil), oldData...)
	copy(newData[256:], []byte("PATCHED-IN-PLACE-V2"))
	newData = append(newData, []byte("\nEXTRA-TRAILING-DATA")...)

	if err := os.WriteFile(oldPath, oldData, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newPath, newData, 0o755); err != nil {
		t.Fatal(err)
	}

	var diffOut, diffErr bytes.Buffer
	if err := runCLI([]string{"diff", "--old", oldPath, "--new", newPath, "--out", patchPath}, &diffOut, &diffErr); err != nil {
		t.Fatalf("diff command failed: %v (stderr: %s)", err, diffErr.String())
	}

	var summary diffJSONOutput
	if err := json.Unmarshal(diffOut.Bytes(), &summary); err != nil {
		t.Fatalf("invalid diff JSON %q: %v", diffOut.String(), err)
	}
	if summary.OldSize != uint64(len(oldData)) || summary.NewSize != uint64(len(newData)) {
		t.Fatalf("unexpected sizes in summary: %+v", summary)
	}
	if summary.OldSHA256 != sha256HexBytes(oldData) || summary.NewSHA256 != sha256HexBytes(newData) {
		t.Fatalf("unexpected hashes in summary: %+v", summary)
	}
	patchInfo, err := os.Stat(patchPath)
	if err != nil {
		t.Fatal(err)
	}
	if summary.PatchSize != patchInfo.Size() || summary.PatchSize <= 0 {
		t.Fatalf("unexpected patch_size=%d (file=%d)", summary.PatchSize, patchInfo.Size())
	}

	var applyOut, applyErr bytes.Buffer
	if err := runCLI([]string{"apply", "--old", oldPath, "--patch", patchPath, "--out", outPath}, &applyOut, &applyErr); err != nil {
		t.Fatalf("apply command failed: %v (stderr: %s)", err, applyErr.String())
	}
	got, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, newData) {
		t.Fatalf("apply output mismatch")
	}
}

func TestReplaceWaitsForLiveChildProcessToExit(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "AgentFlow.exe")
	staged := filepath.Join(dir, "staged.exe")
	logPath := filepath.Join(dir, "patch.log")

	oldBytes := []byte("old-executable-bytes")
	newBytes := []byte("new-executable-bytes-v2")
	if err := os.WriteFile(target, oldBytes, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staged, newBytes, 0o755); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command(os.Args[0], "-test.run=^TestHelperProcess$")
	cmd.Env = append(os.Environ(),
		"AGENT_FLOW_PATCH_TEST_HELPER=sleep-exit",
		"AGENT_FLOW_PATCH_TEST_SLEEP=350ms",
	)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start child helper: %v", err)
	}
	childPID := cmd.Process.Pid
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	})

	start := time.Now()
	var stdout, stderr bytes.Buffer
	err := runCLI([]string{
		"replace",
		"--pid", fmt.Sprintf("%d", childPID),
		"--wait-timeout", "4s",
		"--target", target,
		"--staged", staged,
		"--expected-sha256", sha256HexBytes(newBytes),
		"--no-relaunch",
		"--log", logPath,
	}, &stdout, &stderr)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("replace failed: %v (stderr: %s)", err, stderr.String())
	}
	if elapsed < 250*time.Millisecond {
		t.Fatalf("replace returned too fast (%s); did not wait for child PID %d", elapsed, childPID)
	}

	got, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, newBytes) {
		t.Fatalf("target content=%q, want %q", got, newBytes)
	}
	if _, err := os.Stat(staged); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected staged file to be cleaned up, stat err=%v", err)
	}
	logBytes, err := os.ReadFile(logPath)
	if err != nil || !strings.Contains(string(logBytes), "replace completed successfully") {
		t.Fatalf("expected diagnostic log entry, got=%q err=%v", string(logBytes), err)
	}
}

func TestReplaceTimeoutForceKillsChild(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "AgentFlow")
	staged := filepath.Join(dir, "staged")
	if err := os.WriteFile(target, []byte("v1"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staged, []byte("v2"), 0o755); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command(os.Args[0], "-test.run=^TestHelperProcess$")
	cmd.Env = append(os.Environ(),
		"AGENT_FLOW_PATCH_TEST_HELPER=sleep-exit",
		"AGENT_FLOW_PATCH_TEST_SLEEP=30s",
	)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	waitDone := make(chan error, 1)
	go func() { waitDone <- cmd.Wait() }()
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
	})

	var stdout, stderr bytes.Buffer
	err := runCLI([]string{
		"replace",
		"--pid", fmt.Sprintf("%d", cmd.Process.Pid),
		"--wait-timeout", "200ms",
		"--target", target,
		"--staged", staged,
		"--relaunch", "none",
	}, &stdout, &stderr)
	if err != nil {
		t.Fatalf("replace after timeout failed: %v", err)
	}

	select {
	case waitErr := <-waitDone:
		if waitErr == nil {
			t.Fatalf("expected forced termination error on long-sleeping child")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for killed child to exit")
	}

	got, err := os.ReadFile(target)
	if err != nil || string(got) != "v2" {
		t.Fatalf("target=%q err=%v, want v2", got, err)
	}
}

func TestReplaceExpectedSHA256RejectionPreservesTarget(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "AgentFlow.exe")
	staged := filepath.Join(dir, "staged.exe")
	logPath := filepath.Join(dir, "patch.log")

	orig := []byte("ORIGINAL-TARGET-CONTENT")
	stagedBytes := []byte("CORRUPTED-OR-UNEXPECTED-STAGED")
	if err := os.WriteFile(target, orig, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staged, stagedBytes, 0o755); err != nil {
		t.Fatal(err)
	}

	var stdout, stderr bytes.Buffer
	err := runCLI([]string{
		"replace",
		"--target", target,
		"--staged", staged,
		"--expected-sha256", strings.Repeat("0", 64),
		"--no-relaunch",
		"--log", logPath,
	}, &stdout, &stderr)
	if err == nil {
		t.Fatal("expected sha256 mismatch error")
	}

	got, rErr := os.ReadFile(target)
	if rErr != nil {
		t.Fatal(rErr)
	}
	if !bytes.Equal(got, orig) {
		t.Fatalf("target was modified on sha256 rejection: got=%q want=%q", got, orig)
	}
}

func TestReplaceRetryAndRollbackPreservesOriginalTarget(t *testing.T) {
	origRename := renameFile
	origDelay := replaceRetryInterval
	t.Cleanup(func() {
		renameFile = origRename
		replaceRetryInterval = origDelay
	})
	replaceRetryInterval = 5 * time.Millisecond

	// Case 1: transient rename failures followed by success within 15 attempts.
	dir := t.TempDir()
	target := filepath.Join(dir, "app.exe")
	staged := filepath.Join(dir, "staged.exe")
	if err := os.WriteFile(target, []byte("v1"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staged, []byte("v2"), 0o755); err != nil {
		t.Fatal(err)
	}

	var attempts int
	renameFile = func(src, dst string) error {
		if dst == target && strings.Contains(filepath.Base(src), ".agent-flow-new-") {
			attempts++
			if attempts <= 3 {
				return errors.New("simulated sharing violation")
			}
		}
		return origRename(src, dst)
	}
	var stdout, stderr bytes.Buffer
	if err := runCLI([]string{"replace", "--target", target, "--staged", staged, "--no-relaunch"}, &stdout, &stderr); err != nil {
		t.Fatalf("expected transient retry to succeed, got: %v", err)
	}
	if attempts != 4 {
		t.Fatalf("expected 4 replace attempts, got %d", attempts)
	}

	// Case 2: persistent rename failure after backup triggers rollback restoring original target.
	dir2 := t.TempDir()
	target2 := filepath.Join(dir2, "app.exe")
	staged2 := filepath.Join(dir2, "staged.exe")
	origBytes := []byte("ORIGINAL-PRESERVED-BY-ROLLBACK")
	if err := os.WriteFile(target2, origBytes, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staged2, []byte("NEW-FAILING-INSTALL"), 0o755); err != nil {
		t.Fatal(err)
	}

	var failedNewAttempts int
	renameFile = func(src, dst string) error {
		if dst == target2 && strings.Contains(filepath.Base(src), ".agent-flow-new-") {
			failedNewAttempts++
			return errors.New("persistent lock")
		}
		return origRename(src, dst)
	}
	err := runCLI([]string{"replace", "--target", target2, "--staged", staged2, "--no-relaunch"}, &stdout, &stderr)
	if err == nil {
		t.Fatal("expected replace to fail when all 15 attempts error")
	}
	if failedNewAttempts != replaceMaxAttempts {
		t.Fatalf("expected %d attempts, got %d", replaceMaxAttempts, failedNewAttempts)
	}
	got2, rErr := os.ReadFile(target2)
	if rErr != nil {
		t.Fatalf("original target missing after rollback: %v", rErr)
	}
	if !bytes.Equal(got2, origBytes) {
		t.Fatalf("rollback failed: got %q, want %q", got2, origBytes)
	}
}

func TestReplaceDefaultSubcommandAndAlsoSyncCLIAndGUI(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "AgentFlow-windows-amd64.exe")
	staged := filepath.Join(dir, "staged.exe")
	guiSync := filepath.Join(dir, "bin", "agent-flow-gui.exe")
	cliSync := filepath.Join(dir, "bin", "agent-flow.exe")
	logPath := filepath.Join(dir, "logs", "patcher.log")

	peGUI := makeMinimalPE32PlusGUI([]byte("AGENTFLOW-PE-PAYLOAD-V2"))
	if err := os.MkdirAll(filepath.Dir(cliSync), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("old-target"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(guiSync, []byte("old-gui"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cliSync, []byte("old-cli"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staged, peGUI, 0o755); err != nil {
		t.Fatal(err)
	}

	// Omit explicit "replace" subcommand; default when --target and --staged are provided.
	var stdout, stderr bytes.Buffer
	err := runCLI([]string{
		"--target", target,
		"--staged", staged,
		"--expected-sha256", sha256HexBytes(peGUI),
		"--also-sync-gui", guiSync,
		"--also-sync-cli", cliSync,
		"--no-relaunch",
		"--log", logPath,
	}, &stdout, &stderr)
	if err != nil {
		t.Fatalf("default replace failed: %v (stderr: %s)", err, stderr.String())
	}

	gotTarget, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotTarget, peGUI) {
		t.Fatalf("target mismatch")
	}
	if readPESubsystem(gotTarget) != 2 {
		t.Fatalf("expected target to keep GUI subsystem 2, got %d", readPESubsystem(gotTarget))
	}

	gotGUI, err := os.ReadFile(guiSync)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotGUI, peGUI) {
		t.Fatalf("gui sync mismatch")
	}
	if readPESubsystem(gotGUI) != 2 {
		t.Fatalf("expected synced GUI to keep subsystem 2, got %d", readPESubsystem(gotGUI))
	}

	gotCLI, err := os.ReadFile(cliSync)
	if err != nil {
		t.Fatalf("cli sync read failed: %v", err)
	}
	if len(gotCLI) != len(peGUI) {
		t.Fatalf("cli size=%d, want %d", len(gotCLI), len(peGUI))
	}
	if readPESubsystem(gotCLI) != 3 {
		t.Fatalf("expected synced CLI PE subsystem patched to CUI (3), got %d", readPESubsystem(gotCLI))
	}
}

func TestReplaceRelaunchDetachedWithArgs(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script relaunch fixture is POSIX-only")
	}
	dir := t.TempDir()
	target := filepath.Join(dir, "AgentFlow")
	staged := filepath.Join(dir, "staged")
	relaunchScript := filepath.Join(dir, "relaunch.sh")
	marker := filepath.Join(dir, "relaunched.txt")

	scriptBody := fmt.Sprintf("#!/bin/sh\necho \"$@\" > %q\n", marker)
	if err := os.WriteFile(relaunchScript, []byte(scriptBody), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staged, []byte("new"), 0o755); err != nil {
		t.Fatal(err)
	}

	var stdout, stderr bytes.Buffer
	err := runCLI([]string{
		"replace",
		"--target", target,
		"--staged", staged,
		"--relaunch", relaunchScript,
		"--relaunch-args", "--open,--tab,settings",
	}, &stdout, &stderr)
	if err != nil {
		t.Fatalf("replace with relaunch failed: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		data, rErr := os.ReadFile(marker)
		if rErr == nil {
			got := strings.TrimSpace(string(data))
			if got != "--open --tab settings" {
				t.Fatalf("relaunched args=%q, want %q", got, "--open --tab settings")
			}
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for detached relaunch marker %s", marker)
}
