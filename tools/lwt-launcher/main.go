// lwt-launcher is the container entrypoint supervisor for LinuxWebTool.
//
// It resolves the active runtime slot under /app/data/runtime/current, falls
// back to the image's built-in command, forwards signals, and implements the
// A/B slot upgrade protocol driven by WebHost exit codes 42 (apply upgrade)
// and 43 (manual rollback), including a health-check watchdog with automatic
// rollback to the previous slot.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	exitCodeApplyUpgrade = 42
	exitCodeRollback     = 43

	defaultRuntimeDir          = "/app/data/runtime"
	defaultImageBuildIDFile    = "/app/IMAGE_BUILD_ID"
	defaultHealthPort          = "5270"
	defaultHealthTimeoutSec    = 45.0
	defaultJitHealthTimeoutSec = 90.0
	maxHealthTimeoutSec        = 300.0
	defaultHealthPollMs        = 500
	defaultHealthProbeTimeout  = 5 * time.Second
	defaultStopGracePeriod     = 3 * time.Second
)

type config struct {
	runtimeDir           string
	imageBuildIDPath     string
	ignoreOverride       bool
	healthURL            string
	healthTimeout        time.Duration
	healthTimeoutFromEnv bool
	pollInterval         time.Duration
	dbPath               string
	defaultDir           string
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func loadConfig() config {
	runtimeDir := envOrDefault("LWT_RUNTIME_DIR", defaultRuntimeDir)
	imagePath := envOrDefault("LWT_IMAGE_BUILD_ID_FILE", defaultImageBuildIDFile)

	healthURL := strings.TrimSpace(os.Getenv("LWT_HEALTH_URL"))
	if healthURL == "" {
		port := envOrDefault("LWT_HEALTH_PORT", defaultHealthPort)
		healthURL = "http://127.0.0.1:" + port + "/health"
	}

	timeoutSec := defaultHealthTimeoutSec
	timeoutFromEnv := false
	if raw := strings.TrimSpace(os.Getenv("LWT_HEALTH_TIMEOUT_SEC")); raw != "" {
		if parsed, err := strconv.ParseFloat(raw, 64); err == nil && parsed > 0 {
			if parsed > maxHealthTimeoutSec {
				parsed = maxHealthTimeoutSec
			}
			timeoutSec = parsed
			timeoutFromEnv = true
		}
	}

	pollMs := defaultHealthPollMs
	if raw := strings.TrimSpace(os.Getenv("LWT_HEALTH_POLL_MS")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed > 0 {
			pollMs = parsed
		}
	}

	dbPath := strings.TrimSpace(os.Getenv("LWT_DB_PATH"))
	if dbPath == "" {
		dbPath = filepath.Join(filepath.Dir(runtimeDir), "linuxweb.db")
	}

	wd, err := os.Getwd()
	if err != nil {
		wd = "."
	}

	ignore := false
	switch strings.TrimSpace(os.Getenv("LWT_IGNORE_RUNTIME_OVERRIDE")) {
	case "1", "true", "TRUE", "yes", "YES":
		ignore = true
	}

	return config{
		runtimeDir:           runtimeDir,
		imageBuildIDPath:     imagePath,
		ignoreOverride:       ignore,
		healthURL:            healthURL,
		healthTimeout:        time.Duration(timeoutSec * float64(time.Second)),
		healthTimeoutFromEnv: timeoutFromEnv,
		pollInterval:         time.Duration(pollMs) * time.Millisecond,
		dbPath:               dbPath,
		defaultDir:           wd,
	}
}

// ---------- manifest / slot model ----------

type manifest struct {
	SchemaVersion int    `json:"schemaVersion"`
	Version       string `json:"version"`
	Arch          string `json:"arch"`
	Libc          string `json:"libc"`
	RuntimeMode   string `json:"runtimeMode"`
	Entry         struct {
		Command string   `json:"command"`
		Args    []string `json:"args"`
	} `json:"entry"`
}

type launchTarget struct {
	command               string
	args                  []string
	dir                   string
	env                   []string
	slotID                string
	runtimeMode           string
	healthTimeoutOverride time.Duration
}

type switchRequest struct {
	TargetSlotID         string  `json:"targetSlotId"`
	SlotID               string  `json:"slotId"`
	TargetSlot           string  `json:"targetSlot"`
	RestoreDatabase      bool    `json:"restoreDatabase"`
	HealthTimeoutSeconds float64 `json:"healthTimeoutSeconds"`
}

func (r switchRequest) target() string {
	for _, v := range []string{r.TargetSlotID, r.SlotID, r.TargetSlot} {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

type runtimeState struct {
	Status         string `json:"status"`
	ActiveSlotID   string `json:"activeSlotId,omitempty"`
	PreviousSlotID string `json:"previousSlotId,omitempty"`
	RollbackReason string `json:"rollbackReason,omitempty"`
	ExitCode       int    `json:"exitCode,omitempty"`
	UpdatedAtUtc   string `json:"updatedAtUtc"`
}

type rollbackRecord struct {
	Reason     string `json:"reason"`
	ActiveSlot string `json:"activeSlotId,omitempty"`
	FailedSlot string `json:"failedSlotId,omitempty"`
	TimeUtc    string `json:"timeUtc"`
}

func readManifest(path string) (manifest, error) {
	var m manifest
	raw, err := os.ReadFile(path)
	if err != nil {
		return m, err
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return m, fmt.Errorf("parse manifest %s: %w", path, err)
	}
	if strings.TrimSpace(m.Entry.Command) == "" {
		return m, fmt.Errorf("manifest %s has empty entry.command", path)
	}
	return m, nil
}

// resolveSlot resolves a slot link (or the Windows fallback pointer file, or a
// real directory) to the slot directory and its slot id.
func resolveSlot(runtimeDir, name string) (slotDir, slotID string, ok bool) {
	linkPath := filepath.Join(runtimeDir, name)
	info, err := os.Lstat(linkPath)
	if err != nil {
		return "", "", false
	}

	var resolved string
	switch {
	case info.Mode()&os.ModeSymlink != 0:
		target, err := os.Readlink(linkPath)
		if err != nil || strings.TrimSpace(target) == "" {
			return "", "", false
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(runtimeDir, filepath.FromSlash(target))
		}
		resolved = filepath.Clean(target)
	case info.IsDir():
		resolved = linkPath
	default:
		// Windows fallback: plain file containing the relative slot path.
		raw, err := os.ReadFile(linkPath)
		if err != nil {
			return "", "", false
		}
		target := strings.TrimSpace(string(raw))
		if target == "" {
			return "", "", false
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(runtimeDir, filepath.FromSlash(target))
		}
		resolved = filepath.Clean(target)
	}

	di, err := os.Stat(resolved)
	if err != nil || !di.IsDir() {
		return "", "", false
	}

	slotID = filepath.Base(resolved)
	if info.IsDir() {
		if raw, err := os.ReadFile(filepath.Join(resolved, "slot-id")); err == nil {
			if v := strings.TrimSpace(string(raw)); v != "" {
				slotID = v
			}
		}
	}
	return resolved, slotID, true
}

// atomicSwitchSlot atomically points runtimeDir/<name> at releases/<slotID>.
// On Unix this is a temporary symlink followed by rename(2). On Windows where
// symlink creation may be denied, it degrades to an atomic pointer file.
func atomicSwitchSlot(runtimeDir, name, slotID string) error {
	if strings.TrimSpace(slotID) == "" {
		return fmt.Errorf("empty slot id for %s", name)
	}
	if err := os.MkdirAll(runtimeDir, 0o755); err != nil {
		return err
	}
	targetRel := "releases/" + slotID
	linkPath := filepath.Join(runtimeDir, name)
	tmp := filepath.Join(runtimeDir, fmt.Sprintf(".%s.tmp-%d-%d", name, os.Getpid(), time.Now().UnixNano()))

	if err := os.Symlink(targetRel, tmp); err == nil {
		if err := os.Rename(tmp, linkPath); err == nil {
			return nil
		}
		_ = os.Remove(tmp)
	}

	// Fallback: pointer file. Remove existing directory link if necessary.
	if info, err := os.Lstat(linkPath); err == nil {
		if info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
			if err := os.RemoveAll(linkPath); err != nil {
				return err
			}
		} else {
			_ = os.Remove(linkPath)
		}
	}
	if err := os.WriteFile(tmp, []byte(targetRel), 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, linkPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp := filepath.Join(dir, fmt.Sprintf(".%s.tmp-%d-%d", filepath.Base(path), os.Getpid(), time.Now().UnixNano()))
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		// Windows cannot always replace an existing file via rename.
		_ = os.Remove(path)
		if err2 := os.Rename(tmp, path); err2 != nil {
			_ = os.Remove(tmp)
			return err2
		}
	}
	return nil
}

func sanitizeFileToken(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "unknown"
	}
	return b.String()
}

// archiveOverride moves existing runtime override links out of the way so the
// image's built-in command takes over again after an image upgrade.
func archiveOverride(runtimeDir, buildID string) (string, error) {
	stamp := time.Now().UTC().Format("20060102-150405.000000000")
	dest := filepath.Join(runtimeDir, "archive", fmt.Sprintf("override-%s-%s", stamp, sanitizeFileToken(buildID)))
	if err := os.MkdirAll(dest, 0o755); err != nil {
		return "", err
	}
	var firstErr error
	for _, name := range []string{"current", "previous", "wwwroot-live", "switch-request.json", "pending.json", "state.json", "rollback-reason.json"} {
		src := filepath.Join(runtimeDir, name)
		if _, err := os.Lstat(src); err != nil {
			continue
		}
		if err := os.Rename(src, filepath.Join(dest, name)); err != nil && firstErr == nil {
			firstErr = fmt.Errorf("archive %s: %w", name, err)
		}
	}
	return dest, firstErr
}

// ---------- launcher ----------

type launcher struct {
	cfg           config
	defaultTarget launchTarget
	hasDefault    bool
	out           io.Writer
	errOut        io.Writer
	sigCh         chan os.Signal
	httpClient    *http.Client
	reaper        *childReaper
}

func parseDefaultArgs(args []string) []string {
	for i, a := range args {
		if a == "--" {
			return args[i+1:]
		}
	}
	return args
}

func newLauncher(cfg config, defaultArgs []string, stdout, stderr io.Writer) *launcher {
	l := &launcher{
		cfg:        cfg,
		out:        stdout,
		errOut:     stderr,
		sigCh:      make(chan os.Signal, 8),
		httpClient: &http.Client{Timeout: defaultHealthProbeTimeout},
	}
	if len(defaultArgs) > 0 {
		l.hasDefault = true
		cmd := defaultArgs[0]
		if !filepath.IsAbs(cmd) && strings.ContainsAny(cmd, `/\`) {
			cmd = filepath.Join(cfg.defaultDir, filepath.FromSlash(cmd))
		}
		l.defaultTarget = launchTarget{
			command: cmd,
			args:    append([]string(nil), defaultArgs[1:]...),
			dir:     cfg.defaultDir,
			env:     []string{"LWT_LAUNCHER_ACTIVE=1"},
		}
	}
	return l
}

func (l *launcher) logf(format string, args ...any) {
	fmt.Fprintf(l.errOut, "[lwt-launcher] "+format+"\n", args...)
}

func mergeEnv(base []string, extra []string) []string {
	if len(extra) == 0 {
		return base
	}
	index := make(map[string]int, len(base))
	out := append([]string(nil), base...)
	for i, kv := range out {
		if eq := strings.IndexByte(kv, '='); eq >= 0 {
			index[kv[:eq]] = i
		}
	}
	for _, kv := range extra {
		eq := strings.IndexByte(kv, '=')
		if eq < 0 {
			continue
		}
		key := kv[:eq]
		if i, ok := index[key]; ok {
			out[i] = kv
		} else {
			index[key] = len(out)
			out = append(out, kv)
		}
	}
	return out
}

func (l *launcher) targetFromSlotDir(slotDir, slotID string) (launchTarget, error) {
	m, err := readManifest(filepath.Join(slotDir, "manifest.json"))
	if err != nil {
		return launchTarget{}, err
	}
	binDir := filepath.Join(slotDir, "bin")
	dir := binDir
	if info, err := os.Stat(binDir); err != nil || !info.IsDir() {
		dir = slotDir
	}

	cmd := strings.TrimSpace(m.Entry.Command)
	if !filepath.IsAbs(cmd) {
		if strings.HasPrefix(cmd, "./") || strings.HasPrefix(cmd, ".\\") || strings.ContainsAny(cmd, `/\`) {
			cmd = filepath.Join(binDir, filepath.FromSlash(cmd))
		} else {
			cand := filepath.Join(binDir, cmd)
			if info, err := os.Stat(cand); err == nil && !info.IsDir() {
				cmd = cand
			}
		}
	}
	if strings.ContainsAny(cmd, `/\`) || filepath.IsAbs(cmd) {
		info, err := os.Stat(cmd)
		if err != nil || info.IsDir() {
			return launchTarget{}, fmt.Errorf("entry command %q is not an executable file", cmd)
		}
	}

	env := []string{
		"LWT_RUNTIME_SLOT=" + slotID,
		"LWT_LAUNCHER_ACTIVE=1",
	}
	if strings.TrimSpace(os.Getenv("Data__Directory")) == "" {
		if dataDir := filepath.Dir(filepath.Clean(l.cfg.runtimeDir)); dataDir != "" && dataDir != "." {
			env = append(env, "Data__Directory="+dataDir)
		}
	}
	return launchTarget{
		command:     cmd,
		args:        append([]string(nil), m.Entry.Args...),
		dir:         dir,
		env:         env,
		slotID:      slotID,
		runtimeMode: strings.TrimSpace(m.RuntimeMode),
	}, nil
}

func (l *launcher) targetFromSlot(slotID string) (launchTarget, error) {
	return l.targetFromSlotDir(filepath.Join(l.cfg.runtimeDir, "releases", slotID), slotID)
}

func (l *launcher) currentTarget() (launchTarget, bool) {
	slotDir, slotID, ok := resolveSlot(l.cfg.runtimeDir, "current")
	if !ok {
		return launchTarget{}, false
	}
	t, err := l.targetFromSlotDir(slotDir, slotID)
	if err != nil {
		l.logf("ignoring runtime override: %v", err)
		return launchTarget{}, false
	}
	return t, true
}

func (l *launcher) currentSlotID() string {
	_, id, ok := resolveSlot(l.cfg.runtimeDir, "current")
	if !ok {
		return ""
	}
	return id
}

func (l *launcher) previousSlotID() string {
	_, id, ok := resolveSlot(l.cfg.runtimeDir, "previous")
	if !ok {
		return ""
	}
	return id
}

// arbitrateImage archives a stale runtime override when the container image
// itself has changed since the override was recorded.
func (l *launcher) arbitrateImage() {
	if l.cfg.imageBuildIDPath == "" {
		return
	}
	raw, err := os.ReadFile(l.cfg.imageBuildIDPath)
	if err != nil {
		return
	}
	imageID := strings.TrimSpace(string(raw))
	if imageID == "" {
		return
	}

	lastPath := filepath.Join(l.cfg.runtimeDir, "last-image-build-id")
	lastID := ""
	if lastRaw, err := os.ReadFile(lastPath); err == nil {
		lastID = strings.TrimSpace(string(lastRaw))
	}

	if lastID != "" && lastID != imageID {
		if dest, err := archiveOverride(l.cfg.runtimeDir, imageID); err != nil {
			l.logf("image build id changed (%s -> %s); archived old override to %s with warning: %v", lastID, imageID, dest, err)
		} else {
			l.logf("image build id changed (%s -> %s); archived old override to %s and falling back to image default", lastID, imageID, dest)
		}
	}
	if lastID != imageID {
		if err := writeFileAtomic(lastPath, []byte(imageID+"\n"), 0o644); err != nil {
			l.logf("failed to record last-image-build-id: %v", err)
		}
	}
}

func (l *launcher) writeState(st runtimeState) {
	st.UpdatedAtUtc = time.Now().UTC().Format(time.RFC3339)
	raw, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return
	}
	if err := writeFileAtomic(filepath.Join(l.cfg.runtimeDir, "state.json"), raw, 0o644); err != nil {
		l.logf("failed to write state.json: %v", err)
	}
}

func (l *launcher) writeRollbackRecord(rec rollbackRecord) {
	rec.TimeUtc = time.Now().UTC().Format(time.RFC3339)
	raw, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return
	}
	if err := writeFileAtomic(filepath.Join(l.cfg.runtimeDir, "rollback-reason.json"), raw, 0o644); err != nil {
		l.logf("failed to write rollback-reason.json: %v", err)
	}
}

func (l *launcher) removeRuntimeFile(name string) {
	_ = os.Remove(filepath.Join(l.cfg.runtimeDir, name))
}

func (l *launcher) readSwitchRequest() (switchRequest, error) {
	var req switchRequest
	raw, err := os.ReadFile(filepath.Join(l.cfg.runtimeDir, "switch-request.json"))
	if err != nil {
		return req, err
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return req, fmt.Errorf("parse switch-request.json: %w", err)
	}
	return req, nil
}

// ---------- upgrade / rollback transitions ----------

func (l *launcher) applyUpgrade() (launchTarget, bool, bool) {
	req, err := l.readSwitchRequest()
	if err != nil {
		reason := "invalid switch-request: " + err.Error()
		l.logf("%s", reason)
		l.writeState(runtimeState{Status: "error", ActiveSlotID: l.currentSlotID(), RollbackReason: reason})
		return launchTarget{}, false, false
	}
	targetID := req.target()
	if targetID == "" {
		reason := "invalid switch-request: missing targetSlotId"
		l.logf("%s", reason)
		l.writeState(runtimeState{Status: "error", ActiveSlotID: l.currentSlotID(), RollbackReason: reason})
		return launchTarget{}, false, false
	}
	target, err := l.targetFromSlot(targetID)
	if err != nil {
		reason := "target slot invalid: " + err.Error()
		l.logf("%s", reason)
		l.writeState(runtimeState{Status: "error", ActiveSlotID: l.currentSlotID(), RollbackReason: reason})
		return launchTarget{}, false, false
	}

	if req.HealthTimeoutSeconds > 0 {
		sec := req.HealthTimeoutSeconds
		if sec > maxHealthTimeoutSec {
			sec = maxHealthTimeoutSec
		}
		target.healthTimeoutOverride = time.Duration(sec * float64(time.Second))
	}

	oldID := l.currentSlotID()
	if oldID != "" && oldID != targetID {
		if err := atomicSwitchSlot(l.cfg.runtimeDir, "previous", oldID); err != nil {
			reason := "failed to update previous slot: " + err.Error()
			l.logf("%s", reason)
			l.writeState(runtimeState{Status: "error", ActiveSlotID: oldID, RollbackReason: reason})
			return launchTarget{}, false, false
		}
	}
	if err := atomicSwitchSlot(l.cfg.runtimeDir, "current", targetID); err != nil {
		reason := "failed to update current slot: " + err.Error()
		l.logf("%s", reason)
		l.writeState(runtimeState{Status: "error", ActiveSlotID: oldID, RollbackReason: reason})
		return launchTarget{}, false, false
	}
	l.writeState(runtimeState{Status: "switching", ActiveSlotID: targetID, PreviousSlotID: oldID})
	l.logf("applying upgrade: slot %s -> %s", oldID, targetID)
	return target, true, true
}

func (l *launcher) restoreDatabase(targetSlotDir string) error {
	snapshotPath := filepath.Join(targetSlotDir, "db-backup", "linuxweb.db")
	snapshot, err := os.ReadFile(snapshotPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	livePath := l.cfg.dbPath
	if livePath == "" {
		return errors.New("database path is empty")
	}
	if existing, err := os.ReadFile(livePath); err == nil {
		ts := time.Now().UTC().Format("20060102-150405")
		backupPath := livePath + ".pre-rollback." + ts
		if _, statErr := os.Stat(backupPath); statErr == nil {
			backupPath = fmt.Sprintf("%s.pre-rollback.%s-%d", livePath, ts, time.Now().UnixNano())
		}
		if err := writeFileAtomic(backupPath, existing, 0o600); err != nil {
			return fmt.Errorf("backup current database: %w", err)
		}
		l.logf("saved current database to %s", backupPath)
	} else if !os.IsNotExist(err) {
		return err
	}
	if err := writeFileAtomic(livePath, snapshot, 0o600); err != nil {
		return fmt.Errorf("restore database snapshot: %w", err)
	}
	return nil
}

func (l *launcher) rollback() (launchTarget, bool) {
	req, reqErr := l.readSwitchRequest()
	if reqErr != nil {
		l.logf("rollback without readable switch-request.json: %v", reqErr)
	}
	targetID := req.target()
	if targetID == "" {
		if _, prevID, ok := resolveSlot(l.cfg.runtimeDir, "previous"); ok {
			targetID = prevID
		}
	}
	if targetID == "" {
		reason := "rollback failed: no target slot and no previous slot"
		l.logf("%s", reason)
		l.writeState(runtimeState{Status: "error", ActiveSlotID: l.currentSlotID(), RollbackReason: reason})
		return launchTarget{}, false
	}
	target, err := l.targetFromSlot(targetID)
	if err != nil {
		reason := "rollback target invalid: " + err.Error()
		l.logf("%s", reason)
		l.writeState(runtimeState{Status: "error", ActiveSlotID: l.currentSlotID(), RollbackReason: reason})
		return launchTarget{}, false
	}

	if req.RestoreDatabase {
		if err := l.restoreDatabase(filepath.Join(l.cfg.runtimeDir, "releases", targetID)); err != nil {
			l.logf("database restore warning: %v", err)
		} else {
			l.logf("database restore completed from slot %s snapshot (if present)", targetID)
		}
	}

	if req.HealthTimeoutSeconds > 0 {
		sec := req.HealthTimeoutSeconds
		if sec > maxHealthTimeoutSec {
			sec = maxHealthTimeoutSec
		}
		target.healthTimeoutOverride = time.Duration(sec * float64(time.Second))
	}

	oldID := l.currentSlotID()
	if err := atomicSwitchSlot(l.cfg.runtimeDir, "current", targetID); err != nil {
		reason := "failed to switch current slot during rollback: " + err.Error()
		l.logf("%s", reason)
		l.writeState(runtimeState{Status: "error", ActiveSlotID: oldID, RollbackReason: reason})
		return launchTarget{}, false
	}
	l.removeRuntimeFile("switch-request.json")
	l.removeRuntimeFile("pending.json")
	reason := fmt.Sprintf("manual rollback (exit code %d): slot %s -> %s", exitCodeRollback, oldID, targetID)
	l.writeState(runtimeState{
		Status:         "rolled_back",
		ActiveSlotID:   targetID,
		PreviousSlotID: l.previousSlotID(),
		RollbackReason: reason,
		ExitCode:       exitCodeRollback,
	})
	l.writeRollbackRecord(rollbackRecord{Reason: reason, ActiveSlot: targetID, FailedSlot: oldID})
	l.logf("%s", reason)
	return target, true
}

// autoRollback restores the previous slot after the upgraded process failed to
// pass the health watchdog (crash or timeout).
func (l *launcher) autoRollback(failedSlot string, reason string, exitCode int) (launchTarget, bool) {
	_, prevID, ok := resolveSlot(l.cfg.runtimeDir, "previous")
	if !ok || prevID == "" {
		msg := reason + "; cannot rollback: previous slot missing"
		l.logf("%s", msg)
		l.writeState(runtimeState{Status: "rollback_failed", ActiveSlotID: l.currentSlotID(), RollbackReason: msg})
		l.writeRollbackRecord(rollbackRecord{Reason: msg, ActiveSlot: l.currentSlotID(), FailedSlot: failedSlot})
		return launchTarget{}, false
	}
	target, err := l.targetFromSlot(prevID)
	if err != nil {
		msg := reason + "; cannot launch previous slot: " + err.Error()
		l.logf("%s", msg)
		l.writeState(runtimeState{Status: "rollback_failed", ActiveSlotID: l.currentSlotID(), RollbackReason: msg})
		l.writeRollbackRecord(rollbackRecord{Reason: msg, ActiveSlot: prevID, FailedSlot: failedSlot})
		return launchTarget{}, false
	}
	if err := atomicSwitchSlot(l.cfg.runtimeDir, "current", prevID); err != nil {
		msg := reason + "; failed to switch current slot back: " + err.Error()
		l.logf("%s", msg)
		l.writeState(runtimeState{Status: "rollback_failed", ActiveSlotID: l.currentSlotID(), RollbackReason: msg})
		l.writeRollbackRecord(rollbackRecord{Reason: msg, ActiveSlot: prevID, FailedSlot: failedSlot})
		return launchTarget{}, false
	}
	l.removeRuntimeFile("switch-request.json")
	l.removeRuntimeFile("pending.json")
	if exitCode > 0 {
		l.writeState(runtimeState{
			Status:         "rolled_back",
			ActiveSlotID:   prevID,
			PreviousSlotID: prevID,
			RollbackReason: reason,
			ExitCode:       exitCode,
		})
	} else {
		l.writeState(runtimeState{
			Status:         "rolled_back",
			ActiveSlotID:   prevID,
			PreviousSlotID: prevID,
			RollbackReason: reason,
		})
	}
	l.writeRollbackRecord(rollbackRecord{Reason: reason, ActiveSlot: prevID, FailedSlot: failedSlot})
	l.logf("automatic rollback: %s", reason)
	return target, true
}

func (l *launcher) effectiveHealthTimeout(target launchTarget) time.Duration {
	if target.healthTimeoutOverride > 0 {
		return target.healthTimeoutOverride
	}
	if l.cfg.healthTimeoutFromEnv {
		return l.cfg.healthTimeout
	}
	if strings.EqualFold(target.runtimeMode, "jit") {
		return time.Duration(defaultJitHealthTimeoutSec * float64(time.Second))
	}
	return l.cfg.healthTimeout
}

func (l *launcher) recordActivation(target launchTarget) {
	l.removeRuntimeFile("switch-request.json")
	l.removeRuntimeFile("pending.json")
	l.removeRuntimeFile("detached-plugins.json")
	l.removeRuntimeFile(".detach-plugins-once")
	l.writeState(runtimeState{
		Status:         "active",
		ActiveSlotID:   target.slotID,
		PreviousSlotID: l.previousSlotID(),
	})
	l.logf("health check passed; slot %s is active", target.slotID)
}

// ---------- process supervision ----------

func (l *launcher) start(target launchTarget) (*exec.Cmd, <-chan childExit, error) {
	cmd := exec.Command(target.command, target.args...)
	if target.dir != "" {
		cmd.Dir = target.dir
	}
	cmd.Env = mergeEnv(os.Environ(), target.env)
	cmd.Stdin = os.Stdin
	cmd.Stdout = l.out
	cmd.Stderr = l.errOut
	if l.reaper != nil {
		// Hold reaper lock across Start+register so SIGCHLD cannot reap the child
		// before its PID is registered as the supervised waiter.
		l.reaper.lockStart()
		if err := cmd.Start(); err != nil {
			l.reaper.unlockStart()
			return nil, nil, err
		}
		waitCh := l.reaper.registerLocked(cmd.Process.Pid)
		l.reaper.unlockStart()
		done := make(chan childExit, 1)
		go func() {
			res := <-waitCh
			_ = cmd.Process.Release()
			done <- res
		}()
		return cmd, done, nil
	}
	if err := cmd.Start(); err != nil {
		return nil, nil, err
	}
	done := make(chan childExit, 1)
	go func() {
		err := cmd.Wait()
		done <- childExit{code: exitCodeOf(err), err: err}
	}()
	return cmd, done, nil
}

func exitCodeOf(err error) int {
	if err == nil {
		return 0
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		if ee.ExitCode() >= 0 {
			return ee.ExitCode()
		}
		return 1
	}
	return 1
}

func (l *launcher) forwardSignal(cmd *exec.Cmd, sig os.Signal) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	if err := cmd.Process.Signal(sig); err != nil {
		_ = cmd.Process.Kill()
	}
}

// stopChild asks the child to exit, then kills it after a short grace period.
func (l *launcher) stopChild(cmd *exec.Cmd, done <-chan childExit) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		_ = cmd.Process.Kill()
	}
	select {
	case <-done:
		return
	case <-time.After(defaultStopGracePeriod):
	}
	_ = cmd.Process.Kill()
	select {
	case <-done:
	case <-time.After(time.Second):
	}
}

func (l *launcher) probeHealth(remaining time.Duration) (bool, string) {
	timeout := defaultHealthProbeTimeout
	if remaining > 0 && remaining < timeout {
		timeout = remaining
	}
	if timeout < 100*time.Millisecond {
		timeout = 100 * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, l.cfg.healthURL, nil)
	if err != nil {
		return false, "request_error"
	}
	resp, err := l.httpClient.Do(req)
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) || strings.Contains(err.Error(), "Timeout") || strings.Contains(err.Error(), "deadline exceeded") {
			return false, "timeout"
		}
		if strings.Contains(err.Error(), "connection refused") {
			return false, "conn_refused"
		}
		return false, "net_error"
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	if resp.StatusCode == http.StatusOK {
		return true, "HTTP 200"
	}
	return false, fmt.Sprintf("HTTP %d", resp.StatusCode)
}

func (l *launcher) fallbackTarget() (launchTarget, bool) {
	if t, ok := l.currentTarget(); ok {
		return t, true
	}
	if l.hasDefault {
		return l.defaultTarget, true
	}
	return launchTarget{}, false
}

// runSimple is the escape hatch path: directly run the image default command
// with signal forwarding and no upgrade/watchdog handling.
func (l *launcher) runSimple(target launchTarget) int {
	cmd, done, err := l.start(target)
	if err != nil {
		l.logf("failed to start default command %q: %v", target.command, err)
		return 1
	}
	shutdown := false
	for {
		select {
		case sig := <-l.sigCh:
			shutdown = true
			l.forwardSignal(cmd, sig)
		case res := <-done:
			code := res.code
			if shutdown {
				l.logf("forwarded signal; exiting with code %d without rollback", code)
			}
			return code
		}
	}
}

func (l *launcher) supervise(target launchTarget, watchdog bool) int {
	for {
		cmd, done, err := l.start(target)
		if err != nil {
			l.logf("failed to start %q: %v", target.command, err)
			if watchdog {
				nt, ok := l.autoRollback(target.slotID, "failed to start upgraded process: "+err.Error(), 1)
				if ok {
					target = nt
					watchdog = false
					continue
				}
			}
			return 1
		}

		healthy := !watchdog
		healthTimeout := l.effectiveHealthTimeout(target)
		startTime := time.Now()
		deadline := startTime.Add(healthTimeout)
		lastDiag := ""
		attempts := 0
		if watchdog {
			l.logf("health watchdog armed for slot %s (mode=%s, timeout=%s, probeTimeout=%s, url=%s)",
				target.slotID, target.runtimeMode, healthTimeout, defaultHealthProbeTimeout, l.cfg.healthURL)
		}
		ticker := time.NewTicker(l.cfg.pollInterval)
		shutdown := false
		restart := false
		var nextTarget launchTarget
		var nextWatchdog bool

	inner:
		for {
			select {
			case sig := <-l.sigCh:
				shutdown = true
				l.forwardSignal(cmd, sig)

			case res := <-done:
				ticker.Stop()
				code := res.code
				if shutdown {
					l.logf("forwarded signal; child exited with code %d (no rollback)", code)
					return code
				}
				if !healthy {
					reason := fmt.Sprintf("upgraded process exited before becoming healthy (exit code %d)", code)
					nt, ok := l.autoRollback(target.slotID, reason, code)
					if !ok {
						return code
					}
					nextTarget = nt
					nextWatchdog = false
					restart = true
					break inner
				}
				switch code {
				case exitCodeApplyUpgrade:
					nt, wd, ok := l.applyUpgrade()
					if !ok {
						nt2, ok2 := l.fallbackTarget()
						if !ok2 {
							l.logf("upgrade request failed and no fallback target is available")
							return 1
						}
						nt = nt2
						wd = false
					}
					nextTarget = nt
					nextWatchdog = wd
					restart = true
					break inner
				case exitCodeRollback:
					nt, ok := l.rollback()
					if !ok {
						nt2, ok2 := l.fallbackTarget()
						if !ok2 {
							l.logf("rollback failed and no fallback target is available")
							return 1
						}
						nt = nt2
					}
					nextTarget = nt
					nextWatchdog = false
					restart = true
					break inner
				default:
					return code
				}

			case <-ticker.C:
				if watchdog && !healthy {
					remaining := time.Until(deadline)
					if remaining <= 0 {
						reason := fmt.Sprintf("health check timeout after %s (%s, attempts=%d, last=%s)", healthTimeout, l.cfg.healthURL, attempts, lastDiag)
						l.logf("%s", reason)
						ticker.Stop()
						l.stopChild(cmd, done)
						nt, ok := l.autoRollback(target.slotID, reason, 0)
						if !ok {
							return 1
						}
						nextTarget = nt
						nextWatchdog = false
						restart = true
						break inner
					}
					attempts++
					ok, diag := l.probeHealth(remaining)
					if ok {
						healthy = true
						ticker.Stop()
						l.logf("health check passed in %s after %d attempt(s)", time.Since(startTime).Round(time.Millisecond), attempts)
						l.recordActivation(target)
					} else if diag != lastDiag {
						l.logf("health probe attempt %d pending (%s, elapsed=%s)", attempts, diag, time.Since(startTime).Round(time.Millisecond))
						lastDiag = diag
					}
				}
			}
		}

		if restart {
			target = nextTarget
			watchdog = nextWatchdog
			continue
		}
	}
}

func runLauncher(args []string, stdout, stderr io.Writer) int {
	cfg := loadConfig()
	defaultArgs := parseDefaultArgs(args)
	l := newLauncher(cfg, defaultArgs, stdout, stderr)

	signal.Notify(l.sigCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(l.sigCh)

	if os.Getpid() == 1 {
		l.reaper = newChildReaper()
		if l.reaper != nil {
			l.reaper.start()
			defer l.reaper.stop()
			l.logf("running as PID 1; SIGCHLD orphan zombie reaper enabled")
		}
	}

	if cfg.ignoreOverride {
		l.logf("LWT_IGNORE_RUNTIME_OVERRIDE is set; running image default command")
		if !l.hasDefault {
			l.logf("no default command supplied after --")
			return 1
		}
		return l.runSimple(l.defaultTarget)
	}

	l.arbitrateImage()

	target, ok := l.currentTarget()
	if !ok {
		if !l.hasDefault {
			l.logf("no runtime slot and no default command supplied after --")
			return 1
		}
		target = l.defaultTarget
	}
	return l.supervise(target, false)
}

func main() {
	os.Exit(runLauncher(os.Args[1:], os.Stdout, os.Stderr))
}
