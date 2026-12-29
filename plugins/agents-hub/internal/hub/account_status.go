package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/agents-hub/internal/interop"
	"linuxwebtool.local/agents-hub/internal/provider"
	"linuxwebtool.local/agents-hub/internal/store"
)

const (
	accountProbeCacheTTL   = 90 * time.Second
	accountProbeTimeout    = 8 * time.Second
	accountExpiringSoonWin = 30 * time.Minute

	accountStateValid        = "valid"
	accountStateRefreshable  = "refreshable"
	accountStateExpiringSoon = "expiring_soon"
	accountStateExpired      = "expired"
	accountStateRevoked      = "revoked"
	accountStateSignedOut    = "signed_out"
	accountStateAPIKey       = "api_key"
	accountStateStub         = "stub"
	accountStateMissing      = "missing"
	accountStateNetworkError = "network_error"
	accountStateUnknown      = "unknown"
)

// accountStatusInfo is a safe, credential-free status summary for one account
// or one agent credential file. Raw tokens and full email addresses never leave
// the server.
type accountStatusInfo struct {
	State           string `json:"state"`
	Source          string `json:"source"` // "static" or "probe"
	CredentialShape string `json:"credentialShape,omitempty"`
	ExpiresAt       string `json:"expiresAt,omitempty"`
	LastRefresh     string `json:"lastRefresh,omitempty"`
	EmailMasked     string `json:"emailMasked,omitempty"`
	Reason          string `json:"reason,omitempty"`
	CheckedAt       string `json:"checkedAt,omitempty"`
}

// accountHomeStatus reports one canonical HOME's credential status without
// exposing file contents.
type accountHomeStatus struct {
	Path             string `json:"path"`
	Role             string `json:"role"`
	Exists           bool   `json:"exists"`
	Mode             string `json:"mode"` // "oauth" | "api-key" | "stub" | "missing"
	State            string `json:"state"`
	ExpiresAt        string `json:"expiresAt,omitempty"`
	LastRefresh      string `json:"lastRefresh,omitempty"`
	EmailMasked      string `json:"emailMasked,omitempty"`
	Reason           string `json:"reason,omitempty"`
	SyncedWithActive *bool  `json:"syncedWithActive,omitempty"`
}

type accountProbeCacheEntry struct {
	info      accountStatusInfo
	expiresAt time.Time
}

type accountProbeFlight struct {
	done chan struct{}
	info accountStatusInfo
}

type accountProbeState struct {
	mu       sync.Mutex
	cache    map[string]accountProbeCacheEntry
	inFlight map[string]*accountProbeFlight
	alerted  map[string]string // key -> last alerted state
}

func newAccountProbeState() *accountProbeState {
	return &accountProbeState{
		cache:    map[string]accountProbeCacheEntry{},
		inFlight: map[string]*accountProbeFlight{},
		alerted:  map[string]string{},
	}
}

func (s *Server) probeState() *accountProbeState {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.accountProbes == nil {
		s.accountProbes = newAccountProbeState()
	}
	return s.accountProbes
}

func (s *Server) getCachedProbe(key string) (accountStatusInfo, bool) {
	ps := s.probeState()
	ps.mu.Lock()
	defer ps.mu.Unlock()
	entry, ok := ps.cache[key]
	if !ok || time.Now().After(entry.expiresAt) {
		if ok {
			delete(ps.cache, key)
		}
		return accountStatusInfo{}, false
	}
	return entry.info, true
}

func (s *Server) setCachedProbe(key string, info accountStatusInfo, ttl time.Duration) {
	ps := s.probeState()
	ps.mu.Lock()
	defer ps.mu.Unlock()
	ps.cache[key] = accountProbeCacheEntry{
		info:      info,
		expiresAt: time.Now().Add(ttl),
	}
}

func (s *Server) invalidateProbeCache(agent string) {
	ps := s.probeState()
	ps.mu.Lock()
	defer ps.mu.Unlock()
	prefix := agent + ":"
	for k := range ps.cache {
		if strings.HasPrefix(k, prefix) {
			delete(ps.cache, k)
		}
	}
}

// ---------- redaction & metadata extraction ----------

var emailExtractPattern = regexp.MustCompile(`[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}`)

func maskEmail(raw string) string {
	email := strings.TrimSpace(raw)
	at := strings.IndexByte(email, '@')
	if at <= 0 || at >= len(email)-1 {
		return ""
	}
	local := email[:at]
	domain := email[at+1:]
	var maskedLocal string
	switch {
	case len(local) <= 1:
		maskedLocal = "*"
	case len(local) == 2:
		maskedLocal = local[:1] + "*"
	default:
		maskedLocal = local[:2] + "***"
	}
	dot := strings.IndexByte(domain, '.')
	var maskedDomain string
	if dot <= 1 {
		maskedDomain = domain
	} else {
		maskedDomain = domain[:1] + "***" + domain[dot:]
	}
	return maskedLocal + "@" + maskedDomain
}

func extractMaskedEmailFromText(text string) string {
	match := emailExtractPattern.FindString(text)
	if match == "" {
		return ""
	}
	return maskEmail(match)
}

func extractCredentialMeta(agent, name string, data []byte) (shape, expiresAt, lastRefresh, emailMasked string) {
	if len(data) == 0 {
		return "missing", "", "", ""
	}
	var parsed map[string]any
	if err := json.Unmarshal(data, &parsed); err != nil || parsed == nil {
		return "stub", "", "", ""
	}
	parseTime := func(v any) time.Time {
		switch x := v.(type) {
		case string:
			s := strings.TrimSpace(x)
			if s == "" {
				return time.Time{}
			}
			if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
				return t.UTC()
			}
			if t, err := time.Parse(time.RFC3339, s); err == nil {
				return t.UTC()
			}
		case float64:
			if x <= 0 {
				return time.Time{}
			}
			if x >= 1e12 {
				return time.UnixMilli(int64(x)).UTC()
			}
			return time.Unix(int64(x), 0).UTC()
		}
		return time.Time{}
	}
	fmtTime := func(t time.Time) string {
		if t.IsZero() {
			return ""
		}
		return t.UTC().Format(time.RFC3339)
	}

	switch agent {
	case provider.AgentClaude:
		if isStructuredClaudeCredential(data) {
			shape = "oauth"
			if oauth, ok := parsed["claudeAiOauth"].(map[string]any); ok {
				expiresAt = fmtTime(parseTime(oauth["expiresAt"]))
			}
		} else {
			shape = "stub"
		}
	case provider.AgentCodex:
		if isStructuredCodexCredential(data) {
			shape = "oauth"
			lastRefresh = fmtTime(parseTime(parsed["last_refresh"]))
		} else if k, _ := parsed["OPENAI_API_KEY"].(string); strings.TrimSpace(k) != "" {
			shape = "api-key"
		} else {
			shape = "stub"
		}
	case provider.AgentCmdc:
		if tok, _ := parsed["accessToken"].(string); strings.TrimSpace(tok) != "" {
			shape = "oauth"
		} else if tok, _ := parsed["access_token"].(string); strings.TrimSpace(tok) != "" {
			shape = "oauth"
		} else if tok, _ := parsed["token"].(string); strings.TrimSpace(tok) != "" {
			shape = "oauth"
		} else if k, _ := parsed["apiKey"].(string); strings.TrimSpace(k) != "" {
			shape = "api-key"
		} else if k, _ := parsed["api_key"].(string); strings.TrimSpace(k) != "" {
			shape = "api-key"
		} else {
			shape = "stub"
		}
		if e, _ := parsed["email"].(string); e != "" {
			emailMasked = maskEmail(e)
		}
		if expiresAt == "" {
			expiresAt = fmtTime(parseTime(parsed["expiresAt"]))
		}
		if expiresAt == "" {
			expiresAt = fmtTime(parseTime(parsed["expires_at"]))
		}
	case provider.AgentAgy:
		if isStructuredAgyCredential(data) {
			shape = "oauth"
			t := parseTime(parsed["expiry"])
			if t.IsZero() {
				if tok, ok := parsed["token"].(map[string]any); ok {
					t = parseTime(tok["expiry"])
				}
			}
			expiresAt = fmtTime(t)
			if e, _ := parsed["id_token_email"].(string); e != "" {
				emailMasked = maskEmail(e)
			}
		} else {
			shape = "stub"
		}
	default:
		shape = "stub"
	}
	return shape, expiresAt, lastRefresh, emailMasked
}

// credentialHasRefreshToken reports whether a credential payload carries a
// non-empty refresh token capable of renewing an expired short-lived access
// token on next use.
func credentialHasRefreshToken(agent, name string, data []byte) bool {
	if len(data) == 0 {
		return false
	}
	var parsed map[string]any
	if err := json.Unmarshal(data, &parsed); err != nil || parsed == nil {
		return false
	}
	switch agent {
	case provider.AgentAgy:
		if tok, ok := parsed["token"].(map[string]any); ok {
			if rt, _ := tok["refresh_token"].(string); strings.TrimSpace(rt) != "" {
				return true
			}
		}
		if rt, _ := parsed["refresh_token"].(string); strings.TrimSpace(rt) != "" {
			return true
		}
	case provider.AgentClaude:
		if oauth, ok := parsed["claudeAiOauth"].(map[string]any); ok {
			if rt, _ := oauth["refreshToken"].(string); strings.TrimSpace(rt) != "" {
				return true
			}
		}
	case provider.AgentCodex:
		if tokens, ok := parsed["tokens"].(map[string]any); ok {
			if rt, _ := tokens["refresh_token"].(string); strings.TrimSpace(rt) != "" {
				return true
			}
		}
	case provider.AgentCmdc:
		for _, key := range []string{"refreshToken", "refresh_token"} {
			if rt, _ := parsed[key].(string); strings.TrimSpace(rt) != "" {
				return true
			}
		}
	}
	return false
}

// credentialEmailHash returns a stable SHA-256 hash of the normalized account
// identity embedded in a credential payload (email for agy/cmdc, or
// account_id/login_owner_id for codex; empty if no verifiable identity is
// present). It is used for same-account verification and duplicate-slot
// detection without storing or returning plaintext emails or account IDs.
func credentialEmailHash(agent, name string, data []byte) string {
	if len(data) == 0 {
		return ""
	}
	var parsed map[string]any
	if err := json.Unmarshal(data, &parsed); err != nil || parsed == nil {
		return ""
	}
	switch agent {
	case provider.AgentAgy:
		raw, _ := parsed["id_token_email"].(string)
		norm := strings.ToLower(strings.TrimSpace(raw))
		if norm == "" || !strings.Contains(norm, "@") {
			return ""
		}
		return sha256Hex([]byte(norm))
	case provider.AgentCodex:
		if tokens, ok := parsed["tokens"].(map[string]any); ok {
			if acctID, _ := tokens["account_id"].(string); strings.TrimSpace(acctID) != "" {
				return sha256Hex([]byte("codex:account_id:" + strings.ToLower(strings.TrimSpace(acctID))))
			}
			if ownerID, _ := tokens["login_owner_id"].(string); strings.TrimSpace(ownerID) != "" {
				return sha256Hex([]byte("codex:login_owner_id:" + strings.ToLower(strings.TrimSpace(ownerID))))
			}
		}
		return ""
	case provider.AgentCmdc:
		raw, _ := parsed["email"].(string)
		norm := strings.ToLower(strings.TrimSpace(raw))
		if norm == "" || !strings.Contains(norm, "@") {
			return ""
		}
		return sha256Hex([]byte(norm))
	default:
		raw, _ := parsed["email"].(string)
		norm := strings.ToLower(strings.TrimSpace(raw))
		if norm == "" || !strings.Contains(norm, "@") {
			return ""
		}
		return sha256Hex([]byte(norm))
	}
}

func deriveStaticStatus(agent, name string, data []byte, now time.Time) accountStatusInfo {
	checkedAt := now.UTC().Format(time.RFC3339)
	if len(data) == 0 {
		return accountStatusInfo{
			State:           accountStateMissing,
			Source:          "static",
			CredentialShape: "missing",
			Reason:          "尚未保存或检测到凭据文件",
			CheckedAt:       checkedAt,
		}
	}
	shape, expiresAt, lastRefresh, emailMasked := extractCredentialMeta(agent, name, data)
	info := accountStatusInfo{
		Source:          "static",
		CredentialShape: shape,
		ExpiresAt:       expiresAt,
		LastRefresh:     lastRefresh,
		EmailMasked:     emailMasked,
		CheckedAt:       checkedAt,
	}
	switch shape {
	case "api-key":
		info.State = accountStateAPIKey
		info.Reason = "当前为 API Key 形态，非官方 OAuth 订阅凭据"
		return info
	case "stub":
		info.State = accountStateStub
		info.Reason = "凭据文件结构不完整，请重新登录"
		return info
	}
	// Structured OAuth token: check embedded access-token expiry. Note that a
	// future expiry does NOT guarantee the refresh token isn't revoked; L2
	// online probe checks that. Conversely, an expired short-lived access token
	// with a non-empty refresh token is refreshable on next use rather than
	// permanently expired.
	if expiresAt != "" {
		if exp, err := time.Parse(time.RFC3339, expiresAt); err == nil {
			hasRefresh := credentialHasRefreshToken(agent, name, data)
			switch {
			case now.After(exp):
				if hasRefresh {
					info.State = accountStateRefreshable
					info.Reason = "短期 access token 已到期，包含有效 refresh token（切回使用或点击检测时将自动续期）"
					return info
				}
				info.State = accountStateExpired
				info.Reason = "本地 access token 已过有效期且缺少 refresh token，请重新登录"
				return info
			case exp.Sub(now) <= accountExpiringSoonWin:
				info.State = accountStateExpiringSoon
				if hasRefresh {
					info.Reason = "本地 access token 即将到期（包含 refresh token，使用时将自动续期）"
				} else {
					info.Reason = "本地 access token 即将过期"
				}
				return info
			}
		}
	}
	info.State = accountStateValid
	info.Reason = "本地 OAuth 凭据格式完整（点击「检测状态」可验证远端是否被撤销）"
	return info
}

func (s *Server) classifyHomeRole(home string) string {
	clean := filepath.Clean(home)
	if clean == filepath.Clean(accountAgentHome()) {
		return "primary"
	}
	if p := s.accountMirrorHome(); p != "" && clean == filepath.Clean(p) {
		return "cloudcli"
	}
	if p := s.accountPaseoMirrorHome(); p != "" && clean == filepath.Clean(p) {
		return "paseo"
	}
	if p := s.accountOrcaMirrorHome(); p != "" && clean == filepath.Clean(p) {
		return "orca"
	}
	if p := s.accountOrcaCodexRuntimeHome(); p != "" && clean == filepath.Clean(p) {
		return "orca-codex"
	}
	return "mirror"
}

func (s *Server) homeHasAPIKeyEnv(agent, home string) bool {
	if agent != provider.AgentAgy {
		return false
	}
	envPath := filepath.Join(home, ".gemini", "antigravity-cli", "env.sh")
	raw, err := os.ReadFile(envPath)
	return err == nil && strings.Contains(string(raw), "GEMINI_API_KEY")
}

// inspectAgentHomes performs L1 static inspection across every canonical HOME
// for one agent, without spawning any subprocesses or exposing credential bytes.
func (s *Server) inspectAgentHomes(agent string, activeSnapshotFiles map[string][]byte, now time.Time) (credentialMode string, statuses []accountHomeStatus) {
	whitelist := accountWhitelist(agent)
	if len(whitelist) == 0 {
		return "missing", []accountHomeStatus{}
	}
	primaryFile := whitelist[0]
	allowed := accountAllowedNames(agent)
	targets, err := s.accountTargetPaths(agent, []string{primaryFile.Name})
	if err != nil {
		return "missing", []accountHomeStatus{}
	}
	activeHash := ""
	if snapData, ok := activeSnapshotFiles[primaryFile.Name]; ok && len(snapData) > 0 {
		activeHash = sha256Hex(snapData)
	}

	hasOAuth := false
	hasAPIKey := false
	hasStub := false
	statuses = make([]accountHomeStatus, 0, len(targets))
	for _, target := range targets {
		home := targetHomeFromCredPath(agent, target.Path)
		role := s.classifyHomeRole(home)
		st := accountHomeStatus{
			Path: target.Path,
			Role: role,
		}
		if err := validateAccountTargetPath(target.Path, allowed); err != nil {
			st.Mode = "missing"
			st.State = accountStateUnknown
			st.Reason = "路径无效或经过符号链接"
			statuses = append(statuses, st)
			continue
		}
		info, statErr := os.Lstat(target.Path)
		if os.IsNotExist(statErr) {
			if s.homeHasAPIKeyEnv(agent, home) {
				st.Mode = "api-key"
				st.State = accountStateAPIKey
				st.Reason = "env.sh 中检测到 GEMINI_API_KEY"
				hasAPIKey = true
			} else {
				st.Mode = "missing"
				st.State = accountStateMissing
				st.Reason = "未检测到凭据文件"
			}
			if activeHash != "" {
				synced := false
				st.SyncedWithActive = &synced
			}
			statuses = append(statuses, st)
			continue
		}
		if statErr != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
			st.Exists = statErr == nil
			st.Mode = "missing"
			st.State = accountStateUnknown
			st.Reason = "凭据目标不是普通文件"
			statuses = append(statuses, st)
			continue
		}
		st.Exists = true
		data, readErr := os.ReadFile(target.Path)
		if readErr != nil || len(data) == 0 {
			st.Mode = "stub"
			st.State = accountStateUnknown
			st.Reason = "读取凭据文件失败"
			hasStub = true
			statuses = append(statuses, st)
			continue
		}
		if activeHash != "" {
			synced := sha256Hex(data) == activeHash
			st.SyncedWithActive = &synced
		}
		derived := deriveStaticStatus(agent, primaryFile.Name, data, now)
		st.Mode = derived.CredentialShape
		if st.Mode == "" {
			st.Mode = "stub"
		}
		st.State = derived.State
		st.ExpiresAt = derived.ExpiresAt
		st.LastRefresh = derived.LastRefresh
		st.EmailMasked = derived.EmailMasked
		st.Reason = derived.Reason
		switch st.Mode {
		case "oauth":
			hasOAuth = true
		case "api-key":
			hasAPIKey = true
		default:
			hasStub = true
			// Backward compatibility with agyCredentialMode(): any valid non-empty JSON
			// object at antigravity-oauth-token-unified counts as file-backed oauth mode
			// for agents.agy.credentialMode, while homeStatuses[].mode still flags "stub".
			if agent == provider.AgentAgy && validateCredentialBytes(data) == nil {
				hasOAuth = true
			}
		}
		statuses = append(statuses, st)
	}
	switch {
	case hasOAuth:
		credentialMode = "oauth"
	case hasAPIKey:
		credentialMode = "api-key"
	case hasStub:
		credentialMode = "stub"
	default:
		credentialMode = "missing"
	}
	return credentialMode, statuses
}

func targetHomeFromCredPath(agent, path string) string {
	dir := filepath.Dir(path)
	switch agent {
	case provider.AgentClaude, provider.AgentCodex, provider.AgentCmdc:
		// .../.claude/.credentials.json, .../.codex/auth.json, .../.commandcode/auth.json
		// Orca codex runtime lives at <orca>/data/codex-runtime-home/home/auth.json
		base := filepath.Base(dir)
		if agent == provider.AgentCodex && base == "home" {
			return dir
		}
		return filepath.Dir(dir)
	case provider.AgentAgy:
		// .../.gemini/antigravity-cli/antigravity-oauth-token-unified
		return filepath.Dir(filepath.Dir(dir))
	default:
		return filepath.Dir(dir)
	}
}

// snapshotAccountStatus computes the safe L1 status for a saved account,
// upgrading to a fresh cached L2 probe result if available.
func (s *Server) snapshotAccountStatus(account store.Account, isActive bool, now time.Time) accountStatusInfo {
	if isActive {
		if cached, ok := s.getCachedProbe(account.Agent + ":active"); ok {
			return cached
		}
	}
	if cached, ok := s.getCachedProbe(account.Agent + ":" + account.ID); ok {
		return cached
	}
	if !account.HasSnapshot {
		return accountStatusInfo{
			State:           accountStateMissing,
			Source:          "static",
			CredentialShape: "missing",
			Reason:          "尚未采集凭据快照",
			CheckedAt:       now.UTC().Format(time.RFC3339),
		}
	}
	files, names, err := s.loadAccountSnapshot(account.Agent, account.ID)
	if err != nil || len(names) == 0 {
		return accountStatusInfo{
			State:           accountStateUnknown,
			Source:          "static",
			CredentialShape: "stub",
			Reason:          "快照文件缺失或校验未通过",
			CheckedAt:       now.UTC().Format(time.RFC3339),
		}
	}
	name := names[0]
	return deriveStaticStatus(account.Agent, name, files[name], now)
}

// ---------- L2 CLI online probe ----------

func accountStatusArgs(agent string) (bin string, args []string, ok bool) {
	switch agent {
	case provider.AgentClaude:
		return "claude", []string{"auth", "status", "--json"}, true
	case provider.AgentCodex:
		return "codex", []string{"login", "status"}, true
	case provider.AgentCmdc:
		return "cmdc", []string{"status"}, true
	case provider.AgentAgy:
		return "agy", []string{"login", "--status"}, true
	default:
		return "", nil, false
	}
}

func resolveAgentExecutable(bin string) string {
	home := accountAgentHome()
	if candidate := filepath.Join(home, ".local", "bin", bin); fileExistsNonDir(candidate) {
		return candidate
	}
	if found, err := exec.LookPath(bin); err == nil {
		return found
	}
	return bin
}

func fileExistsNonDir(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

// buildIsolatedCLIEnv constructs the subprocess env for an isolated login or
// status probe, preserving PATH with $HOME/.local/bin so non-login shells find
// installed CLIs.
func buildIsolatedCLIEnv(agent, stagingDir string) []string {
	home := accountAgentHome()
	localBin := filepath.Join(home, ".local", "bin")
	pathVal := os.Getenv("PATH")
	if pathVal == "" {
		pathVal = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	}
	if localBin != "" && !strings.Contains(":"+pathVal+":", ":"+localBin+":") {
		pathVal = localBin + ":" + pathVal
	}
	envMap := map[string]string{
		"PATH": pathVal,
		"HOME": home,
		"TERM": "xterm-256color",
	}
	if lang := os.Getenv("LANG"); lang != "" {
		envMap["LANG"] = lang
	}
	// Preserve proxy vars so OAuth refresh / login works behind corporate proxies.
	for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"} {
		if val := os.Getenv(key); val != "" {
			envMap[key] = val
		}
	}
	if stagingDir != "" {
		for k, v := range accountLoginEnv(agent, stagingDir) {
			envMap[k] = v
		}
	}
	keys := make([]string, 0, len(envMap))
	for k := range envMap {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+envMap[k])
	}
	return out
}

func buildLiveHomeCLIEnv(agent, targetHome string) []string {
	env := buildIsolatedCLIEnv(agent, "")
	override := map[string]string{}
	switch agent {
	case provider.AgentClaude:
		override["HOME"] = targetHome
		override["CLAUDE_CONFIG_DIR"] = filepath.Join(targetHome, ".claude")
	case provider.AgentCodex:
		override["HOME"] = targetHome
		if filepath.Base(targetHome) == "home" && strings.Contains(targetHome, "codex-runtime-home") {
			override["CODEX_HOME"] = targetHome
		} else {
			override["CODEX_HOME"] = filepath.Join(targetHome, ".codex")
		}
	case provider.AgentCmdc:
		override["HOME"] = targetHome
		override["CMDC_PRESERVE_HOME"] = "1"
	case provider.AgentAgy:
		override["HOME"] = targetHome
		override["XDG_CONFIG_HOME"] = filepath.Join(targetHome, ".config")
	}
	out := make([]string, 0, len(env)+len(override))
	seen := map[string]bool{}
	for _, kv := range env {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		k := kv[:eq]
		if v, ok := override[k]; ok {
			out = append(out, k+"="+v)
			seen[k] = true
			continue
		}
		out = append(out, kv)
	}
	for k, v := range override {
		if !seen[k] {
			out = append(out, k+"="+v)
		}
	}
	return out
}

// classifyProbeOutput maps a CLI status command's exit code and output into a
// redacted, typed status summary. Raw CLI output is never returned.
func classifyProbeOutput(agent string, exitCode int, output string, providerActive, hasOAuthFile, hasAPIKeyEnv bool, now time.Time) accountStatusInfo {
	lower := strings.ToLower(output)
	checkedAt := now.UTC().Format(time.RFC3339)
	info := accountStatusInfo{
		Source:    "probe",
		CheckedAt: checkedAt,
	}

	// Detect network / timeout errors first (do not misreport as revoked).
	if strings.Contains(lower, "timeout") || strings.Contains(lower, "deadline exceeded") ||
		strings.Contains(lower, "econnrefused") || strings.Contains(lower, "enotfound") ||
		strings.Contains(lower, "network is unreachable") || strings.Contains(lower, "dial tcp") ||
		strings.Contains(lower, "context deadline") {
		info.State = accountStateNetworkError
		info.Reason = "检测状态时网络不可达或超时，请稍后重试"
		return info
	}

	// Detect revocation / invalid_grant across all CLIs.
	if strings.Contains(lower, "invalid_grant") || strings.Contains(lower, "revoked") ||
		strings.Contains(lower, "expired or revoked") || strings.Contains(lower, "unauthenticated") ||
		strings.Contains(lower, "token has been expired") {
		info.State = accountStateRevoked
		info.CredentialShape = "oauth"
		info.Reason = "OAuth 凭据已失效或被撤销（invalid_grant），需要重新登录"
		return info
	}

	switch agent {
	case provider.AgentClaude:
		// Guard against false positive when gateway ANTHROPIC_AUTH_TOKEN is injected.
		if providerActive && !hasOAuthFile {
			info.State = accountStateAPIKey
			info.CredentialShape = "api-key"
			info.Reason = "当前生效的是自定义 Provider Token，非官方 Claude 订阅 OAuth（claude auth status 存在假阳性）"
			return info
		}
		var doc map[string]any
		if err := json.Unmarshal([]byte(strings.TrimSpace(output)), &doc); err == nil && doc != nil {
			loggedIn, _ := doc["loggedIn"].(bool)
			authMethod, _ := doc["authMethod"].(string)
			if e, _ := doc["email"].(string); e != "" {
				info.EmailMasked = maskEmail(e)
			}
			if loggedIn {
				if strings.Contains(strings.ToLower(authMethod), "api") || (!hasOAuthFile && authMethod != "") {
					info.State = accountStateAPIKey
					info.CredentialShape = "api-key"
					info.Reason = "当前为 API Key / Token 模式，非本地 .credentials.json 订阅态"
					return info
				}
				info.State = accountStateValid
				info.CredentialShape = "oauth"
				info.Reason = "Claude 官方 OAuth 登录态有效"
				return info
			}
			info.State = accountStateSignedOut
			info.CredentialShape = "missing"
			info.Reason = "Claude 未登录官方订阅账号"
			return info
		}
	case provider.AgentAgy:
		if hasAPIKeyEnv && !hasOAuthFile {
			info.State = accountStateAPIKey
			info.CredentialShape = "api-key"
			info.Reason = "agy 当前为 Gemini API Key 形态（env.sh），非官方 Google OAuth"
			return info
		}
		if exitCode == 0 && strings.Contains(lower, "signed in") {
			info.State = accountStateValid
			info.CredentialShape = "oauth"
			info.EmailMasked = extractMaskedEmailFromText(output)
			info.Reason = "Google OAuth 登录态有效"
			return info
		}
		if strings.Contains(lower, "not signed in") {
			info.State = accountStateSignedOut
			info.CredentialShape = "missing"
			info.Reason = "agy 尚未登录或保存的凭据已失效"
			return info
		}
	case provider.AgentCodex:
		if strings.Contains(lower, "api key") && !strings.Contains(lower, "chatgpt") {
			info.State = accountStateAPIKey
			info.CredentialShape = "api-key"
			info.Reason = "Codex 当前使用 API Key，非 ChatGPT 官方订阅 OAuth"
			return info
		}
		if exitCode == 0 && (strings.Contains(lower, "logged in") || strings.Contains(lower, "chatgpt")) {
			info.State = accountStateValid
			info.CredentialShape = "oauth"
			info.EmailMasked = extractMaskedEmailFromText(output)
			info.Reason = "Codex 官方订阅登录态有效"
			return info
		}
		if strings.Contains(lower, "not logged in") {
			info.State = accountStateSignedOut
			info.CredentialShape = "missing"
			info.Reason = "Codex 未登录官方订阅账号"
			return info
		}
	case provider.AgentCmdc:
		if strings.Contains(lower, "not authenticated") || strings.Contains(lower, "not logged in") {
			info.State = accountStateSignedOut
			info.CredentialShape = "missing"
			info.Reason = "Command Code 未登录"
			return info
		}
		if exitCode == 0 && (strings.Contains(lower, "authenticated") || strings.Contains(lower, "logged in")) {
			info.EmailMasked = extractMaskedEmailFromText(output)
			if !hasOAuthFile && hasAPIKeyEnv {
				info.State = accountStateAPIKey
				info.CredentialShape = "api-key"
				info.Reason = "Command Code 当前为 API Key 模式"
				return info
			}
			info.State = accountStateValid
			info.CredentialShape = "oauth"
			info.Reason = "Command Code 登录态有效"
			return info
		}
	}

	if strings.Contains(lower, "expired") {
		info.State = accountStateExpired
		info.CredentialShape = "oauth"
		info.Reason = "登录凭据已过期，需要重新登录"
		return info
	}
	info.State = accountStateUnknown
	if exitCode == 0 {
		info.Reason = "命令返回成功，但输出格式未识别（可能 CLI 版本已更新）"
	} else {
		info.Reason = fmt.Sprintf("状态检测命令返回非零退出码（%d）", exitCode)
	}
	return info
}

func (s *Server) runAccountProbeSingleFlight(ctx context.Context, cacheKey string, force bool, fn func(context.Context) accountStatusInfo) accountStatusInfo {
	if !force {
		if cached, ok := s.getCachedProbe(cacheKey); ok {
			return cached
		}
	}
	ps := s.probeState()
	ps.mu.Lock()
	if flight, ok := ps.inFlight[cacheKey]; ok {
		ps.mu.Unlock()
		select {
		case <-flight.done:
			return flight.info
		case <-ctx.Done():
			return accountStatusInfo{State: accountStateNetworkError, Source: "probe", Reason: "检测超时", CheckedAt: time.Now().UTC().Format(time.RFC3339)}
		}
	}
	flight := &accountProbeFlight{done: make(chan struct{})}
	ps.inFlight[cacheKey] = flight
	ps.mu.Unlock()

	info := fn(ctx)

	ps.mu.Lock()
	flight.info = info
	ps.cache[cacheKey] = accountProbeCacheEntry{info: info, expiresAt: time.Now().Add(accountProbeCacheTTL)}
	delete(ps.inFlight, cacheKey)
	close(flight.done)
	ps.mu.Unlock()
	return info
}

func (s *Server) execCLIStatus(ctx context.Context, agent string, env []string, providerActive, hasOAuthFile, hasAPIKeyEnv bool) accountStatusInfo {
	bin, args, ok := accountStatusArgs(agent)
	if !ok {
		return accountStatusInfo{State: accountStateUnknown, Source: "probe", Reason: "不支持的 Agent", CheckedAt: time.Now().UTC().Format(time.RFC3339)}
	}
	exe := resolveAgentExecutable(bin)
	runCtx, cancel := context.WithTimeout(ctx, accountProbeTimeout)
	defer cancel()

	cmd := exec.CommandContext(runCtx, exe, args...)
	cmd.Env = env
	var buf bytes.Buffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	err := cmd.Run()
	exitCode := 0
	if runCtx.Err() == context.DeadlineExceeded {
		return accountStatusInfo{
			State:     accountStateNetworkError,
			Source:    "probe",
			Reason:    "执行状态检测超时（8s）",
			CheckedAt: time.Now().UTC().Format(time.RFC3339),
		}
	}
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
		} else {
			return accountStatusInfo{
				State:     accountStateUnknown,
				Source:    "probe",
				Reason:    "未找到或无法执行 CLI：" + bin,
				CheckedAt: time.Now().UTC().Format(time.RFC3339),
			}
		}
	}
	// Limit output inspection to 64 KiB.
	out := buf.String()
	if len(out) > 65536 {
		out = out[:65536]
	}
	return classifyProbeOutput(agent, exitCode, out, providerActive, hasOAuthFile, hasAPIKeyEnv, time.Now())
}

func (s *Server) probeLiveAgentHome(ctx context.Context, agent, home string, providerActive bool) accountStatusInfo {
	whitelist := accountWhitelist(agent)
	hasOAuth := false
	hasAPIKey := s.homeHasAPIKeyEnv(agent, home)
	var staticExpires, staticRefresh, staticEmail string
	if len(whitelist) > 0 {
		allowed := accountAllowedNames(agent)
		credPath := filepath.Join(append([]string{home}, whitelist[0].TargetParts...)...)
		if data, exists, err := readSourceCredential(credPath, allowed); err == nil && exists {
			shape, exp, ref, email := extractCredentialMeta(agent, whitelist[0].Name, data)
			hasOAuth = shape == "oauth"
			if shape == "api-key" {
				hasAPIKey = true
			}
			staticExpires, staticRefresh, staticEmail = exp, ref, email
		}
	}
	env := buildLiveHomeCLIEnv(agent, home)
	info := s.execCLIStatus(ctx, agent, env, providerActive, hasOAuth, hasAPIKey)
	if info.ExpiresAt == "" {
		info.ExpiresAt = staticExpires
	}
	if info.LastRefresh == "" {
		info.LastRefresh = staticRefresh
	}
	if info.EmailMasked == "" {
		info.EmailMasked = staticEmail
	}
	return info
}

func (s *Server) probeStagingDir(ctx context.Context, agent, stagingDir string) accountStatusInfo {
	whitelist := accountWhitelist(agent)
	if len(whitelist) == 0 {
		return accountStatusInfo{State: accountStateMissing, Source: "static", CheckedAt: time.Now().UTC().Format(time.RFC3339)}
	}
	allowed := accountAllowedNames(agent)
	credPath := filepath.Join(append([]string{stagingDir}, whitelist[0].StagingParts...)...)
	data, exists, err := readSourceCredential(credPath, allowed)
	if err != nil || !exists {
		return deriveStaticStatus(agent, whitelist[0].Name, nil, time.Now())
	}
	staticInfo := deriveStaticStatus(agent, whitelist[0].Name, data, time.Now())
	if staticInfo.CredentialShape != "oauth" {
		return staticInfo
	}
	if agent == provider.AgentAgy {
		ensureAgySessionMarker(credPath)
	}
	env := buildIsolatedCLIEnv(agent, stagingDir)
	info := s.execCLIStatus(ctx, agent, env, false, true, false)
	if info.ExpiresAt == "" {
		info.ExpiresAt = staticInfo.ExpiresAt
	}
	if info.LastRefresh == "" {
		info.LastRefresh = staticInfo.LastRefresh
	}
	if info.EmailMasked == "" {
		info.EmailMasked = staticInfo.EmailMasked
	}
	return info
}

// notifyAccountAlert sends a best-effort, deduplicated alert to notify-center
// via the host transparent plugin gateway when an active account becomes
// revoked or expired. Never fails caller operations.
func (s *Server) notifyAccountAlert(agent, accountID string, info accountStatusInfo) {
	if info.State != accountStateRevoked && info.State != accountStateExpired {
		return
	}
	key := agent + ":" + accountID
	ps := s.probeState()
	ps.mu.Lock()
	if ps.alerted[key] == info.State {
		ps.mu.Unlock()
		return
	}
	ps.alerted[key] = info.State
	ps.mu.Unlock()

	go func() {
		client, err := interop.NewFromEnv()
		if err != nil {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		title := fmt.Sprintf("Agent 订阅凭据失效：%s", agent)
		body := fmt.Sprintf("账号 %s 状态变为 %s：%s。请在 Agent 配置中心重新登录。", accountID, info.State, info.Reason)
		if info.EmailMasked != "" {
			body += fmt.Sprintf("（%s）", info.EmailMasked)
		}
		_, _ = client.Invoke(ctx, "notify-center", "/api/v1/notify", map[string]any{
			"title":     title,
			"body":      body,
			"severity":  "warn",
			"tags":      []string{"agents-hub", "oauth", agent},
			"dedupeKey": "agents-hub-acct-" + key + "-" + info.State,
		})
	}()
}

// ---------- HTTP handlers ----------

// handleAccountProbe runs on-demand L2 CLI status checks (cached, single-flight,
// bounded timeout) without ever returning raw tokens or raw CLI output.
func (s *Server) handleAccountProbe(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Agent  string `json:"agent"`
		Force  bool   `json:"force"`
		Notify bool   `json:"notify"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	s.providerMu.Lock()
	cfg := s.Settings()
	state, err := s.store.LoadAccounts()
	s.providerMu.Unlock()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "ACCOUNTS_READ_FAILED", err.Error())
		return
	}

	targetAgents := accountAgents
	if a := strings.ToLower(strings.TrimSpace(req.Agent)); a != "" {
		if !accountAgentSupported(a) {
			writeErr(w, http.StatusBadRequest, "INVALID_AGENT", "agent must be one of claude, codex, cmdc, agy")
			return
		}
		targetAgents = []string{a}
	}

	results := map[string]any{}
	var wg sync.WaitGroup
	var resMu sync.Mutex
	for _, agent := range targetAgents {
		agent := agent
		wg.Add(1)
		go func() {
			defer wg.Done()
			providerActive := providerActiveForAgent(cfg, agent)
			home := accountAgentHome()
			// For agy, if primary home has no OAuth token but a mirror (e.g. Paseo) does,
			// probe that home so we accurately report the live workbench state.
			if agent == provider.AgentAgy {
				whitelist := accountWhitelist(agent)
				allowed := accountAllowedNames(agent)
				for _, candidate := range s.accountCredentialHomes(agent) {
					if len(whitelist) > 0 {
						p := filepath.Join(append([]string{candidate}, whitelist[0].TargetParts...)...)
						if _, exists, rErr := readSourceCredential(p, allowed); rErr == nil && exists {
							home = candidate
							break
						}
					}
				}
			}
			cacheKey := agent + ":active"
			info := s.runAccountProbeSingleFlight(r.Context(), cacheKey, req.Force, func(ctx context.Context) accountStatusInfo {
				return s.probeLiveAgentHome(ctx, agent, home, providerActive)
			})
			activeID := state.ActiveByAgent[agent]
			if info.State == accountStateValid && activeID != "" {
				ps := s.probeState()
				ps.mu.Lock()
				delete(ps.alerted, agent+":"+activeID)
				ps.mu.Unlock()
			} else if req.Notify && activeID != "" && (info.State == accountStateRevoked || info.State == accountStateExpired) {
				s.notifyAccountAlert(agent, activeID, info)
			}
			resMu.Lock()
			results[agent] = map[string]any{
				"probedHome": home,
				"status":     info,
				"activeId":   activeID,
			}
			resMu.Unlock()
		}()
	}
	wg.Wait()

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"results": results,
	})
}

// handleAccountStagingStatus inspects an isolated login staging directory so
// the UI can auto-detect when a CLI login has written its credential file.
func (s *Server) handleAccountStagingStatus(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	state, err := s.store.LoadAccounts()
	s.providerMu.Unlock()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "ACCOUNTS_READ_FAILED", err.Error())
		return
	}
	id := r.PathValue("id")
	account, _, found := findAccount(state, id)
	if !found {
		writeErr(w, http.StatusNotFound, "ACCOUNT_NOT_FOUND", "no account named "+id)
		return
	}
	stagingDir, err := s.stagingDirFor(account.Agent, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "STAGING_FAILED", err.Error())
		return
	}
	info, statErr := os.Lstat(stagingDir)
	if os.IsNotExist(statErr) {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":            true,
			"exists":        false,
			"ready":         false,
			"expectedFiles": accountCredentialOrder(account.Agent),
			"message":       "暂存目录尚未创建",
		})
		return
	}
	if statErr != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":            true,
			"exists":        false,
			"ready":         false,
			"expectedFiles": accountCredentialOrder(account.Agent),
			"message":       "暂存目录无效",
		})
		return
	}
	allowed := accountAllowedNames(account.Agent)
	whitelist := accountWhitelist(account.Agent)
	ready := false
	var status accountStatusInfo
	var updatedAt string
	for _, file := range whitelist {
		path := filepath.Join(append([]string{stagingDir}, file.StagingParts...)...)
		data, exists, readErr := readSourceCredential(path, allowed)
		if readErr != nil || !exists {
			continue
		}
		if fi, fErr := os.Lstat(path); fErr == nil {
			updatedAt = fi.ModTime().UTC().Format(time.RFC3339)
		}
		status = deriveStaticStatus(account.Agent, file.Name, data, time.Now())
		ready = status.CredentialShape == "oauth"
		break
	}
	message := "等待终端完成官方登录..."
	if ready {
		message = "检测到暂存目录已生成有效 OAuth 凭据，可保存快照"
	} else if status.CredentialShape != "" && status.CredentialShape != "missing" {
		message = status.Reason
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":              true,
		"exists":          true,
		"ready":           ready,
		"credentialShape": status.CredentialShape,
		"expiresAt":       status.ExpiresAt,
		"lastRefresh":     status.LastRefresh,
		"emailMasked":     status.EmailMasked,
		"updatedAt":       updatedAt,
		"expectedFiles":   accountCredentialOrder(account.Agent),
		"message":         message,
	})
}

// handleAccountProbeSingle runs an on-demand L2 CLI status probe for a single
// saved account (active or inactive). For inactive accounts, it materializes
// the snapshot into a temporary isolated directory, runs the CLI status check,
// and writes back any refreshed OAuth token to the snapshot before cleaning up.
func (s *Server) handleAccountProbeSingle(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req struct {
		Force bool `json:"force"`
	}
	if r.Body != nil {
		_ = decodeBody(r, &req)
	}

	s.providerMu.Lock()
	cfg := s.Settings()
	state, err := s.store.LoadAccounts()
	s.providerMu.Unlock()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "ACCOUNTS_READ_FAILED", err.Error())
		return
	}
	account, _, found := findAccount(state, id)
	if !found {
		writeErr(w, http.StatusNotFound, "ACCOUNT_NOT_FOUND", "no account named "+id)
		return
	}
	if !account.HasSnapshot {
		writeErr(w, http.StatusConflict, "ACCOUNT_SNAPSHOT_MISSING", "this account has no saved credential snapshot")
		return
	}

	isActive := state.ActiveByAgent[account.Agent] == account.ID
	cacheKey := account.Agent + ":" + account.ID
	if isActive {
		cacheKey = account.Agent + ":active"
	}
	refreshed := false

	info := s.runAccountProbeSingleFlight(r.Context(), cacheKey, req.Force, func(ctx context.Context) accountStatusInfo {
		if isActive {
			providerActive := providerActiveForAgent(cfg, account.Agent)
			home := accountAgentHome()
			if account.Agent == provider.AgentAgy {
				whitelist := accountWhitelist(account.Agent)
				allowed := accountAllowedNames(account.Agent)
				for _, candidate := range s.accountCredentialHomes(account.Agent) {
					if len(whitelist) > 0 {
						p := filepath.Join(append([]string{candidate}, whitelist[0].TargetParts...)...)
						if _, exists, rErr := readSourceCredential(p, allowed); rErr == nil && exists {
							home = candidate
							break
						}
					}
				}
			}
			return s.probeLiveAgentHome(ctx, account.Agent, home, providerActive)
		}

		// Inactive account: probe in a temporary isolated directory.
		files, names, loadErr := s.loadAccountSnapshot(account.Agent, account.ID)
		if loadErr != nil || len(names) == 0 {
			return accountStatusInfo{
				State:     accountStateUnknown,
				Source:    "static",
				Reason:    "快照文件缺失或校验未通过",
				CheckedAt: time.Now().UTC().Format(time.RFC3339),
			}
		}
		tmpDir, tmpErr := os.MkdirTemp("", "lwt-acct-probe-*")
		if tmpErr != nil {
			return accountStatusInfo{
				State:     accountStateUnknown,
				Source:    "probe",
				Reason:    "创建隔离探测目录失败",
				CheckedAt: time.Now().UTC().Format(time.RFC3339),
			}
		}
		defer os.RemoveAll(tmpDir)
		_ = os.Chmod(tmpDir, 0o700)
		if account.Agent == provider.AgentAgy {
			_ = ensureAccountDir0700(filepath.Join(tmpDir, "xdg"))
		}

		whitelist := accountWhitelist(account.Agent)
		allowed := accountAllowedNames(account.Agent)
		origHashes := make(map[string]string, len(files))
		origEmailHashes := make(map[string]string, len(files))
		for _, wf := range whitelist {
			data, ok := files[wf.Name]
			if !ok {
				continue
			}
			origHashes[wf.Name] = sha256Hex(data)
			origEmailHashes[wf.Name] = credentialEmailHash(account.Agent, wf.Name, data)
			dst := filepath.Join(append([]string{tmpDir}, wf.StagingParts...)...)
			if err := writeAccountTargetAtomic(dst, data, allowed); err != nil {
				return accountStatusInfo{
					State:     accountStateUnknown,
					Source:    "probe",
					Reason:    "写入隔离探测凭据失败",
					CheckedAt: time.Now().UTC().Format(time.RFC3339),
				}
			}
		}

		probeInfo := s.probeStagingDir(ctx, account.Agent, tmpDir)

		// If the CLI refreshed the token in-place during status probe, write it
		// back safely to the account snapshot so expiry stays fresh.
		updatedFiles := make(map[string][]byte, len(files))
		changed := false
		for _, wf := range whitelist {
			dst := filepath.Join(append([]string{tmpDir}, wf.StagingParts...)...)
			newData, exists, readErr := readSourceCredential(dst, allowed)
			if readErr != nil || !exists {
				if oldData, ok := files[wf.Name]; ok {
					updatedFiles[wf.Name] = oldData
				}
				continue
			}
			updatedFiles[wf.Name] = newData
			if sha256Hex(newData) != origHashes[wf.Name] && isStructuredAccountFile(account.Agent, wf.Name, newData) {
				oldEmail := origEmailHashes[wf.Name]
				newEmail := credentialEmailHash(account.Agent, wf.Name, newData)
				if oldEmail == "" || newEmail == "" || oldEmail == newEmail {
					changed = true
				}
			}
		}
		if changed {
			s.providerMu.Lock()
			if curState, err := s.store.LoadAccounts(); err == nil {
				if curAcc, idx, ok := findAccount(curState, account.ID); ok && curAcc.Agent == account.Agent {
					if wErr := s.writeAccountSnapshot(account.Agent, account.ID, "probe-refresh", updatedFiles); wErr == nil {
						curAcc.SnapshotVersion++
						curAcc.UpdatedAt = nowRFC3339()
						curState.Accounts[idx] = curAcc
						if s.store.SaveAccounts(curState) == nil {
							refreshed = true
							s.audit("account-probe-refresh", account.ID, "agent="+account.Agent, true)
						}
					}
				}
			}
			s.providerMu.Unlock()
		}
		return probeInfo
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"accountId": account.ID,
		"agent":     account.Agent,
		"status":    info,
		"refreshed": refreshed,
	})
}
