package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// ---------- re-exec helpers ----------

func argsAfterSeparator(args []string) []string {
	for i, a := range args {
		if a == "--" {
			return args[i+1:]
		}
	}
	return nil
}

var (
	exeOnce sync.Once
	exePath string
)

func testExe(t *testing.T) string {
	t.Helper()
	exeOnce.Do(func() {
		p, err := filepath.Abs(os.Args[0])
		if err != nil {
			exePath = os.Args[0]
		} else {
			exePath = p
		}
	})
	if exePath == "" {
		t.Fatalf("cannot resolve test binary path")
	}
	return exePath
}

func TestHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_HELPER_PROCESS") != "1" {
		return
	}
	args := argsAfterSeparator(os.Args)
	if len(args) == 0 {
		os.Exit(2)
	}
	mode := args[0]
	rest := args[1:]
	atoi := func(s string) int {
		v, err := strconv.Atoi(s)
		if err != nil {
			os.Exit(2)
		}
		return v
	}
	switch mode {
	case "exit":
		os.Exit(atoi(rest[0]))
	case "sleep-exit":
		ms := atoi(rest[0])
		code := atoi(rest[1])
		time.Sleep(time.Duration(ms) * time.Millisecond)
		os.Exit(code)
	case "write-exit":
		_ = os.WriteFile(rest[0], []byte("started"), 0o644)
		os.Exit(atoi(rest[1]))
	case "once-exit":
		file := rest[0]
		first := atoi(rest[1])
		second := atoi(rest[2])
		if _, err := os.Stat(file); err == nil {
			os.Exit(second)
		}
		_ = os.WriteFile(file, []byte("first"), 0o644)
		os.Exit(first)
	case "env":
		content := fmt.Sprintf("slot=%s\nactive=%s\n", os.Getenv("LWT_RUNTIME_SLOT"), os.Getenv("LWT_LAUNCHER_ACTIVE"))
		_ = os.WriteFile(rest[0], []byte(content), 0o644)
		os.Exit(0)
	case "ready-sleep-exit":
		_ = os.WriteFile(rest[0], []byte("ready"), 0o644)
		time.Sleep(time.Duration(atoi(rest[1])) * time.Millisecond)
		os.Exit(0)
	default:
		os.Exit(2)
	}
}

func TestLauncherProcess(t *testing.T) {
	if os.Getenv("LWT_TEST_LAUNCHER_PROCESS") != "1" {
		return
	}
	args := argsAfterSeparator(os.Args)
	os.Exit(runLauncher(args, os.Stdout, os.Stderr))
}

// ---------- test helpers ----------

type testRuntime struct {
	root       string
	runtimeDir string
	imageFile  string
	dbPath     string
}

func newTestRuntime(t *testing.T) *testRuntime {
	t.Helper()
	root := t.TempDir()
	rt := &testRuntime{
		root:       root,
		runtimeDir: filepath.Join(root, "runtime"),
		imageFile:  filepath.Join(root, "IMAGE_BUILD_ID"),
		dbPath:     filepath.Join(root, "linuxweb.db"),
	}
	if err := os.MkdirAll(rt.runtimeDir, 0o755); err != nil {
		t.Fatalf("mkdir runtime: %v", err)
	}
	t.Setenv("LWT_RUNTIME_DIR", rt.runtimeDir)
	t.Setenv("LWT_IMAGE_BUILD_ID_FILE", rt.imageFile)
	t.Setenv("LWT_DB_PATH", rt.dbPath)
	t.Setenv("LWT_HEALTH_POLL_MS", "25")
	t.Setenv("LWT_HEALTH_TIMEOUT_SEC", "")
	t.Setenv("LWT_HEALTH_URL", "")
	t.Setenv("LWT_IGNORE_RUNTIME_OVERRIDE", "")
	t.Setenv("GO_WANT_HELPER_PROCESS", "1")
	return rt
}

func helperArgs(mode string, rest ...string) []string {
	args := []string{"-test.run=^TestHelperProcess$", "--", mode}
	return append(args, rest...)
}

func (rt *testRuntime) writeSlot(t *testing.T, slotID, mode string, rest ...string) string {
	t.Helper()
	slotDir := filepath.Join(rt.runtimeDir, "releases", slotID)
	if err := os.MkdirAll(filepath.Join(slotDir, "bin"), 0o755); err != nil {
		t.Fatalf("mkdir slot bin: %v", err)
	}
	exe := testExe(t)
	m := map[string]any{
		"schemaVersion": 1,
		"version":       "test-" + slotID,
		"entry": map[string]any{
			"command": exe,
			"args":    helperArgs(mode, rest...),
		},
	}
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		t.Fatalf("marshal manifest: %v", err)
	}
	if err := os.WriteFile(filepath.Join(slotDir, "manifest.json"), raw, 0o644); err != nil {
		t.Fatalf("write manifest: %v", err)
	}
	return slotDir
}

func (rt *testRuntime) switchSlot(t *testing.T, name, slotID string) {
	t.Helper()
	if err := atomicSwitchSlot(rt.runtimeDir, name, slotID); err != nil {
		t.Fatalf("switch %s -> %s: %v", name, slotID, err)
	}
}

func (rt *testRuntime) writeSwitchRequest(t *testing.T, payload any) {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal switch request: %v", err)
	}
	if err := os.WriteFile(filepath.Join(rt.runtimeDir, "switch-request.json"), raw, 0o644); err != nil {
		t.Fatalf("write switch request: %v", err)
	}
}

func (rt *testRuntime) readState(t *testing.T) runtimeState {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(rt.runtimeDir, "state.json"))
	if err != nil {
		t.Fatalf("read state.json: %v", err)
	}
	var st runtimeState
	if err := json.Unmarshal(raw, &st); err != nil {
		t.Fatalf("parse state.json: %v", err)
	}
	return st
}

func (rt *testRuntime) currentSlot(t *testing.T) string {
	t.Helper()
	_, id, ok := resolveSlot(rt.runtimeDir, "current")
	if !ok {
		return ""
	}
	return id
}

func (rt *testRuntime) previousSlot(t *testing.T) string {
	t.Helper()
	_, id, ok := resolveSlot(rt.runtimeDir, "previous")
	if !ok {
		return ""
	}
	return id
}

func runLauncherProcess(t *testing.T, defaultArgs ...string) (int, string, time.Duration) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	args := []string{"-test.run=^TestLauncherProcess$", "--", "--"}
	args = append(args, defaultArgs...)
	cmd := exec.CommandContext(ctx, testExe(t), args...)
	cmd.Env = append(os.Environ(), "GO_WANT_HELPER_PROCESS=1", "LWT_TEST_LAUNCHER_PROCESS=1")
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	start := time.Now()
	err := cmd.Run()
	elapsed := time.Since(start)
	if ctx.Err() == context.DeadlineExceeded {
		t.Fatalf("launcher process timed out; output:\n%s", out.String())
	}
	code := 0
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			code = ee.ExitCode()
		} else {
			t.Fatalf("run launcher: %v; output:\n%s", err, out.String())
		}
	}
	return code, out.String(), elapsed
}

func healthServer(t *testing.T, status int) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/health" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(status)
	}))
	t.Cleanup(srv.Close)
	return srv
}

// ---------- tests ----------

func TestParseDefaultArgs(t *testing.T) {
	got := parseDefaultArgs([]string{"--", "./app", "--flag", "x"})
	if len(got) != 3 || got[0] != "./app" || got[2] != "x" {
		t.Fatalf("unexpected default args: %#v", got)
	}
	got = parseDefaultArgs([]string{"./app"})
	if len(got) != 1 || got[0] != "./app" {
		t.Fatalf("unexpected default args without separator: %#v", got)
	}
	if got := parseDefaultArgs([]string{"--"}); len(got) != 0 {
		t.Fatalf("expected empty args, got %#v", got)
	}
}

func TestMergeEnvReplacesExisting(t *testing.T) {
	out := mergeEnv([]string{"A=1", "B=2"}, []string{"B=9", "C=3"})
	joined := strings.Join(out, ",")
	if !strings.Contains(joined, "A=1") || !strings.Contains(joined, "B=9") || !strings.Contains(joined, "C=3") || strings.Contains(joined, "B=2") {
		t.Fatalf("unexpected merged env: %v", out)
	}
}

func TestDefaultCommandFallback(t *testing.T) {
	rt := newTestRuntime(t)
	// no current slot: should run image default command
	code, out, _ := runLauncherProcess(t, testExe(t), "-test.run=^TestHelperProcess$", "--", "exit", "0")
	if code != 0 {
		t.Fatalf("expected exit 0 from default command, got %d; output:\n%s", code, out)
	}
	code, _, _ = runLauncherProcess(t, testExe(t), "-test.run=^TestHelperProcess$", "--", "exit", "7")
	if code != 7 {
		t.Fatalf("expected default exit code 7, got %d", code)
	}
	if _, err := os.Stat(filepath.Join(rt.runtimeDir, "state.json")); err == nil {
		t.Fatalf("default fallback should not write upgrade state")
	}
}

func TestLaunchCurrentSlotWithLauncherEnv(t *testing.T) {
	rt := newTestRuntime(t)
	envFile := filepath.Join(rt.root, "env.txt")
	rt.writeSlot(t, "slot-a", "env", envFile)
	rt.switchSlot(t, "current", "slot-a")

	code, out, _ := runLauncherProcess(t, testExe(t), "-test.run=^TestHelperProcess$", "--", "exit", "9")
	if code != 0 {
		t.Fatalf("expected runtime slot to run and exit 0, got %d; output:\n%s", code, out)
	}
	raw, err := os.ReadFile(envFile)
	if err != nil {
		t.Fatalf("read env file: %v", err)
	}
	content := string(raw)
	if !strings.Contains(content, "slot=slot-a") || !strings.Contains(content, "active=1") {
		t.Fatalf("unexpected launcher env: %q", content)
	}
}

func TestIgnoreRuntimeOverrideEscapeHatch(t *testing.T) {
	rt := newTestRuntime(t)
	rt.writeSlot(t, "slot-a", "exit", "9")
	rt.switchSlot(t, "current", "slot-a")
	t.Setenv("LWT_IGNORE_RUNTIME_OVERRIDE", "1")

	code, out, _ := runLauncherProcess(t, testExe(t), "-test.run=^TestHelperProcess$", "--", "exit", "5")
	if code != 5 {
		t.Fatalf("escape hatch should run default command exiting 5, got %d; output:\n%s", code, out)
	}
	if rt.currentSlot(t) != "slot-a" {
		t.Fatalf("escape hatch must not modify current slot")
	}
}

func TestImageBuildIDChangeArchivesOverride(t *testing.T) {
	rt := newTestRuntime(t)
	rt.writeSlot(t, "slot-a", "exit", "9")
	rt.switchSlot(t, "current", "slot-a")
	if err := os.WriteFile(rt.imageFile, []byte("build-new\n"), 0o644); err != nil {
		t.Fatalf("write image id: %v", err)
	}
	if err := os.WriteFile(filepath.Join(rt.runtimeDir, "last-image-build-id"), []byte("build-old\n"), 0o644); err != nil {
		t.Fatalf("write last image id: %v", err)
	}

	code, out, _ := runLauncherProcess(t, testExe(t), "-test.run=^TestHelperProcess$", "--", "exit", "3")
	if code != 3 {
		t.Fatalf("image change should fall back to default exit 3, got %d; output:\n%s", code, out)
	}
	if rt.currentSlot(t) != "" {
		t.Fatalf("old current override should be archived")
	}
	matches, err := filepath.Glob(filepath.Join(rt.runtimeDir, "archive", "override-*"))
	if err != nil || len(matches) != 1 {
		t.Fatalf("expected one override archive, got %v (err=%v)", matches, err)
	}
	if _, err := os.Lstat(filepath.Join(matches[0], "current")); err != nil {
		t.Fatalf("archived current missing in %s: %v", matches[0], err)
	}
	last, err := os.ReadFile(filepath.Join(rt.runtimeDir, "last-image-build-id"))
	if err != nil || strings.TrimSpace(string(last)) != "build-new" {
		t.Fatalf("last-image-build-id not updated: %q err=%v", string(last), err)
	}
}

func TestImageBuildIDSameKeepsOverride(t *testing.T) {
	rt := newTestRuntime(t)
	rt.writeSlot(t, "slot-a", "exit", "0")
	rt.switchSlot(t, "current", "slot-a")
	if err := os.WriteFile(rt.imageFile, []byte("build-same\n"), 0o644); err != nil {
		t.Fatalf("write image id: %v", err)
	}
	if err := os.WriteFile(filepath.Join(rt.runtimeDir, "last-image-build-id"), []byte("build-same\n"), 0o644); err != nil {
		t.Fatalf("write last image id: %v", err)
	}

	code, out, _ := runLauncherProcess(t, testExe(t), "-test.run=^TestHelperProcess$", "--", "exit", "9")
	if code != 0 {
		t.Fatalf("same image id should keep override exit 0, got %d; output:\n%s", code, out)
	}
	if rt.currentSlot(t) != "slot-a" {
		t.Fatalf("current slot should remain slot-a")
	}
}

func TestApplyUpgradeSwitchAndHealthSuccess(t *testing.T) {
	rt := newTestRuntime(t)
	srv := healthServer(t, http.StatusOK)
	t.Setenv("LWT_HEALTH_URL", srv.URL+"/health")

	rt.writeSlot(t, "slot-a", "exit", "42")
	rt.writeSlot(t, "slot-b", "sleep-exit", "250", "0")
	rt.switchSlot(t, "current", "slot-a")
	rt.writeSwitchRequest(t, map[string]any{"targetSlotId": "slot-b"})
	if err := os.WriteFile(filepath.Join(rt.runtimeDir, "pending.json"), []byte(`{"slotId":"slot-b"}`), 0o644); err != nil {
		t.Fatalf("write pending: %v", err)
	}

	code, out, _ := runLauncherProcess(t, testExe(t), "-test.run=^TestHelperProcess$", "--", "exit", "9")
	if code != 0 {
		t.Fatalf("expected upgraded process to exit 0, got %d; output:\n%s", code, out)
	}
	if rt.currentSlot(t) != "slot-b" {
		t.Fatalf("expected current slot-b, got %q", rt.currentSlot(t))
	}
	if rt.previousSlot(t) != "slot-a" {
		t.Fatalf("expected previous slot-a, got %q", rt.previousSlot(t))
	}
	for _, name := range []string{"switch-request.json", "pending.json"} {
		if _, err := os.Stat(filepath.Join(rt.runtimeDir, name)); !os.IsNotExist(err) {
			t.Fatalf("%s should be cleared after healthy activation", name)
		}
	}
	st := rt.readState(t)
	if st.Status != "active" || st.ActiveSlotID != "slot-b" || st.PreviousSlotID != "slot-a" {
		t.Fatalf("unexpected state after activation: %+v", st)
	}
}

func TestApplyUpgradeAutoRollbackOnCrash(t *testing.T) {
	rt := newTestRuntime(t)
	srv := healthServer(t, http.StatusInternalServerError)
	t.Setenv("LWT_HEALTH_URL", srv.URL+"/health")

	firstMarker := filepath.Join(rt.root, "slot-a-first.txt")
	crashMarker := filepath.Join(rt.root, "slot-b-crash.txt")
	rt.writeSlot(t, "slot-a", "once-exit", firstMarker, "42", "0")
	rt.writeSlot(t, "slot-b", "write-exit", crashMarker, "7")
	rt.switchSlot(t, "current", "slot-a")
	rt.writeSwitchRequest(t, map[string]any{"targetSlotId": "slot-b"})

	code, out, _ := runLauncherProcess(t, testExe(t), "-test.run=^TestHelperProcess$", "--", "exit", "9")
	if code != 0 {
		t.Fatalf("expected rolled-back slot-a to exit 0, got %d; output:\n%s", code, out)
	}
	st := rt.readState(t)
	if st.Status != "rolled_back" {
		t.Fatalf("expected rolled_back status, got %+v", st)
	}
	if !strings.Contains(st.RollbackReason, "exited before becoming healthy") || !strings.Contains(st.RollbackReason, "code 7") {
		t.Fatalf("unexpected rollback reason: %q", st.RollbackReason)
	}
	if rt.currentSlot(t) != "slot-a" {
		t.Fatalf("expected current slot-a after rollback, got %q", rt.currentSlot(t))
	}
	if _, err := os.Stat(crashMarker); err != nil {
		t.Fatalf("updated slot should have been launched: %v", err)
	}
	if _, err := os.Stat(filepath.Join(rt.runtimeDir, "switch-request.json")); !os.IsNotExist(err) {
		t.Fatalf("switch-request.json should be removed after rollback")
	}
	if _, err := os.Stat(filepath.Join(rt.runtimeDir, "rollback-reason.json")); err != nil {
		t.Fatalf("rollback-reason.json should be written: %v", err)
	}
}

func TestApplyUpgradeAutoRollbackOnHealthTimeout(t *testing.T) {
	rt := newTestRuntime(t)
	srv := healthServer(t, http.StatusInternalServerError)
	t.Setenv("LWT_HEALTH_URL", srv.URL+"/health")
	t.Setenv("LWT_HEALTH_TIMEOUT_SEC", "0.3")
	t.Setenv("LWT_HEALTH_POLL_MS", "25")

	firstMarker := filepath.Join(rt.root, "slot-a-first.txt")
	rt.writeSlot(t, "slot-a", "once-exit", firstMarker, "42", "0")
	rt.writeSlot(t, "slot-b", "sleep-exit", "8000", "0")
	rt.switchSlot(t, "current", "slot-a")
	rt.writeSwitchRequest(t, map[string]any{"targetSlotId": "slot-b"})

	code, out, elapsed := runLauncherProcess(t, testExe(t), "-test.run=^TestHelperProcess$", "--", "exit", "9")
	if code != 0 {
		t.Fatalf("expected rolled-back slot-a to exit 0, got %d; output:\n%s", code, out)
	}
	st := rt.readState(t)
	if st.Status != "rolled_back" {
		t.Fatalf("expected rolled_back status, got %+v", st)
	}
	if !strings.Contains(st.RollbackReason, "health check timeout") {
		t.Fatalf("unexpected rollback reason: %q", st.RollbackReason)
	}
	if rt.currentSlot(t) != "slot-a" {
		t.Fatalf("expected current slot-a after timeout rollback, got %q", rt.currentSlot(t))
	}
	if elapsed > 5*time.Second {
		t.Fatalf("rollback took too long: %s", elapsed)
	}
}

func TestManualRollbackWithDatabaseRestore(t *testing.T) {
	rt := newTestRuntime(t)
	slotA := rt.writeSlot(t, "slot-a", "exit", "0")
	rt.writeSlot(t, "slot-b", "exit", "43")
	backupDir := filepath.Join(slotA, "db-backup")
	if err := os.MkdirAll(backupDir, 0o755); err != nil {
		t.Fatalf("mkdir db-backup: %v", err)
	}
	if err := os.WriteFile(filepath.Join(backupDir, "linuxweb.db"), []byte("backup-db"), 0o600); err != nil {
		t.Fatalf("write snapshot: %v", err)
	}
	if err := os.WriteFile(rt.dbPath, []byte("live-db"), 0o600); err != nil {
		t.Fatalf("write live db: %v", err)
	}
	rt.switchSlot(t, "previous", "slot-a")
	rt.switchSlot(t, "current", "slot-b")
	rt.writeSwitchRequest(t, map[string]any{"restoreDatabase": true})

	code, out, _ := runLauncherProcess(t, testExe(t), "-test.run=^TestHelperProcess$", "--", "exit", "9")
	if code != 0 {
		t.Fatalf("expected rolled-back slot-a to exit 0, got %d; output:\n%s", code, out)
	}
	if rt.currentSlot(t) != "slot-a" {
		t.Fatalf("expected current slot-a after manual rollback, got %q", rt.currentSlot(t))
	}
	live, err := os.ReadFile(rt.dbPath)
	if err != nil || string(live) != "backup-db" {
		t.Fatalf("expected restored database backup-db, got %q err=%v", string(live), err)
	}
	matches, err := filepath.Glob(rt.dbPath + ".pre-rollback.*")
	if err != nil || len(matches) != 1 {
		t.Fatalf("expected one pre-rollback backup, got %v (err=%v)", matches, err)
	}
	old, err := os.ReadFile(matches[0])
	if err != nil || string(old) != "live-db" {
		t.Fatalf("expected pre-rollback backup live-db, got %q err=%v", string(old), err)
	}
	st := rt.readState(t)
	if st.Status != "rolled_back" || st.ActiveSlotID != "slot-a" {
		t.Fatalf("unexpected rollback state: %+v", st)
	}
	if _, err := os.Stat(filepath.Join(rt.runtimeDir, "switch-request.json")); !os.IsNotExist(err) {
		t.Fatalf("switch-request.json should be cleared after rollback")
	}
}

func TestManualRollbackExplicitTarget(t *testing.T) {
	rt := newTestRuntime(t)
	rt.writeSlot(t, "slot-a", "exit", "0")
	rt.writeSlot(t, "slot-b", "exit", "43")
	rt.writeSlot(t, "slot-c", "exit", "0")
	rt.switchSlot(t, "previous", "slot-a")
	rt.switchSlot(t, "current", "slot-b")
	rt.writeSwitchRequest(t, map[string]any{"targetSlotId": "slot-c"})

	code, out, _ := runLauncherProcess(t, testExe(t), "-test.run=^TestHelperProcess$", "--", "exit", "9")
	if code != 0 {
		t.Fatalf("expected slot-c exit 0, got %d; output:\n%s", code, out)
	}
	if rt.currentSlot(t) != "slot-c" {
		t.Fatalf("expected explicit target slot-c, got %q", rt.currentSlot(t))
	}
	st := rt.readState(t)
	if st.Status != "rolled_back" || st.ActiveSlotID != "slot-c" {
		t.Fatalf("unexpected state: %+v", st)
	}
}

func TestApplyUpgradeInvalidRequestFallsBack(t *testing.T) {
	rt := newTestRuntime(t)
	marker := filepath.Join(rt.root, "slot-a-first.txt")
	rt.writeSlot(t, "slot-a", "once-exit", marker, "42", "0")
	rt.switchSlot(t, "current", "slot-a")
	// no switch-request.json present

	code, out, _ := runLauncherProcess(t, testExe(t), "-test.run=^TestHelperProcess$", "--", "exit", "9")
	if code != 0 {
		t.Fatalf("expected fallback restart of slot-a exit 0, got %d; output:\n%s", code, out)
	}
	st := rt.readState(t)
	if st.Status != "error" || !strings.Contains(st.RollbackReason, "invalid switch-request") {
		t.Fatalf("expected error state for invalid request, got %+v", st)
	}
	if rt.currentSlot(t) != "slot-a" {
		t.Fatalf("current slot should stay slot-a")
	}
}

func TestSignalForwardingDoesNotRollback(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("SIGTERM forwarding is not available on Windows")
	}
	rt := newTestRuntime(t)
	marker := filepath.Join(rt.root, "ready.txt")
	rt.writeSlot(t, "slot-a", "ready-sleep-exit", marker, "15000")
	rt.writeSlot(t, "slot-b", "exit", "0")
	rt.switchSlot(t, "previous", "slot-b")
	rt.switchSlot(t, "current", "slot-a")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	args := []string{"-test.run=^TestLauncherProcess$", "--", "--", testExe(t), "-test.run=^TestHelperProcess$", "--", "exit", "9"}
	cmd := exec.CommandContext(ctx, testExe(t), args...)
	cmd.Env = append(os.Environ(), "GO_WANT_HELPER_PROCESS=1", "LWT_TEST_LAUNCHER_PROCESS=1")
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Start(); err != nil {
		t.Fatalf("start launcher: %v", err)
	}

	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(marker); err == nil {
			break
		}
		if time.Now().After(deadline) {
			_ = cmd.Process.Kill()
			t.Fatalf("child did not become ready; output:\n%s", out.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal launcher: %v", err)
	}
	err := cmd.Wait()
	if ctx.Err() == context.DeadlineExceeded {
		t.Fatalf("launcher did not exit after SIGTERM; output:\n%s", out.String())
	}
	var ee *exec.ExitError
	if err != nil && !errors.As(err, &ee) {
		t.Fatalf("wait launcher: %v", err)
	}
	if rt.currentSlot(t) != "slot-a" {
		t.Fatalf("signal shutdown must not roll back current slot; output:\n%s", out.String())
	}
	if _, err := os.Stat(filepath.Join(rt.runtimeDir, "state.json")); err == nil {
		st := rt.readState(t)
		if st.Status == "rolled_back" {
			t.Fatalf("signal shutdown must not trigger rollback: %+v", st)
		}
	}
	if strings.Contains(out.String(), "automatic rollback") {
		t.Fatalf("signal shutdown should not log automatic rollback; output:\n%s", out.String())
	}
}

func TestEffectiveHealthTimeoutPrecedence(t *testing.T) {
	t.Setenv("LWT_HEALTH_TIMEOUT_SEC", "")
	cfg := loadConfig()
	l := newLauncher(cfg, nil, &bytes.Buffer{}, &bytes.Buffer{})
	if got := l.effectiveHealthTimeout(launchTarget{runtimeMode: "aot"}); got != 45*time.Second {
		t.Fatalf("expected 45s default for aot, got %s", got)
	}
	if got := l.effectiveHealthTimeout(launchTarget{runtimeMode: "jit"}); got != 90*time.Second {
		t.Fatalf("expected 90s default for jit, got %s", got)
	}

	t.Setenv("LWT_HEALTH_TIMEOUT_SEC", "60")
	cfgEnv := loadConfig()
	lEnv := newLauncher(cfgEnv, nil, &bytes.Buffer{}, &bytes.Buffer{})
	if got := lEnv.effectiveHealthTimeout(launchTarget{runtimeMode: "jit"}); got != 60*time.Second {
		t.Fatalf("expected env 60s to override jit default, got %s", got)
	}
	if got := lEnv.effectiveHealthTimeout(launchTarget{runtimeMode: "jit", healthTimeoutOverride: 120 * time.Second}); got != 120*time.Second {
		t.Fatalf("expected per-upgrade override 120s, got %s", got)
	}

	t.Setenv("LWT_HEALTH_TIMEOUT_SEC", "999")
	cfgClamp := loadConfig()
	if cfgClamp.healthTimeout != 300*time.Second {
		t.Fatalf("expected max clamp 300s, got %s", cfgClamp.healthTimeout)
	}
}

func TestAutoRollbackPreservesDetachedPluginsAndActivationClears(t *testing.T) {
	rt := newTestRuntime(t)
	rt.writeSlot(t, "slot-a", "exit", "0")
	rt.writeSlot(t, "slot-b", "exit", "0")
	rt.switchSlot(t, "previous", "slot-a")
	rt.switchSlot(t, "current", "slot-b")
	rt.writeSwitchRequest(t, map[string]any{"targetSlotId": "slot-b"})

	detached := filepath.Join(rt.runtimeDir, "detached-plugins.json")
	marker := filepath.Join(rt.runtimeDir, ".detach-plugins-once")
	if err := os.WriteFile(detached, []byte(`[{"pluginId":"p1","pid":123}]`), 0o600); err != nil {
		t.Fatalf("write detached: %v", err)
	}
	if err := os.WriteFile(marker, []byte("1"), 0o600); err != nil {
		t.Fatalf("write marker: %v", err)
	}

	l := newLauncher(loadConfig(), nil, &bytes.Buffer{}, &bytes.Buffer{})
	if _, ok := l.autoRollback("slot-b", "test timeout", 0); !ok {
		t.Fatalf("expected autoRollback success")
	}
	if _, err := os.Stat(detached); err != nil {
		t.Fatalf("detached-plugins.json must be preserved across autoRollback: %v", err)
	}
	if _, err := os.Stat(filepath.Join(rt.runtimeDir, "switch-request.json")); !os.IsNotExist(err) {
		t.Fatalf("switch-request.json should be removed on autoRollback")
	}

	l.recordActivation(launchTarget{slotID: "slot-a"})
	if _, err := os.Stat(detached); !os.IsNotExist(err) {
		t.Fatalf("detached-plugins.json should be removed on recordActivation")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf(".detach-plugins-once should be removed on recordActivation")
	}
}

func TestProbeHealthHandlesSlowResponseAboveOneSecond(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(1300 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	cfg := config{healthURL: srv.URL + "/health"}
	l := newLauncher(cfg, nil, &bytes.Buffer{}, &bytes.Buffer{})
	ok, diag := l.probeHealth(5 * time.Second)
	if !ok || diag != "HTTP 200" {
		t.Fatalf("expected slow 1.3s JIT-like /health to pass, got ok=%v diag=%q", ok, diag)
	}
}
