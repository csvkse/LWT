package sshd

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"linuxwebtool.local/container-ssh/internal/model"
)

var (
	allowedKeyTypes = map[string]bool{
		"ssh-ed25519":                               true,
		"ssh-rsa":                                   true,
		"ecdsa-sha2-nistp256":                       true,
		"ecdsa-sha2-nistp384":                       true,
		"ecdsa-sha2-nistp521":                       true,
		"sk-ssh-ed25519@openssh.com":                true,
		"sk-ecdsa-sha2-nistp256@openssh.com":        true,
	}
	userRe       = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.-]{0,31}$`)
	hostRe       = regexp.MustCompile(`^[A-Za-z0-9._:\[\]-]{1,128}$`)
	safePathRe   = regexp.MustCompile(`^[A-Za-z0-9._/:~+-]+$`)
	agentNames   = []string{"claude", "codex", "agy", "opencode", "cmdc"}
	maxJobLogLen = 80
)

// ValidateConfig checks configuration values before persisting or rendering sshd_config.
func ValidateConfig(cfg model.Config) (model.Config, error) {
	cfg.ListenAddress = strings.TrimSpace(cfg.ListenAddress)
	if cfg.ListenAddress == "" {
		cfg.ListenAddress = "0.0.0.0"
	}
	if net.ParseIP(cfg.ListenAddress) == nil {
		return cfg, fmt.Errorf("listenAddress must be a valid IP address, got %q", cfg.ListenAddress)
	}
	if cfg.Port < 1 || cfg.Port > 65535 {
		return cfg, fmt.Errorf("port must be between 1 and 65535")
	}
	cfg.LoginUser = strings.TrimSpace(cfg.LoginUser)
	if cfg.LoginUser == "" {
		cfg.LoginUser = "root"
	}
	if !userRe.MatchString(cfg.LoginUser) {
		return cfg, fmt.Errorf("invalid loginUser %q", cfg.LoginUser)
	}
	cfg.AllowRootLogin = strings.TrimSpace(strings.ToLower(cfg.AllowRootLogin))
	if cfg.AllowRootLogin == "" {
		cfg.AllowRootLogin = "prohibit-password"
	}
	if cfg.AllowRootLogin != "prohibit-password" && cfg.AllowRootLogin != "no" {
		return cfg, fmt.Errorf("allowRootLogin must be 'prohibit-password' or 'no'")
	}
	cfg.ExtraPath = strings.TrimSpace(cfg.ExtraPath)
	if cfg.ExtraPath != "" && !safePathRe.MatchString(cfg.ExtraPath) {
		return cfg, fmt.Errorf("extraPath contains disallowed characters")
	}
	cfg.PublicHost = strings.TrimSpace(cfg.PublicHost)
	if cfg.PublicHost == "" {
		cfg.PublicHost = "127.0.0.1"
	}
	if !hostRe.MatchString(cfg.PublicHost) {
		return cfg, fmt.Errorf("invalid publicHost %q", cfg.PublicHost)
	}
	cfg.DefaultRemoteCwd = strings.TrimSpace(cfg.DefaultRemoteCwd)
	if cfg.DefaultRemoteCwd == "" {
		cfg.DefaultRemoteCwd = "/data/lwt/works"
	}
	if !strings.HasPrefix(cfg.DefaultRemoteCwd, "/") || strings.ContainsAny(cfg.DefaultRemoteCwd, "\r\n\x00") {
		return cfg, fmt.Errorf("defaultRemoteCwd must be an absolute path")
	}
	cfg.DefaultRemoteAgent = strings.TrimSpace(strings.ToLower(cfg.DefaultRemoteAgent))
	switch cfg.DefaultRemoteAgent {
	case "claude", "codex", "agy", "custom":
	case "":
		cfg.DefaultRemoteAgent = "claude"
	default:
		return cfg, fmt.Errorf("defaultRemoteAgent must be one of claude, codex, agy, custom")
	}
	if cfg.AcpTunnelPort < 0 || cfg.AcpTunnelPort > 65535 {
		return cfg, fmt.Errorf("acpTunnelPort must be between 0 and 65535")
	}
	if cfg.AcpTunnelPort == 0 {
		cfg.AcpTunnelPort = 18104
	}
	return cfg, nil
}

// ParseAuthorizedKey validates a single-line OpenSSH public key and computes its SHA256 fingerprint.
func ParseAuthorizedKey(raw, label string) (model.AuthorizedKey, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return model.AuthorizedKey{}, errors.New("public key cannot be empty")
	}
	if strings.ContainsAny(trimmed, "\r\n\x00") {
		return model.AuthorizedKey{}, errors.New("public key must be a single line")
	}
	fields := strings.Fields(trimmed)
	if len(fields) < 2 {
		return model.AuthorizedKey{}, errors.New("invalid OpenSSH public key format")
	}
	keyType := fields[0]
	if !allowedKeyTypes[keyType] {
		return model.AuthorizedKey{}, fmt.Errorf("unsupported SSH key type: %s", keyType)
	}
	blob, err := base64.StdEncoding.DecodeString(fields[1])
	if err != nil || len(blob) < 16 {
		return model.AuthorizedKey{}, errors.New("invalid base64 key payload")
	}
	sum := sha256.Sum256(blob)
	fp := "SHA256:" + base64.RawStdEncoding.EncodeToString(sum[:])

	cleanLabel := strings.TrimSpace(label)
	if cleanLabel == "" && len(fields) >= 3 {
		cleanLabel = strings.Join(fields[2:], " ")
	}
	if len(cleanLabel) > 120 {
		cleanLabel = cleanLabel[:120]
	}
	normalized := keyType + " " + fields[1]
	if cleanLabel != "" {
		normalized += " " + sanitizeComment(cleanLabel)
	}
	return model.AuthorizedKey{
		Label:       cleanLabel,
		KeyType:     keyType,
		Fingerprint: fp,
		PublicKey:   normalized,
		AddedAt:     time.Now().UTC(),
	}, nil
}

func sanitizeComment(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= 32 && r != 127 && r != '\n' && r != '\r' {
			b.WriteRune(r)
		}
	}
	return strings.TrimSpace(b.String())
}

// Manager supervises the container-local OpenSSH daemon and its isolated files.
type Manager struct {
	mu          sync.Mutex
	stateDir    string
	hostKeysDir string
	configPath  string
	authKeys    string
	pidPath     string
	lastErr     string
	installJob  model.InstallJob
	stopInstall context.CancelFunc
}

func NewManager(stateDir string) *Manager {
	return &Manager{
		stateDir:    stateDir,
		hostKeysDir: filepath.Join(stateDir, "host_keys"),
		configPath:  filepath.Join(stateDir, "sshd_config"),
		authKeys:    filepath.Join(stateDir, "authorized_keys"),
		pidPath:     filepath.Join(stateDir, "sshd.pid"),
		installJob:  model.InstallJob{State: "idle"},
	}
}

func (m *Manager) ConfigPath() string   { return m.configPath }
func (m *Manager) AuthKeysPath() string { return m.authKeys }
func (m *Manager) HostKeysDir() string  { return m.hostKeysDir }

// SyncAuthorizedKeys writes the isolated authorized_keys file atomically with mode 0600.
func (m *Manager) SyncAuthorizedKeys(keys []model.AuthorizedKey) error {
	if err := os.MkdirAll(m.stateDir, 0o700); err != nil {
		return err
	}
	var b strings.Builder
	b.WriteString("# Managed by LWT container-ssh plugin\n")
	for _, k := range keys {
		b.WriteString(k.PublicKey)
		b.WriteByte('\n')
	}
	tmp := m.authKeys + ".tmp"
	if err := os.WriteFile(tmp, []byte(b.String()), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, m.authKeys)
}

// RenderConfig generates an isolated sshd_config without touching /etc/ssh/sshd_config.
func (m *Manager) RenderConfig(cfg model.Config) string {
	var b strings.Builder
	b.WriteString("# Managed by LWT container-ssh plugin (isolated config)\n")
	fmt.Fprintf(&b, "Port %d\n", cfg.Port)
	fmt.Fprintf(&b, "ListenAddress %s\n", cfg.ListenAddress)
	fmt.Fprintf(&b, "PidFile %s\n", m.pidPath)
	fmt.Fprintf(&b, "HostKey %s\n", filepath.Join(m.hostKeysDir, "ssh_host_ed25519_key"))
	fmt.Fprintf(&b, "HostKey %s\n", filepath.Join(m.hostKeysDir, "ssh_host_rsa_key"))
	fmt.Fprintf(&b, "AuthorizedKeysFile %s\n", m.authKeys)
	fmt.Fprintf(&b, "AllowUsers %s\n", cfg.LoginUser)
	fmt.Fprintf(&b, "PermitRootLogin %s\n", cfg.AllowRootLogin)
	b.WriteString("PubkeyAuthentication yes\n")
	if cfg.AllowPasswordAuth {
		b.WriteString("PasswordAuthentication yes\n")
	} else {
		b.WriteString("PasswordAuthentication no\n")
	}
	b.WriteString("KbdInteractiveAuthentication no\n")
	b.WriteString("ChallengeResponseAuthentication no\n")
	b.WriteString("UsePAM no\n")
	b.WriteString("PrintMotd no\n")
	if cfg.StrictModes {
		b.WriteString("StrictModes yes\n")
	} else {
		b.WriteString("StrictModes no\n")
	}
	if cfg.AllowTcpForwarding {
		b.WriteString("AllowTcpForwarding yes\n")
	} else {
		b.WriteString("AllowTcpForwarding no\n")
	}
	b.WriteString("X11Forwarding no\n")
	b.WriteString("ClientAliveInterval 30\n")
	b.WriteString("ClientAliveCountMax 3\n")
	if cfg.EnableSetEnvPath && cfg.ExtraPath != "" {
		fmt.Fprintf(&b, "SetEnv PATH=%s\n", cfg.ExtraPath)
	}
	if cfg.EnableSftp {
		b.WriteString("Subsystem sftp internal-sftp\n")
	}
	return b.String()
}

func (m *Manager) WriteConfig(cfg model.Config) error {
	if err := os.MkdirAll(m.stateDir, 0o700); err != nil {
		return err
	}
	tmp := m.configPath + ".tmp"
	if err := os.WriteFile(tmp, []byte(m.RenderConfig(cfg)), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, m.configPath)
}

func (m *Manager) findBinary(name string) string {
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	for _, dir := range []string{"/usr/sbin", "/usr/bin", "/sbin", "/bin", "/usr/local/sbin", "/usr/local/bin"} {
		cand := filepath.Join(dir, name)
		if info, err := os.Stat(cand); err == nil && !info.IsDir() {
			return cand
		}
	}
	return ""
}

func DetectPackageManager() (manager string, cmd []string) {
	if _, err := exec.LookPath("apk"); err == nil {
		return "apk", []string{"apk", "add", "--no-cache", "openssh-server", "openssh-keygen", "coreutils"}
	}
	if _, err := exec.LookPath("apt-get"); err == nil {
		return "apt-get", []string{"sh", "-c", "DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server coreutils"}
	}
	if _, err := exec.LookPath("dnf"); err == nil {
		return "dnf", []string{"dnf", "install", "-y", "openssh-server", "coreutils"}
	}
	if _, err := exec.LookPath("microdnf"); err == nil {
		return "microdnf", []string{"microdnf", "install", "-y", "openssh-server", "coreutils"}
	}
	return "unknown", nil
}

// StartInstall triggers an asynchronous on-demand openssh-server installation job.
func (m *Manager) StartInstall() (model.InstallJob, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.installJob.State == "running" {
		return m.cloneJobLocked(), errors.New("install job already running")
	}
	mgr, cmdArgs := DetectPackageManager()
	if len(cmdArgs) == 0 {
		return model.InstallJob{}, errors.New("no supported package manager (apk/apt-get/dnf/microdnf) found")
	}
	now := time.Now().UTC()
	buf := make([]byte, 4)
	_, _ = rand.Read(buf)
	m.installJob = model.InstallJob{
		ID:        "inst-" + hex.EncodeToString(buf),
		State:     "running",
		Manager:   mgr,
		Command:   strings.Join(cmdArgs, " "),
		StartedAt: &now,
		LogTail:   []string{"starting package installation..."},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	m.stopInstall = cancel
	jobCopy := m.cloneJobLocked()

	go m.runInstallJob(ctx, cmdArgs)
	return jobCopy, nil
}

func (m *Manager) runInstallJob(ctx context.Context, cmdArgs []string) {
	defer func() {
		m.mu.Lock()
		if m.stopInstall != nil {
			m.stopInstall()
			m.stopInstall = nil
		}
		m.mu.Unlock()
	}()

	cmd := exec.CommandContext(ctx, cmdArgs[0], cmdArgs[1:]...)
	var outBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf
	err := cmd.Run()

	lines := splitLastLines(outBuf.String(), maxJobLogLen)
	now := time.Now().UTC()

	m.mu.Lock()
	defer m.mu.Unlock()
	m.installJob.FinishedAt = &now
	m.installJob.LogTail = lines
	if err != nil {
		m.installJob.State = "failed"
		m.installJob.Error = err.Error()
		m.lastErr = "install failed: " + err.Error()
		return
	}
	m.installJob.State = "succeeded"
	m.installJob.Error = ""
}

func splitLastLines(raw string, limit int) []string {
	var all []string
	sc := bufio.NewScanner(strings.NewReader(raw))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line != "" {
			all = append(all, line)
		}
	}
	if len(all) > limit {
		return all[len(all)-limit:]
	}
	return all
}

func (m *Manager) cloneJobLocked() model.InstallJob {
	cp := m.installJob
	if cp.LogTail != nil {
		cp.LogTail = append([]string(nil), cp.LogTail...)
	}
	return cp
}

// EnsureHostKeys generates persistent ed25519 and rsa host keys if missing.
func (m *Manager) EnsureHostKeys() error {
	if err := os.MkdirAll(m.hostKeysDir, 0o700); err != nil {
		return err
	}
	keygen := m.findBinary("ssh-keygen")
	if keygen == "" {
		return errors.New("ssh-keygen not found; install openssh-server first")
	}
	specs := []struct {
		alg  string
		file string
		args []string
	}{
		{"ed25519", "ssh_host_ed25519_key", []string{"-q", "-t", "ed25519", "-N", ""}},
		{"rsa", "ssh_host_rsa_key", []string{"-q", "-t", "rsa", "-b", "3072", "-N", ""}},
	}
	for _, spec := range specs {
		keyPath := filepath.Join(m.hostKeysDir, spec.file)
		if _, err := os.Stat(keyPath); err == nil {
			continue
		}
		args := append(append([]string(nil), spec.args...), "-f", keyPath)
		kctx, kcancel := context.WithTimeout(context.Background(), 30*time.Second)
		out, err := exec.CommandContext(kctx, keygen, args...).CombinedOutput()
		kcancel()
		if err != nil {
			return fmt.Errorf("generate %s host key: %w (%s)", spec.alg, err, strings.TrimSpace(string(out)))
		}
		_ = os.Chmod(keyPath, 0o600)
		_ = os.Chmod(keyPath+".pub", 0o644)
	}
	return nil
}

// ListHostKeys reads public host keys and fingerprints from the persistent directory.
func (m *Manager) ListHostKeys() []model.HostKeyInfo {
	var out []model.HostKeyInfo
	for _, spec := range []struct {
		alg  string
		file string
	}{
		{"ed25519", "ssh_host_ed25519_key.pub"},
		{"rsa", "ssh_host_rsa_key.pub"},
	} {
		pubPath := filepath.Join(m.hostKeysDir, spec.file)
		raw, err := os.ReadFile(pubPath)
		if err != nil {
			continue
		}
		parsed, err := ParseAuthorizedKey(string(raw), "")
		if err != nil {
			continue
		}
		out = append(out, model.HostKeyInfo{
			Algorithm:   spec.alg,
			Path:        pubPath,
			PublicKey:   parsed.PublicKey,
			Fingerprint: parsed.Fingerprint,
		})
	}
	return out
}

// ValidateRenderedConfig runs `sshd -t -f <configPath>` when sshd is installed.
func (m *Manager) ValidateRenderedConfig() error {
	sshdPath := m.findBinary("sshd")
	if sshdPath == "" {
		return errors.New("sshd not installed")
	}
	// Privilege separation dir required by OpenSSH on Alpine/Debian.
	_ = os.MkdirAll("/run/sshd", 0o755)
	vctx, vcancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer vcancel()
	out, err := exec.CommandContext(vctx, sshdPath, "-t", "-f", m.configPath).CombinedOutput()
	if err != nil {
		return fmt.Errorf("sshd -t failed: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (m *Manager) readPID() int {
	raw, err := os.ReadFile(m.pidPath)
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 1 {
		return 0
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return 0
	}
	if err := proc.Signal(syscall.Signal(0)); err != nil {
		return 0
	}
	return pid
}

// Start writes config & authorized_keys, ensures host keys, validates via `sshd -t`, and launches sshd.
func (m *Manager) Start(cfg model.Config, keys []model.AuthorizedKey) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if pid := m.readPID(); pid > 0 {
		return nil
	}
	sshdPath := m.findBinary("sshd")
	if sshdPath == "" {
		m.lastErr = "sshd not installed; click install first"
		return errors.New(m.lastErr)
	}
	if err := m.EnsureHostKeys(); err != nil {
		m.lastErr = err.Error()
		return err
	}
	if err := m.SyncAuthorizedKeys(keys); err != nil {
		m.lastErr = err.Error()
		return err
	}
	if err := m.WriteConfig(cfg); err != nil {
		m.lastErr = err.Error()
		return err
	}
	if err := m.ValidateRenderedConfig(); err != nil {
		m.lastErr = err.Error()
		return err
	}
	_ = os.MkdirAll("/run/sshd", 0o755)
	out, err := exec.Command(sshdPath, "-f", m.configPath).CombinedOutput()
	if err != nil {
		m.lastErr = fmt.Sprintf("start sshd failed: %v (%s)", err, strings.TrimSpace(string(out)))
		return errors.New(m.lastErr)
	}
	m.lastErr = ""
	return nil
}

// Stop sends SIGTERM to the managed sshd PID and cleans up the pid file.
func (m *Manager) Stop() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	pid := m.readPID()
	if pid == 0 {
		_ = os.Remove(m.pidPath)
		return nil
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	_ = proc.Signal(syscall.SIGTERM)
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if m.readPID() == 0 {
			_ = os.Remove(m.pidPath)
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = proc.Signal(syscall.SIGKILL)
	_ = os.Remove(m.pidPath)
	return nil
}

// Reload re-renders config & keys, validates via `sshd -t`, and sends SIGHUP if running (or starts if stopped).
func (m *Manager) Reload(cfg model.Config, keys []model.AuthorizedKey) error {
	m.mu.Lock()
	pid := m.readPID()
	if pid == 0 {
		m.mu.Unlock()
		return m.Start(cfg, keys)
	}
	defer m.mu.Unlock()
	if err := m.SyncAuthorizedKeys(keys); err != nil {
		m.lastErr = err.Error()
		return err
	}
	if err := m.WriteConfig(cfg); err != nil {
		m.lastErr = err.Error()
		return err
	}
	if err := m.ValidateRenderedConfig(); err != nil {
		m.lastErr = err.Error()
		return err
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	if err := proc.Signal(syscall.SIGHUP); err != nil {
		m.lastErr = err.Error()
		return err
	}
	m.lastErr = ""
	return nil
}

// ProbeAgents finds CLI coding agents reachable in PATH or standard container locations.
func (m *Manager) ProbeAgents() []model.AgentProbe {
	var out []model.AgentProbe
	extraDirs := []string{
		"/usr/local/sbin",
		"/usr/local/bin",
		"/root/.local/bin",
		"/root/.local/share/mise/shims",
	}
	for _, name := range agentNames {
		if p, err := exec.LookPath(name); err == nil {
			out = append(out, model.AgentProbe{Name: name, Path: p, Found: true, Source: "PATH"})
			continue
		}
		found := false
		for _, dir := range extraDirs {
			cand := filepath.Join(dir, name)
			if info, err := os.Stat(cand); err == nil && !info.IsDir() {
				out = append(out, model.AgentProbe{Name: name, Path: cand, Found: true, Source: dir})
				found = true
				break
			}
		}
		if !found {
			out = append(out, model.AgentProbe{Name: name, Found: false})
		}
	}
	return out
}

// Status returns a complete runtime snapshot.
func (m *Manager) Status() model.RuntimeStatus {
	m.mu.Lock()
	job := m.cloneJobLocked()
	lastErr := m.lastErr
	m.mu.Unlock()

	sshdPath := m.findBinary("sshd")
	keygenPath := m.findBinary("ssh-keygen")
	timeoutPath := m.findBinary("timeout")
	mgr, _ := DetectPackageManager()
	pid := m.readPID()

	return model.RuntimeStatus{
		SshdInstalled:  sshdPath != "",
		SshdPath:       sshdPath,
		KeygenPath:     keygenPath,
		TimeoutPath:    timeoutPath,
		PackageManager: mgr,
		Running:        pid > 0,
		PID:            pid,
		LastError:      lastErr,
		ConfigPath:     m.configPath,
		AuthKeysPath:   m.authKeys,
		HostKeys:       m.ListHostKeys(),
		DetectedAgents: m.ProbeAgents(),
		InstallJob:     job,
	}
}

// BuildExport constructs copy-ready snippets for agent-orchestration's ssh-cli adapter.
func BuildExport(cfg model.Config, hostKeys []model.HostKeyInfo, agents []model.AgentProbe) model.ExportBundle {
	alias := "lwt-container"
	hostPrefix := cfg.PublicHost
	if cfg.Port != 22 {
		hostPrefix = fmt.Sprintf("[%s]:%d", cfg.PublicHost, cfg.Port)
	}
	var knownHosts []string
	for _, hk := range hostKeys {
		parts := strings.Fields(hk.PublicKey)
		if len(parts) >= 2 {
			knownHosts = append(knownHosts, fmt.Sprintf("%s %s %s", hostPrefix, parts[0], parts[1]))
		}
	}
	sshSnippet := strings.Join([]string{
		fmt.Sprintf("Host %s", alias),
		fmt.Sprintf("  HostName %s", cfg.PublicHost),
		fmt.Sprintf("  Port %d", cfg.Port),
		fmt.Sprintf("  User %s", cfg.LoginUser),
		"  BatchMode yes",
		"  StrictHostKeyChecking yes",
		"  ServerAliveInterval 30",
		"  ServerAliveCountMax 3",
	}, "\n")

	profile := map[string]any{
		"id":                fmt.Sprintf("ssh-%s-container", cfg.DefaultRemoteAgent),
		"adapter":           "ssh-cli",
		"sshHost":           alias,
		"sshPort":           cfg.Port,
		"remoteCwd":         cfg.DefaultRemoteCwd,
		"remoteAgent":       cfg.DefaultRemoteAgent,
		"executionLocality": "remote-repo",
		"supportsWrites":    true,
		"sandbox":           "read-only",
	}
	for _, a := range agents {
		if a.Name == cfg.DefaultRemoteAgent && a.Found && a.Path != "" {
			profile["remoteBinary"] = a.Path
			break
		}
	}
	tunnelCmd := fmt.Sprintf("ssh -N -L %d:127.0.0.1:%d -p %d %s@%s",
		cfg.AcpTunnelPort, cfg.AcpTunnelPort, cfg.Port, cfg.LoginUser, cfg.PublicHost)
	testCmd := fmt.Sprintf("ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -p %d %s@%s \"echo OK\"",
		cfg.Port, cfg.LoginUser, cfg.PublicHost)

	return model.ExportBundle{
		KnownHostsLines:  knownHosts,
		SshConfigSnippet: sshSnippet,
		SshCliProfile:    profile,
		TunnelCommand:    tunnelCmd,
		TestCommand:      testCmd,
	}
}
