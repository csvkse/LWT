// Package mise wraps mise bootstrapping, tool listing, installation and an
// async serialized task queue with captured logs.
package mise

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/tool-manager/internal/catalog"
	"linuxwebtool.local/tool-manager/internal/config"
)

// Task statuses.
const (
	TaskPending   = "pending"
	TaskRunning   = "running"
	TaskSucceeded = "succeeded"
	TaskFailed    = "failed"
)

// Task records an async operation and its captured logs.
type Task struct {
	ID         string   `json:"taskId"`
	Kind       string   `json:"kind"`
	Target     string   `json:"target,omitempty"`
	Status     string   `json:"status"`
	Logs       []string `json:"logs"`
	StartedAt  string   `json:"startedAt,omitempty"`
	FinishedAt string   `json:"finishedAt,omitempty"`
	Error      string   `json:"error,omitempty"`
}

// Info describes mise availability.
type Info struct {
	Installed bool   `json:"installed"`
	Managed   bool   `json:"managed"`
	Path      string `json:"path,omitempty"`
	Version   string `json:"version,omitempty"`
}

// InstalledTool is one installed mise tool.
type InstalledTool struct {
	Name      string `json:"name"`
	Spec      string `json:"spec"`
	Version   string `json:"version"`
	InstallPath string `json:"installPath,omitempty"`
	Path      string `json:"path,omitempty"`
	Available bool   `json:"available"`
}

// Manager owns mise operations and the task queue.
type Manager struct {
	cfg config.Config

	mu    sync.Mutex
	tasks map[string]*Task
	order []string

	opMu sync.Mutex

	// DownloadClient and BootstrapURL are overridable for tests.
	DownloadClient *http.Client
	BootstrapURL   string
}

// New creates a Manager.
func New(cfg config.Config) *Manager {
	return &Manager{
		cfg:   cfg,
		tasks: map[string]*Task{},
	}
}

func (m *Manager) findMise() (path string, managed bool) {
	bin := m.cfg.MiseBinaryPath()
	if st, err := os.Stat(bin); err == nil && !st.IsDir() && st.Mode().Perm()&0o111 != 0 {
		return bin, true
	}
	if p, err := exec.LookPath("mise"); err == nil {
		return p, false
	}
	return "", false
}

// Detect reports whether mise is available and its version.
func (m *Manager) Detect() Info {
	path, managed := m.findMise()
	if path == "" {
		return Info{Installed: false}
	}
	info := Info{Installed: true, Managed: managed, Path: path}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if out, err := m.runRaw(ctx, path, "--version"); err == nil {
		info.Version = strings.TrimSpace(firstLine(out))
	}
	return info
}

func (m *Manager) runRaw(ctx context.Context, bin string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = m.cfg.ProcessEnv(nil)
	var buf bytes.Buffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	err := cmd.Run()
	return buf.String(), err
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return strings.TrimRight(s[:i], "\r")
	}
	return s
}

func (m *Manager) miseEnv() []string {
	return m.cfg.ProcessEnv(nil)
}

// ListInstalled queries mise ls --json and augments with binary availability.
func (m *Manager) ListInstalled() ([]InstalledTool, error) {
	bin, _ := m.findMise()
	if bin == "" {
		return []InstalledTool{}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "ls", "--json", "--global")
	cmd.Env = m.miseEnv()
	out, err := cmd.Output()
	if err != nil {
		// Older mise may not accept --global with ls --json.
		cmd = exec.CommandContext(ctx, bin, "ls", "--json")
		cmd.Env = m.miseEnv()
		out, err = cmd.Output()
		if err != nil {
			return nil, fmt.Errorf("mise ls: %w", err)
		}
	}
	tools := parseLsJSON(out, m.cfg.MiseShimsDir())
	return tools, nil
}

type lsEntry struct {
	Name        string `json:"name"`
	Version     string `json:"version"`
	Installed   *bool  `json:"installed"`
	Active      bool   `json:"active"`
	InstallPath string `json:"install_path"`
	Path        string `json:"path"`
}

func parseLsJSON(raw []byte, shimsDir string) []InstalledTool {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return []InstalledTool{}
	}
	entries := []struct {
		name string
		e    lsEntry
	}{}
	// Shape 1: object mapping name -> []entry
	var obj map[string][]lsEntry
	if err := json.Unmarshal(raw, &obj); err == nil {
		names := make([]string, 0, len(obj))
		for name := range obj {
			names = append(names, name)
		}
		sort.Strings(names)
		for _, name := range names {
			for _, e := range obj[name] {
				if e.Name == "" {
					e.Name = name
				}
				entries = append(entries, struct {
					name string
					e    lsEntry
				}{name, e})
			}
		}
	} else {
		// Shape 2: array of entries
		var arr []lsEntry
		if err := json.Unmarshal(raw, &arr); err == nil {
			for _, e := range arr {
				entries = append(entries, struct {
					name string
					e    lsEntry
				}{e.Name, e})
			}
		}
	}
	out := make([]InstalledTool, 0, len(entries))
	for _, item := range entries {
		e := item.e
		if e.Installed != nil && !*e.Installed {
			continue
		}
		name := e.Name
		spec := item.name
		tool := InstalledTool{
			Name:        name,
			Spec:        spec,
			Version:     e.Version,
			InstallPath: e.InstallPath,
		}
		binary := binaryNameFor(spec, name)
		shim := filepath.Join(shimsDir, binary)
		if st, err := os.Stat(shim); err == nil && !st.IsDir() {
			tool.Path = shim
			tool.Available = true
		} else if p, err := exec.LookPath(binary); err == nil {
			tool.Path = p
			tool.Available = true
		} else if e.InstallPath != "" {
			tool.Path = e.InstallPath
		}
		out = append(out, tool)
	}
	return out
}

func binaryNameFor(spec, name string) string {
	if t, ok := catalog.BySpec(spec); ok && t.BinaryName != "" {
		return t.BinaryName
	}
	if name != "" {
		if i := strings.LastIndex(name, "/"); i >= 0 && i+1 < len(name) {
			return name[i+1:]
		}
		if i := strings.LastIndex(name, ":"); i >= 0 && i+1 < len(name) {
			return name[i+1:]
		}
		return name
	}
	if i := strings.LastIndex(spec, "/"); i >= 0 && i+1 < len(spec) {
		return spec[i+1:]
	}
	if i := strings.LastIndex(spec, ":"); i >= 0 && i+1 < len(spec) {
		return spec[i+1:]
	}
	return spec
}

func randomID(prefix string) string {
	buf := make([]byte, 6)
	_, _ = rand.Read(buf)
	return prefix + hex.EncodeToString(buf)
}

// StartTask enqueues fn and returns the task snapshot.
func (m *Manager) StartTask(kind, target string, fn func(ctx context.Context, log func(string)) error) Task {
	id := randomID("task-")
	t := &Task{ID: id, Kind: kind, Target: target, Status: TaskPending, Logs: []string{}}
	m.mu.Lock()
	m.tasks[id] = t
	m.order = append(m.order, id)
	snap := *t
	m.mu.Unlock()

	go func() {
		m.opMu.Lock()
		defer m.opMu.Unlock()
		m.mu.Lock()
		t.Status = TaskRunning
		t.StartedAt = time.Now().UTC().Format(time.RFC3339)
		m.mu.Unlock()

		logger := func(line string) {
			line = strings.TrimRight(line, "\r\n")
			if line == "" {
				return
			}
			m.mu.Lock()
			for _, part := range strings.Split(line, "\n") {
				part = strings.TrimRight(part, "\r")
				if part != "" {
					t.Logs = append(t.Logs, part)
				}
			}
			m.mu.Unlock()
		}

		var err error
		func() {
			defer func() {
				if r := recover(); r != nil {
					err = fmt.Errorf("panic: %v", r)
				}
			}()
			err = fn(context.Background(), logger)
		}()

		m.mu.Lock()
		t.FinishedAt = time.Now().UTC().Format(time.RFC3339)
		if err != nil {
			t.Status = TaskFailed
			t.Error = err.Error()
		} else {
			t.Status = TaskSucceeded
		}
		m.mu.Unlock()
	}()
	return snap
}

// Tasks returns tasks in submission order (copies).
func (m *Manager) Tasks() []Task {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Task, 0, len(m.order))
	for _, id := range m.order {
		t := m.tasks[id]
		cp := *t
		cp.Logs = append([]string(nil), t.Logs...)
		out = append(out, cp)
	}
	return out
}

// Task returns a copy of a task by id.
func (m *Manager) Task(id string) (Task, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.tasks[id]
	if !ok {
		return Task{}, false
	}
	cp := *t
	cp.Logs = append([]string(nil), t.Logs...)
	return cp, true
}

// Bootstrap downloads a standalone mise binary into <sf_root>/bin/mise.
func (m *Manager) Bootstrap() error {
	if _, err := os.Stat(m.cfg.MiseBinaryPath()); err == nil {
		return nil
	}
	if m.cfg.OS != "linux" {
		return fmt.Errorf("managed mise bootstrap requires linux (current os %s)", m.cfg.OS)
	}
	if err := os.MkdirAll(m.cfg.BinDir(), 0o755); err != nil {
		return err
	}
	arch := map[string]string{"amd64": "x64", "arm64": "arm64"}[m.cfg.Arch]
	if arch == "" {
		return fmt.Errorf("unsupported arch %s", m.cfg.Arch)
	}
	suffix := ""
	if m.cfg.Libc == "musl" {
		suffix = "-musl"
	}
	candidates := []string{}
	if m.BootstrapURL != "" {
		candidates = append(candidates, m.BootstrapURL)
	} else {
		candidates = append(candidates,
			"https://mise.jdx.dev/mise-latest-linux-"+arch+suffix,
			"https://github.com/jdx/mise/releases/latest/download/mise",
		)
	}
	client := m.DownloadClient
	if client == nil {
		client = &http.Client{Timeout: 120 * time.Second}
	}
	var lastErr error
	for _, url := range candidates {
		if err := m.downloadTo(client, url, m.cfg.MiseBinaryPath()); err != nil {
			lastErr = err
			continue
		}
		return nil
	}
	if lastErr == nil {
		lastErr = errors.New("no download candidates")
	}
	return fmt.Errorf("bootstrap mise failed: %w", lastErr)
}

func (m *Manager) downloadTo(client *http.Client, url, dst string) error {
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "lwt-tool-manager")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("download %s: unexpected status %d", url, resp.StatusCode)
	}
	tmp, err := os.CreateTemp(m.cfg.BinDir(), ".mise-download-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	n, err := io.Copy(tmp, resp.Body)
	if err != nil {
		_ = tmp.Close()
		return err
	}
	if n == 0 {
		_ = tmp.Close()
		return fmt.Errorf("download %s: empty body", url)
	}
	if err := tmp.Chmod(0o755); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, dst)
}

func (m *Manager) execMise(ctx context.Context, log func(string), args ...string) error {
	bin, _ := m.findMise()
	if bin == "" {
		return errors.New("mise is not installed; bootstrap it first")
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = m.miseEnv()
	var buf bytes.Buffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	err := cmd.Run()
	if buf.Len() > 0 {
		log(fmt.Sprintf("$ mise %s\n%s", strings.Join(args, " "), strings.TrimSpace(buf.String())))
	} else {
		log(fmt.Sprintf("$ mise %s", strings.Join(args, " ")))
	}
	if err != nil {
		return fmt.Errorf("mise %s: %w", strings.Join(args, " "), err)
	}
	return nil
}

// Install installs spec (optionally pinned to version) globally and reshims.
func (m *Manager) Install(ctx context.Context, log func(string), spec, version string) error {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return errors.New("spec is required")
	}
	target := spec
	version = strings.TrimSpace(version)
	if version != "" && !strings.Contains(spec, "@") {
		target = spec + "@" + version
	}
	if err := m.execMise(ctx, log, "use", "-g", target); err != nil {
		return err
	}
	return m.execMise(ctx, log, "reshim")
}

// Upgrade upgrades a globally installed tool and reshims.
func (m *Manager) Upgrade(ctx context.Context, log func(string), spec string) error {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return errors.New("spec is required")
	}
	if err := m.execMise(ctx, log, "upgrade", spec); err != nil {
		return err
	}
	return m.execMise(ctx, log, "reshim")
}

// Uninstall removes a globally installed tool and reshims.
func (m *Manager) Uninstall(ctx context.Context, log func(string), spec string) error {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return errors.New("spec is required")
	}
	if err := m.execMise(ctx, log, "uninstall", spec); err != nil {
		return err
	}
	return m.execMise(ctx, log, "reshim")
}
