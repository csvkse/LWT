package hub

import (
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"linuxwebtool.local/agents-hub/internal/store"
)

// Controlled local-development update channel for the AITool runtime.
//
// It is only enabled inside the explicitly opted-in linuxwebtool-dev test
// container and never for production. Development bundles live in an isolated
// dev slot namespace, are verified with an administrator-staged Ed25519 key
// under the hub volume, and reuse the official install lock, active-run drain,
// health probe and automatic rollback flow. Release/offline/online official
// packages are untouched by this path.
const (
	aitoolDevProduct      = "aitoolcli-dev"
	aitoolDevManifestFile = "dev-manifest.json"
	aitoolDevSigFile      = "dev-manifest.sig"
	aitoolDevBundleFile   = "aitool-dev.tar.gz"
	aitoolDevSlotPrefix   = "dev-"
	// aitoolDevTrustRelPath is fixed relative to the hub volume; administrators
	// stage the development public key there. Bundles can never supply it.
	aitoolDevTrustRelPath = "secrets/aitool-dev.pub.pem"
	// aitoolDevInboxRelPath is the fixed drop directory inside the hub volume.
	aitoolDevInboxRelPath = "dev-update/inbox"
	aitoolDevMaxHistory   = 20
	aitoolDevEnvGate      = "LWT_AITOOLCLI_DEV_UPDATE"
	aitoolDevContainer    = "linuxwebtool-dev"
)

var (
	aitoolDevVersionRe = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$`)
	// aitoolDevActivationWait bounds post-switch ServiceHost readiness so a bad
	// development build fails fast instead of holding the update lock for the
	// full official handshake window.
	aitoolDevActivationWait = 15 * time.Second
)

var errAitoolDevDisabled = errors.New("aitool_dev_update_disabled")

type aitoolDevManifest struct {
	SchemaVersion int                   `json:"schemaVersion"`
	Product       string                `json:"product"`
	Scope         string                `json:"scope"`
	Version       string                `json:"version"`
	RID           string                `json:"rid"`
	Files         []aitoolManifestEntry `json:"files"`
}

type aitoolDevHistoryEntry struct {
	ID             string `json:"id"`
	Scope          string `json:"scope"`
	Version        string `json:"version"`
	Action         string `json:"action"`
	Slot           string `json:"slot"`
	PreviousTarget string `json:"previousTarget,omitempty"`
	BackupDir      string `json:"backupDir,omitempty"`
	DataBackup     string `json:"dataBackup,omitempty"`
	AppliedAt      string `json:"appliedAt"`
}

type aitoolDevHistory struct {
	Seq     int                     `json:"seq"`
	Entries []aitoolDevHistoryEntry `json:"entries"`
}

func (a *aitoolRuntime) devRoot() string        { return filepath.Join(a.root, "dev") }
func (a *aitoolRuntime) devBackupsDir() string  { return filepath.Join(a.devRoot(), "backups") }
func (a *aitoolRuntime) devHistoryFile() string { return filepath.Join(a.devRoot(), "history.json") }

// aitoolDevAllowProdFile is the opt-in marker inside the hub state directory
// (next to the staged trust key) that permits local development updates in a
// ProdForDev container. It is resolved from the runtime stateDir, never a
// hardcoded deployment path.
const aitoolDevAllowProdFile = "secrets/aitool-dev.allow-prodfordev"

// devUpdateGate reports whether the local development update channel is
// enabled. It requires the dev environment marker, the explicit opt-in env and
// rejects production/other container names, unless an explicit prodfordev
// opt-in marker file is present alongside the trust key.
func (a *aitoolRuntime) devUpdateGate() (bool, string) {
	if strings.TrimSpace(a.stateDir) != "" {
		if info, err := os.Lstat(filepath.Join(a.stateDir, filepath.FromSlash(aitoolDevAllowProdFile))); err == nil && info.Mode().IsRegular() {
			return true, ""
		}
	}
	if strings.EqualFold(strings.TrimSpace(os.Getenv("LWT_ENV_MODE")), "production") {
		return false, "production environment"
	}
	if !strings.EqualFold(strings.TrimSpace(os.Getenv("LWT_ENV_MODE")), "dev") {
		return false, "LWT_ENV_MODE is not dev"
	}
	if strings.TrimSpace(os.Getenv(aitoolDevEnvGate)) != "1" {
		return false, aitoolDevEnvGate + " is not 1"
	}
	name := strings.TrimSpace(os.Getenv("LWT_CONTAINER_NAME"))
	if name == "" {
		return false, "LWT_CONTAINER_NAME is required and must be " + aitoolDevContainer
	}
	if name != aitoolDevContainer {
		return false, "container is not " + aitoolDevContainer
	}
	return true, ""
}

// aitoolDevEndpointAllowed rejects external ServiceHost endpoints: local
// development updates only manage the loopback runtime owned by this hub.
func aitoolDevEndpointAllowed(cfg store.Settings) error {
	local, err := loopbackAitoolEndpoint(resolveAitoolEndpoint(cfg))
	if err != nil || !local {
		return errors.New("dev_update_external_host_unsupported")
	}
	return nil
}

func (a *aitoolRuntime) devTrustKeyPath() string {
	return filepath.Join(a.stateDir, filepath.FromSlash(aitoolDevTrustRelPath))
}

func (a *aitoolRuntime) devInboxPath() string {
	return filepath.Join(a.stateDir, filepath.FromSlash(aitoolDevInboxRelPath), aitoolDevBundleFile)
}

// loadAitoolDevTrustKey reads the administrator-staged development public key.
// The path is fixed under the hub volume; bundles can never replace it. The
// file must be a regular, non-symlink file not writable by group or other.
func loadAitoolDevTrustKey(path string) (ed25519.PublicKey, error) {
	info, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, errors.New("dev_trust_root_not_configured")
		}
		return nil, errors.New("dev_trust_root_unreadable")
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("dev_trust_root_unreadable")
	}
	if info.Mode().Perm()&0o022 != 0 {
		return nil, errors.New("dev_trust_root_permission_invalid")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, errors.New("dev_trust_root_unreadable")
	}
	block, _ := pem.Decode([]byte(strings.TrimSpace(string(raw))))
	if block == nil {
		return nil, errors.New("dev_trust_root_invalid")
	}
	parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, errors.New("dev_trust_root_invalid")
	}
	key, ok := parsed.(ed25519.PublicKey)
	if !ok || len(key) != ed25519.PublicKeySize {
		return nil, errors.New("dev_trust_root_invalid")
	}
	return key, nil
}

func validAitoolDevScope(scope string) bool {
	switch scope {
	case "web", "cli", "service", "all":
		return true
	}
	return false
}

func aitoolDevFileAllowed(scope, rel string) error {
	if err := validateAitoolPackagePath(rel); err != nil {
		return err
	}
	if rel == aitoolManifestFile {
		return errors.New("dev_manifest_path_reserved")
	}
	switch scope {
	case "web":
		if !strings.HasPrefix(rel, "service/wwwroot/") {
			return errors.New("dev_manifest_scope_invalid")
		}
	case "cli":
		if rel != aitoolCLIEntry {
			return errors.New("dev_manifest_scope_invalid")
		}
	case "service":
		if !strings.HasPrefix(rel, "service/") || strings.HasPrefix(rel, "service/wwwroot/") {
			return errors.New("dev_manifest_scope_invalid")
		}
	case "all":
		if rel != aitoolCLIEntry && !strings.HasPrefix(rel, "service/") {
			return errors.New("dev_manifest_scope_invalid")
		}
	}
	return nil
}

// aitoolDevRequireScopeContent enforces the minimum complete package content
// for a scope so an in-place replacement can never produce a partial slot.
func aitoolDevRequireScopeContent(scope string, declared map[string]aitoolManifestEntry) error {
	var required []string
	switch scope {
	case "web":
		required = []string{aitoolWebEntry}
	case "cli":
		required = []string{aitoolCLIEntry}
	case "service":
		required = []string{aitoolServiceEntry}
	case "all":
		required = []string{aitoolCLIEntry, aitoolServiceEntry, aitoolWebEntry}
	}
	for _, path := range required {
		if _, ok := declared[path]; !ok {
			return errors.New("dev_manifest_incomplete")
		}
	}
	return nil
}

// verifyAitoolDevBundle verifies a staged dev bundle extracted into extractDir
// and returns its parsed manifest. All files must match manifest digests/sizes/
// modes and belong to the requested scope.
func verifyAitoolDevBundle(extractDir, scope, rid string, key ed25519.PublicKey) (*aitoolDevManifest, error) {
	manifestRaw, err := os.ReadFile(filepath.Join(extractDir, aitoolDevManifestFile))
	if err != nil {
		return nil, errors.New("dev_manifest_missing")
	}
	sig, err := os.ReadFile(filepath.Join(extractDir, aitoolDevSigFile))
	if err != nil {
		return nil, errors.New("dev_signature_missing")
	}
	if len(sig) != ed25519.SignatureSize || !ed25519.Verify(key, manifestRaw, sig) {
		return nil, errors.New("signature_invalid")
	}
	var m aitoolDevManifest
	if err := json.Unmarshal(manifestRaw, &m); err != nil {
		return nil, errors.New("dev_manifest_invalid")
	}
	if m.SchemaVersion != 1 || m.Product != aitoolDevProduct {
		return nil, errors.New("dev_manifest_invalid")
	}
	if m.Scope != scope {
		return nil, errors.New("dev_manifest_scope_invalid")
	}
	if m.RID != rid {
		return nil, errors.New("manifest_rid_mismatch")
	}
	if !aitoolDevVersionRe.MatchString(m.Version) {
		return nil, errors.New("manifest_version_invalid")
	}
	if len(m.Files) == 0 {
		return nil, errors.New("manifest_files_missing")
	}
	declared := map[string]aitoolManifestEntry{}
	for _, f := range m.Files {
		if err := aitoolDevFileAllowed(scope, f.Path); err != nil {
			return nil, err
		}
		if _, dup := declared[f.Path]; dup {
			return nil, errors.New("manifest_duplicate_file")
		}
		if len(f.SHA256) != 64 {
			return nil, errors.New("manifest_digest_invalid")
		}
		if _, err := hex.DecodeString(f.SHA256); err != nil {
			return nil, errors.New("manifest_digest_invalid")
		}
		if f.Size < 0 {
			return nil, errors.New("manifest_size_invalid")
		}
		if f.Mode != "0644" && f.Mode != "0755" {
			return nil, errors.New("manifest_mode_invalid")
		}
		declared[f.Path] = f
	}
	if err := aitoolDevRequireScopeContent(scope, declared); err != nil {
		return nil, err
	}
	actual := map[string]bool{}
	err = filepath.Walk(extractDir, func(p string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if p == extractDir {
			return nil
		}
		rel, relErr := filepath.Rel(extractDir, p)
		if relErr != nil {
			return relErr
		}
		rel = filepath.ToSlash(rel)
		if info.Mode()&os.ModeSymlink != 0 {
			return errors.New("package_symlink_rejected")
		}
		if info.IsDir() {
			return nil
		}
		if !info.Mode().IsRegular() {
			return errors.New("package_file_type_rejected")
		}
		if rel == aitoolDevManifestFile || rel == aitoolDevSigFile {
			return nil
		}
		if _, ok := declared[rel]; !ok {
			return errors.New("package_unexpected_file")
		}
		sum, size, hashErr := sha256FileHex(p)
		if hashErr != nil {
			return hashErr
		}
		f := declared[rel]
		if sum != f.SHA256 || size != f.Size {
			return errors.New("manifest_digest_mismatch")
		}
		if fmt.Sprintf("%04o", info.Mode().Perm()) != f.Mode {
			return errors.New("manifest_mode_mismatch")
		}
		actual[rel] = true
		return nil
	})
	if err != nil {
		return nil, err
	}
	if len(actual) != len(declared) {
		return nil, errors.New("manifest_file_missing")
	}
	return &m, nil
}

func copyAitoolTree(src, dst string) error {
	return filepath.Walk(src, func(p string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if info.Mode()&os.ModeSymlink != 0 {
			return errors.New("package_symlink_rejected")
		}
		if info.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		if !info.Mode().IsRegular() {
			return errors.New("package_file_type_rejected")
		}
		if err := copyAitoolFile(p, target); err != nil {
			return err
		}
		return os.Chmod(target, info.Mode().Perm())
	})
}

func writeAitoolFileAtomic(dest string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", dest, time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	if err := os.Chmod(tmp, mode); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, dest)
}

// rewriteAitoolManifest regenerates manifest.json for dir from its on-disk files.
func rewriteAitoolManifest(dir, version, rid string, base *aitoolManifest) error {
	entries := []aitoolManifestEntry{}
	var total int64
	plugins := map[string]bool{}
	err := filepath.Walk(dir, func(p string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if p == dir {
			return nil
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if info.Mode()&os.ModeSymlink != 0 {
			return errors.New("package_symlink_rejected")
		}
		if info.IsDir() {
			return nil
		}
		if !info.Mode().IsRegular() {
			return errors.New("package_file_type_rejected")
		}
		if rel == aitoolManifestFile {
			return nil
		}
		if err := validateAitoolPackagePath(rel); err != nil {
			return err
		}
		perm := info.Mode().Perm()
		if perm != 0o644 && perm != 0o755 {
			return errors.New("manifest_mode_invalid")
		}
		sum, size, err := sha256FileHex(p)
		if err != nil {
			return err
		}
		entries = append(entries, aitoolManifestEntry{
			Path: rel, Size: size, SHA256: sum, Mode: fmt.Sprintf("%04o", perm),
		})
		total += size
		if strings.HasPrefix(rel, "service/plugins/") && strings.HasSuffix(rel, "/plugin.json") {
			parts := strings.Split(rel, "/")
			if len(parts) >= 4 {
				plugins[parts[2]] = true
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if len(entries) == 0 {
		return errors.New("manifest_files_missing")
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })
	pluginList := make([]map[string]string, 0, len(plugins))
	for id := range plugins {
		pluginList = append(pluginList, map[string]string{"id": id, "version": version})
	}
	sort.Slice(pluginList, func(i, j int) bool { return pluginList[i]["id"] < pluginList[j]["id"] })
	_ = base
	manifest := map[string]any{
		"schemaVersion": 1,
		"product":       aitoolProduct,
		"version":       version,
		"rid":           rid,
		"entries": map[string]string{
			"cli": aitoolCLIEntry, "serviceHost": aitoolServiceEntry, "web": aitoolWebEntry,
		},
		"components": map[string]any{
			"cli": version, "serviceHost": version, "web": version, "plugins": pluginList,
		},
		"totalSize": total,
		"files":     entries,
	}
	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	return writeAitoolFileAtomic(filepath.Join(dir, aitoolManifestFile), append(raw, '\n'), 0o644)
}

// removeAitoolCoreDumps deletes kernel crash dumps left in a version slot by a
// crashing development ServiceHost; they are runtime artifacts, never package
// content, and would otherwise fail manifest verification.
func removeAitoolCoreDumps(slotDir string) {
	if strings.TrimSpace(slotDir) == "" {
		return
	}
	_ = filepath.Walk(slotDir, func(p string, info os.FileInfo, err error) error {
		if err != nil || info == nil || info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return nil
		}
		name := info.Name()
		if name == "core" || strings.HasPrefix(name, "core.") {
			_ = os.Remove(p)
		}
		return nil
	})
}

func atomicReplaceAitoolTarget(root, target string) error {
	current := filepath.Join(root, "current")
	tmp := filepath.Join(root, fmt.Sprintf(".current.%d.tmp", time.Now().UnixNano()))
	_ = os.Remove(tmp)
	if err := os.Symlink(target, tmp); err != nil {
		return err
	}
	if err := os.Rename(tmp, current); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func (a *aitoolRuntime) readDevHistory() aitoolDevHistory {
	var h aitoolDevHistory
	raw, err := os.ReadFile(a.devHistoryFile())
	if err == nil {
		_ = json.Unmarshal(raw, &h)
	}
	return h
}

// aitoolDevActivationCheck is the post-switch ServiceHost readiness gate; tests
// replace it to avoid spawning the synthetic ELF fixtures.
var aitoolDevActivationCheck = func(a *aitoolRuntime, ctx context.Context, cfg store.Settings, version string) error {
	state, ensureErr := a.ensureRunning(ctx, cfg)
	if ensureErr != nil {
		return ensureErr
	}
	if !state.Healthy {
		return errors.New("new dev ServiceHost did not report healthy")
	}
	if state.Version != version {
		return fmt.Errorf("new dev ServiceHost reported version %s, want %s", state.Version, version)
	}
	return nil
}

func inAitoolDir(root, path string) bool {
	cleanRoot := filepath.Clean(root)
	cleanPath := filepath.Clean(path)
	return cleanPath != cleanRoot && strings.HasPrefix(cleanPath, cleanRoot+string(os.PathSeparator))
}

func removeAitoolDirWithin(root, path string) {
	if strings.TrimSpace(path) == "" || !inAitoolDir(root, path) {
		return
	}
	_ = os.RemoveAll(filepath.Clean(path))
}

func (a *aitoolRuntime) pruneDevArtifacts(h aitoolDevHistory) {
	keepSlots := map[string]bool{}
	if target := currentAitoolTarget(a); target != "" {
		keepSlots[filepath.Base(target)] = true
	}
	keepBackups := map[string]bool{}
	for _, e := range h.Entries {
		if strings.HasPrefix(e.Slot, aitoolDevSlotPrefix) {
			keepSlots[e.Slot] = true
		}
		if base := filepath.Base(e.PreviousTarget); strings.HasPrefix(base, aitoolDevSlotPrefix) {
			keepSlots[base] = true
		}
		if e.BackupDir != "" {
			keepBackups[filepath.Clean(e.BackupDir)] = true
		}
		if e.DataBackup != "" {
			keepBackups[filepath.Clean(e.DataBackup)] = true
		}
	}
	if entries, err := os.ReadDir(a.versionsDir()); err == nil {
		for _, entry := range entries {
			name := entry.Name()
			if !entry.IsDir() || !strings.HasPrefix(name, aitoolDevSlotPrefix) || keepSlots[name] {
				continue
			}
			removeAitoolDirWithin(a.versionsDir(), filepath.Join(a.versionsDir(), name))
		}
	}
	if entries, err := os.ReadDir(a.devBackupsDir()); err == nil {
		for _, entry := range entries {
			full := filepath.Join(a.devBackupsDir(), entry.Name())
			if keepBackups[filepath.Clean(full)] {
				continue
			}
			removeAitoolDirWithin(a.devBackupsDir(), full)
		}
	}
}

func (a *aitoolRuntime) writeDevHistory(h aitoolDevHistory) error {
	if len(h.Entries) > aitoolDevMaxHistory {
		h.Entries = h.Entries[len(h.Entries)-aitoolDevMaxHistory:]
	}
	raw, err := json.MarshalIndent(h, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(a.devRoot(), 0o755); err != nil {
		return err
	}
	if err := writeAitoolFileAtomic(a.devHistoryFile(), append(raw, '\n'), 0o600); err != nil {
		return err
	}
	a.pruneDevArtifacts(h)
	return nil
}

// swapAitoolDir moves prepared into target, keeping the old tree at
// prepared+".old" (outside the slot) until the caller commits or reverts.
func swapAitoolDir(target, prepared string) (string, error) {
	old := prepared + ".old"
	_ = os.RemoveAll(old)
	if err := os.Rename(target, old); err != nil {
		return "", err
	}
	if err := os.Rename(prepared, target); err != nil {
		_ = os.Rename(old, target)
		return "", err
	}
	return old, nil
}

func revertAitoolDirSwap(target, old string) error {
	if err := os.RemoveAll(target); err != nil {
		return err
	}
	return os.Rename(old, target)
}

func aitoolModeFromManifest(raw string) os.FileMode {
	if raw == "0755" {
		return 0o755
	}
	return 0o644
}

func currentAitoolTarget(a *aitoolRuntime) string {
	dest, err := os.Readlink(a.currentLink())
	if err != nil {
		return ""
	}
	return dest
}

func (a *aitoolRuntime) devStatus(cfg store.Settings) map[string]any {
	enabled, reason := a.devUpdateGate()
	externalHost := false
	if local, err := loopbackAitoolEndpoint(resolveAitoolEndpoint(cfg)); err != nil || !local {
		externalHost = true
		if enabled {
			enabled = false
			reason = "external AITool host is not supported for local development updates"
		}
	}
	history := a.readDevHistory()
	out := map[string]any{
		"enabled":      enabled,
		"externalHost": externalHost,
		"inboxPath":    a.devInboxPath(),
		"trustPath":    a.devTrustKeyPath(),
		"history":      history.Entries,
	}
	if reason != "" {
		out["disabledReason"] = reason
	}
	active := map[string]any{}
	if dir, manifest, err := a.resolveCurrent(); err == nil && manifest != nil {
		slot := filepath.Base(dir)
		active["slot"] = slot
		active["version"] = manifest.Version
		active["devSlot"] = strings.HasPrefix(slot, aitoolDevSlotPrefix)
		if len(history.Entries) > 0 && history.Entries[len(history.Entries)-1].Slot == slot {
			last := history.Entries[len(history.Entries)-1]
			active["devScope"] = last.Scope
			active["devVersion"] = last.Version
		}
	} else if err != nil {
		out["error"] = err.Error()
	}
	out["active"] = active
	out["canRollback"] = len(history.Entries) > 0
	return out
}

// applyDevUpdate stages, verifies and activates a local development bundle.
func (a *aitoolRuntime) applyDevUpdate(ctx context.Context, cfg store.Settings, scope string, report func(int, string)) (map[string]any, error) {
	if ok, _ := a.devUpdateGate(); !ok {
		return nil, errAitoolDevDisabled
	}
	if err := aitoolDevEndpointAllowed(cfg); err != nil {
		return nil, err
	}
	if !validAitoolDevScope(scope) {
		return nil, errors.New("invalid_scope")
	}
	key, err := loadAitoolDevTrustKey(a.devTrustKeyPath())
	if err != nil {
		return nil, err
	}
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
	inbox := a.devInboxPath()
	info, statErr := os.Stat(inbox)
	if statErr != nil || !info.Mode().IsRegular() {
		return nil, errors.New("dev_bundle_missing")
	}
	if report != nil {
		report(15, "staging local development bundle")
	}
	if err := os.MkdirAll(a.stagingRoot(), 0o755); err != nil {
		return nil, err
	}
	if entries, readErr := os.ReadDir(a.stagingRoot()); readErr == nil {
		for _, entry := range entries {
			if entry.IsDir() && strings.HasPrefix(entry.Name(), "dev-update-") {
				_ = os.RemoveAll(filepath.Join(a.stagingRoot(), entry.Name()))
			}
		}
	}
	staging, err := os.MkdirTemp(a.stagingRoot(), "dev-update-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(staging)
	bundlePath := filepath.Join(staging, "bundle.tar.gz")
	if err := copyAitoolFile(inbox, bundlePath); err != nil {
		return nil, err
	}
	extractDir := filepath.Join(staging, "bundle")
	if err := extractAitoolArchive(bundlePath, extractDir); err != nil {
		return nil, err
	}
	if report != nil {
		report(35, "verifying development signature and file digests")
	}
	devManifest, err := verifyAitoolDevBundle(extractDir, scope, rid, key)
	if err != nil {
		return nil, err
	}
	if report != nil {
		report(50, "draining active runs before activation")
	}
	if !a.drainActiveRuns(ctx, cfg, aitoolDrainTimeout) {
		return nil, errAitoolUpgradeBusy
	}

	if scope == "web" || scope == "cli" {
		res, err := a.applyDevInPlace(ctx, cfg, scope, devManifest, extractDir, report)
		if err != nil {
			return nil, err
		}
		// Invalidate after the fact; keep flow write lock until return.
		return res, nil
	}

	if report != nil {
		report(60, "building isolated development slot")
	}
	currentDir, currentManifest, curErr := a.resolveCurrent()
	if curErr != nil {
		return nil, curErr
	}
	if scope == "service" && currentManifest == nil {
		return nil, errAitoolNotInstalled
	}
	slotDir := filepath.Join(staging, "slot")
	if currentDir != "" {
		if err := os.MkdirAll(slotDir, 0o755); err != nil {
			return nil, err
		}
		if err := copyAitoolTree(currentDir, slotDir); err != nil {
			return nil, err
		}
	}
	// Overlay the verified bundle files.
	for _, f := range devManifest.Files {
		raw, err := os.ReadFile(filepath.Join(extractDir, filepath.FromSlash(f.Path)))
		if err != nil {
			return nil, err
		}
		mode := aitoolModeFromManifest(f.Mode)
		if err := writeAitoolFileAtomic(filepath.Join(slotDir, filepath.FromSlash(f.Path)), raw, mode); err != nil {
			return nil, err
		}
	}
	if err := rewriteAitoolManifest(slotDir, devManifest.Version, rid, currentManifest); err != nil {
		return nil, err
	}
	// Validate the composed slot with the official verifier before touching current.
	if _, err := verifyAitoolPackageDirectory(slotDir, devManifest.Version, rid); err != nil {
		return nil, err
	}
	if report != nil {
		report(75, "stopping owned ServiceHost and backing up data")
	}
	a.stopOwnedHost(cfg)
	dataBackup, err := a.backupAitoolData(a.devRoot())
	if err != nil {
		return nil, fmt.Errorf("data backup failed: %w", err)
	}
	dropDataBackup := func() {
		if dataBackup != "" {
			removeAitoolDirWithin(a.devBackupsDir(), dataBackup)
		}
	}
	finalSlot := fmt.Sprintf("%s%s-%d", aitoolDevSlotPrefix, devManifest.Version, time.Now().UnixNano())
	finalDir := filepath.Join(a.versionsDir(), finalSlot)
	if err := os.MkdirAll(a.versionsDir(), 0o755); err != nil {
		dropDataBackup()
		return nil, err
	}
	if err := os.Rename(slotDir, finalDir); err != nil {
		dropDataBackup()
		return nil, err
	}
	if _, err := verifyAitoolPackageDirectory(finalDir, devManifest.Version, rid); err != nil {
		_ = os.RemoveAll(finalDir)
		dropDataBackup()
		return nil, err
	}
	prevTarget := currentAitoolTarget(a)
	if err := atomicReplaceAitoolTarget(a.root, filepath.Join("versions", finalSlot)); err != nil {
		_ = os.RemoveAll(finalDir)
		dropDataBackup()
		return nil, err
	}
	if report != nil {
		report(88, "verifying ServiceHost health after development slot switch")
	}
	healthCtx, healthCancel := context.WithTimeout(ctx, aitoolDevActivationWait)
	activationErr := aitoolDevActivationCheck(a, healthCtx, cfg, devManifest.Version)
	healthCancel()
	if activationErr != nil {
		removeAitoolCoreDumps(finalDir)
		a.stopOwnedHost(cfg)
		if prevTarget != "" {
			removeAitoolCoreDumps(filepath.Join(a.root, prevTarget))
			_ = atomicReplaceAitoolTarget(a.root, prevTarget)
		} else {
			_ = os.Remove(a.currentLink())
		}
		_ = os.RemoveAll(finalDir)
		if prevTarget != "" {
			restoreCtx, restoreCancel := context.WithTimeout(ctx, aitoolDevActivationWait)
			_, restoreManifest, _ := a.resolveCurrent()
			restoreVersion := ""
			if restoreManifest != nil {
				restoreVersion = restoreManifest.Version
			}
			if restoreErr := aitoolDevActivationCheck(a, restoreCtx, cfg, restoreVersion); restoreErr != nil {
				// Best-effort restore; report original activation failure.
				a.stopOwnedHost(cfg)
			}
			restoreCancel()
			removeAitoolCoreDumps(filepath.Join(a.root, prevTarget))
		}
		dropDataBackup()
		return nil, fmt.Errorf("activation failed and rolled back to previous version: %v", activationErr)
	}
	entry := aitoolDevHistoryEntry{
		ID:             fmt.Sprintf("dev-%d", time.Now().UnixNano()),
		Scope:          scope,
		Version:        devManifest.Version,
		Action:         "switch",
		Slot:           finalSlot,
		PreviousTarget: prevTarget,
		DataBackup:     dataBackup,
		AppliedAt:      time.Now().UTC().Format(time.RFC3339),
	}
	history := a.readDevHistory()
	history.Entries = append(history.Entries, entry)
	if err := a.writeDevHistory(history); err != nil {
		a.stopOwnedHost(cfg)
		if prevTarget != "" {
			_ = atomicReplaceAitoolTarget(a.root, prevTarget)
		} else {
			_ = os.Remove(a.currentLink())
		}
		_ = os.RemoveAll(finalDir)
		dropDataBackup()
		return nil, err
	}
	if report != nil {
		report(98, "development update "+devManifest.Version+" ("+scope+") activated")
	}
	return map[string]any{
		"scope":     scope,
		"version":   devManifest.Version,
		"action":    "switch",
		"slot":      finalSlot,
		"previous":  prevTarget,
		"backup":    dataBackup,
		"devSlot":   true,
		"restarted": false,
	}, nil
}

func (a *aitoolRuntime) applyDevInPlace(ctx context.Context, cfg store.Settings, scope string, devManifest *aitoolDevManifest, extractDir string, report func(int, string)) (map[string]any, error) {
	curDir, curManifest, err := a.resolveCurrent()
	if err != nil {
		return nil, err
	}
	if curManifest == nil {
		return nil, errAitoolNotInstalled
	}
	slot := filepath.Base(curDir)
	if !strings.HasPrefix(slot, aitoolDevSlotPrefix) {
		return nil, errors.New("dev_slot_required")
	}
	if devManifest.Version != curManifest.Version {
		return nil, errors.New("inplace_version_mismatch")
	}
	if report != nil {
		report(65, "backing up current development slot files")
	}
	backupDir := filepath.Join(a.devBackupsDir(), fmt.Sprintf("inplace-%d", time.Now().UnixNano()))
	if err := os.MkdirAll(backupDir, 0o700); err != nil {
		return nil, err
	}
	committed := false
	defer func() {
		if !committed {
			removeAitoolDirWithin(a.devBackupsDir(), backupDir)
		}
	}()
	manifestPath := filepath.Join(curDir, aitoolManifestFile)
	manifestRaw, err := os.ReadFile(manifestPath)
	if err != nil {
		return nil, err
	}
	if err := writeAitoolFileAtomic(filepath.Join(backupDir, aitoolManifestFile), manifestRaw, 0o644); err != nil {
		return nil, err
	}
	restoreManifest := func() error {
		return writeAitoolFileAtomic(manifestPath, manifestRaw, 0o644)
	}

	if report != nil {
		report(80, "applying in-place "+scope+" update")
	}
	written := []string{}
	rollbackInPlace := func() {}
	cleanupAfterCommit := func() {}
	if scope == "web" {
		wwwrootTarget := filepath.Join(curDir, "service", "wwwroot")
		if err := copyAitoolTree(wwwrootTarget, filepath.Join(backupDir, "wwwroot")); err != nil {
			return nil, err
		}
		newTree, err := os.MkdirTemp(filepath.Dir(extractDir), "wwwroot-new-")
		if err != nil {
			return nil, err
		}
		for _, f := range devManifest.Files {
			raw, err := os.ReadFile(filepath.Join(extractDir, filepath.FromSlash(f.Path)))
			if err != nil {
				_ = os.RemoveAll(newTree)
				return nil, err
			}
			rel := strings.TrimPrefix(f.Path, "service/wwwroot/")
			if rel == "" || rel == f.Path {
				_ = os.RemoveAll(newTree)
				return nil, errors.New("dev_manifest_scope_invalid")
			}
			if err := writeAitoolFileAtomic(filepath.Join(newTree, filepath.FromSlash(rel)), raw, aitoolModeFromManifest(f.Mode)); err != nil {
				_ = os.RemoveAll(newTree)
				return nil, err
			}
			written = append(written, f.Path)
		}
		if err := os.MkdirAll(filepath.Dir(wwwrootTarget), 0o755); err != nil {
			_ = os.RemoveAll(newTree)
			return nil, err
		}
		oldTree, err := swapAitoolDir(wwwrootTarget, newTree)
		if err != nil {
			_ = os.RemoveAll(newTree)
			return nil, err
		}
		rollbackInPlace = func() {
			_ = revertAitoolDirSwap(wwwrootTarget, oldTree)
			_ = restoreManifest()
		}
		cleanupAfterCommit = func() {
			_ = os.RemoveAll(oldTree)
		}
		if err := rewriteAitoolManifest(curDir, curManifest.Version, curManifest.RID, curManifest); err != nil {
			rollbackInPlace()
			return nil, err
		}
		if _, err := verifyAitoolPackageDirectory(curDir, curManifest.Version, curManifest.RID); err != nil {
			rollbackInPlace()
			return nil, err
		}
	} else {
		cliPath := filepath.Join(curDir, filepath.FromSlash(aitoolCLIEntry))
		cliRaw, err := os.ReadFile(cliPath)
		if err != nil {
			return nil, err
		}
		if err := writeAitoolFileAtomic(filepath.Join(backupDir, "aitoolcli"), cliRaw, 0o755); err != nil {
			return nil, err
		}
		f := devManifest.Files[0]
		raw, err := os.ReadFile(filepath.Join(extractDir, filepath.FromSlash(f.Path)))
		if err != nil {
			return nil, err
		}
		rollbackCli := func() {
			_ = writeAitoolFileAtomic(cliPath, cliRaw, 0o755)
			_ = restoreManifest()
		}
		rollbackInPlace = rollbackCli
		if err := writeAitoolFileAtomic(cliPath, raw, aitoolModeFromManifest(f.Mode)); err != nil {
			rollbackCli()
			return nil, err
		}
		written = append(written, f.Path)
		if err := rewriteAitoolManifest(curDir, curManifest.Version, curManifest.RID, curManifest); err != nil {
			rollbackCli()
			return nil, err
		}
		if _, err := verifyAitoolPackageDirectory(curDir, curManifest.Version, curManifest.RID); err != nil {
			rollbackCli()
			return nil, err
		}
	}
	entry := aitoolDevHistoryEntry{
		ID:        fmt.Sprintf("dev-%d", time.Now().UnixNano()),
		Scope:     scope,
		Version:   curManifest.Version,
		Action:    "inplace",
		Slot:      slot,
		BackupDir: backupDir,
		AppliedAt: time.Now().UTC().Format(time.RFC3339),
	}
	history := a.readDevHistory()
	history.Entries = append(history.Entries, entry)
	if err := a.writeDevHistory(history); err != nil {
		rollbackInPlace()
		return nil, err
	}
	committed = true
	cleanupAfterCommit()
	if report != nil {
		report(98, "in-place "+scope+" development update applied")
	}
	return map[string]any{
		"scope":     scope,
		"version":   curManifest.Version,
		"action":    "inplace",
		"slot":      slot,
		"files":     written,
		"devSlot":   true,
		"restarted": false,
	}, nil
}

// rollbackDevUpdate reverts the most recent development update (in-place file
// restore or slot switch back). It uses the same update lock and flow drain.
func (a *aitoolRuntime) rollbackDevUpdate(ctx context.Context, cfg store.Settings, report func(int, string)) (map[string]any, error) {
	if ok, _ := a.devUpdateGate(); !ok {
		return nil, errAitoolDevDisabled
	}
	if err := aitoolDevEndpointAllowed(cfg); err != nil {
		return nil, err
	}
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
	history := a.readDevHistory()
	if len(history.Entries) == 0 {
		return nil, errors.New("nothing_to_rollback")
	}
	entry := history.Entries[len(history.Entries)-1]
	if !a.drainActiveRuns(ctx, cfg, aitoolDrainTimeout) {
		return nil, errAitoolUpgradeBusy
	}
	if report != nil {
		report(40, "rolling back development update "+entry.Scope)
	}
	var result map[string]any
	revertOnHistoryFailure := func() {}
	switch entry.Action {
	case "inplace":
		curDir, curManifest, err := a.resolveCurrent()
		if err != nil {
			return nil, err
		}
		if curManifest == nil {
			return nil, errAitoolNotInstalled
		}
		if filepath.Base(curDir) != entry.Slot {
			return nil, errors.New("rollback_slot_mismatch")
		}
		manifestPath := filepath.Join(curDir, aitoolManifestFile)
		currentManifestRaw, err := os.ReadFile(manifestPath)
		if err != nil {
			return nil, err
		}
		backupManifestRaw, err := os.ReadFile(filepath.Join(entry.BackupDir, aitoolManifestFile))
		if err != nil {
			return nil, errors.New("rollback_backup_missing")
		}
		restoreCurrentManifest := func() error {
			return writeAitoolFileAtomic(manifestPath, currentManifestRaw, 0o644)
		}
		if entry.Scope == "web" {
			backupTree := filepath.Join(entry.BackupDir, "wwwroot")
			if info, statErr := os.Stat(backupTree); statErr != nil || !info.IsDir() {
				return nil, errors.New("rollback_backup_missing")
			}
			if err := os.MkdirAll(a.stagingRoot(), 0o755); err != nil {
				return nil, err
			}
			rollbackDir, err := os.MkdirTemp(a.stagingRoot(), "dev-rollback-")
			if err != nil {
				return nil, err
			}
			defer os.RemoveAll(rollbackDir)
			prepared := filepath.Join(rollbackDir, "wwwroot")
			if err := copyAitoolTree(backupTree, prepared); err != nil {
				return nil, err
			}
			target := filepath.Join(curDir, "service", "wwwroot")
			oldTree, err := swapAitoolDir(target, prepared)
			if err != nil {
				return nil, err
			}
			revertTree := func() {
				_ = revertAitoolDirSwap(target, oldTree)
				_ = restoreCurrentManifest()
			}
			revertOnHistoryFailure = revertTree
			if err := writeAitoolFileAtomic(manifestPath, backupManifestRaw, 0o644); err != nil {
				revertTree()
				return nil, err
			}
			if _, err := verifyAitoolPackageDirectory(curDir, curManifest.Version, curManifest.RID); err != nil {
				revertTree()
				return nil, err
			}
		} else {
			cliPath := filepath.Join(curDir, filepath.FromSlash(aitoolCLIEntry))
			currentCLIRaw, err := os.ReadFile(cliPath)
			if err != nil {
				return nil, err
			}
			backupCLIRaw, err := os.ReadFile(filepath.Join(entry.BackupDir, "aitoolcli"))
			if err != nil {
				return nil, errors.New("rollback_backup_missing")
			}
			restoreCLI := func(raw []byte) error {
				return writeAitoolFileAtomic(cliPath, raw, 0o755)
			}
			revertCli := func() {
				_ = restoreCLI(currentCLIRaw)
				_ = restoreCurrentManifest()
			}
			revertOnHistoryFailure = revertCli
			if err := restoreCLI(backupCLIRaw); err != nil {
				revertCli()
				return nil, err
			}
			if err := writeAitoolFileAtomic(manifestPath, backupManifestRaw, 0o644); err != nil {
				revertCli()
				return nil, err
			}
			if _, err := verifyAitoolPackageDirectory(curDir, curManifest.Version, curManifest.RID); err != nil {
				revertCli()
				return nil, err
			}
		}
		result = map[string]any{
			"scope": entry.Scope, "action": "rollback_inplace", "slot": entry.Slot,
			"version": curManifest.Version, "restarted": false,
		}
	case "switch":
		a.stopOwnedHost(cfg)
		newTarget := currentAitoolTarget(a)
		restoreNew := func() {
			if newTarget != "" {
				_ = atomicReplaceAitoolTarget(a.root, newTarget)
				healthCtx, cancel := context.WithTimeout(ctx, aitoolDevActivationWait)
				_ = aitoolDevActivationCheck(a, healthCtx, cfg, entry.Version)
				cancel()
			}
		}
		if entry.PreviousTarget != "" {
			if err := atomicReplaceAitoolTarget(a.root, entry.PreviousTarget); err != nil {
				return nil, err
			}
		} else {
			if err := os.Remove(a.currentLink()); err != nil && !os.IsNotExist(err) {
				return nil, err
			}
		}
		if entry.PreviousTarget != "" {
			removeAitoolCoreDumps(filepath.Join(a.root, entry.PreviousTarget))
			_, restoreManifest, _ := a.resolveCurrent()
			restoreVersion := ""
			if restoreManifest != nil {
				restoreVersion = restoreManifest.Version
			}
			healthCtx, healthCancel := context.WithTimeout(ctx, aitoolDevActivationWait)
			ensureErr := aitoolDevActivationCheck(a, healthCtx, cfg, restoreVersion)
			healthCancel()
			if ensureErr != nil {
				restoreNew()
				return nil, fmt.Errorf("rollback ServiceHost restore failed: %v", ensureErr)
			}
			removeAitoolCoreDumps(filepath.Join(a.root, entry.PreviousTarget))
		}
		revertSwitch := func() {
			a.stopOwnedHost(cfg)
			restoreNew()
		}
		revertOnHistoryFailure = revertSwitch
		// The retired dev slot is removed by pruneDevArtifacts once the popped
		// history has been committed, so a failed history write can still revert.
		result = map[string]any{
			"scope": entry.Scope, "action": "rollback_switch", "slot": entry.Slot,
			"restored": entry.PreviousTarget,
		}
	default:
		return nil, errors.New("unknown_history_action")
	}
	history.Entries = history.Entries[:len(history.Entries)-1]
	if err := a.writeDevHistory(history); err != nil {
		revertOnHistoryFailure()
		return nil, err
	}
	if report != nil {
		report(98, "development update rolled back")
	}
	return result, nil
}

// ---------- HTTP handlers ----------

func (s *Server) handleAitoolDevUpdateStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"status": s.aitoolRuntime().devStatus(s.Settings()),
	})
}

func (s *Server) handleAitoolDevUpdateApply(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	if ok, reason := s.aitoolRuntime().devUpdateGate(); !ok {
		writeErr(w, http.StatusForbidden, "DEV_UPDATE_DISABLED", "local development updates are disabled: "+reason)
		return
	}
	if err := aitoolDevEndpointAllowed(s.Settings()); err != nil {
		writeErr(w, http.StatusConflict, "DEV_UPDATE_EXTERNAL_HOST", "local development updates require a loopback AITool endpoint")
		return
	}
	var req struct {
		Confirm bool   `json:"confirm"`
		Scope   string `json:"scope"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to apply the staged development bundle")
		return
	}
	req.Scope = strings.TrimSpace(req.Scope)
	if !validAitoolDevScope(req.Scope) {
		writeErr(w, http.StatusBadRequest, "INVALID_SCOPE", "scope must be web, cli, service or all")
		return
	}
	scope := req.Scope
	job := s.jobs.start("aitool-dev-update", func(ctx context.Context, report func(int, string)) (any, error) {
		defer s.invalidateAgentsCache()
		res, err := s.aitoolRuntime().applyDevUpdate(ctx, s.Settings(), scope, report)
		if err != nil {
			s.audit("aitool-dev-update", scope, err.Error(), false)
			return nil, err
		}
		s.audit("aitool-dev-update", scope, fmt.Sprintf("version=%v slot=%v", res["version"], res["slot"]), true)
		s.publishAitoolShim()
		return res, nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job, "scope": scope})
}

func (s *Server) handleAitoolDevUpdateRollback(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	if ok, reason := s.aitoolRuntime().devUpdateGate(); !ok {
		writeErr(w, http.StatusForbidden, "DEV_UPDATE_DISABLED", "local development updates are disabled: "+reason)
		return
	}
	if err := aitoolDevEndpointAllowed(s.Settings()); err != nil {
		writeErr(w, http.StatusConflict, "DEV_UPDATE_EXTERNAL_HOST", "local development updates require a loopback AITool endpoint")
		return
	}
	var req struct {
		Confirm bool `json:"confirm"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to roll back the last development update")
		return
	}
	history := s.aitoolRuntime().readDevHistory()
	if len(history.Entries) == 0 {
		writeErr(w, http.StatusConflict, "NOTHING_TO_ROLLBACK", "no development update history to roll back")
		return
	}
	job := s.jobs.start("aitool-dev-rollback", func(ctx context.Context, report func(int, string)) (any, error) {
		defer s.invalidateAgentsCache()
		res, err := s.aitoolRuntime().rollbackDevUpdate(ctx, s.Settings(), report)
		if err != nil {
			s.audit("aitool-dev-rollback", "aitoolcli", err.Error(), false)
			return nil, err
		}
		s.audit("aitool-dev-rollback", "aitoolcli", fmt.Sprintf("scope=%v slot=%v", res["scope"], res["slot"]), true)
		s.publishAitoolShim()
		return res, nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}

var _ = io.EOF
