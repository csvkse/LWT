// Package mise wraps mise bootstrapping, tool listing, installation,
// diagnostics and an async serialized task queue with streaming logs.
package mise

import (
	"bufio"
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
	TaskCanceled  = "canceled"
)

const (
	defaultTaskTimeout = 20 * time.Minute
	defaultMaxTasks    = 50
	defaultMaxTaskLogs = 2000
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

// InstalledTool is one installed or tracked mise tool entry.
type InstalledTool struct {
	Name        string `json:"name"`
	Spec        string `json:"spec"`
	Version     string `json:"version"`
	InstallPath string `json:"installPath,omitempty"`
	SymlinkedTo string `json:"symlinkedTo,omitempty"`
	SourcePath  string `json:"sourcePath,omitempty"`
	Path        string `json:"path,omitempty"`
	Installed   bool   `json:"installed"`
	Active      bool   `json:"active"`
	Available   bool   `json:"available"`
}

// DoctorIssue describes one diagnostic finding from tool-manager doctor.
type DoctorIssue struct {
	Severity string `json:"severity"` // error | warn | info
	Code     string `json:"code"`
	Target   string `json:"target"`
	Message  string `json:"message"`
	FixHint  string `json:"fixHint,omitempty"`
}

// DoctorSummary aggregates diagnostic issue severities.
type DoctorSummary struct {
	Total int `json:"total"`
	Error int `json:"error"`
	Warn  int `json:"warn"`
	Info  int `json:"info"`
}

// DoctorReport is returned by Doctor().
type DoctorReport struct {
	Healthy       bool          `json:"healthy"`
	Summary       DoctorSummary `json:"summary"`
	Issues        []DoctorIssue `json:"issues"`
	ActiveBins    int           `json:"activeBins"`
	ActiveTools   int           `json:"activeTools"`
	InactiveTools int           `json:"inactiveTools"`
	MiseError     string        `json:"miseError,omitempty"`
}

// Manager owns mise operations and the task queue.
type Manager struct {
	cfg config.Config

	mu      sync.Mutex
	tasks   map[string]*Task
	cancels map[string]context.CancelFunc
	order   []string

	opMu sync.Mutex

	// DownloadClient, BootstrapURL, TaskTimeout and MaxTasks are overridable for tests.
	DownloadClient *http.Client
	BootstrapURL   string
	TaskTimeout    time.Duration
	MaxTasks       int
}

// New creates a Manager.
func New(cfg config.Config) *Manager {
	return &Manager{
		cfg:     cfg,
		tasks:   map[string]*Task{},
		cancels: map[string]context.CancelFunc{},
	}
}

func (m *Manager) taskTimeout() time.Duration {
	if m.TaskTimeout > 0 {
		return m.TaskTimeout
	}
	return defaultTaskTimeout
}

func (m *Manager) maxTasks() int {
	if m.MaxTasks > 0 {
		return m.MaxTasks
	}
	return defaultMaxTasks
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

// ListInstalled queries `mise ls --json` so both active and installed-but-inactive
// entries (plus broken/external symlinks) are visible to callers and the UI.
func (m *Manager) ListInstalled() ([]InstalledTool, error) {
	bin, _ := m.findMise()
	if bin == "" {
		return []InstalledTool{}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "ls", "--json")
	cmd.Env = m.miseEnv()
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("mise ls: %w", err)
	}
	return parseLsJSON(out, m.cfg.MiseShimsDir()), nil
}

// ActiveBinNames runs `mise bin-paths` and returns the executable names owned
// by currently active tools. Returns (nil, nil) when mise is not installed.
func (m *Manager) ActiveBinNames() (map[string]bool, error) {
	bin, _ := m.findMise()
	if bin == "" {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "bin-paths")
	cmd.Env = m.miseEnv()
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("mise bin-paths: %w", err)
	}
	names := map[string]bool{}
	for _, rawLine := range strings.Split(string(out), "\n") {
		dir := strings.TrimSpace(rawLine)
		if dir == "" {
			continue
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			name := e.Name()
			if name == "" || strings.HasPrefix(name, ".") || name == "mise" || e.IsDir() {
				continue
			}
			full := filepath.Join(dir, name)
			info, err := os.Stat(full)
			if err != nil || info.IsDir() {
				continue
			}
			if info.Mode().Perm()&0o111 != 0 {
				names[name] = true
			}
		}
	}
	return names, nil
}

type lsSource struct {
	Type string `json:"type"`
	Path string `json:"path"`
}

type lsEntry struct {
	Name        string    `json:"name"`
	Version     string    `json:"version"`
	Installed   *bool     `json:"installed"`
	Active      bool      `json:"active"`
	InstallPath string    `json:"install_path"`
	SymlinkedTo string    `json:"symlinked_to"`
	Source      *lsSource `json:"source"`
	Path        string    `json:"path"`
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
		isInstalled := e.Installed == nil || *e.Installed
		if !isInstalled && e.SymlinkedTo == "" {
			continue
		}
		name := e.Name
		spec := item.name
		sourcePath := ""
		if e.Source != nil {
			sourcePath = e.Source.Path
		}
		tool := InstalledTool{
			Name:        name,
			Spec:        spec,
			Version:     e.Version,
			InstallPath: e.InstallPath,
			SymlinkedTo: e.SymlinkedTo,
			SourcePath:  sourcePath,
			Installed:   isInstalled,
			Active:      e.Active,
		}
		binary := binaryNameFor(spec, name)
		shim := filepath.Join(shimsDir, binary)
		if tool.Active {
			if st, err := os.Stat(shim); err == nil && !st.IsDir() {
				tool.Path = shim
				tool.Available = true
			} else if p, err := exec.LookPath(binary); err == nil {
				tool.Path = p
				tool.Available = true
			} else if e.InstallPath != "" {
				tool.Path = e.InstallPath
			}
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

func (m *Manager) pruneTasksLocked() {
	limit := m.maxTasks()
	if len(m.order) <= limit {
		return
	}
	keep := make([]string, 0, len(m.order))
	toDrop := len(m.order) - limit
	for _, id := range m.order {
		t := m.tasks[id]
		if toDrop > 0 && t != nil && t.Status != TaskPending && t.Status != TaskRunning {
			delete(m.tasks, id)
			delete(m.cancels, id)
			toDrop--
			continue
		}
		keep = append(keep, id)
	}
	m.order = keep
}

// CancelTask cancels a pending or running task by ID.
func (m *Manager) CancelTask(id string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.tasks[id]
	if !ok {
		return false
	}
	if t.Status != TaskPending && t.Status != TaskRunning {
		return false
	}
	cancel := m.cancels[id]
	if cancel != nil {
		cancel()
	}
	if t.Status == TaskPending {
		t.Status = TaskCanceled
		t.FinishedAt = time.Now().UTC().Format(time.RFC3339)
		t.Error = "canceled before start"
		delete(m.cancels, id)
	}
	return true
}

// StartTask enqueues fn with timeout/cancellation and returns the task snapshot.
func (m *Manager) StartTask(kind, target string, fn func(ctx context.Context, log func(string)) error) Task {
	id := randomID("task-")
	ctx, cancel := context.WithTimeout(context.Background(), m.taskTimeout())
	t := &Task{ID: id, Kind: kind, Target: target, Status: TaskPending, Logs: []string{}}
	m.mu.Lock()
	m.tasks[id] = t
	m.cancels[id] = cancel
	m.order = append(m.order, id)
	m.pruneTasksLocked()
	snap := *t
	m.mu.Unlock()

	go func() {
		defer cancel()
		m.opMu.Lock()
		defer m.opMu.Unlock()

		m.mu.Lock()
		if t.Status == TaskCanceled || ctx.Err() != nil {
			if t.Status != TaskCanceled {
				t.Status = TaskCanceled
				t.FinishedAt = time.Now().UTC().Format(time.RFC3339)
				t.Error = "canceled"
			}
			delete(m.cancels, id)
			m.mu.Unlock()
			return
		}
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
				if part == "" {
					continue
				}
				if len(t.Logs) >= defaultMaxTaskLogs {
					if len(t.Logs) == defaultMaxTaskLogs {
						t.Logs = append(t.Logs, "... (log truncated)")
					}
					break
				}
				t.Logs = append(t.Logs, part)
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
			err = fn(ctx, logger)
		}()

		m.mu.Lock()
		t.FinishedAt = time.Now().UTC().Format(time.RFC3339)
		delete(m.cancels, id)
		if errors.Is(ctx.Err(), context.Canceled) {
			t.Status = TaskCanceled
			if err != nil {
				t.Error = err.Error()
			} else {
				t.Error = "canceled"
			}
		} else if err != nil {
			t.Status = TaskFailed
			t.Error = err.Error()
		} else {
			t.Status = TaskSucceeded
		}
		m.pruneTasksLocked()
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
	log("$ mise " + strings.Join(args, " "))
	pr, pw := io.Pipe()
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = m.miseEnv()
	cmd.Stdout = pw
	cmd.Stderr = pw

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		sc := bufio.NewScanner(pr)
		sc.Buffer(make([]byte, 0, 16*1024), 256*1024)
		for sc.Scan() {
			log(sc.Text())
		}
		_ = pr.Close()
	}()

	err := cmd.Run()
	_ = pw.Close()
	wg.Wait()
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

// Uninstall removes spec from global config (`mise unuse -g`) and removes any
// remaining installation before reshimming.
func (m *Manager) Uninstall(ctx context.Context, log func(string), spec string) error {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return errors.New("spec is required")
	}
	baseSpec := spec
	if i := strings.IndexByte(spec, '@'); i > 0 {
		baseSpec = spec[:i]
	}
	// Best-effort remove from config.toml first so reshim does not leave dead requests.
	_ = m.execMise(ctx, log, "unuse", "-g", baseSpec)
	// Ensure explicitly versioned or untracked installations are also removed.
	if err := m.execMise(ctx, log, "uninstall", spec); err != nil {
		// If unuse already pruned it, uninstall may report not installed.
		if tools, lerr := m.ListInstalled(); lerr == nil {
			stillExists := false
			for _, t := range tools {
				if t.Spec == baseSpec || t.Spec == spec || (t.Spec+"@"+t.Version) == spec {
					stillExists = true
					break
				}
			}
			if stillExists {
				return err
			}
		} else {
			return err
		}
	}
	return m.execMise(ctx, log, "reshim")
}

func isOutsideDir(target, root string) bool {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return false
	}
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(absRoot, absTarget)
	if err != nil {
		return true
	}
	return rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// Doctor inspects mise tools, external symlinks and managed wrappers for
// common failure modes such as recursive inactive shims and version lies.
func (m *Manager) Doctor(isManagedWrapperFn func(string) bool) DoctorReport {
	report := DoctorReport{Issues: []DoctorIssue{}}
	installed, err := m.ListInstalled()
	if err != nil {
		report.MiseError = err.Error()
		report.Issues = append(report.Issues, DoctorIssue{
			Severity: "error",
			Code:     "mise_ls_failed",
			Target:   "mise",
			Message:  "无法读取 mise 工具列表: " + err.Error(),
			FixHint:  "检查 mise 二进制与 MISE_DATA_DIR/MISE_CONFIG_DIR 权限",
		})
	}
	activeBins, binErr := m.ActiveBinNames()
	if binErr == nil && activeBins != nil {
		report.ActiveBins = len(activeBins)
	}
	for _, t := range installed {
		if t.Active {
			report.ActiveTools++
		} else {
			report.InactiveTools++
			report.Issues = append(report.Issues, DoctorIssue{
				Severity: "warn",
				Code:     "inactive_installed",
				Target:   t.Spec + "@" + t.Version,
				Message:  fmt.Sprintf("工具 %s@%s 已存在于 installs/ 但未在 config.toml 中激活", t.Spec, t.Version),
				FixHint:  "在控制台点击「激活」执行 mise use -g，或「卸载」清理",
			})
		}
	}

	// Detect installs/<tool>/<ver> symlinks resolving outside MiseDataDir (e.g. /usr/share/dotnet).
	installsRoot := filepath.Join(m.cfg.MiseDataDir(), "installs")
	if toolDirs, err := os.ReadDir(installsRoot); err == nil {
		for _, td := range toolDirs {
			if !td.IsDir() {
				continue
			}
			toolDir := filepath.Join(installsRoot, td.Name())
			verEntries, err := os.ReadDir(toolDir)
			if err != nil {
				continue
			}
			for _, ve := range verEntries {
				p := filepath.Join(toolDir, ve.Name())
				info, err := os.Lstat(p)
				if err != nil || info.Mode()&os.ModeSymlink == 0 {
					continue
				}
				dest, err := os.Readlink(p)
				if err != nil {
					continue
				}
				if !filepath.IsAbs(dest) {
					dest = filepath.Join(filepath.Dir(p), dest)
				}
				if isOutsideDir(dest, m.cfg.MiseDataDir()) {
					report.Issues = append(report.Issues, DoctorIssue{
						Severity: "error",
						Code:     "external_symlink",
						Target:   td.Name() + "@" + ve.Name(),
						Message:  fmt.Sprintf("安装目录 %s 软链到容器本地路径 %s，跨容器易产生版本漂移或系统劫持", td.Name()+"/"+ve.Name(), dest),
						FixHint:  fmt.Sprintf("移除外部软链 %s 后执行 Reconcile", p),
					})
				}
			}
		}
	}

	// Detect managed wrappers in <sf_root>/bin that are not backed by any active bin path.
	if activeBins != nil && isManagedWrapperFn != nil {
		if binEntries, err := os.ReadDir(m.cfg.BinDir()); err == nil {
			for _, e := range binEntries {
				name := e.Name()
				if e.IsDir() || name == "mise" || activeBins[name] {
					continue
				}
				full := filepath.Join(m.cfg.BinDir(), name)
				if !isManagedWrapperFn(full) {
					continue
				}
				report.Issues = append(report.Issues, DoctorIssue{
					Severity: "error",
					Code:     "stale_recursive_wrapper",
					Target:   full,
					Message:  fmt.Sprintf("托管脚本 %s 未归属于任何已激活工具，直接调用可能触发 mise shim fallback recursion", name),
					FixHint:  "点击「一键校准（Reconcile）」自动清理未激活 wrapper",
				})
			}
		}
	}

	for _, iss := range report.Issues {
		report.Summary.Total++
		switch iss.Severity {
		case "error":
			report.Summary.Error++
		case "warn":
			report.Summary.Warn++
		default:
			report.Summary.Info++
		}
	}
	report.Healthy = report.Summary.Error == 0
	return report
}
