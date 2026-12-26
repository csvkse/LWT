package hub

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"linuxwebtool.local/agents-hub/internal/store"
)

const (
	aitoolDefaultEndpoint = "http://127.0.0.1:5000/"
	aitoolReleaseBaseURL  = "https://github.com/csvkse/AITool/releases/download"
	aitoolProbeTimeout    = 2 * time.Second
	aitoolHandshakeWait   = 25 * time.Second
	aitoolMaxDownloadSize = int64(512 * 1024 * 1024)
	aitoolManagedGrace    = 10 * time.Second
)

var aitoolVerifyDir = verifyAitoolPackageDirectory

var (
	aitoolReleaseBase      = aitoolReleaseBaseURL
	aitoolHTTPClient       = &http.Client{Timeout: 10 * time.Minute}
	aitoolDefaultWorkspace = "/data/lwt/works"
	// aitoolSmokeStateDir is where the isolated trial data root is created.
	aitoolSmokeStateDir = ""
	// aitoolDrainTimeout bounds how long an upgrade waits for in-flight runs
	// before deferring activation.
	aitoolDrainTimeout = 30 * time.Second
)

type aitoolRuntime struct {
	mu sync.Mutex
	// flowMu serializes package activation against managed runs: runs hold a
	// read lock for their lifetime and upgrade/uninstall take the write lock so
	// no run can start while the host is being switched.
	flowMu sync.RWMutex
	runSem chan struct{}
	root   string
	// stateDir is the hub private state directory used to locate the
	// administrator-staged read-only GitHub release credential file.
	stateDir string
	dataRoot string
	homeDir  string
	endpoint string
	hostPIDs map[int]bool
	// workspaceRoot is the allow-listed root for managed runs.
	workspaceRoot string
	// smokeFunc and versionFunc are test seams; nil uses the real package.
	smokeFunc   func(ctx context.Context, versionDir string, manifest *aitoolManifest, version string) error
	versionFunc func(bin string, env []string) (string, error)
}

type aitoolHostInfo struct {
	PID        int    `json:"pid"`
	VersionDir string `json:"versionDir"`
	InstanceID string `json:"instanceId"`
	StartedAt  string `json:"startedAt"`
}

func newAitoolRuntime(volumeRoot, workspaceRoot string) *aitoolRuntime {
	if strings.TrimSpace(workspaceRoot) == "" {
		workspaceRoot = aitoolDefaultWorkspace
	}
	return &aitoolRuntime{
		root:          filepath.Join(volumeRoot, "runtime", "agents", "aitoolcli"),
		dataRoot:      filepath.Join(volumeRoot, "home"),
		homeDir:       filepath.Join(volumeRoot, "home"),
		endpoint:      aitoolDefaultEndpoint,
		hostPIDs:      map[int]bool{},
		workspaceRoot: workspaceRoot,
		runSem:        make(chan struct{}, 4),
	}
}

func (a *aitoolRuntime) versionsDir() string { return filepath.Join(a.root, "versions") }
func (a *aitoolRuntime) currentLink() string { return filepath.Join(a.root, "current") }
func (a *aitoolRuntime) stagingRoot() string { return filepath.Join(a.root, ".staging") }
func (a *aitoolRuntime) lockFile() string    { return filepath.Join(a.root, ".install.lock") }
func (a *aitoolRuntime) hostInfoFile() string {
	return filepath.Join(a.dataRoot, ".aitool", "state", "agents-hub-host.json")
}
func (a *aitoolRuntime) contextConfigPath() string {
	return filepath.Join(a.homeDir, ".aitool", "context.json")
}

func (a *aitoolRuntime) resolveCurrent() (string, *aitoolManifest, error) {
	link := a.currentLink()
	dest, err := os.Readlink(link)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil, nil
		}
		return "", nil, err
	}
	versionDir := filepath.Clean(filepath.Join(a.root, dest))
	if !strings.HasPrefix(versionDir, filepath.Clean(a.versionsDir())+string(os.PathSeparator)) {
		return "", nil, errors.New("current link escapes versions directory")
	}
	info, err := os.Stat(versionDir)
	if err != nil || !info.IsDir() {
		return "", nil, errors.New("current version directory is missing")
	}
	manifest, err := aitoolVerifyDir(versionDir, "", "")
	if err != nil {
		return versionDir, nil, err
	}
	return versionDir, manifest, nil
}

func (a *aitoolRuntime) installedVersions() []string {
	entries, err := os.ReadDir(a.versionsDir())
	if err != nil {
		return nil
	}
	var out []string
	for _, entry := range entries {
		if entry.IsDir() && !strings.HasPrefix(entry.Name(), ".") {
			out = append(out, entry.Name())
		}
	}
	sort.Strings(out)
	return out
}

func parseAitoolCliVersion(output string) string {
	line := strings.TrimSpace(output)
	if idx := strings.IndexByte(line, '\n'); idx >= 0 {
		line = strings.TrimSpace(line[:idx])
	}
	if strings.HasPrefix(line, "AITool.CliHost ") {
		return strings.TrimSpace(strings.TrimPrefix(line, "AITool.CliHost "))
	}
	return ""
}

func runAitoolVersion(bin string, env []string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), aitoolProbeTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "--version")
	if env != nil {
		cmd.Env = env
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", err
	}
	parsed := parseAitoolCliVersion(string(out))
	if parsed == "" {
		return "", fmt.Errorf("unexpected cli version output: %s", strings.TrimSpace(string(out)))
	}
	return parsed, nil
}

// installedStatus reports the current version directory, CLI path and probed
// version without blocking on failures (empty values mean not installed).
func (a *aitoolRuntime) installedStatus() (versionDir, cliPath, version string, manifest *aitoolManifest, err error) {
	dir, m, resolveErr := a.resolveCurrent()
	if resolveErr != nil {
		return dir, "", "", nil, resolveErr
	}
	if m == nil {
		return "", "", "", nil, nil
	}
	cli := filepath.Join(dir, filepath.FromSlash(m.Entries.CLI))
	runner := a.versionFunc
	if runner == nil {
		runner = runAitoolVersion
	}
	probed, probeErr := runner(cli, nil)
	if probeErr != nil {
		return dir, cli, m.Version, m, fmt.Errorf("aitoolcli --version failed: %w", probeErr)
	}
	if probed != m.Version {
		return dir, cli, probed, m, fmt.Errorf("aitoolcli version %s does not match manifest %s", probed, m.Version)
	}
	return dir, cli, probed, m, nil
}

func detectHostRID() (string, error) {
	if runtime.GOOS != "linux" || runtime.GOARCH != "amd64" {
		return "", fmt.Errorf("unsupported platform %s/%s", runtime.GOOS, runtime.GOARCH)
	}
	if info, err := os.Stat("/lib/ld-musl-x86_64.so.1"); err == nil && !info.IsDir() {
		return "linux-musl-x64", nil
	}
	if info, err := os.Stat("/lib64/ld-linux-x86-64.so.2"); err == nil && !info.IsDir() {
		return "linux-x64", nil
	}
	if info, err := os.Stat("/lib/ld-linux-x86-64.so.2"); err == nil && !info.IsDir() {
		return "linux-x64", nil
	}
	return "", errors.New("unsupported_libc: neither glibc nor musl loader found")
}

func canonicalAitoolDataRoot(dir string) string {
	abs, err := filepath.Abs(dir)
	if err != nil {
		abs = dir
	}
	abs = filepath.Clean(abs)
	if len(abs) > 1 {
		abs = strings.TrimRight(abs, string(os.PathSeparator))
	}
	return filepath.ToSlash(abs)
}

func computeAitoolIdentity(dataRoot string) (dataRootID, instanceID string) {
	sum := sha256.Sum256([]byte(canonicalAitoolDataRoot(dataRoot)))
	id := hex.EncodeToString(sum[:])[:16]
	return id, "aitool-" + id
}

type aitoolHandshake struct {
	ServiceID            string `json:"serviceId"`
	ServiceVersion       string `json:"serviceVersion"`
	APIVersion           string `json:"apiVersion"`
	EventProtocolVersion string `json:"eventProtocolVersion"`
	AuthRequired         bool   `json:"authRequired"`
	InstanceID           string `json:"instanceId"`
	DataRootID           string `json:"dataRootId"`
}

type aitoolEndpointState struct {
	Endpoint       string   `json:"endpoint"`
	Version        string   `json:"version"`
	InstanceID     string   `json:"instanceId"`
	DataRootID     string   `json:"dataRootId"`
	External       bool     `json:"external"`
	Running        bool     `json:"running"`
	Managed        bool     `json:"managed"`
	Shared         bool     `json:"shared,omitempty"`
	PID            int      `json:"pid,omitempty"`
	ServiceDir     string   `json:"serviceDir,omitempty"`
	VersionDir     string   `json:"versionDir,omitempty"`
	DataRoot       string   `json:"dataRoot,omitempty"`
	Healthy        bool     `json:"healthy"`
	Installed      bool     `json:"installed"`
	Error          string   `json:"error,omitempty"`
	ReadinessError string   `json:"readinessError,omitempty"`
	Versions       []string `json:"versions,omitempty"`
}

var (
	errAitoolPortOccupied = errors.New("aitool_port_occupied_by_unknown")
	errAitoolNotInstalled = errors.New("aitoolcli_not_installed")
	errAitoolUpgradeBusy  = errors.New("aitool_upgrade_deferred_active_runs")
)

func endpointHostPort(endpoint string) (string, error) {
	trimmed := strings.TrimSpace(endpoint)
	scheme := ""
	switch {
	case strings.HasPrefix(trimmed, "http://"):
		scheme = "http"
		trimmed = strings.TrimPrefix(trimmed, "http://")
	case strings.HasPrefix(trimmed, "https://"):
		scheme = "https"
		trimmed = strings.TrimPrefix(trimmed, "https://")
	default:
		return "", errors.New("invalid_endpoint_scheme")
	}
	if i := strings.IndexAny(trimmed, "/?#"); i >= 0 {
		trimmed = trimmed[:i]
	}
	if trimmed == "" {
		return "", errors.New("invalid_endpoint")
	}
	host, port, err := net.SplitHostPort(trimmed)
	if err != nil {
		host = trimmed
		if scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	return net.JoinHostPort(host, port), nil
}

func loopbackAitoolEndpoint(endpoint string) (bool, error) {
	hp, err := endpointHostPort(endpoint)
	if err != nil {
		return false, err
	}
	host, _, _ := net.SplitHostPort(hp)
	if strings.EqualFold(host, "localhost") {
		return true, nil
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback(), nil
}

var aitoolProbe = probeAitoolEndpoint

func probeAitoolEndpoint(ctx context.Context, endpoint string) (*aitoolHandshake, error) {
	client := &http.Client{Timeout: 2 * time.Second}
	base := strings.TrimRight(endpoint, "/")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/system/handshake", nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("handshake status %d", resp.StatusCode)
	}
	var hs aitoolHandshake
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&hs); err != nil {
		return nil, err
	}
	return &hs, nil
}

func isAitoolDialFailure(err error) bool {
	if err == nil {
		return false
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) {
		return true
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "connection refused") || strings.Contains(msg, "dial tcp") || strings.Contains(msg, "no such host")
}

func filteredAitoolEnv(env []string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		key := kv
		if i := strings.IndexByte(kv, '='); i >= 0 {
			key = kv[:i]
		}
		// Never hand platform control credentials or hub tokens to AITool
		// children; only the explicit AITOOL_* contract and AITOOL_API_TOKEN
		// (required for authenticated remote ServiceHost access) survive.
		if strings.HasPrefix(key, "LWT_") || key == "AGENTS_HUB_TOKEN" ||
			(key != "AITOOL_API_TOKEN" && strings.HasPrefix(key, "AITOOL_")) {
			continue
		}
		out = append(out, kv)
	}
	return out
}

func (a *aitoolRuntime) readHostInfo() *aitoolHostInfo {
	raw, err := os.ReadFile(a.hostInfoFile())
	if err != nil {
		return nil
	}
	var info aitoolHostInfo
	if json.Unmarshal(raw, &info) != nil || info.PID <= 0 {
		return nil
	}
	return &info
}

func (a *aitoolRuntime) writeHostInfo(info *aitoolHostInfo) {
	if info == nil {
		_ = os.Remove(a.hostInfoFile())
		return
	}
	_ = os.MkdirAll(filepath.Dir(a.hostInfoFile()), 0o755)
	raw, err := json.Marshal(info)
	if err != nil {
		return
	}
	tmp := a.hostInfoFile() + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err == nil {
		_ = os.Rename(tmp, a.hostInfoFile())
	}
}

// hostPIDMatches checks that pid is alive and its executable lives inside the
// expected version directory, protecting against PID reuse.
func hostPIDMatches(pid int, versionDir string) bool {
	if pid <= 0 {
		return false
	}
	if err := syscall.Kill(pid, 0); err != nil {
		if !errors.Is(err, syscall.EPERM) {
			return false
		}
	}
	exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid))
	if err != nil {
		return false
	}
	exe = strings.TrimSuffix(exe, " (deleted)")
	expected := filepath.Join(versionDir, "service", "AITool.ServiceHost")
	return filepath.Clean(exe) == filepath.Clean(expected)
}

func stopAitoolPID(pid int) {
	if pid <= 0 {
		return
	}
	_ = syscall.Kill(pid, syscall.SIGTERM)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(pid, 0); err != nil {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = syscall.Kill(pid, syscall.SIGKILL)
}

func resolveAitoolEndpoint(cfg store.Settings) string {
	if v := strings.TrimSpace(cfg.AitoolEndpoint); v != "" {
		return v
	}
	if v := strings.TrimSpace(os.Getenv("AITOOL_CLI_ENDPOINT")); v != "" {
		return v
	}
	if v := strings.TrimSpace(os.Getenv("AITOOL_ENDPOINT")); v != "" {
		return v
	}
	return aitoolDefaultEndpoint
}

// runtimeStatus reports installation and service state without starting host.
func (a *aitoolRuntime) runtimeStatus(ctx context.Context, cfg store.Settings) map[string]any {
	volume := filepath.Dir(filepath.Dir(a.root))
	rootID, instance := computeAitoolIdentity(a.dataRoot)
	out := map[string]any{
		"root":       a.root,
		"dataRoot":   canonicalAitoolDataRoot(a.dataRoot),
		"configPath": a.contextConfigPath(),
		"volume":     volume,
		"versions":   a.installedVersions(),
		"installed":  false,
		"dataRootId": rootID,
		"instanceId": instance,
		"endpoint":   resolveAitoolEndpoint(cfg),
	}
	dir, cli, ver, manifest, err := a.installedStatus()
	if err == nil && manifest != nil {
		out["installed"] = true
		out["version"] = ver
		out["versionDir"] = dir
		out["cliPath"] = cli
		out["rid"] = manifest.RID
		out["current"] = filepath.Base(dir)
		out["manifest"] = manifest
	} else if err != nil {
		out["error"] = err.Error()
	}
	out["service"] = a.probeServiceState(ctx, cfg)
	return out
}

func (a *aitoolRuntime) probeServiceState(ctx context.Context, cfg store.Settings) *aitoolEndpointState {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.probeServiceStateLocked(ctx, cfg)
}

func (a *aitoolRuntime) probeServiceStateLocked(ctx context.Context, cfg store.Settings) *aitoolEndpointState {
	endpoint := resolveAitoolEndpoint(cfg)
	expectedRootID, expectedInstance := computeAitoolIdentity(a.dataRoot)
	state := &aitoolEndpointState{
		Endpoint:   endpoint,
		InstanceID: expectedInstance,
		DataRootID: expectedRootID,
		DataRoot:   canonicalAitoolDataRoot(a.dataRoot),
		Versions:   a.installedVersions(),
	}
	dir, _, version, manifest, _ := a.installedStatus()
	if manifest != nil {
		state.Installed = true
		state.Version = version
		state.VersionDir = dir
		state.ServiceDir = filepath.Join(dir, filepath.FromSlash(filepath.Dir(manifest.Entries.ServiceHost)))
	}
	local, lerr := loopbackAitoolEndpoint(endpoint)
	if lerr != nil {
		state.External = true
		state.Error = lerr.Error()
		return state
	}
	state.External = !local
	hs, err := aitoolProbe(ctx, endpoint)
	if err != nil {
		if local && state.Installed && manifest != nil && isAitoolDialFailure(err) {
			return state
		}
		state.Error = "service_unavailable"
		state.ReadinessError = err.Error()
		return state
	}
	state.Running = true
	state.Healthy = true
	state.Version = hs.ServiceVersion
	state.InstanceID = hs.InstanceID
	state.DataRootID = hs.DataRootID
	if !local {
		return state
	}
	if hs.InstanceID != expectedInstance || hs.DataRootID != expectedRootID {
		state.Healthy = false
		state.Error = errAitoolPortOccupied.Error()
		state.ReadinessError = "instance identity mismatch"
		return state
	}
	if manifest != nil && hs.ServiceVersion != manifest.Version {
		state.Healthy = false
		state.Error = "service_version_mismatch"
		state.ReadinessError = "running " + hs.ServiceVersion + " installed " + manifest.Version
		return state
	}
	if info := a.readHostInfo(); info != nil && info.InstanceID == expectedInstance && hostPIDMatches(info.PID, info.VersionDir) {
		state.Managed = true
		state.PID = info.PID
		state.Shared = state.VersionDir != "" && info.VersionDir != state.VersionDir
	} else if pid := a.findTrackedPID(); pid > 0 {
		state.Managed = true
		state.PID = pid
	}
	return state
}

func (a *aitoolRuntime) findTrackedPID() int {
	for pid := range a.hostPIDs {
		return pid
	}
	return 0
}

// ensureRunning returns a healthy ServiceHost for the configured endpoint,
// starting the installed runtime when needed. Concurrent callers across
// processes share the same instance; unknown port occupants are rejected.
func (a *aitoolRuntime) ensureRunning(ctx context.Context, cfg store.Settings) (*aitoolEndpointState, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.ensureRunningLocked(ctx, cfg)
}

func (a *aitoolRuntime) ensureRunningLocked(ctx context.Context, cfg store.Settings) (*aitoolEndpointState, error) {
	endpoint := resolveAitoolEndpoint(cfg)
	expectedRootID, expectedInstance := computeAitoolIdentity(a.dataRoot)
	state := &aitoolEndpointState{
		Endpoint:   endpoint,
		InstanceID: expectedInstance,
		DataRootID: expectedRootID,
		DataRoot:   canonicalAitoolDataRoot(a.dataRoot),
		Versions:   a.installedVersions(),
	}
	local, err := loopbackAitoolEndpoint(endpoint)
	if err != nil {
		state.External = true
		state.Error = err.Error()
		return state, err
	}
	state.External = !local
	if !local {
		hs, probeErr := aitoolProbe(ctx, endpoint)
		if probeErr != nil {
			state.Error = "external_service_unavailable"
			state.ReadinessError = probeErr.Error()
			return state, fmt.Errorf("external AITool ServiceHost is unavailable at %s: %w", endpoint, probeErr)
		}
		state.Healthy = true
		state.Running = true
		state.Version = hs.ServiceVersion
		state.InstanceID = hs.InstanceID
		state.DataRootID = hs.DataRootID
		state.Installed = true
		return state, nil
	}

	versionDir, manifest, resolveErr := a.resolveCurrent()
	if resolveErr != nil {
		state.Error = resolveErr.Error()
		return state, resolveErr
	}
	if manifest == nil {
		state.Error = errAitoolNotInstalled.Error()
		return state, errAitoolNotInstalled
	}
	state.Installed = true
	state.Version = manifest.Version
	state.VersionDir = versionDir
	serviceDir := filepath.Join(versionDir, filepath.FromSlash(filepath.Dir(manifest.Entries.ServiceHost)))
	state.ServiceDir = serviceDir

	if hs, probeErr := aitoolProbe(ctx, endpoint); probeErr == nil {
		if hs.InstanceID != expectedInstance || hs.DataRootID != expectedRootID || hs.ServiceVersion != manifest.Version || hs.AuthRequired {
			state.Error = errAitoolPortOccupied.Error()
			state.ReadinessError = fmt.Sprintf("running handshake mismatch: version=%s instance=%s", hs.ServiceVersion, hs.InstanceID)
			return state, errAitoolPortOccupied
		}
		state.Running = true
		state.Healthy = true
		if info := a.readHostInfo(); info != nil && info.InstanceID == expectedInstance && hostPIDMatches(info.PID, info.VersionDir) {
			state.Managed = info.VersionDir == versionDir
			state.Shared = info.VersionDir != versionDir
			state.PID = info.PID
		}
		return state, nil
	} else if !isAitoolDialFailure(probeErr) {
		state.Error = errAitoolPortOccupied.Error()
		state.ReadinessError = probeErr.Error()
		return state, errAitoolPortOccupied
	}

	hostPort, err := endpointHostPort(endpoint)
	if err != nil {
		state.Error = err.Error()
		return state, err
	}
	if err := os.MkdirAll(a.dataRoot, 0o755); err != nil {
		state.Error = err.Error()
		return state, err
	}
	hostBin := filepath.Join(versionDir, filepath.FromSlash(manifest.Entries.ServiceHost))
	logPath := filepath.Join(a.dataRoot, ".aitool", "logs", "agents-hub-servicehost.log")
	_ = os.MkdirAll(filepath.Dir(logPath), 0o755)
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		state.Error = err.Error()
		return state, err
	}
	cmd := exec.Command(hostBin, "--urls", "http://"+hostPort)
	cmd.Dir = serviceDir
	cmdEnv := append(filteredAitoolEnv(os.Environ()),
		"AITOOL_DATA_ROOT="+a.dataRoot,
		"AITOOL_FILE_ROOT="+a.dataRoot,
	)
	if st, err := store.Open(a.stateDir); err == nil {
		if cfg, err := st.LoadSettings(""); err == nil {
			if tier := strings.TrimSpace(cfg.AitoolCompactTier); tier != "" {
				cmdEnv = append(cmdEnv, "AITOOL_COMPACT_TIER="+tier)
			}
			if cfg.AitoolCompactAtPercent >= 20 && cfg.AitoolCompactAtPercent <= 95 {
				cmdEnv = append(cmdEnv, fmt.Sprintf("AITOOL_COMPACT_AT_PERCENT=%d", cfg.AitoolCompactAtPercent))
			}
			if cfg.AitoolCompactThresholdTokens > 0 {
				cmdEnv = append(cmdEnv, fmt.Sprintf("AITOOL_COMPACT_THRESHOLD_TOKENS=%d", cfg.AitoolCompactThresholdTokens))
			}
		}
	}
	cmd.Env = cmdEnv
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		_ = logFile.Close()
		state.Error = "service_host_start_failed"
		state.ReadinessError = err.Error()
		return state, err
	}
	_ = logFile.Close()
	pid := cmd.Process.Pid
	a.hostPIDs[pid] = true
	exited := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		a.mu.Lock()
		delete(a.hostPIDs, pid)
		a.mu.Unlock()
		close(exited)
	}()
	a.writeHostInfo(&aitoolHostInfo{PID: pid, VersionDir: versionDir, InstanceID: expectedInstance, StartedAt: time.Now().UTC().Format(time.RFC3339)})

	deadline := time.Now().Add(aitoolHandshakeWait)
	for time.Now().Before(deadline) {
		if err := ctx.Err(); err != nil {
			stopAitoolPID(pid)
			return state, err
		}
		if hs, probeErr := aitoolProbe(ctx, endpoint); probeErr == nil {
			if hs.InstanceID != expectedInstance || hs.DataRootID != expectedRootID || hs.ServiceVersion != manifest.Version || hs.AuthRequired {
				stopAitoolPID(pid)
				a.writeHostInfo(nil)
				state.Error = errAitoolPortOccupied.Error()
				state.ReadinessError = "started ServiceHost identity/version mismatch"
				return state, errAitoolPortOccupied
			}
			state.Running = true
			state.Healthy = true
			state.Managed = true
			state.PID = pid
			return state, nil
		} else if !isAitoolDialFailure(probeErr) {
			stopAitoolPID(pid)
			a.writeHostInfo(nil)
			state.Error = errAitoolPortOccupied.Error()
			state.ReadinessError = probeErr.Error()
			return state, errAitoolPortOccupied
		}
		select {
		case <-exited:
			// Another process may have won the startup race; adopt its shared
			// instance if the handshake matches this data root and version.
			if hs, probeErr := aitoolProbe(ctx, endpoint); probeErr == nil &&
				hs.InstanceID == expectedInstance && hs.DataRootID == expectedRootID &&
				hs.ServiceVersion == manifest.Version && !hs.AuthRequired {
				a.writeHostInfo(nil)
				delete(a.hostPIDs, pid)
				state.Running = true
				state.Healthy = true
				state.Managed = false
				state.Shared = true
				return state, nil
			}
			state.Error = "service_host_exited"
			state.ReadinessError = tailFile(logPath, 2000)
			a.writeHostInfo(nil)
			return state, errors.New("AITool ServiceHost exited during startup: " + state.ReadinessError)
		case <-time.After(250 * time.Millisecond):
		}
	}
	stopAitoolPID(pid)
	delete(a.hostPIDs, pid)
	a.writeHostInfo(nil)
	state.Error = "service_host_start_timeout"
	state.ReadinessError = tailFile(logPath, 2000)
	return state, errors.New("AITool ServiceHost did not become ready in time")
}

func tailFile(path string, max int) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	text := strings.TrimSpace(string(raw))
	if len(text) > max {
		text = text[len(text)-max:]
	}
	return text
}

// stopOwnedHost stops the shared ServiceHost only when it belongs to this
// data root and a managed version directory. External hosts are untouched.
func (a *aitoolRuntime) stopOwnedHost(cfg store.Settings) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.stopOwnedHostLocked(cfg)
}

func (a *aitoolRuntime) stopOwnedHostLocked(cfg store.Settings) {
	shared := a.readHostInfo()
	_, expectedInstance := computeAitoolIdentity(a.dataRoot)
	for pid := range a.hostPIDs {
		stopAitoolPID(pid)
	}
	if shared != nil && shared.InstanceID == expectedInstance && hostPIDMatches(shared.PID, shared.VersionDir) {
		stopAitoolPID(shared.PID)
	}
	a.hostPIDs = map[int]bool{}
	a.writeHostInfo(nil)
}

func (a *aitoolRuntime) hasTrackedHost() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.hostPIDs) > 0 {
		return true
	}
	info := a.readHostInfo()
	_, expectedInstance := computeAitoolIdentity(a.dataRoot)
	return info != nil && info.InstanceID == expectedInstance && hostPIDMatches(info.PID, info.VersionDir)
}

func activeAitoolRunCount(ctx context.Context, endpoint string) int {
	client := &http.Client{Timeout: 2 * time.Second}
	base := strings.TrimRight(endpoint, "/")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/conversations/sidebar?limit=200", nil)
	if err != nil {
		return 0
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 0
	}
	var page struct {
		Items []struct {
			ActiveRunID *string `json:"activeRunId"`
			QueuedCount int     `json:"queuedCount"`
		} `json:"items"`
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&page) != nil {
		return 0
	}
	active := 0
	for _, item := range page.Items {
		if item.ActiveRunID != nil && strings.TrimSpace(*item.ActiveRunID) != "" {
			active++
		}
		if item.QueuedCount > 0 {
			active += item.QueuedCount
		}
	}
	return active
}

// drainActiveRuns waits until no conversation has an active or queued run.
func (a *aitoolRuntime) drainActiveRuns(ctx context.Context, cfg store.Settings, timeout time.Duration) bool {
	endpoint := resolveAitoolEndpoint(cfg)
	if local, err := loopbackAitoolEndpoint(endpoint); err != nil || !local {
		return true
	}
	if !a.hasTrackedHost() {
		return true
	}
	deadline := time.Now().Add(timeout)
	for {
		if activeAitoolRunCount(ctx, endpoint) == 0 {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(500 * time.Millisecond):
		}
	}
}

// backupAitoolData copies the SQLite state files after the owned host stopped.
func (a *aitoolRuntime) backupAitoolData(volumeRoot string) (string, error) {
	srcDir := filepath.Join(a.dataRoot, ".aitool", "state")
	entries, err := os.ReadDir(srcDir)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	backupRoot := filepath.Join(volumeRoot, "backups")
	if err := os.MkdirAll(backupRoot, 0o700); err != nil {
		return "", err
	}
	dest := filepath.Join(backupRoot, "aitool-"+time.Now().UTC().Format("20060102-150405"))
	if err := os.MkdirAll(dest, 0o700); err != nil {
		return "", err
	}
	copied := false
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasPrefix(name, "aitool.db") {
			continue
		}
		if err := copyAitoolFile(filepath.Join(srcDir, name), filepath.Join(dest, name)); err != nil {
			return dest, err
		}
		copied = true
	}
	if !copied {
		_ = os.RemoveAll(dest)
		return "", nil
	}
	return dest, nil
}

func copyAitoolFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

func restoreAitoolBackup(backupDir, dataRoot string) error {
	if strings.TrimSpace(backupDir) == "" {
		return errors.New("backup directory is required")
	}
	entries, err := os.ReadDir(backupDir)
	if err != nil {
		return err
	}
	destDir := filepath.Join(dataRoot, ".aitool", "state")
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasPrefix(entry.Name(), "aitool.db") {
			continue
		}
		if err := copyAitoolFile(filepath.Join(backupDir, entry.Name()), filepath.Join(destDir, entry.Name())); err != nil {
			return err
		}
	}
	return nil
}

// ---------- install / upgrade / uninstall ----------

type aitoolInstallRequest struct {
	Version       string `json:"version"`
	Confirm       bool   `json:"confirm"`
	ArchivePath   string `json:"archivePath,omitempty"`
	SumsPath      string `json:"sumsPath,omitempty"`
	SigPath       string `json:"sigPath,omitempty"`
	RestoreBackup string `json:"restoreBackup,omitempty"`
	PurgeData     bool   `json:"purgeData,omitempty"`
}

func normalizeAitoolVersion(raw string) (string, error) {
	v := strings.TrimPrefix(strings.TrimSpace(raw), "v")
	if !aitoolVersionRe.MatchString(v) {
		return "", fmt.Errorf("invalid version %q", raw)
	}
	return v, nil
}

// lockFlowWrite waits up to timeout for in-flight managed runs to finish
// before a package switch. New runs are paused while the writer is waiting.
func (a *aitoolRuntime) lockFlowWrite(ctx context.Context, timeout time.Duration) (func(), error) {
	acquired := make(chan struct{})
	go func() {
		a.flowMu.Lock()
		close(acquired)
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-acquired:
		return a.flowMu.Unlock, nil
	case <-timer.C:
		go func() { <-acquired; a.flowMu.Unlock() }()
		return nil, errAitoolUpgradeBusy
	case <-ctx.Done():
		go func() { <-acquired; a.flowMu.Unlock() }()
		return nil, ctx.Err()
	}
}

func (a *aitoolRuntime) acquireInstallLock() (*os.File, error) {
	if err := os.MkdirAll(a.root, 0o755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(a.lockFile(), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, errors.New("aitool install/upgrade is already running in another process")
	}
	return f, nil
}

func releaseAitoolLock(f *os.File) {
	if f == nil {
		return
	}
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	_ = f.Close()
}

func checkAitoolDiskSpace(dir string, need int64) error {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return nil
	}
	avail := int64(st.Bavail) * int64(st.Bsize)
	if avail < need {
		return fmt.Errorf("insufficient_disk_space: need %d bytes, available %d", need, avail)
	}
	return nil
}

func (a *aitoolRuntime) fetchAitoolAsset(ctx context.Context, localPath, url, dest string) error {
	if strings.TrimSpace(localPath) != "" {
		raw, err := os.ReadFile(localPath)
		if err != nil {
			return err
		}
		return os.WriteFile(dest, raw, 0o600)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	resp, err := aitoolHTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download %s: HTTP %d", url, resp.StatusCode)
	}
	out, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, io.LimitReader(resp.Body, aitoolMaxDownloadSize+1)); err != nil {
		_ = out.Close()
		return err
	}
	if info, statErr := out.Stat(); statErr == nil && info.Size() > aitoolMaxDownloadSize {
		_ = out.Close()
		return errors.New("archive_size_exceeded")
	}
	return out.Close()
}

// probeAitoolPackageSmoke runs an isolated trial of the staged package:
// minimal environment, temporary data root, random loopback port, checks
// handshake identity, index, first static asset, plugin discovery and SQLite.
func (a *aitoolRuntime) probeAitoolPackageSmoke(ctx context.Context, versionDir string, manifest *aitoolManifest, version string) error {
	cliPath := filepath.Join(versionDir, filepath.FromSlash(manifest.Entries.CLI))
	runner := a.versionFunc
	if runner == nil {
		runner = runAitoolVersion
	}
	probed, err := runner(cliPath, []string{"PATH=/usr/bin:/bin"})
	if err != nil {
		return fmt.Errorf("cli version check failed: %w", err)
	}
	if probed != manifest.Version {
		return fmt.Errorf("cli version %s != manifest %s", probed, manifest.Version)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	stateDir := aitoolSmokeStateDir
	if stateDir == "" {
		stateDir = a.stagingRoot()
	}
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		return err
	}
	work, err := os.MkdirTemp(stateDir, "smoke-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	dataRoot := filepath.Join(work, "data")
	if err := os.MkdirAll(dataRoot, 0o755); err != nil {
		return err
	}
	serviceDir := filepath.Join(versionDir, filepath.FromSlash(filepath.Dir(manifest.Entries.ServiceHost)))
	hostBin := filepath.Join(versionDir, filepath.FromSlash(manifest.Entries.ServiceHost))
	logPath := filepath.Join(work, "service.log")
	logFile, err := os.Create(logPath)
	if err != nil {
		return err
	}
	cmd := exec.Command(hostBin, "--urls", fmt.Sprintf("http://127.0.0.1:%d", port))
	cmd.Dir = serviceDir
	cmd.Env = []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + filepath.Join(work, "home"),
		"AITOOL_DATA_ROOT=" + dataRoot,
		"AITOOL_FILE_ROOT=" + dataRoot,
		"AITOOL_SKILL_SCAN_DISABLED=true",
		"AITOOL_DEFAULT_MCP_DISABLED=true",
	}
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		_ = logFile.Close()
		return fmt.Errorf("trial start failed: %w", err)
	}
	_ = logFile.Close()
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	defer func() {
		if cmd.Process != nil {
			stopAitoolPID(cmd.Process.Pid)
		}
	}()
	base := fmt.Sprintf("http://127.0.0.1:%d", port)
	client := &http.Client{Timeout: 2 * time.Second}
	ready := false
	deadline := time.Now().Add(aitoolHandshakeWait)
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		select {
		case <-exited:
			return errors.New("trial ServiceHost exited: " + tailFile(logPath, 1000))
		default:
		}
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/system/health", nil)
		if resp, reqErr := client.Do(req); reqErr == nil {
			body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
			resp.Body.Close()
			if resp.StatusCode == 200 && strings.Contains(string(body), `"ok"`) {
				ready = true
				break
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	if !ready {
		return errors.New("trial ServiceHost readiness timeout: " + tailFile(logPath, 1000))
	}
	rootID, instance := computeAitoolIdentity(dataRoot)
	hs, err := aitoolProbe(ctx, base)
	if err != nil {
		return err
	}
	if hs.ServiceID != "local-service" || hs.APIVersion != "v1" || hs.ServiceVersion != version ||
		hs.DataRootID != rootID || hs.InstanceID != instance {
		return fmt.Errorf("trial handshake mismatch: %+v", hs)
	}
	homeResp, err := client.Get(base + "/")
	if err != nil || homeResp.StatusCode != 200 {
		return errors.New("trial index not served")
	}
	htmlBytes, _ := io.ReadAll(io.LimitReader(homeResp.Body, 256<<10))
	homeResp.Body.Close()
	html := string(htmlBytes)
	if !strings.Contains(html, "<title>AITool</title>") {
		return errors.New("trial index title mismatch")
	}
	assetPath := ""
	assetRe := regexp.MustCompile(`(?:src|href)="\./([^"?]+\.(?:js|css))`)
	if m := assetRe.FindStringSubmatch(html); len(m) == 2 {
		assetPath = m[1]
	}
	if assetPath == "" {
		return errors.New("trial index references no static asset")
	}
	assetResp, err := client.Get(base + "/" + assetPath)
	if err != nil || assetResp.StatusCode != 200 {
		return errors.New("trial static asset not served")
	}
	assetResp.Body.Close()
	pluginsResp, err := client.Get(base + "/api/system/plugins")
	if err != nil || pluginsResp.StatusCode != 200 {
		return errors.New("trial plugin discovery failed")
	}
	var plugins []struct {
		ID string `json:"id"`
	}
	_ = json.NewDecoder(io.LimitReader(pluginsResp.Body, 1<<20)).Decode(&plugins)
	pluginsResp.Body.Close()
	ids := map[string]bool{}
	for _, p := range plugins {
		ids[p.ID] = true
	}
	if !ids["core-tools"] {
		return errors.New("trial missing core-tools plugin")
	}
	for _, comp := range manifest.Components.Plugins {
		if !ids[comp.ID] {
			return fmt.Errorf("trial missing bundled plugin %s", comp.ID)
		}
	}
	dbPath := filepath.Join(dataRoot, ".aitool", "state", "aitool.db")
	foundDB := false
	for i := 0; i < 50; i++ {
		if info, statErr := os.Stat(dbPath); statErr == nil && !info.IsDir() {
			foundDB = true
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !foundDB {
		return errors.New("trial SQLite database was not created under isolated data root")
	}
	return nil
}

// installPackage downloads (or imports) and verifies a runtime package, runs
// isolated checks, then atomically activates it with drain/backup/rollback.
func (a *aitoolRuntime) installPackage(ctx context.Context, cfg store.Settings, req aitoolInstallRequest, report func(int, string)) (map[string]any, error) {
	lock, err := a.acquireInstallLock()
	if err != nil {
		return nil, err
	}
	defer releaseAitoolLock(lock)
	unlockFlow, lockErr := a.lockFlowWrite(ctx, aitoolDrainTimeout)
	if lockErr != nil {
		return nil, lockErr
	}
	defer unlockFlow()

	rid, err := detectHostRID()
	if err != nil {
		return nil, err
	}
	version, err := normalizeAitoolVersion(req.Version)
	if err != nil {
		return nil, err
	}
	if err := checkAitoolDiskSpace(a.root, 512<<20); err != nil {
		return nil, err
	}
	if report != nil {
		report(10, "preparing staging directory for aitoolcli "+version+" ("+rid+")")
	}
	if err := os.MkdirAll(a.stagingRoot(), 0o755); err != nil {
		return nil, err
	}
	if entries, readErr := os.ReadDir(a.stagingRoot()); readErr == nil {
		for _, entry := range entries {
			if entry.IsDir() && strings.HasPrefix(entry.Name(), "install-") {
				_ = os.RemoveAll(filepath.Join(a.stagingRoot(), entry.Name()))
			}
		}
	}
	staging, err := os.MkdirTemp(a.stagingRoot(), "install-"+version+"-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(staging)

	archivePath := filepath.Join(staging, "aitoolcli-"+rid+".tar.gz")
	sumsPath := filepath.Join(staging, "SHA256SUMS")
	sigPath := filepath.Join(staging, "SHA256SUMS.sig")
	if report != nil {
		report(20, "fetching release assets")
	}
	base := strings.TrimRight(aitoolReleaseBase, "/") + "/v" + version
	archiveName := "aitoolcli-" + rid + ".tar.gz"
	sumsLocal := req.SumsPath
	if sumsLocal == "" && req.ArchivePath != "" {
		candidate := filepath.Join(filepath.Dir(req.ArchivePath), "SHA256SUMS")
		if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() {
			sumsLocal = candidate
		}
	}
	sigLocal := req.SigPath
	if sigLocal == "" && req.ArchivePath != "" {
		candidate := filepath.Join(filepath.Dir(req.ArchivePath), "SHA256SUMS.sig")
		if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() {
			sigLocal = candidate
		}
	}
	var official *aitoolOfficialRelease
	var githubToken string
	needsRemote := req.ArchivePath == "" || sumsLocal == "" || sigLocal == ""
	if isOfficialAitoolReleaseSource() && needsRemote {
		var tokErr error
		githubToken, tokErr = loadAitoolGitHubToken(a.stateDir)
		if tokErr != nil {
			return nil, tokErr
		}
		official, err = loadAitoolOfficialRelease(ctx, version, githubToken)
		if err != nil {
			return nil, err
		}
	}
	fetch := func(localPath, url, assetName, dest string) error {
		if strings.TrimSpace(localPath) != "" {
			return a.fetchAitoolAsset(ctx, localPath, url, dest)
		}
		if official != nil {
			assetID, ok := official.idFor(assetName)
			if !ok {
				return fmt.Errorf("github_release_asset_missing: %s", assetName)
			}
			if err := downloadAitoolGitHubAsset(ctx, assetID, githubToken, assetName, dest); err != nil {
				return errors.New(redactAitoolSecrets(err.Error(), githubToken))
			}
			return nil
		}
		return a.fetchAitoolAsset(ctx, localPath, url, dest)
	}
	if err := fetch(req.ArchivePath, base+"/"+archiveName, archiveName, archivePath); err != nil {
		return nil, fmt.Errorf("archive download failed: %w", err)
	}
	if err := fetch(sumsLocal, base+"/SHA256SUMS", "SHA256SUMS", sumsPath); err != nil {
		return nil, fmt.Errorf("SHA256SUMS fetch failed: %w", err)
	}
	if err := fetch(sigLocal, base+"/SHA256SUMS.sig", "SHA256SUMS.sig", sigPath); err != nil {
		return nil, fmt.Errorf("SHA256SUMS.sig fetch failed: %w", err)
	}
	archiveBytes, err := os.ReadFile(archivePath)
	if err != nil {
		return nil, err
	}
	sumsBytes, err := os.ReadFile(sumsPath)
	if err != nil {
		return nil, err
	}
	sigBytes, err := os.ReadFile(sigPath)
	if err != nil {
		return nil, err
	}
	if report != nil {
		report(40, "verifying signature, digest, manifest and ELF entries")
	}
	pkgDir := filepath.Join(staging, "package")
	manifest, err := verifyAitoolArchive(archivePath, archiveBytes, sumsBytes, sigBytes, version, rid, pkgDir)
	if err != nil {
		return nil, err
	}
	if report != nil {
		report(60, "running isolated CLI version and ServiceHost trial")
	}
	smoke := a.smokeFunc
	if smoke == nil {
		smoke = a.probeAitoolPackageSmoke
	}
	if err := smoke(ctx, pkgDir, manifest, version); err != nil {
		return nil, err
	}

	if report != nil {
		report(75, "draining active runs before activation")
	}
	if !a.drainActiveRuns(ctx, cfg, aitoolDrainTimeout) {
		return nil, errAitoolUpgradeBusy
	}
	oldVersionDir, _, _ := a.resolveCurrent()
	if report != nil {
		report(82, "stopping owned ServiceHost and backing up data")
	}
	a.stopOwnedHost(cfg)
	volumeRoot := filepath.Dir(filepath.Dir(a.root))
	backupDir, err := a.backupAitoolData(volumeRoot)
	if err != nil {
		return nil, fmt.Errorf("data backup failed: %w", err)
	}

	if err := os.MkdirAll(a.versionsDir(), 0o755); err != nil {
		return nil, err
	}
	finalDir := filepath.Join(a.versionsDir(), version)
	movedAside := ""
	if oldVersionDir != "" && filepath.Clean(oldVersionDir) == filepath.Clean(finalDir) {
		// Reinstalling the same version must never delete the only usable copy:
		// move it aside under staging and restore it on failure.
		movedAside = filepath.Join(a.stagingRoot(), "previous-"+version+"-"+fmt.Sprint(time.Now().UnixNano()))
		if err := os.Rename(finalDir, movedAside); err != nil {
			return nil, err
		}
	} else if err := os.RemoveAll(finalDir); err != nil {
		return nil, err
	}
	restoreMovedAside := func() {
		if movedAside != "" {
			_ = os.RemoveAll(finalDir)
			_ = os.Rename(movedAside, finalDir)
		}
	}
	if err := os.Rename(pkgDir, finalDir); err != nil {
		restoreMovedAside()
		return nil, err
	}
	if _, err := verifyAitoolPackageDirectory(finalDir, version, rid); err != nil {
		_ = os.RemoveAll(finalDir)
		restoreMovedAside()
		return nil, err
	}
	if report != nil {
		report(90, "atomically switching current and starting ServiceHost")
	}
	if err := atomicReplaceAitoolCurrent(a.root, version); err != nil {
		_ = os.RemoveAll(finalDir)
		restoreMovedAside()
		return nil, err
	}
	if local, _ := loopbackAitoolEndpoint(resolveAitoolEndpoint(cfg)); local {
		state, ensureErr := a.ensureRunning(ctx, cfg)
		if ensureErr != nil || !state.Healthy || state.Version != version {
			if ensureErr == nil {
				ensureErr = errors.New("new ServiceHost did not report expected version")
			}
			a.stopOwnedHost(cfg)
			restoreMovedAside()
			rollbackErr := restoreAitoolPrevious(a.root, oldVersionDir)
			if rollbackErr == nil && oldVersionDir != "" {
				if local, _ := loopbackAitoolEndpoint(resolveAitoolEndpoint(cfg)); local {
					if _, restartErr := a.ensureRunning(ctx, cfg); restartErr != nil {
						rollbackErr = fmt.Errorf("old ServiceHost restart failed after rollback (%v); backup at %s", restartErr, backupDir)
					}
				}
			}
			if rollbackErr != nil {
				return nil, fmt.Errorf("activation failed: %v; rollback failed: %v", ensureErr, rollbackErr)
			}
			return nil, fmt.Errorf("activation failed and rolled back to previous version: %v", ensureErr)
		}
	}
	rootID, instance := computeAitoolIdentity(a.dataRoot)
	result := map[string]any{
		"version":    version,
		"rid":        rid,
		"versionDir": finalDir,
		"previous":   oldVersionDir,
		"backup":     backupDir,
		"endpoint":   resolveAitoolEndpoint(cfg),
		"instanceId": instance,
		"dataRootId": rootID,
		"manifest":   manifest,
	}
	if movedAside != "" {
		_ = os.RemoveAll(movedAside)
	}
	if report != nil {
		report(98, "aitoolcli "+version+" installed and verified")
	}
	return result, nil
}

func atomicReplaceAitoolCurrent(root, version string) error {
	current := filepath.Join(root, "current")
	tmp := filepath.Join(root, fmt.Sprintf(".current.%d.tmp", time.Now().UnixNano()))
	_ = os.Remove(tmp)
	if err := os.Symlink(filepath.Join("versions", version), tmp); err != nil {
		return err
	}
	if err := os.Rename(tmp, current); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func restoreAitoolPrevious(root, oldVersionDir string) error {
	if strings.TrimSpace(oldVersionDir) == "" {
		return nil
	}
	return atomicReplaceAitoolCurrent(root, filepath.Base(oldVersionDir))
}

// uninstallAitool removes the runtime tree (versions, current, staging) while
// preserving user data under home/ unless purgeData is explicitly requested.
func (a *aitoolRuntime) uninstallAitool(ctx context.Context, cfg store.Settings, req aitoolInstallRequest, report func(int, string)) (map[string]any, error) {
	lock, err := a.acquireInstallLock()
	if err != nil {
		return nil, err
	}
	defer releaseAitoolLock(lock)
	unlockFlow, lockErr := a.lockFlowWrite(ctx, aitoolDrainTimeout)
	if lockErr != nil {
		return nil, lockErr
	}
	defer unlockFlow()
	if report != nil {
		report(20, "draining active runs before uninstall")
	}
	if !a.drainActiveRuns(ctx, cfg, aitoolDrainTimeout) {
		return nil, errAitoolUpgradeBusy
	}
	volumeRoot := filepath.Dir(filepath.Dir(a.root))
	backupDir := ""
	if report != nil {
		report(50, "stopping owned ServiceHost")
	}
	if a.hasTrackedHost() {
		backupDir, _ = a.backupAitoolData(volumeRoot)
	}
	a.stopOwnedHost(cfg)
	if report != nil {
		report(75, "removing runtime tree")
	}
	for _, target := range []string{a.currentLink(), a.versionsDir(), a.stagingRoot(), a.lockFile()} {
		if err := os.RemoveAll(target); err != nil {
			return nil, err
		}
	}
	if err := os.RemoveAll(a.root); err != nil {
		return nil, err
	}
	removedData := false
	if req.PurgeData {
		if err := os.RemoveAll(a.dataRoot); err != nil {
			return nil, err
		}
		removedData = true
	}
	result := map[string]any{
		"removed":     true,
		"purgeData":   req.PurgeData,
		"backup":      backupDir,
		"removedData": removedData,
		"runtimeRoot": a.root,
		"dataRoot":    a.dataRoot,
	}
	if report != nil {
		report(98, "aitoolcli runtime uninstalled")
	}
	return result, nil
}

// restoreAitoolDataFromBackup is the authorized path for restoring a pre-upgrade
// database snapshot after an incompatible migration.
func (a *aitoolRuntime) restoreAitoolDataFromBackup(cfg store.Settings, backupDir string) error {
	if strings.TrimSpace(backupDir) == "" {
		return errors.New("restoreBackup requires a backup directory")
	}
	absBackup, err := filepath.Abs(backupDir)
	if err != nil {
		return err
	}
	volumeRoot := filepath.Dir(filepath.Dir(a.root))
	backupsRoot := filepath.Clean(filepath.Join(volumeRoot, "backups"))
	if !strings.HasPrefix(filepath.Clean(absBackup), backupsRoot+string(os.PathSeparator)) {
		return errors.New("backup directory is outside the managed backups directory")
	}
	a.stopOwnedHost(cfg)
	return restoreAitoolBackup(absBackup, a.dataRoot)
}

// ---------- managed CLI invocation ----------

type aitoolRunRequest struct {
	Prompt         string `json:"prompt"`
	Workspace      string `json:"workspace"`
	Model          string `json:"model,omitempty"`
	Session        string `json:"session,omitempty"`
	Output         string `json:"output,omitempty"`
	TimeoutSeconds int    `json:"timeoutSeconds,omitempty"`
	ApprovalPolicy string `json:"approvalPolicy,omitempty"`
}

func validateAitoolWorkspace(workspace, root string) (string, error) {
	if strings.TrimSpace(workspace) == "" {
		return "", errors.New("workspace is required")
	}
	if !filepath.IsAbs(workspace) {
		return "", errors.New("workspace must be an absolute path")
	}
	cleaned := filepath.Clean(workspace)
	rootClean := filepath.Clean(root)
	if cleaned == rootClean || !strings.HasPrefix(cleaned, rootClean+string(os.PathSeparator)) {
		return "", fmt.Errorf("workspace must be inside %s", rootClean)
	}
	resolved := cleaned
	if real, err := filepath.EvalSymlinks(cleaned); err == nil {
		resolved = real
	}
	rootResolved := rootClean
	if real, err := filepath.EvalSymlinks(rootClean); err == nil {
		rootResolved = real
	}
	if resolved != rootResolved && !strings.HasPrefix(resolved, rootResolved+string(os.PathSeparator)) {
		return "", errors.New("workspace escapes the allowed root")
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.IsDir() {
		return "", errors.New("workspace directory does not exist")
	}
	return resolved, nil
}

// validateManagedWorkspaceConfig rejects workspace configs that try to inject
// secrets or redirect the endpoint; explicit managed config always wins.
func validateManagedWorkspaceConfig(workspace string) error {
	for _, name := range []string{"project.defaults.json", "defaults.json"} {
		cfgPath := filepath.Join(workspace, ".aitool", name)
		raw, err := os.ReadFile(cfgPath)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return err
		}
		trimmed := strings.TrimSpace(string(raw))
		if trimmed == "" {
			continue
		}
		var doc map[string]any
		if err := json.Unmarshal([]byte(trimmed), &doc); err != nil {
			return fmt.Errorf("workspace config %s is not valid JSON", cfgPath)
		}
		if suspiciousAitoolSecretKey(doc) {
			return fmt.Errorf("workspace config %s must not contain secrets", cfgPath)
		}
		for _, key := range []string{"endpoint", "profiles"} {
			if _, exists := doc[key]; exists {
				return fmt.Errorf("workspace config %s must not override %s in managed mode", cfgPath, key)
			}
		}
	}
	return nil
}

func suspiciousAitoolSecretKey(value any) bool {
	switch typed := value.(type) {
	case map[string]any:
		for key, child := range typed {
			norm := strings.ToLower(strings.ReplaceAll(strings.ReplaceAll(strings.ReplaceAll(key, "_", ""), "-", ""), "$", ""))
			if norm != "tokenenvvar" {
				for _, bad := range []string{"token", "apikey", "password", "passwd", "secret", "credential", "privatekey"} {
					if strings.HasSuffix(norm, bad) {
						return true
					}
				}
			}
			if suspiciousAitoolSecretKey(child) {
				return true
			}
		}
	case []any:
		for _, item := range typed {
			if suspiciousAitoolSecretKey(item) {
				return true
			}
		}
	}
	return false
}

func (a *aitoolRuntime) buildManagedArgs(req aitoolRunRequest, workspace, configPath string) ([]string, error) {
	if strings.TrimSpace(req.Prompt) == "" {
		return nil, errors.New("prompt is required")
	}
	if len(req.Prompt) > 200000 {
		return nil, errors.New("prompt is too large")
	}
	output := strings.TrimSpace(req.Output)
	if output == "" {
		output = "jsonl"
	}
	if output != "jsonl" && output != "json" && output != "text" {
		return nil, fmt.Errorf("unsupported output format %q", output)
	}
	if req.Model != "" {
		if strings.ContainsAny(req.Model, " \t\n\r") || strings.Count(req.Model, "/") != 1 || strings.HasPrefix(req.Model, "/") || strings.HasSuffix(req.Model, "/") {
			return nil, errors.New("model must be providerId/modelId")
		}
	}
	if req.Session != "" && strings.ContainsAny(req.Session, " \t\n\r") {
		return nil, errors.New("invalid session id")
	}
	args := []string{"--config", configPath, "run", "--workspace", workspace, "--mode", "readonly", "--no-mcp", "--no-skills", "--output", output}
	if req.Model != "" {
		args = append(args, "--model", req.Model)
	}
	if req.Session != "" {
		args = append(args, "--session", req.Session)
	}
	if req.TimeoutSeconds > 0 {
		seconds := req.TimeoutSeconds
		if seconds > 3600 {
			seconds = 3600
		}
		args = append(args, "--timeout", strconv.Itoa(seconds))
	}
	if req.ApprovalPolicy != "" {
		switch req.ApprovalPolicy {
		case "Default", "ApprovalRequired", "Assisted", "Plan", "ReadOnly":
			args = append(args, "--approval-policy", req.ApprovalPolicy)
		default:
			// FullAccess would auto-approve privileged tools; managed runs
			// refuse it rather than lowering the approval boundary.
			return nil, errors.New("unsupported approvalPolicy")
		}
	}
	args = append(args, "--prompt", req.Prompt)
	return args, nil
}

type aitoolRunResult struct {
	Output        string `json:"output"`
	ExitCode      int    `json:"exitCode"`
	RunID         string `json:"runId,omitempty"`
	SessionID     string `json:"sessionId,omitempty"`
	Status        string `json:"status,omitempty"`
	Cancelled     bool   `json:"cancelled,omitempty"`
	TimedOut      bool   `json:"timedOut,omitempty"`
	Model         string `json:"model,omitempty"`
	DeclaredModel string `json:"declaredModel,omitempty"`
	OK            *bool  `json:"ok,omitempty"`
	Result        string `json:"result,omitempty"`
	ErrorCode     string `json:"errorCode,omitempty"`
	DurationMs    int64  `json:"durationMs,omitempty"`
	ToolCalls     int    `json:"toolCalls,omitempty"`
}

// runManaged executes one aitoolcli run with pinned config, loopback host
// readiness, SIGTERM cancellation (so the CLI cancels the server-side run),
// and no shell interpolation. The binary's realpath is resolved once for the
// whole invocation so an in-place upgrade cannot mix versions.
func (a *aitoolRuntime) runManaged(ctx context.Context, cfg store.Settings, req aitoolRunRequest, report func(int, string)) (*aitoolRunResult, error) {
	if os.Getenv("AITOOL_CLI_CHILD") == "1" {
		return nil, errors.New("recursive aitoolcli invocation refused (AITOOL_CLI_CHILD=1)")
	}
	if a.runSem != nil {
		select {
		case a.runSem <- struct{}{}:
			defer func() { <-a.runSem }()
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	a.flowMu.RLock()
	defer a.flowMu.RUnlock()
	workspaceRoot := strings.TrimSpace(cfg.AitoolWorkspaceRoot)
	if workspaceRoot == "" {
		workspaceRoot = a.workspaceRoot
	}
	workspace, err := validateAitoolWorkspace(req.Workspace, workspaceRoot)
	if err != nil {
		return nil, err
	}
	if err := validateManagedWorkspaceConfig(workspace); err != nil {
		return nil, err
	}
	versionDir, cliPath, _, manifest, statusErr := a.installedStatus()
	if manifest == nil {
		return nil, errAitoolNotInstalled
	}
	if statusErr != nil {
		return nil, statusErr
	}
	state, err := a.ensureRunning(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if !state.Healthy {
		return nil, errors.New("AITool ServiceHost is not healthy")
	}
	if state.VersionDir != "" {
		versionDir = state.VersionDir
		cliPath = filepath.Join(versionDir, filepath.FromSlash(manifest.Entries.CLI))
	}
	configPath := a.contextConfigPath()
	if _, statErr := os.Stat(configPath); statErr != nil {
		return nil, errors.New("AITool config context.json is missing; activate an aitoolcli provider first")
	}
	args, err := a.buildManagedArgs(req, workspace, configPath)
	if err != nil {
		return nil, err
	}
	env := filteredAitoolEnv(os.Environ())
	env = append(env,
		"AITOOL_CLI_NO_AUTO_START=1",
		"AITOOL_CLI_CHILD=1",
		"AITOOL_DATA_ROOT="+a.dataRoot,
		"HOME="+a.homeDir,
		"AITOOL_SERVICE_HOST_PATH="+filepath.Join(versionDir, "service", "AITool.ServiceHost"),
	)
	if report != nil {
		report(20, "starting managed aitoolcli run")
	}
	cmd := exec.Command(cliPath, args...)
	cmd.Dir = workspace
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var buf limitedBuffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	timedOut := false
	var timeoutCh <-chan time.Time
	if req.TimeoutSeconds > 0 {
		timeoutCh = time.After(time.Duration(req.TimeoutSeconds+15) * time.Second)
	}
	cancelled := false
	var waitErr error
	select {
	case waitErr = <-done:
	case <-ctx.Done():
		cancelled = true
		_ = syscall.Kill(cmd.Process.Pid, syscall.SIGTERM)
		select {
		case waitErr = <-done:
		case <-time.After(aitoolManagedGrace):
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			waitErr = <-done
		}
	case <-timeoutCh:
		timedOut = true
		_ = syscall.Kill(cmd.Process.Pid, syscall.SIGTERM)
		select {
		case waitErr = <-done:
		case <-time.After(aitoolManagedGrace):
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			waitErr = <-done
		}
	}
	exitCode := 0
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return nil, waitErr
		}
	}
	rawOutput := buf.String()
	result := &aitoolRunResult{Output: sanitizeAitoolOutput(rawOutput), ExitCode: exitCode, Cancelled: cancelled, TimedOut: timedOut || exitCode == 6}
	parseAitoolResultLine(rawOutput, result)
	if exitCode == 7 && result.Status == "" {
		result.Status = "cancelled"
	}
	if exitCode != 0 && !cancelled && !timedOut {
		return result, fmt.Errorf("aitoolcli run failed (exit %d): %s", exitCode, result.Output)
	}
	if report != nil {
		report(96, "managed aitoolcli run finished")
	}
	return result, nil
}

type limitedBuffer struct {
	mu  sync.Mutex
	buf strings.Builder
	max int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.max == 0 {
		b.max = 1 << 20
	}
	if b.buf.Len() >= b.max {
		return len(p), nil
	}
	remaining := b.max - b.buf.Len()
	if len(p) > remaining {
		b.buf.Write(p[:remaining])
	} else {
		b.buf.Write(p)
	}
	return len(p), nil
}

func (b *limitedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func sanitizeAitoolOutput(output string) string {
	if len(output) > 4000 {
		output = output[len(output)-4000:]
	}
	lines := strings.Split(output, "\n")
	for i, line := range lines {
		lower := strings.ToLower(line)
		if strings.Contains(lower, "authorization:") || strings.Contains(lower, "bearer ") {
			lines[i] = "[redacted]"
		}
	}
	return strings.TrimSpace(strings.Join(lines, "\n"))
}

func parseAitoolResultLine(raw string, result *aitoolRunResult) {
	lines := strings.Split(raw, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if line == "" || !strings.HasPrefix(line, "{") {
			continue
		}
		var envelope struct {
			Type string          `json:"type"`
			Data json.RawMessage `json:"data"`
		}
		if json.Unmarshal([]byte(line), &envelope) != nil {
			continue
		}
		if envelope.Type != "result" || len(envelope.Data) == 0 {
			continue
		}
		var summary struct {
			OK            *bool  `json:"ok"`
			RunID         string `json:"runId"`
			SessionID     string `json:"sessionId"`
			Status        string `json:"status"`
			DeclaredModel string `json:"declaredModel"`
			ObservedModel string `json:"observedModel"`
			Result        string `json:"result"`
			Error         string `json:"error"`
			DurationMs    int64  `json:"durationMs"`
			ToolCalls     int    `json:"toolCalls"`
		}
		if json.Unmarshal(envelope.Data, &summary) == nil {
			result.RunID = summary.RunID
			result.SessionID = summary.SessionID
			result.Status = summary.Status
			result.Model = summary.ObservedModel
			result.DeclaredModel = summary.DeclaredModel
			result.OK = summary.OK
			result.Result = redactAitoolSecrets(summary.Result)
			result.ErrorCode = summary.Error
			result.DurationMs = summary.DurationMs
			result.ToolCalls = summary.ToolCalls
		}
		return
	}
}
