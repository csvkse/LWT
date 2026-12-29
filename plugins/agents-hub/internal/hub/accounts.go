package hub

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"linuxwebtool.local/agents-hub/internal/interop"
	"linuxwebtool.local/agents-hub/internal/provider"
	"linuxwebtool.local/agents-hub/internal/store"
)

const (
	accountSnapshotMetaFile = "manifest.json"
	accountSnapshotFormat   = 1
	maxAccountFileBytes     = 1 << 20
	accountStagingMaxAge    = 24 * time.Hour
)

var accountIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

var errAccountSnapshotMissing = errors.New("account snapshot missing")
var errAccountSnapshotInvalid = errors.New("account snapshot invalid")

// accountAgents is the stable list of CLIs that support official subscription
// account snapshots. Phase 0 established that all four support isolated login
// staging through per-agent environment variables.
var accountAgents = []string{provider.AgentClaude, provider.AgentCodex, provider.AgentCmdc, provider.AgentAgy}

// accountCredentialFile maps one whitelisted credential file to its snapshot
// name, canonical target relative to an agent home, and staging location.
type accountCredentialFile struct {
	Name         string
	TargetParts  []string
	StagingParts []string
}

// agyCredentialFilename is the file-backed Google OAuth token written by agy
// 1.6.0 when no OS keyring/D-Bus session is available (Alpine and Ubuntu
// containers included). `antigravity-oauth-token-unified-session` is a 0-byte
// active-session marker file that agy checks alongside the token (ensured when
// writing the token, not captured as secret bytes). env.sh holds only Provider
// API keys, so neither is a credential snapshot target.
const agyCredentialFilename = "antigravity-oauth-token-unified"
const agySessionMarkerFilename = "antigravity-oauth-token-unified-session"

// agyTokenCandidates is the exact whitelist inside
// ~/.gemini/antigravity-cli/. Verified on ProdForDev70: a real Google OAuth
// login produces a JSON object at this path (keys: token, auth_method,
// unified, id_token_email).
var agyTokenCandidates = []string{agyCredentialFilename}

func accountAgentSupported(agent string) bool {
	for _, candidate := range accountAgents {
		if candidate == agent {
			return true
		}
	}
	return false
}

func accountWhitelist(agent string) []accountCredentialFile {
	switch agent {
	case provider.AgentClaude:
		return []accountCredentialFile{{
			Name:         ".credentials.json",
			TargetParts:  []string{".claude", ".credentials.json"},
			StagingParts: []string{".credentials.json"},
		}}
	case provider.AgentCodex:
		return []accountCredentialFile{{
			Name:         "auth.json",
			TargetParts:  []string{".codex", "auth.json"},
			StagingParts: []string{"auth.json"},
		}}
	case provider.AgentCmdc:
		return []accountCredentialFile{{
			Name:         "auth.json",
			TargetParts:  []string{".commandcode", "auth.json"},
			StagingParts: []string{".commandcode", "auth.json"},
		}}
	case provider.AgentAgy:
		out := make([]accountCredentialFile, 0, len(agyTokenCandidates))
		for _, name := range agyTokenCandidates {
			out = append(out, accountCredentialFile{
				Name:         name,
				TargetParts:  []string{".gemini", "antigravity-cli", name},
				StagingParts: []string{".gemini", "antigravity-cli", name},
			})
		}
		return out
	}
	return nil
}

func accountAllowedNames(agent string) map[string]bool {
	names := map[string]bool{}
	for _, file := range accountWhitelist(agent) {
		names[file.Name] = true
	}
	return names
}

func accountCredentialOrder(agent string) []string {
	files := accountWhitelist(agent)
	out := make([]string, 0, len(files))
	for _, file := range files {
		out = append(out, file.Name)
	}
	return out
}

func accountAgentHome() string {
	home := agentHomeDir()
	if home == "" {
		home = "/root"
	}
	return home
}

// ---------- errors ----------

type accountAPIError struct {
	Status  int
	Code    string
	Message string
	Extra   map[string]any
}

func (e *accountAPIError) Error() string { return e.Code + ": " + e.Message }

func accountErr(status int, code, message string, extra map[string]any) error {
	return &accountAPIError{Status: status, Code: code, Message: message, Extra: extra}
}

func writeAccountError(w http.ResponseWriter, err error) {
	var apiErr *accountAPIError
	if errors.As(err, &apiErr) {
		body := map[string]any{"ok": false, "code": apiErr.Code, "error": apiErr.Message}
		for key, value := range apiErr.Extra {
			if _, exists := body[key]; !exists {
				body[key] = value
			}
		}
		writeJSON(w, apiErr.Status, body)
		return
	}
	writeErr(w, http.StatusInternalServerError, "ACCOUNT_OPERATION_FAILED", err.Error())
}

// ---------- path helpers ----------

func joinAccountPath(root string, parts ...string) (string, error) {
	all := append([]string{root}, parts...)
	joined := filepath.Join(all...)
	rel, err := filepath.Rel(root, joined)
	if err != nil {
		return "", fmt.Errorf("invalid account path")
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("account path escapes its root")
	}
	return joined, nil
}

func (s *Server) accountSnapshotsRoot() string {
	return filepath.Join(s.store.Dir(), "account-snapshots")
}

func (s *Server) accountStagingRoot() string {
	return filepath.Join(s.store.Dir(), "account-staging")
}

func ensureAccountDir0700(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.Chmod(dir, 0o700)
}

func checkAccountNoSymlink(path string) error {
	for current := path; ; current = filepath.Dir(current) {
		info, err := os.Lstat(current)
		if err == nil && info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("credential path traverses a symbolic link")
		}
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		if filepath.Dir(current) == current {
			break
		}
	}
	return nil
}

func validateAccountTargetPath(path string, allowed map[string]bool) error {
	if !filepath.IsAbs(path) {
		return fmt.Errorf("credential target path must be absolute")
	}
	if !allowed[filepath.Base(path)] {
		return fmt.Errorf("credential target path is not whitelisted")
	}
	return checkAccountNoSymlink(path)
}

func writeAccountFile0600(path string, content []byte) error {
	if err := os.WriteFile(path, content, 0o600); err != nil {
		return err
	}
	return os.Chmod(path, 0o600)
}

// writeAccountTargetAtomic replaces one credential target via a temp file in
// the same directory. New parent directories are created 0700; existing
// directories keep their permissions.
func writeAccountTargetAtomic(path string, content []byte, allowed map[string]bool) error {
	if err := validateAccountTargetPath(path, allowed); err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".account-*.tmp")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err := tmp.Write(content); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(name, 0o600); err != nil {
		return err
	}
	if err := os.Rename(name, path); err != nil {
		return err
	}
	if filepath.Base(path) == agyCredentialFilename {
		ensureAgySessionMarker(path)
	}
	return nil
}

// ensureAgySessionMarker creates the sibling 0-byte session marker file that
// agy requires to recognize a synced file-backed OAuth token in a fresh HOME.
func ensureAgySessionMarker(tokenPath string) {
	marker := filepath.Join(filepath.Dir(tokenPath), agySessionMarkerFilename)
	if err := checkAccountNoSymlink(marker); err != nil {
		return
	}
	if _, err := os.Lstat(marker); err == nil {
		return
	}
	f, err := os.OpenFile(marker, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	_ = f.Close()
	_ = os.Chmod(marker, 0o600)
}

func removeAccountTarget(path string, allowed map[string]bool) error {
	if err := validateAccountTargetPath(path, allowed); err != nil {
		return err
	}
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// ---------- target resolution ----------

type accountTargetFile struct {
	Path   string
	Name   string
	Mirror bool
}

func (s *Server) accountMirrorHome() string {
	volume := strings.TrimSpace(s.resolveCloudcliVolume(s.Settings()))
	if volume == "" {
		return ""
	}
	cloudHome := filepath.Join(volume, "home")
	if info, err := os.Stat(cloudHome); err != nil || !info.IsDir() {
		return ""
	}
	return cloudHome
}

// accountPaseoMirrorHome resolves the Paseo workbench HOME. Paseo launches
// agents with HOME=<paseo volume>/home, so agy reads and writes its OAuth token
// there rather than in /root or CloudCLI's home. Resolution follows the
// platform-projected volume variables and LWT_VOLUMES_ROOT instead of a single
// distro path.
func (s *Server) accountPaseoMirrorHome() string {
	return s.resolveSiblingVolumeHome("paseo", "LWT_VOLUME_PASEO")
}

// accountOrcaMirrorHome resolves the Orca workbench HOME, mirroring Paseo's
// resolution and explicit LWT_VOLUMES_ROOT isolation rules.
func (s *Server) accountOrcaMirrorHome() string {
	return s.resolveSiblingVolumeHome("orca", "LWT_VOLUME_ORCA")
}

// accountOrcaCodexRuntimeHome resolves Orca's internal per-terminal CODEX_HOME
// (<orcaVolume>/data/codex-runtime-home/home) when present.
func (s *Server) accountOrcaCodexRuntimeHome() string {
	orcaHome := s.accountOrcaMirrorHome()
	if orcaHome == "" {
		return ""
	}
	candidate := filepath.Join(filepath.Dir(orcaHome), "data", "codex-runtime-home", "home")
	if info, err := os.Stat(candidate); err == nil && info.IsDir() {
		return candidate
	}
	return ""
}

// accountMirrorHomes returns every non-primary home that reads the agent's
// credential file. CloudCLI is shared by all agents; agy additionally runs
// inside Paseo and Orca with their own HOMEs, so its OAuth token must stay in sync there.
func (s *Server) accountMirrorHomes(agent string) []string {
	var homes []string
	add := func(home string) {
		home = strings.TrimSpace(home)
		if home == "" {
			return
		}
		clean := filepath.Clean(home)
		for _, existing := range homes {
			if existing == clean {
				return
			}
		}
		homes = append(homes, clean)
	}
	add(s.accountMirrorHome())
	if agent == provider.AgentAgy {
		add(s.accountPaseoMirrorHome())
		add(s.accountOrcaMirrorHome())
	}
	return homes
}

// accountCredentialHomes lists the primary home plus every resolved mirror
// home for an agent, used to inspect active login state without leaking bytes.
func (s *Server) accountCredentialHomes(agent string) []string {
	homes := []string{filepath.Clean(accountAgentHome())}
	for _, home := range s.accountMirrorHomes(agent) {
		for _, existing := range homes {
			if existing == home {
				goto next
			}
		}
		homes = append(homes, home)
	next:
	}
	return homes
}

// accountTargetPaths lists every canonical credential path for an agent. It
// intentionally ignores settings.providerTargets so a provider override cannot
// redirect credentials to an unexpected location.
func (s *Server) accountTargetPaths(agent string, names []string) ([]accountTargetFile, error) {
	if !accountAgentSupported(agent) {
		return nil, fmt.Errorf("unsupported account agent %q", agent)
	}
	files := accountWhitelist(agent)
	if len(names) > 0 {
		wanted := map[string]bool{}
		for _, name := range names {
			wanted[name] = true
		}
		selected := make([]accountCredentialFile, 0, len(files))
		for _, file := range files {
			if wanted[file.Name] {
				selected = append(selected, file)
			}
		}
		files = selected
	}
	home := accountAgentHome()
	mirrorHomes := s.accountMirrorHomes(agent)

	primary := make([]accountTargetFile, 0, len(files))
	mirrors := make([]accountTargetFile, 0, len(files)*len(mirrorHomes))
	for _, file := range files {
		primaryPath := filepath.Join(append([]string{home}, file.TargetParts...)...)
		primary = append(primary, accountTargetFile{Path: primaryPath, Name: file.Name})
		for _, mirrorHome := range mirrorHomes {
			mirrorPath := filepath.Join(append([]string{mirrorHome}, file.TargetParts...)...)
			if filepath.Clean(mirrorPath) == filepath.Clean(primaryPath) {
				continue
			}
			if agent == provider.AgentCmdc {
				// Paseo links its cmdc auth.json to the canonical home copy. A
				// symlink already follows the primary write; only mirror when the
				// cloud copy is a real regular file.
				info, err := os.Lstat(mirrorPath)
				if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
					continue
				}
			}
			mirrors = append(mirrors, accountTargetFile{Path: mirrorPath, Name: file.Name, Mirror: true})
		}
		if agent == provider.AgentCodex && file.Name == "auth.json" {
			if orcaCodexHome := s.accountOrcaCodexRuntimeHome(); orcaCodexHome != "" {
				orcaAuth := filepath.Join(orcaCodexHome, "auth.json")
				if filepath.Clean(orcaAuth) != filepath.Clean(primaryPath) {
					mirrors = append(mirrors, accountTargetFile{Path: orcaAuth, Name: file.Name, Mirror: true})
				}
			}
		}
	}
	return append(primary, mirrors...), nil
}

// ---------- credential and snapshot validation ----------

func validateCredentialBytes(data []byte) error {
	if len(data) == 0 {
		return fmt.Errorf("credential file is empty")
	}
	if len(data) > maxAccountFileBytes {
		return fmt.Errorf("credential file exceeds the 1 MiB limit")
	}
	var doc map[string]any
	if err := json.Unmarshal(data, &doc); err != nil || doc == nil {
		return fmt.Errorf("credential file must be a JSON object")
	}
	return nil
}

// isStructuredAgyCredential reports whether an agy OAuth file holds a nested
// `token` object (real Google OAuth login) rather than a bare stub or empty
// object such as `{"token":"..."}` or `{}`.
func isStructuredAgyCredential(data []byte) bool {
	var parsed map[string]any
	if err := json.Unmarshal(data, &parsed); err != nil {
		return false
	}
	tok, ok := parsed["token"].(map[string]any)
	return ok && len(tok) > 0
}

// isStructuredCodexCredential reports whether a codex auth.json carries real
// ChatGPT OAuth tokens rather than a standalone API key.
func isStructuredCodexCredential(data []byte) bool {
	var parsed map[string]any
	if err := json.Unmarshal(data, &parsed); err != nil {
		return false
	}
	if mode, _ := parsed["auth_mode"].(string); mode != "chatgpt" {
		return false
	}
	tokens, ok := parsed["tokens"].(map[string]any)
	if !ok || len(tokens) == 0 {
		return false
	}
	access, _ := tokens["access_token"].(string)
	refresh, _ := tokens["refresh_token"].(string)
	return strings.TrimSpace(access) != "" || strings.TrimSpace(refresh) != ""
}

// isStructuredClaudeCredential reports whether a Claude .credentials.json
// holds a real claudeAiOauth object with an access or refresh token.
func isStructuredClaudeCredential(data []byte) bool {
	var parsed map[string]any
	if err := json.Unmarshal(data, &parsed); err != nil {
		return false
	}
	oauth, ok := parsed["claudeAiOauth"].(map[string]any)
	if !ok || len(oauth) == 0 {
		return false
	}
	access, _ := oauth["accessToken"].(string)
	refresh, _ := oauth["refreshToken"].(string)
	return strings.TrimSpace(access) != "" || strings.TrimSpace(refresh) != ""
}

// isStructuredAccountFile assigns the higher quality tier to full OAuth
// credential shapes over bare API-key/stub files.
func isStructuredAccountFile(agent, name string, data []byte) bool {
	switch agent {
	case provider.AgentClaude:
		return name == ".credentials.json" && isStructuredClaudeCredential(data)
	case provider.AgentAgy:
		return name == agyCredentialFilename && isStructuredAgyCredential(data)
	case provider.AgentCodex:
		return name == "auth.json" && isStructuredCodexCredential(data)
	default:
		return false
	}
}

// credentialEmbeddedTime extracts a refresh/expiry timestamp embedded
// inside an OAuth credential payload when present.
func credentialEmbeddedTime(agent, name string, data []byte) time.Time {
	var parsed map[string]any
	if err := json.Unmarshal(data, &parsed); err != nil {
		return time.Time{}
	}
	parse := func(v any) time.Time {
		switch x := v.(type) {
		case string:
			s := strings.TrimSpace(x)
			if s == "" {
				return time.Time{}
			}
			if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
				return t
			}
			if t, err := time.Parse(time.RFC3339, s); err == nil {
				return t
			}
		case float64:
			if x <= 0 {
				return time.Time{}
			}
			// Claude expiresAt uses Unix epoch milliseconds; treat >= 1e12 as ms.
			if x >= 1e12 {
				return time.UnixMilli(int64(x))
			}
			return time.Unix(int64(x), 0)
		}
		return time.Time{}
	}
	switch agent {
	case provider.AgentClaude:
		if name != ".credentials.json" {
			return time.Time{}
		}
		if oauth, ok := parsed["claudeAiOauth"].(map[string]any); ok {
			return parse(oauth["expiresAt"])
		}
	case provider.AgentAgy:
		if name != agyCredentialFilename {
			return time.Time{}
		}
		if t := parse(parsed["expiry"]); !t.IsZero() {
			return t
		}
		if tok, ok := parsed["token"].(map[string]any); ok {
			return parse(tok["expiry"])
		}
	case provider.AgentCodex:
		if name == "auth.json" {
			return parse(parsed["last_refresh"])
		}
	}
	return time.Time{}
}

// isBetterAccountCandidate chooses between two valid credential payloads:
// structured OAuth always beats stubs/bare keys; within the same tier,
// embedded expiry/last_refresh wins before falling back to file ModTime.
func isBetterAccountCandidate(agent, name string, candData []byte, candMod time.Time, curData []byte, curMod time.Time) bool {
	if len(curData) == 0 {
		return len(candData) > 0
	}
	candStruct := isStructuredAccountFile(agent, name, candData)
	curStruct := isStructuredAccountFile(agent, name, curData)
	if candStruct != curStruct {
		return candStruct
	}
	candEmb := credentialEmbeddedTime(agent, name, candData)
	curEmb := credentialEmbeddedTime(agent, name, curData)
	if !candEmb.IsZero() && !curEmb.IsZero() && !candEmb.Equal(curEmb) {
		return candEmb.After(curEmb)
	}
	if !candMod.IsZero() && !curMod.IsZero() && !candMod.Equal(curMod) {
		return candMod.After(curMod)
	}
	return false
}

// readSourceCredential reads a whitelisted credential source file. It returns
// (nil, false, nil) when the file does not exist.
func readSourceCredential(path string, allowed map[string]bool) ([]byte, bool, error) {
	if err := validateAccountTargetPath(path, allowed); err != nil {
		return nil, false, err
	}
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, false, fmt.Errorf("credential source %s is not a regular file", path)
	}
	if info.Size() > maxAccountFileBytes {
		return nil, false, fmt.Errorf("credential source %s exceeds the 1 MiB limit", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, false, err
	}
	if err := validateCredentialBytes(data); err != nil {
		return nil, false, fmt.Errorf("%s: %w", path, err)
	}
	return data, true, nil
}

func sha256Hex(data []byte) string {
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func (s *Server) targetFingerprint(path string, allowed map[string]bool) (string, error) {
	if err := validateAccountTargetPath(path, allowed); err != nil {
		return "", err
	}
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return "missing", nil
	}
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return "", fmt.Errorf("credential target %s is not a regular file", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return providerFingerprint(data), nil
}

type accountManifest struct {
	Version      int                   `json:"version"`
	Agent        string                `json:"agent"`
	AccountID    string                `json:"accountId"`
	CapturedFrom string                `json:"capturedFrom"`
	CapturedAt   string                `json:"capturedAt"`
	Files        []accountManifestFile `json:"files"`
}

type accountManifestFile struct {
	Name   string `json:"name"`
	Size   int    `json:"size"`
	SHA256 string `json:"sha256"`
}

func (s *Server) writeAccountSnapshot(agent, id, source string, files map[string][]byte) error {
	if !accountAgentSupported(agent) {
		return fmt.Errorf("unsupported account agent %q", agent)
	}
	if !accountIDPattern.MatchString(id) {
		return fmt.Errorf("invalid account id")
	}
	allowed := accountAllowedNames(agent)
	if len(files) == 0 {
		return fmt.Errorf("no credential files to snapshot")
	}
	names := make([]string, 0, len(files))
	for name, data := range files {
		if !allowed[name] || filepath.Base(name) != name || strings.ContainsAny(name, `/\`) {
			return fmt.Errorf("credential file is not whitelisted")
		}
		if err := validateCredentialBytes(data); err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		names = append(names, name)
	}
	sort.Strings(names)

	root := s.accountSnapshotsRoot()
	if err := ensureAccountDir0700(root); err != nil {
		return err
	}
	agentDir, err := joinAccountPath(root, agent)
	if err != nil {
		return err
	}
	if err := ensureAccountDir0700(agentDir); err != nil {
		return err
	}
	tmpDir, err := os.MkdirTemp(agentDir, ".snapshot-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmpDir)

	manifest := accountManifest{
		Version:      accountSnapshotFormat,
		Agent:        agent,
		AccountID:    id,
		CapturedFrom: source,
		CapturedAt:   nowRFC3339(),
		Files:        make([]accountManifestFile, 0, len(names)),
	}
	for _, name := range names {
		data := files[name]
		if err := writeAccountFile0600(filepath.Join(tmpDir, name), data); err != nil {
			return err
		}
		manifest.Files = append(manifest.Files, accountManifestFile{
			Name:   name,
			Size:   len(data),
			SHA256: sha256Hex(data),
		})
	}
	rawManifest, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	if err := writeAccountFile0600(filepath.Join(tmpDir, accountSnapshotMetaFile), rawManifest); err != nil {
		return err
	}
	if err := os.Chmod(tmpDir, 0o700); err != nil {
		return err
	}

	final, err := joinAccountPath(agentDir, id)
	if err != nil {
		return err
	}
	backup := ""
	if _, err := os.Lstat(final); err == nil {
		backup = final + ".old-" + randomID("b")
		if err := os.Rename(final, backup); err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	if err := os.Rename(tmpDir, final); err != nil {
		if backup != "" {
			_ = os.Rename(backup, final)
		}
		return err
	}
	_ = os.Chmod(final, 0o700)
	if backup != "" {
		_ = os.RemoveAll(backup)
	}
	return nil
}

func (s *Server) loadAccountSnapshot(agent, id string) (map[string][]byte, []string, error) {
	if !accountAgentSupported(agent) || !accountIDPattern.MatchString(id) {
		return nil, nil, errAccountSnapshotMissing
	}
	root := s.accountSnapshotsRoot()
	agentDir, err := joinAccountPath(root, agent)
	if err != nil {
		return nil, nil, errAccountSnapshotMissing
	}
	accountDir, err := joinAccountPath(agentDir, id)
	if err != nil {
		return nil, nil, errAccountSnapshotMissing
	}
	manifestPath := filepath.Join(accountDir, accountSnapshotMetaFile)
	info, err := os.Lstat(manifestPath)
	if os.IsNotExist(err) {
		return nil, nil, errAccountSnapshotMissing
	}
	if err != nil {
		return nil, nil, errAccountSnapshotInvalid
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, nil, errAccountSnapshotInvalid
	}
	rawManifest, err := os.ReadFile(manifestPath)
	if err != nil {
		return nil, nil, errAccountSnapshotInvalid
	}
	var manifest accountManifest
	if err := json.Unmarshal(rawManifest, &manifest); err != nil {
		return nil, nil, errAccountSnapshotInvalid
	}
	if manifest.Version != accountSnapshotFormat || manifest.Agent != agent ||
		(manifest.AccountID != "" && manifest.AccountID != id) || len(manifest.Files) == 0 {
		return nil, nil, errAccountSnapshotInvalid
	}
	allowed := accountAllowedNames(agent)
	files := make(map[string][]byte, len(manifest.Files))
	names := make([]string, 0, len(manifest.Files))
	for _, entry := range manifest.Files {
		if !allowed[entry.Name] || filepath.Base(entry.Name) != entry.Name || strings.ContainsAny(entry.Name, `/\`) {
			return nil, nil, errAccountSnapshotInvalid
		}
		if _, dup := files[entry.Name]; dup {
			return nil, nil, errAccountSnapshotInvalid
		}
		path, err := joinAccountPath(accountDir, entry.Name)
		if err != nil {
			return nil, nil, errAccountSnapshotInvalid
		}
		info, err := os.Lstat(path)
		if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return nil, nil, errAccountSnapshotInvalid
		}
		data, err := os.ReadFile(path)
		if err != nil || len(data) != entry.Size || sha256Hex(data) != entry.SHA256 {
			return nil, nil, errAccountSnapshotInvalid
		}
		if err := validateCredentialBytes(data); err != nil {
			return nil, nil, errAccountSnapshotInvalid
		}
		files[entry.Name] = data
		names = append(names, entry.Name)
	}
	sort.Strings(names)
	return files, names, nil
}

// ---------- state helpers ----------

func findAccount(state store.AccountsState, id string) (store.Account, int, bool) {
	for i, account := range state.Accounts {
		if account.ID == id {
			return account, i, true
		}
	}
	return store.Account{}, -1, false
}

func providerActiveForAgent(cfg store.Settings, agent string) bool {
	if strings.TrimSpace(cfg.ActiveByAgent[agent]) != "" {
		return true
	}
	if cfg.ActiveProvider != "" {
		if profile, ok := findProfile(cfg, cfg.ActiveProvider); ok {
			for _, target := range profile.Agents {
				if target == agent {
					return true
				}
			}
		}
	}
	return false
}

func (s *Server) accountRecoveryPending(agent string) bool {
	records, err := s.store.LoadAccountRecovery()
	if err != nil {
		return true
	}
	return records[agent].Pending
}

func (s *Server) accountGuardsLocked(cfg store.Settings, agent string) error {
	if providerActiveForAgent(cfg, agent) {
		return accountErr(http.StatusConflict, "PROVIDER_ACTIVE",
			"deactivate the active provider for "+agent+" before managing official subscription accounts", nil)
	}
	providerRecords, err := s.store.LoadProviderRecovery()
	if err != nil {
		return err
	}
	if providerRecords[agent].Pending {
		return accountErr(http.StatusConflict, "RECOVERY_PENDING",
			"provider recovery is pending; inspect the target before continuing", nil)
	}
	accountRecords, err := s.store.LoadAccountRecovery()
	if err != nil {
		return err
	}
	if accountRecords[agent].Pending {
		return accountErr(http.StatusConflict, "RECOVERY_PENDING",
			"account recovery is pending; roll back or inspect the target before continuing", nil)
	}
	return nil
}

func (s *Server) accountDriftPathsLocked(state store.AccountsState, agent string) ([]string, error) {
	activeID := strings.TrimSpace(state.ActiveByAgent[agent])
	if activeID == "" {
		return nil, nil
	}
	account, _, ok := findAccount(state, activeID)
	if !ok || len(account.Applied) == 0 {
		return nil, nil
	}
	var names []string
	if _, snapshotNames, err := s.loadAccountSnapshot(agent, activeID); err == nil {
		names = snapshotNames
	}
	targets, err := s.accountTargetPaths(agent, names)
	if err != nil {
		return nil, err
	}
	allowed := accountAllowedNames(agent)
	drift := make([]string, 0)
	for _, target := range targets {
		expected, recorded := account.Applied[target.Path]
		if !recorded {
			expected = "missing"
		}
		current, err := s.targetFingerprint(target.Path, allowed)
		if err != nil {
			return nil, err
		}
		if current != expected {
			drift = append(drift, target.Path)
		}
	}
	sort.Strings(drift)
	return drift, nil
}

// accountOutOfSyncPathsLocked lists any resolved target paths whose current
// file fingerprint does not match the active account's saved snapshot. Unlike
// drift (which compares against recorded applied baselines), this catches
// mirror homes (such as Paseo or CloudCLI) that were already divergent when
// the active login was captured.
func (s *Server) accountOutOfSyncPathsLocked(state store.AccountsState, agent string) []string {
	activeID := strings.TrimSpace(state.ActiveByAgent[agent])
	if activeID == "" {
		return []string{}
	}
	files, names, err := s.loadAccountSnapshot(agent, activeID)
	if err != nil || len(names) == 0 {
		return []string{}
	}
	targets, err := s.accountTargetPaths(agent, names)
	if err != nil {
		return []string{}
	}
	allowed := accountAllowedNames(agent)
	out := make([]string, 0)
	for _, target := range targets {
		data, ok := files[target.Name]
		if !ok {
			continue
		}
		current, fpErr := s.targetFingerprint(target.Path, allowed)
		if fpErr != nil || current != sha256Hex(data) {
			out = append(out, target.Path)
		}
	}
	sort.Strings(out)
	return out
}

// ReconcileActiveAccountMirrors converges credential files across the active
// snapshot and every canonical home (operator, CloudCLI, Paseo, Orca).
// Among valid regular files, the highest-quality (structured OAuth over bare
// key/stub) and freshest (embedded expiry/last_refresh, then ModTime) copy wins
// and propagates to stale/missing/corrupt mirrors. When a live rotated token
// beats the stored snapshot, the snapshot is updated atomically so future
// restarts never regress to an expired token.
func (s *Server) ReconcileActiveAccountMirrors() {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()

	state, err := s.store.LoadAccounts()
	if err != nil {
		return
	}
	accountRecovery, err := s.store.LoadAccountRecovery()
	if err != nil {
		return
	}
	providerRecovery, err := s.store.LoadProviderRecovery()
	if err != nil {
		return
	}
	cfg := s.Settings()
	for _, agent := range accountAgents {
		activeID := strings.TrimSpace(state.ActiveByAgent[agent])
		if activeID == "" || accountRecovery[agent].Pending || providerRecovery[agent].Pending {
			continue
		}
		// Never overwrite a custom API-key provider configuration with an old
		// subscription snapshot for codex.
		if agent == provider.AgentCodex && strings.TrimSpace(cfg.ActiveByAgent[agent]) != "" {
			continue
		}
		files, names, err := s.loadAccountSnapshot(agent, activeID)
		if err != nil || len(names) == 0 {
			continue
		}
		var snapshotMtime time.Time
		if manifestPath, err := joinAccountPath(s.accountSnapshotsRoot(), agent, activeID, accountSnapshotMetaFile); err == nil {
			if info, statErr := os.Stat(manifestPath); statErr == nil {
				snapshotMtime = info.ModTime()
			}
		}
		targets, err := s.accountTargetPaths(agent, names)
		if err != nil {
			continue
		}
		allowed := accountAllowedNames(agent)

		byName := map[string][]accountTargetFile{}
		for _, target := range targets {
			byName[target.Name] = append(byName[target.Name], target)
		}

		snapshotUpdated := false
		updatedFiles := make(map[string][]byte, len(files))
		for k, v := range files {
			updatedFiles[k] = v
		}

		for _, name := range names {
			snapData := files[name]
			if len(snapData) == 0 {
				continue
			}
			winnerData := snapData
			winnerMod := snapshotMtime
			winnerFromLive := false
			group := byName[name]
			existingByPath := make(map[string][]byte, len(group))
			modByPath := make(map[string]time.Time, len(group))
			validByPath := make(map[string]bool, len(group))

			snapIdentity := credentialEmailHash(agent, name, snapData)
			for _, target := range group {
				if err := checkAccountNoSymlink(target.Path); err != nil {
					continue
				}
				info, statErr := os.Lstat(target.Path)
				if statErr != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
					continue
				}
				existing, readErr := os.ReadFile(target.Path)
				if readErr != nil || len(existing) == 0 || validateCredentialBytes(existing) != nil {
					continue
				}
				existingByPath[target.Path] = existing
				modByPath[target.Path] = info.ModTime()
				validByPath[target.Path] = true
				// Only promote a live copy to cross-home winner / snapshot when
				// it is a full structured OAuth payload belonging to the SAME
				// account identity. A stale resident process (e.g. Paseo agy acp
				// or codex app-server) writing back a previous account's token
				// must never overwrite the active account; instead it will be
				// healed below with the active snapshot.
				liveIdentity := credentialEmailHash(agent, name, existing)
				sameIdentity := snapIdentity == "" || liveIdentity == "" || snapIdentity == liveIdentity
				if sameIdentity && isStructuredAccountFile(agent, name, existing) &&
					isBetterAccountCandidate(agent, name, existing, info.ModTime(), winnerData, winnerMod) {
					winnerData = existing
					winnerMod = info.ModTime()
					winnerFromLive = true
				}
			}

			winnerHash := sha256Hex(winnerData)
			winnerIsStruct := isStructuredAccountFile(agent, name, winnerData)
			for _, target := range group {
				if err := checkAccountNoSymlink(target.Path); err != nil {
					continue
				}
				if validByPath[target.Path] {
					existing := existingByPath[target.Path]
					if sha256Hex(existing) == winnerHash {
						if filepath.Base(target.Path) == agyCredentialFilename {
							ensureAgySessionMarker(target.Path)
						}
						continue
					}
					existingIsStruct := isStructuredAccountFile(agent, name, existing)
					// Preserve a valid non-structured mirror whose ModTime is
					// strictly newer than the snapshot (unless winner is a
					// structured OAuth payload that supersedes a stub/bare key).
					if !winnerIsStruct && !existingIsStruct && !snapshotMtime.IsZero() && !snapshotMtime.After(modByPath[target.Path]) {
						continue
					}
				}
				info, statErr := os.Lstat(target.Path)
				if statErr == nil && (!info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0) {
					continue
				}
				_ = writeAccountTargetAtomic(target.Path, winnerData, allowed)
			}

			if winnerFromLive && sha256Hex(snapData) != winnerHash {
				updatedFiles[name] = winnerData
				snapshotUpdated = true
			}
		}

		if snapshotUpdated {
			_ = s.writeAccountSnapshot(agent, activeID, "reconcile", updatedFiles)
		}
	}
}

// agyCredentialMode reports the active agy login shape without reading or
// returning credential values: "oauth" (file-backed token present),
// "api-key" (env.sh contains GEMINI_API_KEY) or "missing".
func (s *Server) agyCredentialMode() string {
	allowed := accountAllowedNames(provider.AgentAgy)
	tokenPath := filepath.Join(".gemini", "antigravity-cli", agyCredentialFilename)
	envPath := filepath.Join(".gemini", "antigravity-cli", "env.sh")
	apiKey := false
	for _, home := range s.accountCredentialHomes(provider.AgentAgy) {
		if data, exists, err := readSourceCredential(filepath.Join(home, tokenPath), allowed); err == nil && exists && len(data) > 0 {
			return "oauth"
		}
		if raw, err := os.ReadFile(filepath.Join(home, envPath)); err == nil && strings.Contains(string(raw), "GEMINI_API_KEY") {
			apiKey = true
		}
	}
	if apiKey {
		return "api-key"
	}
	return "missing"
}

// agyMissingCredentialError explains why agy has no file-based OAuth token and
// distinguishes Gemini API-key mode from a plain signed-out state.
func (s *Server) agyMissingCredentialError(staging bool, stagingDir string) error {
	homes := []string{stagingDir}
	if !staging {
		homes = s.accountCredentialHomes(provider.AgentAgy)
	}
	apiKey := false
	for _, home := range homes {
		if home == "" {
			continue
		}
		envPath := filepath.Join(home, ".gemini", "antigravity-cli", "env.sh")
		if raw, err := os.ReadFile(envPath); err == nil && strings.Contains(string(raw), "GEMINI_API_KEY") {
			apiKey = true
			break
		}
	}
	message := "no file-based OAuth credential found for agy; expected .gemini/antigravity-cli/" + agyCredentialFilename +
		" under HOME or a Paseo/CloudCLI workbench home. Run agy login --no-browser and verify agy login --status reports Google OAuth."
	if staging {
		message = "no file-based OAuth credential found for agy in the login staging session; expected .gemini/antigravity-cli/" +
			agyCredentialFilename + ". Verify the staged agy login completed with Google OAuth."
	}
	mode := "missing"
	if apiKey {
		mode = "api-key"
		message = "agy is in Gemini API key mode (GEMINI_API_KEY in env.sh), not file-based Google OAuth; API-key mode is not supported as an official subscription snapshot. Disable the provider or remove env.sh, then run agy login --no-browser."
	}
	return accountErr(http.StatusConflict, "ACCOUNT_NO_CREDENTIALS", message, map[string]any{
		"agent":          provider.AgentAgy,
		"credentialMode": mode,
		"expectedFiles":  accountCredentialOrder(provider.AgentAgy),
	})
}

func (s *Server) captureCredentialsFromActive(agent string) (map[string][]byte, error) {
	allowed := accountAllowedNames(agent)
	files := accountWhitelist(agent)
	targets, err := s.accountTargetPaths(agent, nil)
	if err != nil {
		return nil, accountErr(http.StatusInternalServerError, "TARGET_RESOLVE_FAILED", err.Error(), nil)
	}
	captured := map[string][]byte{}
	for _, file := range files {
		var bestData []byte
		var bestMod time.Time
		found := false
		for _, target := range targets {
			if target.Name != file.Name {
				continue
			}
			data, exists, err := readSourceCredential(target.Path, allowed)
			if err != nil {
				return nil, accountErr(http.StatusConflict, "ACCOUNT_CAPTURE_FAILED", err.Error(), nil)
			}
			if !exists {
				continue
			}
			var mod time.Time
			if info, statErr := os.Lstat(target.Path); statErr == nil {
				mod = info.ModTime()
			}
			if !found || isBetterAccountCandidate(agent, file.Name, data, mod, bestData, bestMod) {
				bestData = data
				bestMod = mod
				found = true
			}
		}
		if !found {
			if agent == provider.AgentAgy {
				continue
			}
			path := filepath.Join(append([]string{accountAgentHome()}, file.TargetParts...)...)
			return nil, accountErr(http.StatusConflict, "ACCOUNT_NO_CREDENTIALS",
				"no active credential file found at "+path, nil)
		}
		captured[file.Name] = bestData
	}
	if len(captured) == 0 {
		if agent == provider.AgentAgy {
			return nil, s.agyMissingCredentialError(false, "")
		}
		return nil, accountErr(http.StatusConflict, "ACCOUNT_NO_CREDENTIALS",
			"no active credential file found for "+agent, nil)
	}
	return captured, nil
}

func (s *Server) stagingDirFor(agent, id string) (string, error) {
	root := s.accountStagingRoot()
	agentDir, err := joinAccountPath(root, agent)
	if err != nil {
		return "", err
	}
	dir, err := joinAccountPath(agentDir, id)
	if err != nil {
		return "", err
	}
	return dir, nil
}

func (s *Server) captureCredentialsFromStaging(agent, id string) (map[string][]byte, error) {
	stagingDir, err := s.stagingDirFor(agent, id)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(stagingDir)
	if os.IsNotExist(err) {
		return nil, accountErr(http.StatusConflict, "ACCOUNT_STAGING_MISSING",
			"login staging directory does not exist; create a login session first", nil)
	}
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, accountErr(http.StatusConflict, "ACCOUNT_STAGING_INVALID",
			"login staging path is not a directory", nil)
	}
	allowed := accountAllowedNames(agent)
	captured := map[string][]byte{}
	for _, file := range accountWhitelist(agent) {
		path := filepath.Join(append([]string{stagingDir}, file.StagingParts...)...)
		rel, relErr := filepath.Rel(stagingDir, path)
		if relErr != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) || filepath.IsAbs(rel) {
			return nil, accountErr(http.StatusConflict, "ACCOUNT_STAGING_INVALID", "staging file escapes staging directory", nil)
		}
		data, exists, err := readSourceCredential(path, allowed)
		if err != nil {
			return nil, accountErr(http.StatusConflict, "ACCOUNT_CAPTURE_FAILED", err.Error(), nil)
		}
		if !exists {
			if agent == provider.AgentAgy {
				continue
			}
			return nil, accountErr(http.StatusConflict, "ACCOUNT_NO_CREDENTIALS",
				"no credential file found in login staging session", nil)
		}
		captured[file.Name] = data
	}
	if len(captured) == 0 {
		if agent == provider.AgentAgy {
			return nil, s.agyMissingCredentialError(true, stagingDir)
		}
		return nil, accountErr(http.StatusConflict, "ACCOUNT_NO_CREDENTIALS",
			"no credential file found in login staging session", nil)
	}
	return captured, nil
}

func (s *Server) computeAppliedFingerprints(agent string, names []string) (map[string]string, error) {
	targets, err := s.accountTargetPaths(agent, names)
	if err != nil {
		return nil, err
	}
	allowed := accountAllowedNames(agent)
	applied := make(map[string]string, len(targets))
	for _, target := range targets {
		fp, err := s.targetFingerprint(target.Path, allowed)
		if err != nil {
			return nil, err
		}
		applied[target.Path] = fp
	}
	return applied, nil
}

func accountLoginCommand(agent string) string {
	home := accountAgentHome()
	var bin, args string
	switch agent {
	case provider.AgentClaude:
		bin, args = "claude", "auth login --claudeai"
	case provider.AgentCodex:
		bin, args = "codex", "login --device-auth"
	case provider.AgentCmdc:
		bin, args = "cmdc", "login"
	case provider.AgentAgy:
		bin, args = "agy", "login --no-browser"
	default:
		return ""
	}
	exe := bin
	candidate := filepath.Join(home, ".local", "bin", bin)
	if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
		exe = candidate
	}
	return exe + " " + args
}

func accountLoginEnv(agent, stagingDir string) map[string]string {
	switch agent {
	case provider.AgentClaude:
		return map[string]string{"CLAUDE_CONFIG_DIR": stagingDir}
	case provider.AgentCodex:
		return map[string]string{"CODEX_HOME": stagingDir}
	case provider.AgentCmdc:
		return map[string]string{"CMDC_PRESERVE_HOME": "1", "HOME": stagingDir}
	case provider.AgentAgy:
		return map[string]string{"HOME": stagingDir, "XDG_CONFIG_HOME": filepath.Join(stagingDir, "xdg")}
	}
	return map[string]string{}
}

// accountView is the safe public projection of an account. Credential bytes and
// fingerprints are never included.
type accountView struct {
	ID              string            `json:"id"`
	Agent           string            `json:"agent"`
	Label           string            `json:"label"`
	Active          bool              `json:"active"`
	HasSnapshot     bool              `json:"hasSnapshot"`
	CapturedFrom    string            `json:"capturedFrom,omitempty"`
	SnapshotVersion int               `json:"snapshotVersion,omitempty"`
	CreatedAt       string            `json:"createdAt"`
	UpdatedAt       string            `json:"updatedAt"`
	Status          accountStatusInfo `json:"status"`
}

func projectAccountView(account store.Account, state store.AccountsState) accountView {
	return accountView{
		ID:              account.ID,
		Agent:           account.Agent,
		Label:           account.Label,
		Active:          state.ActiveByAgent[account.Agent] == account.ID,
		HasSnapshot:     account.HasSnapshot,
		CapturedFrom:    account.CapturedFrom,
		SnapshotVersion: account.SnapshotVersion,
		CreatedAt:       account.CreatedAt,
		UpdatedAt:       account.UpdatedAt,
	}
}

// ---------- handlers ----------

func (s *Server) handleAccounts(w http.ResponseWriter, _ *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()

	now := time.Now()
	cfg := s.Settings()
	state, err := s.store.LoadAccounts()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "ACCOUNTS_READ_FAILED", err.Error())
		return
	}
	providerRecovery, err := s.store.LoadProviderRecovery()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "RECOVERY_READ_FAILED", err.Error())
		return
	}
	accountRecovery, err := s.store.LoadAccountRecovery()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "RECOVERY_READ_FAILED", err.Error())
		return
	}
	activeSnapshots := map[string]map[string][]byte{}
	for _, agent := range accountAgents {
		if activeID := strings.TrimSpace(state.ActiveByAgent[agent]); activeID != "" {
			if files, _, snapErr := s.loadAccountSnapshot(agent, activeID); snapErr == nil {
				activeSnapshots[agent] = files
			}
		}
	}
	views := make([]accountView, 0, len(state.Accounts))
	for _, account := range state.Accounts {
		v := projectAccountView(account, state)
		v.Status = s.snapshotAccountStatus(account, v.Active, now)
		views = append(views, v)
	}
	activeByAgent := map[string]string{}
	for _, agent := range accountAgents {
		activeByAgent[agent] = state.ActiveByAgent[agent]
	}
	agents := map[string]any{}
	for _, agent := range accountAgents {
		targets, err := s.accountTargetPaths(agent, nil)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "TARGET_RESOLVE_FAILED", err.Error())
			return
		}
		paths := make([]string, 0, len(targets))
		for _, target := range targets {
			paths = append(paths, target.Path)
		}
		outOfSyncPaths := s.accountOutOfSyncPathsLocked(state, agent)
		credMode, homeStatuses := s.inspectAgentHomes(agent, activeSnapshots[agent], now)
		entry := map[string]any{
			"loginMode":          "isolated",
			"allowIsolatedLogin": true,
			"targets":            paths,
			"expectedFiles":      accountCredentialOrder(agent),
			"providerActive":     providerActiveForAgent(cfg, agent),
			"recoveryPending":    providerRecovery[agent].Pending || accountRecovery[agent].Pending,
			"mirrorOutOfSync":    len(outOfSyncPaths) > 0,
			"outOfSyncPaths":     outOfSyncPaths,
			"credentialMode":     credMode,
			"homeStatuses":       homeStatuses,
		}
		if cached, ok := s.getCachedProbe(agent + ":active"); ok {
			entry["activeProbe"] = cached
		}
		agents[agent] = entry
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"activeByAgent": activeByAgent,
		"accounts":      views,
		"agents":        agents,
	})
}

func (s *Server) handlePutAccount(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	if !s.requireWrites(w) {
		return
	}
	id := r.PathValue("id")
	if !accountIDPattern.MatchString(id) {
		writeErr(w, http.StatusBadRequest, "INVALID_ACCOUNT_ID", "account id must match ^[a-z0-9][a-z0-9_-]{0,31}$")
		return
	}
	var req struct {
		Agent   string `json:"agent"`
		Label   string `json:"label"`
		Confirm bool   `json:"confirm"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to save an account")
		return
	}
	agent := strings.ToLower(strings.TrimSpace(req.Agent))
	label := strings.TrimSpace(req.Label)
	state, err := s.store.LoadAccounts()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "ACCOUNTS_READ_FAILED", err.Error())
		return
	}
	now := nowRFC3339()
	if existing, idx, found := findAccount(state, id); found {
		if agent != "" && agent != existing.Agent {
			writeErr(w, http.StatusConflict, "ACCOUNT_AGENT_IMMUTABLE", "an account cannot be moved to a different agent")
			return
		}
		if label == "" {
			label = existing.Label
		}
		existing.Label = label
		existing.UpdatedAt = now
		state.Accounts[idx] = existing
		if err := s.store.SaveAccounts(state); err != nil {
			s.audit("account-rename", id, "save failed", false)
			writeErr(w, http.StatusInternalServerError, "SAVE_FAILED", err.Error())
			return
		}
		s.audit("account-rename", id, "agent="+existing.Agent, true)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "account": projectAccountView(existing, state)})
		return
	}
	if !accountAgentSupported(agent) {
		writeErr(w, http.StatusBadRequest, "INVALID_AGENT", "agent must be one of claude, codex, cmdc, agy")
		return
	}
	if label == "" {
		label = id
	}
	account := store.Account{
		ID:              id,
		Agent:           agent,
		Label:           label,
		CreatedAt:       now,
		UpdatedAt:       now,
		HasSnapshot:     false,
		SnapshotVersion: 0,
	}
	state.Accounts = append(state.Accounts, account)
	if err := s.store.SaveAccounts(state); err != nil {
		s.audit("account-create", id, "save failed", false)
		writeErr(w, http.StatusInternalServerError, "SAVE_FAILED", err.Error())
		return
	}
	s.audit("account-create", id, "agent="+agent, true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "account": projectAccountView(account, state)})
}

func (s *Server) handleDeleteAccount(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	if !s.requireWrites(w) {
		return
	}
	confirmed := false
	switch strings.ToLower(strings.TrimSpace(r.URL.Query().Get("confirm"))) {
	case "true", "1":
		confirmed = true
	}
	if !confirmed {
		var req struct {
			Confirm bool `json:"confirm"`
		}
		if err := decodeBody(r, &req); err == nil && req.Confirm {
			confirmed = true
		}
	}
	if !confirmed {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to delete an account")
		return
	}
	id := r.PathValue("id")
	state, err := s.store.LoadAccounts()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "ACCOUNTS_READ_FAILED", err.Error())
		return
	}
	account, idx, found := findAccount(state, id)
	if !found {
		writeErr(w, http.StatusNotFound, "ACCOUNT_NOT_FOUND", "no account named "+id)
		return
	}
	if state.ActiveByAgent[account.Agent] == id {
		writeErr(w, http.StatusConflict, "ACCOUNT_ACTIVE", "switch away from this account before deleting it")
		return
	}
	if err := s.accountGuardsWithoutProviderActive(account.Agent); err != nil {
		writeAccountError(w, err)
		return
	}

	root := s.accountSnapshotsRoot()
	agentDir, err := joinAccountPath(root, account.Agent)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "DELETE_FAILED", err.Error())
		return
	}
	final, err := joinAccountPath(agentDir, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "DELETE_FAILED", err.Error())
		return
	}
	trash := ""
	if _, statErr := os.Lstat(final); statErr == nil {
		trash = final + ".deleting-" + randomID("d")
		if err := os.Rename(final, trash); err != nil {
			writeErr(w, http.StatusInternalServerError, "DELETE_FAILED", err.Error())
			return
		}
	} else if !os.IsNotExist(statErr) {
		writeErr(w, http.StatusInternalServerError, "DELETE_FAILED", statErr.Error())
		return
	}

	state.Accounts = append(state.Accounts[:idx:idx], state.Accounts[idx+1:]...)
	if err := s.store.SaveAccounts(state); err != nil {
		if trash != "" {
			_ = os.Rename(trash, final)
		}
		s.audit("account-delete", id, "save failed", false)
		writeErr(w, http.StatusInternalServerError, "SAVE_FAILED", err.Error())
		return
	}
	if trash != "" {
		if err := os.RemoveAll(trash); err != nil {
			s.audit("account-delete", id, "snapshot cleanup incomplete", false)
			writeErr(w, http.StatusInternalServerError, "DELETE_FAILED", err.Error())
			return
		}
	}
	if stagingDir, err := s.stagingDirFor(account.Agent, id); err == nil {
		_ = os.RemoveAll(stagingDir)
	}
	s.audit("account-delete", id, "agent="+account.Agent, true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// accountGuardsWithoutProviderActive checks pending recovery records only.
func (s *Server) accountGuardsWithoutProviderActive(agent string) error {
	providerRecords, err := s.store.LoadProviderRecovery()
	if err != nil {
		return err
	}
	if providerRecords[agent].Pending {
		return accountErr(http.StatusConflict, "RECOVERY_PENDING",
			"provider recovery is pending; inspect the target before continuing", nil)
	}
	accountRecords, err := s.store.LoadAccountRecovery()
	if err != nil {
		return err
	}
	if accountRecords[agent].Pending {
		return accountErr(http.StatusConflict, "RECOVERY_PENDING",
			"account recovery is pending; roll back or inspect the target before continuing", nil)
	}
	return nil
}

func (s *Server) prepareIsolatedStagingDir(agent, id string) (string, error) {
	stagingDir, err := s.stagingDirFor(agent, id)
	if err != nil {
		return "", err
	}
	root := s.accountStagingRoot()
	if err := ensureAccountDir0700(root); err != nil {
		return "", err
	}
	agentDir, err := joinAccountPath(root, agent)
	if err != nil {
		return "", err
	}
	if err := ensureAccountDir0700(agentDir); err != nil {
		return "", err
	}
	if err := os.RemoveAll(stagingDir); err != nil {
		return "", err
	}
	if err := ensureAccountDir0700(stagingDir); err != nil {
		return "", err
	}
	if agent == provider.AgentAgy {
		if err := ensureAccountDir0700(filepath.Join(stagingDir, "xdg")); err != nil {
			return "", err
		}
	}
	return stagingDir, nil
}

func (s *Server) handleAccountLoginSession(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	if !s.requireWrites(w) {
		return
	}
	id := r.PathValue("id")
	var req struct {
		Confirm bool `json:"confirm"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to create a login session")
		return
	}
	state, err := s.store.LoadAccounts()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "ACCOUNTS_READ_FAILED", err.Error())
		return
	}
	account, _, found := findAccount(state, id)
	if !found {
		writeErr(w, http.StatusNotFound, "ACCOUNT_NOT_FOUND", "no account named "+id)
		return
	}
	// Isolated login only touches account-staging/, never active credentials or
	// provider configs, so it is permitted even while a custom Provider is active.
	if err := s.accountGuardsWithoutProviderActive(account.Agent); err != nil {
		writeAccountError(w, err)
		return
	}
	stagingDir, err := s.prepareIsolatedStagingDir(account.Agent, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "STAGING_FAILED", err.Error())
		return
	}
	s.audit("account-login-session", id, "agent="+account.Agent+" mode=isolated", true)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"mode":          "isolated",
		"stagingDir":    stagingDir,
		"env":           accountLoginEnv(account.Agent, stagingDir),
		"command":       accountLoginCommand(account.Agent),
		"expectedFiles": accountCredentialOrder(account.Agent),
	})
}

func (s *Server) handleAccountCapture(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	if !s.requireWrites(w) {
		return
	}
	id := r.PathValue("id")
	var req struct {
		Confirm     bool   `json:"confirm"`
		Source      string `json:"source"`
		SyncMirrors bool   `json:"syncMirrors"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to capture an account snapshot")
		return
	}
	source := strings.ToLower(strings.TrimSpace(req.Source))
	if source == "" {
		source = "staging"
	}
	if source != "staging" && source != "active" {
		writeErr(w, http.StatusBadRequest, "INVALID_SOURCE", "source must be staging or active")
		return
	}
	state, err := s.store.LoadAccounts()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "ACCOUNTS_READ_FAILED", err.Error())
		return
	}
	account, idx, found := findAccount(state, id)
	if !found {
		writeErr(w, http.StatusNotFound, "ACCOUNT_NOT_FOUND", "no account named "+id)
		return
	}
	if source == "active" {
		if err := s.accountGuardsLocked(s.Settings(), account.Agent); err != nil {
			writeAccountError(w, err)
			return
		}
	} else {
		// Capturing from isolated staging never writes live credential paths or
		// provider files, so it is safe while a custom Provider is active.
		if err := s.accountGuardsWithoutProviderActive(account.Agent); err != nil {
			writeAccountError(w, err)
			return
		}
	}

	var captured map[string][]byte
	adopted := false
	var applied map[string]string
	if source == "active" {
		activeID := strings.TrimSpace(state.ActiveByAgent[account.Agent])
		if activeID != "" && activeID != id {
			writeErr(w, http.StatusConflict, "ACCOUNT_ACTIVE_MISMATCH",
				"another account is active for this agent; update that account or create a new one")
			return
		}
		captured, err = s.captureCredentialsFromActive(account.Agent)
		if err != nil {
			s.audit("account-capture", id, "agent="+account.Agent+" source=active failed", false)
			writeAccountError(w, err)
			return
		}
	} else {
		captured, err = s.captureCredentialsFromStaging(account.Agent, id)
		if err != nil {
			s.audit("account-capture", id, "agent="+account.Agent+" source=staging failed", false)
			writeAccountError(w, err)
			return
		}
	}
	names := make([]string, 0, len(captured))
	for name := range captured {
		names = append(names, name)
	}
	sort.Strings(names)
	if err := s.writeAccountSnapshot(account.Agent, id, source, captured); err != nil {
		s.audit("account-capture", id, "agent="+account.Agent+" source="+source+" failed", false)
		writeErr(w, http.StatusInternalServerError, "SNAPSHOT_WRITE_FAILED", err.Error())
		return
	}
	syncedTargets := []string{}
	if source == "active" && req.SyncMirrors {
		targets, targetErr := s.accountTargetPaths(account.Agent, names)
		if targetErr != nil {
			writeErr(w, http.StatusInternalServerError, "TARGET_RESOLVE_FAILED", targetErr.Error())
			return
		}
		allowed := accountAllowedNames(account.Agent)
		for _, target := range targets {
			content, ok := captured[target.Name]
			if !ok {
				continue
			}
			currentFP, fpErr := s.targetFingerprint(target.Path, allowed)
			if fpErr != nil {
				s.audit("account-capture", id, "agent="+account.Agent+" sync target check failed", false)
				writeErr(w, http.StatusConflict, "MIRROR_SYNC_FAILED", fpErr.Error())
				return
			}
			if currentFP == sha256Hex(content) {
				if target.Name == agyCredentialFilename {
					ensureAgySessionMarker(target.Path)
				}
				continue
			}
			if writeErrVal := writeAccountTargetAtomic(target.Path, content, allowed); writeErrVal != nil {
				s.audit("account-capture", id, "agent="+account.Agent+" sync target write failed", false)
				writeErr(w, http.StatusInternalServerError, "MIRROR_SYNC_FAILED", writeErrVal.Error())
				return
			}
			syncedTargets = append(syncedTargets, target.Path)
		}
	}
	if source == "active" {
		applied, err = s.computeAppliedFingerprints(account.Agent, names)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "TARGET_RESOLVE_FAILED", err.Error())
			return
		}
	}

	updated := account
	updated.HasSnapshot = true
	if updated.SnapshotVersion <= 0 {
		updated.SnapshotVersion = 1
	} else {
		updated.SnapshotVersion++
	}
	updated.CapturedFrom = source
	updated.UpdatedAt = nowRFC3339()
	if source == "active" {
		activeID := strings.TrimSpace(state.ActiveByAgent[account.Agent])
		if activeID == "" {
			state.ActiveByAgent[account.Agent] = id
			adopted = true
		}
		updated.Applied = applied
	}
	state.Accounts[idx] = updated
	if err := s.store.SaveAccounts(state); err != nil {
		s.audit("account-capture", id, "agent="+account.Agent+" save failed", false)
		writeErr(w, http.StatusInternalServerError, "SAVE_FAILED", err.Error())
		return
	}
	if source == "staging" {
		if stagingDir, err := s.stagingDirFor(account.Agent, id); err == nil {
			_ = os.RemoveAll(stagingDir)
		}
	}
	s.invalidateProbeCache(account.Agent)
	s.audit("account-capture", id, fmt.Sprintf("agent=%s source=%s files=%d adopted=%t synced=%d",
		account.Agent, source, len(captured), adopted, len(syncedTargets)), true)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"account":       projectAccountView(updated, state),
		"adopted":       adopted,
		"syncedTargets": syncedTargets,
	})
}

// autoWritebackActiveAccountLocked checks whether the currently active account
// has fresher, same-identity OAuth credentials in any live HOME (for example
// after CLI auto-refresh) and atomically writes them back to its snapshot
// before switching away. If a live file belongs to a different email identity,
// it is NOT written back so ACCOUNT_DRIFT protection remains intact.
func (s *Server) autoWritebackActiveAccountLocked(state *store.AccountsState, agent, targetAccountID string) bool {
	activeID := strings.TrimSpace(state.ActiveByAgent[agent])
	if activeID == "" || activeID == targetAccountID {
		return false
	}
	activeAcc, activeIdx, found := findAccount(*state, activeID)
	if !found || !activeAcc.HasSnapshot {
		return false
	}
	snapFiles, names, err := s.loadAccountSnapshot(agent, activeID)
	if err != nil || len(names) == 0 {
		return false
	}
	targets, err := s.accountTargetPaths(agent, names)
	if err != nil || len(targets) == 0 {
		return false
	}
	allowed := accountAllowedNames(agent)

	var snapMtime time.Time
	if manifestPath, err := joinAccountPath(s.accountSnapshotsRoot(), agent, activeID, accountSnapshotMetaFile); err == nil {
		if info, statErr := os.Stat(manifestPath); statErr == nil {
			snapMtime = info.ModTime()
		}
	}

	byName := map[string][]accountTargetFile{}
	for _, t := range targets {
		byName[t.Name] = append(byName[t.Name], t)
	}

	updatedFiles := make(map[string][]byte, len(snapFiles))
	for k, v := range snapFiles {
		updatedFiles[k] = v
	}
	changed := false
	for _, name := range names {
		snapData := snapFiles[name]
		if len(snapData) == 0 {
			continue
		}
		snapEmail := credentialEmailHash(agent, name, snapData)
		if snapEmail == "" {
			// Without a verifiable email identity, never auto-writeback so
			// external drift detection remains strict.
			return false
		}
		bestData := snapData
		bestMod := snapMtime
		fromLive := false

		for _, t := range byName[name] {
			data, exists, rErr := readSourceCredential(t.Path, allowed)
			if rErr != nil || !exists || len(data) == 0 {
				continue
			}
			// Never overwrite an account's snapshot unless the live credential
			// explicitly matches the same email identity.
			liveEmail := credentialEmailHash(agent, name, data)
			if liveEmail == "" || snapEmail != liveEmail {
				return false
			}
			var mod time.Time
			if fi, sErr := os.Lstat(t.Path); sErr == nil {
				mod = fi.ModTime()
			}
			if isBetterAccountCandidate(agent, name, data, mod, bestData, bestMod) {
				bestData = data
				bestMod = mod
				fromLive = true
			}
		}
		if fromLive && sha256Hex(bestData) != sha256Hex(snapData) {
			updatedFiles[name] = bestData
			changed = true
		}
	}
	if !changed {
		return false
	}
	if err := s.writeAccountSnapshot(agent, activeID, "auto-writeback", updatedFiles); err != nil {
		return false
	}
	updated := activeAcc
	updated.SnapshotVersion++
	updated.CapturedFrom = "auto-writeback"
	updated.UpdatedAt = nowRFC3339()
	if len(names) > 0 {
		if h := credentialEmailHash(agent, names[0], updatedFiles[names[0]]); h != "" {
			updated.EmailHash = h
		}
	}
	// Update Applied fingerprints for any live path that already matches the
	// refreshed snapshot or belongs to the same account, so switching away does
	// not false-positive on ACCOUNT_DRIFT.
	if updated.Applied == nil {
		updated.Applied = map[string]string{}
	}
	for _, t := range targets {
		if data, exists, rErr := readSourceCredential(t.Path, allowed); rErr == nil && exists {
			liveEmail := credentialEmailHash(agent, t.Name, data)
			snapEmail := credentialEmailHash(agent, t.Name, updatedFiles[t.Name])
			if snapEmail == "" || liveEmail == "" || snapEmail == liveEmail {
				updated.Applied[t.Path] = providerFingerprint(data)
			}
		}
	}
	state.Accounts[activeIdx] = updated
	if err := s.store.SaveAccounts(*state); err != nil {
		return false
	}
	s.audit("account-auto-writeback", activeID, "agent="+agent+" before-switch="+targetAccountID, true)
	return true
}

func (s *Server) checkAccountSwitchLocked(cfg store.Settings, state *store.AccountsState, account store.Account, force bool) (map[string][]byte, []string, []accountTargetFile, error) {
	if err := s.accountGuardsLocked(cfg, account.Agent); err != nil {
		return nil, nil, nil, err
	}
	files, names, err := s.loadAccountSnapshot(account.Agent, account.ID)
	if err != nil {
		if errors.Is(err, errAccountSnapshotMissing) {
			return nil, nil, nil, accountErr(http.StatusConflict, "ACCOUNT_SNAPSHOT_MISSING",
				"this account has no saved credential snapshot", nil)
		}
		return nil, nil, nil, accountErr(http.StatusConflict, "ACCOUNT_SNAPSHOT_INVALID",
			"credential snapshot failed integrity validation", nil)
	}
	if len(names) == 0 {
		return nil, nil, nil, accountErr(http.StatusConflict, "ACCOUNT_SNAPSHOT_MISSING",
			"this account has no saved credential snapshot", nil)
	}
	targets, err := s.accountTargetPaths(account.Agent, names)
	if err != nil {
		return nil, nil, nil, err
	}
	// Preserve any in-place refreshed OAuth token of the outgoing active account
	// before checking drift or overwriting live files.
	s.autoWritebackActiveAccountLocked(state, account.Agent, account.ID)
	if !force {
		drift, err := s.accountDriftPathsLocked(*state, account.Agent)
		if err != nil {
			return nil, nil, nil, err
		}
		if len(drift) > 0 {
			return nil, nil, nil, accountErr(http.StatusConflict, "ACCOUNT_DRIFT",
				"current credentials were changed outside AgentHub; capture them or set force=true",
				map[string]any{"driftPaths": drift})
		}
	}
	return files, names, targets, nil
}

func (s *Server) handleAccountSwitch(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	if !s.Settings().AllowWrites {
		s.providerMu.Unlock()
		writeErr(w, http.StatusForbidden, "READ_ONLY", "writes are disabled; enable allowWrites in the plugin settings")
		return
	}
	id := r.PathValue("id")
	var req struct {
		Confirm bool `json:"confirm"`
		Force   bool `json:"force"`
	}
	if err := decodeBody(r, &req); err != nil {
		s.providerMu.Unlock()
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		s.providerMu.Unlock()
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to switch the account")
		return
	}
	state, err := s.store.LoadAccounts()
	if err != nil {
		s.providerMu.Unlock()
		writeErr(w, http.StatusInternalServerError, "ACCOUNTS_READ_FAILED", err.Error())
		return
	}
	account, _, found := findAccount(state, id)
	if !found {
		s.providerMu.Unlock()
		writeErr(w, http.StatusNotFound, "ACCOUNT_NOT_FOUND", "no account named "+id)
		return
	}
	if _, _, _, err := s.checkAccountSwitchLocked(s.Settings(), &state, account, req.Force); err != nil {
		s.providerMu.Unlock()
		s.audit("account-switch", id, "agent="+account.Agent+" precheck failed", false)
		writeAccountError(w, err)
		return
	}
	s.providerMu.Unlock()

	job := s.jobs.start("account-switch", func(ctx context.Context, report func(int, string)) (any, error) {
		report(10, "switching official subscription account")
		return s.switchAccount(ctx, id, req.Force)
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}

func (s *Server) switchAccount(ctx context.Context, id string, force bool) (any, error) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cfg := s.Settings()
	if !cfg.AllowWrites {
		return nil, accountErr(http.StatusForbidden, "READ_ONLY", "writes are disabled; enable allowWrites in the plugin settings", nil)
	}
	state, err := s.store.LoadAccounts()
	if err != nil {
		return nil, err
	}
	account, idx, found := findAccount(state, id)
	if !found {
		return nil, accountErr(http.StatusNotFound, "ACCOUNT_NOT_FOUND", "no account named "+id, nil)
	}
	files, _, targets, err := s.checkAccountSwitchLocked(cfg, &state, account, force)
	if err != nil {
		s.audit("account-switch", id, "agent="+account.Agent+" failed", false)
		return nil, err
	}
	allowed := accountAllowedNames(account.Agent)
	if len(targets) == 0 {
		return nil, fmt.Errorf("no credential targets resolved for %s", account.Agent)
	}

	recoveryFiles := make(map[string]store.AccountFileRecovery, len(targets))
	for _, target := range targets {
		if err := validateAccountTargetPath(target.Path, allowed); err != nil {
			return nil, err
		}
		info, statErr := os.Lstat(target.Path)
		if os.IsNotExist(statErr) {
			recoveryFiles[target.Path] = store.AccountFileRecovery{Missing: true}
			continue
		}
		if statErr != nil {
			return nil, statErr
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return nil, fmt.Errorf("credential target %s is not a regular file", target.Path)
		}
		original, readErr := os.ReadFile(target.Path)
		if readErr != nil {
			return nil, readErr
		}
		recoveryFiles[target.Path] = store.AccountFileRecovery{Original: original}
	}

	recoveryRecords, err := s.store.LoadAccountRecovery()
	if err != nil {
		return nil, err
	}
	previousRecovery, hadPreviousRecovery := recoveryRecords[account.Agent]
	if hadPreviousRecovery && previousRecovery.Pending {
		return nil, accountErr(http.StatusConflict, "RECOVERY_PENDING",
			"account recovery is pending; roll back or inspect the target before continuing", nil)
	}
	record := store.AccountRecovery{
		Pending:           true,
		Agent:             account.Agent,
		AccountID:         id,
		PreviousAccountID: state.ActiveByAgent[account.Agent],
		Files:             recoveryFiles,
	}
	recoveryRecords[account.Agent] = record
	if err := s.store.SaveAccountRecovery(recoveryRecords); err != nil {
		return nil, err
	}

	written := make([]string, 0, len(targets))
	rollbackFiles := func() error {
		var rollbackErr error
		for i := len(written) - 1; i >= 0; i-- {
			path := written[i]
			original := recoveryFiles[path]
			if original.Missing {
				rollbackErr = errors.Join(rollbackErr, removeAccountTarget(path, allowed))
				continue
			}
			rollbackErr = errors.Join(rollbackErr, writeAccountTargetAtomic(path, original.Original, allowed))
		}
		return rollbackErr
	}
	restorePreviousRecovery := func() error {
		if hadPreviousRecovery {
			recoveryRecords[account.Agent] = previousRecovery
		} else {
			delete(recoveryRecords, account.Agent)
		}
		return s.store.SaveAccountRecovery(recoveryRecords)
	}
	fail := func(cause error, accountsSaved bool, priorState store.AccountsState) error {
		if accountsSaved {
			if err := s.store.SaveAccounts(priorState); err != nil {
				cause = errors.Join(cause, err)
				accountsSaved = false
			}
		}
		if rollbackErr := rollbackFiles(); rollbackErr != nil {
			return errors.Join(cause, fmt.Errorf("rollback failed; inspect the target configuration: %w", rollbackErr))
		}
		if err := restorePreviousRecovery(); err != nil {
			return errors.Join(cause, fmt.Errorf("rollback state save failed: %w", err))
		}
		return cause
	}

	for _, target := range targets {
		if err := ctx.Err(); err != nil {
			return nil, fail(err, false, state)
		}
		content, ok := files[target.Name]
		if !ok {
			return nil, fail(fmt.Errorf("snapshot is missing credential %s", target.Name), false, state)
		}
		if err := writeAccountTargetAtomic(target.Path, content, allowed); err != nil {
			return nil, fail(err, false, state)
		}
		written = append(written, target.Path)
		readBack, err := os.ReadFile(target.Path)
		if err != nil {
			return nil, fail(err, false, state)
		}
		if sha256Hex(readBack) != sha256Hex(content) {
			return nil, fail(fmt.Errorf("credential write verification failed for %s", target.Path), false, state)
		}
	}

	next := state
	next.ActiveByAgent = map[string]string{}
	for agent, active := range state.ActiveByAgent {
		next.ActiveByAgent[agent] = active
	}
	next.Accounts = append([]store.Account(nil), state.Accounts...)
	next.ActiveByAgent[account.Agent] = id
	updated := account
	updated.Applied = make(map[string]string, len(targets))
	for _, target := range targets {
		updated.Applied[target.Path] = sha256Hex(files[target.Name])
	}
	next.Accounts[idx] = updated
	if err := s.store.SaveAccounts(next); err != nil {
		return nil, fail(err, false, state)
	}
	delete(recoveryRecords, account.Agent)
	if err := s.store.SaveAccountRecovery(recoveryRecords); err != nil {
		return nil, fail(err, true, state)
	}

	paths := make([]string, 0, len(targets))
	mirrors := make([]string, 0)
	for _, target := range targets {
		paths = append(paths, target.Path)
		if target.Mirror {
			mirrors = append(mirrors, target.Path)
		}
	}
	recycled := s.recyclePaseoAgentBestEffort(account.Agent)
	warnings := []string{"请新开终端或新会话使登录态生效"}
	if recycled > 0 {
		warnings = append(warnings, fmt.Sprintf("已自动回收 Paseo 中 %d 个旧常驻 %s 进程，新消息将立即使用新账号", recycled, account.Agent))
	}
	if s.accountMirrorHome() == "" {
		warnings = append(warnings, "未发现 CloudCLI 镜像目录，仅更新终端配置")
	}
	s.invalidateProbeCache(account.Agent)
	s.audit("account-switch", id, fmt.Sprintf("agent=%s targets=%d force=%t paseoRecycled=%d",
		account.Agent, len(paths), force, recycled), true)
	return map[string]any{
		"agent":         account.Agent,
		"accountId":     id,
		"paths":         paths,
		"mirrors":       mirrors,
		"paseoRecycled": recycled,
		"warnings":      warnings,
	}, nil
}

// recyclePaseoAgentBestEffort asks the Paseo plugin (via host transparent
// plugin gateway) to gracefully terminate resident subprocesses for the
// switched agent so they reload the new subscription credentials on next turn.
func (s *Server) recyclePaseoAgentBestEffort(agent string) int {
	client, err := interop.NewFromEnv()
	if err != nil {
		return 0
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	resp, err := client.Invoke(ctx, "paseo", "/api/v1/recycle-agent", map[string]any{
		"agent": agent,
	})
	if err != nil || resp.Output == "" {
		return 0
	}
	var parsed struct {
		OK    bool `json:"ok"`
		Count int  `json:"count"`
	}
	if json.Unmarshal([]byte(resp.Output), &parsed) == nil && parsed.OK {
		return parsed.Count
	}
	return 0
}

func (s *Server) handleAccountPreview(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	id := r.PathValue("id")
	state, err := s.store.LoadAccounts()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "ACCOUNTS_READ_FAILED", err.Error())
		return
	}
	account, _, found := findAccount(state, id)
	if !found {
		writeErr(w, http.StatusNotFound, "ACCOUNT_NOT_FOUND", "no account named "+id)
		return
	}
	cfg := s.Settings()
	providerRecords, err := s.store.LoadProviderRecovery()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "RECOVERY_READ_FAILED", err.Error())
		return
	}
	accountRecords, err := s.store.LoadAccountRecovery()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "RECOVERY_READ_FAILED", err.Error())
		return
	}
	_, snapshotNames, snapErr := s.loadAccountSnapshot(account.Agent, account.ID)
	snapshotReady := snapErr == nil
	var names []string
	if snapshotReady {
		names = snapshotNames
	}
	targets, err := s.accountTargetPaths(account.Agent, names)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "TARGET_RESOLVE_FAILED", err.Error())
		return
	}
	driftPaths, err := s.accountDriftPathsLocked(state, account.Agent)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "DRIFT_CHECK_FAILED", err.Error())
		return
	}
	driftSet := map[string]bool{}
	for _, path := range driftPaths {
		driftSet[path] = true
	}
	providerActive := providerActiveForAgent(cfg, account.Agent)
	recoveryPending := providerRecords[account.Agent].Pending || accountRecords[account.Agent].Pending
	targetViews := make([]map[string]any, 0, len(targets))
	for _, target := range targets {
		_, statErr := os.Lstat(target.Path)
		targetViews = append(targetViews, map[string]any{
			"path":           target.Path,
			"exists":         statErr == nil,
			"mirror":         target.Mirror,
			"drift":          driftSet[target.Path],
			"providerLocked": providerActive,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"id":               account.ID,
		"agent":            account.Agent,
		"active":           state.ActiveByAgent[account.Agent] == account.ID,
		"snapshotReady":    snapshotReady,
		"providerActive":   providerActive,
		"recoveryPending":  recoveryPending,
		"cloudcliDetected": s.accountMirrorHome() != "",
		"paseoDetected":    account.Agent == provider.AgentAgy && s.accountPaseoMirrorHome() != "",
		"orcaDetected":     account.Agent == provider.AgentAgy && s.accountOrcaMirrorHome() != "",
		"drift":            len(driftPaths) > 0,
		"driftPaths":       driftPaths,
		"targets":          targetViews,
	})
}

func (s *Server) handleAccountRecoveryRollback(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	if !s.requireWrites(w) {
		return
	}
	var req struct {
		Agent   string `json:"agent"`
		Confirm bool   `json:"confirm"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to roll back account recovery")
		return
	}
	agent := strings.ToLower(strings.TrimSpace(req.Agent))
	if !accountAgentSupported(agent) {
		writeErr(w, http.StatusBadRequest, "INVALID_AGENT", "agent must be one of claude, codex, cmdc, agy")
		return
	}
	providerRecords, err := s.store.LoadProviderRecovery()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "RECOVERY_READ_FAILED", err.Error())
		return
	}
	if providerRecords[agent].Pending {
		writeErr(w, http.StatusConflict, "RECOVERY_PENDING",
			"provider recovery is pending; resolve the provider recovery first")
		return
	}
	records, err := s.store.LoadAccountRecovery()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "RECOVERY_READ_FAILED", err.Error())
		return
	}
	record, ok := records[agent]
	if !ok || !record.Pending {
		writeErr(w, http.StatusConflict, "RECOVERY_NOT_PENDING", "no pending account recovery for "+agent)
		return
	}
	allowed := accountAllowedNames(agent)
	paths := make([]string, 0, len(record.Files))
	for path := range record.Files {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	restored := make([]string, 0, len(paths))
	for _, path := range paths {
		file := record.Files[path]
		var err error
		if file.Missing {
			err = removeAccountTarget(path, allowed)
		} else {
			err = writeAccountTargetAtomic(path, file.Original, allowed)
		}
		if err != nil {
			s.audit("account-recovery-rollback", agent, "restore failed", false)
			writeErr(w, http.StatusInternalServerError, "RECOVERY_FAILED", err.Error())
			return
		}
		restored = append(restored, path)
	}
	state, err := s.store.LoadAccounts()
	if err != nil {
		s.audit("account-recovery-rollback", agent, "accounts load failed", false)
		writeErr(w, http.StatusInternalServerError, "RECOVERY_FAILED", err.Error())
		return
	}
	changedAccounts := false
	previous := record.PreviousAccountID
	if strings.TrimSpace(state.ActiveByAgent[agent]) != strings.TrimSpace(previous) {
		if previous == "" {
			delete(state.ActiveByAgent, agent)
		} else {
			state.ActiveByAgent[agent] = previous
		}
		changedAccounts = true
	}
	if changedAccounts {
		if err := s.store.SaveAccounts(state); err != nil {
			s.audit("account-recovery-rollback", agent, "accounts save failed", false)
			writeErr(w, http.StatusInternalServerError, "RECOVERY_FAILED", err.Error())
			return
		}
	}
	delete(records, agent)
	if err := s.store.SaveAccountRecovery(records); err != nil {
		s.audit("account-recovery-rollback", agent, "recovery save failed", false)
		writeErr(w, http.StatusInternalServerError, "RECOVERY_FAILED", err.Error())
		return
	}
	s.invalidateProbeCache(agent)
	s.audit("account-recovery-rollback", agent, fmt.Sprintf("targets=%d", len(restored)), true)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"agent":    agent,
		"paths":    restored,
		"restored": len(restored),
	})
}

// cleanupStaleAccountStaging removes login staging directories older than
// maxAge, strictly confined to <stateDir>/account-staging/<agent>/<id>.
func cleanupStaleAccountStaging(stateDir string, maxAge time.Duration) {
	root := filepath.Join(stateDir, "account-staging")
	rootInfo, err := os.Lstat(root)
	if err != nil || rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		return
	}
	agents, err := os.ReadDir(root)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-maxAge)
	for _, agentEntry := range agents {
		if !agentEntry.IsDir() || agentEntry.Type()&os.ModeSymlink != 0 || !accountAgentSupported(agentEntry.Name()) {
			continue
		}
		agentDir, err := joinAccountPath(root, agentEntry.Name())
		if err != nil {
			continue
		}
		ids, err := os.ReadDir(agentDir)
		if err != nil {
			continue
		}
		for _, idEntry := range ids {
			if !idEntry.IsDir() || idEntry.Type()&os.ModeSymlink != 0 || !accountIDPattern.MatchString(idEntry.Name()) {
				continue
			}
			info, err := idEntry.Info()
			if err != nil || !info.ModTime().Before(cutoff) {
				continue
			}
			dir, err := joinAccountPath(agentDir, idEntry.Name())
			if err != nil {
				continue
			}
			_ = os.RemoveAll(dir)
		}
	}
}
