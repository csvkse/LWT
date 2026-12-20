package mise

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"linuxwebtool.local/tool-manager/internal/config"
)

func newTestMiseManager(t *testing.T) (*Manager, config.Config) {
	t.Helper()
	cfg := config.Config{
		SFRoot: t.TempDir(),
		Home:   t.TempDir(),
		OS:     runtime.GOOS,
		Arch:   runtime.GOARCH,
		Libc:   "glibc",
	}
	if err := cfg.Init(); err != nil {
		t.Fatalf("init cfg: %v", err)
	}
	return New(cfg), cfg
}

func TestParseLsJSONIncludesInactiveAndExternalSymlink(t *testing.T) {
	shimsDir := t.TempDir()
	raw := []byte(`{
		"aqua:cli/cli": [{"version":"2.107.0","installed":true,"active":true,"install_path":"/x/gh","source":{"type":"mise.toml","path":"/x/config.toml"}}],
		"powershell": [{"version":"7.7.1","installed":true,"active":false,"install_path":"/x/pwsh"}],
		"dotnet": [{"version":"11.0.100","installed":false,"active":false,"install_path":"/x/dotnet","symlinked_to":"/usr/share/dotnet"}]
	}`)
	tools := parseLsJSON(raw, shimsDir)
	if len(tools) != 3 {
		t.Fatalf("tools = %d, want 3: %+v", len(tools), tools)
	}
	bySpec := map[string]InstalledTool{}
	for _, item := range tools {
		bySpec[item.Spec] = item
	}
	if !bySpec["aqua:cli/cli"].Active || !bySpec["aqua:cli/cli"].Installed {
		t.Fatalf("gh flags wrong: %+v", bySpec["aqua:cli/cli"])
	}
	if bySpec["powershell"].Active || !bySpec["powershell"].Installed || bySpec["powershell"].Available {
		t.Fatalf("powershell should be inactive & unavailable: %+v", bySpec["powershell"])
	}
	if bySpec["dotnet"].SymlinkedTo != "/usr/share/dotnet" || bySpec["dotnet"].Installed {
		t.Fatalf("dotnet symlink flags wrong: %+v", bySpec["dotnet"])
	}
}

func TestCancelAndPruneTasks(t *testing.T) {
	m, _ := newTestMiseManager(t)
	m.MaxTasks = 3

	started := make(chan struct{})
	running := m.StartTask("long", "x", func(ctx context.Context, log func(string)) error {
		close(started)
		<-ctx.Done()
		return ctx.Err()
	})
	<-started
	if !m.CancelTask(running.ID) {
		t.Fatal("expected CancelTask to return true for running task")
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		got, ok := m.Task(running.ID)
		if ok && got.Status == TaskCanceled {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if got, _ := m.Task(running.ID); got.Status != TaskCanceled {
		t.Fatalf("canceled task status = %q, want %q", got.Status, TaskCanceled)
	}

	for i := 0; i < 6; i++ {
		t0 := m.StartTask("quick", "t", func(ctx context.Context, log func(string)) error {
			log("ok")
			return nil
		})
		waitDeadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(waitDeadline) {
			got, _ := m.Task(t0.ID)
			if got.Status == TaskSucceeded {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	if got := len(m.Tasks()); got > 3 {
		t.Fatalf("task history not pruned: got %d, want <= 3", got)
	}
}

func TestExecMiseStreamsOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script test requires unix")
	}
	m, cfg := newTestMiseManager(t)
	fakeMise := cfg.MiseBinaryPath()
	script := "#!/bin/sh\necho line-one\necho line-two >&2\n"
	if err := os.WriteFile(fakeMise, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake mise: %v", err)
	}
	var lines []string
	if err := m.execMise(context.Background(), func(s string) { lines = append(lines, s) }, "ls"); err != nil {
		t.Fatalf("execMise: %v", err)
	}
	if len(lines) < 3 || lines[0] != "$ mise ls" || lines[1] != "line-one" || lines[2] != "line-two" {
		t.Fatalf("streamed lines = %#v", lines)
	}
}

func TestDoctorDetectsExternalSymlinkAndStaleWrapper(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink doctor test requires unix")
	}
	m, cfg := newTestMiseManager(t)
	outside := t.TempDir()
	extDir := filepath.Join(cfg.MiseDataDir(), "installs", "dotnet")
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.Symlink(outside, filepath.Join(extDir, "11.0.100")); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	// Fake mise returning empty bin-paths and inactive pwsh.
	fakeMise := cfg.MiseBinaryPath()
	fakeBody := "#!/bin/sh\nif [ \"$1\" = \"bin-paths\" ]; then exit 0; fi\nif [ \"$1\" = \"ls\" ]; then echo '{\"powershell\":[{\"version\":\"7.7.1\",\"installed\":true,\"active\":false,\"install_path\":\"/x\"}]}'; exit 0; fi\n"
	if err := os.WriteFile(fakeMise, []byte(fakeBody), 0o755); err != nil {
		t.Fatalf("write fake mise: %v", err)
	}
	staleWrapper := filepath.Join(cfg.BinDir(), "pwsh")
	if err := os.WriteFile(staleWrapper, []byte("#!/bin/sh\n# managed-by: lwt-tool-manager\n"), 0o755); err != nil {
		t.Fatalf("write wrapper: %v", err)
	}
	report := m.Doctor(func(p string) bool { return p == staleWrapper })
	if report.Healthy {
		t.Fatalf("expected unhealthy report: %+v", report)
	}
	codes := map[string]bool{}
	for _, iss := range report.Issues {
		codes[iss.Code] = true
	}
	for _, want := range []string{"inactive_installed", "external_symlink", "stale_recursive_wrapper"} {
		if !codes[want] {
			t.Fatalf("doctor missing issue code %q in %+v", want, report.Issues)
		}
	}
}
