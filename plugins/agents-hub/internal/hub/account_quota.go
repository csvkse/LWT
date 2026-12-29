package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/agents-hub/internal/provider"
	"linuxwebtool.local/agents-hub/internal/store"
)

const (
	accountQuotaCacheTTL = 60 * time.Second
	accountQuotaMaxBody  = 256 * 1024
	accountQuotaMaxWin   = 4
)

const (
	quotaStateOK           = "ok"
	quotaStateUnsupported  = "unsupported"
	quotaStateAPIKey       = "api_key"
	quotaStateMissing      = "missing"
	quotaStateExpired      = "expired"
	quotaStateRevoked      = "revoked"
	quotaStateRateLimited  = "rate_limited"
	quotaStateNetworkError = "network_error"
	quotaStateParseError   = "parse_error"
)

// Endpoints and HTTP client are package variables so tests can point them at
// httptest servers without touching production defaults.
var (
	claudeQuotaEndpoint = "https://api.anthropic.com/api/oauth/usage"
	codexQuotaEndpoint  = "https://chatgpt.com/backend-api/wham/usage"
	quotaHTTPClient     *http.Client
)

// accountQuotaWindow is one safe, credential-free quota window.
type accountQuotaWindow struct {
	ID                string  `json:"id"`
	Label             string  `json:"label"`
	UsedPercent       float64 `json:"usedPercent"`
	RemainingPercent  float64 `json:"remainingPercent"`
	ResetsAt          string  `json:"resetsAt,omitempty"`
	ResetAfterSeconds int64   `json:"resetAfterSeconds"`
}

// accountQuotaResult is the redacted response for one agent/account quota
// query. It never carries raw tokens, emails, account IDs from upstream or raw
// upstream bodies.
type accountQuotaResult struct {
	Agent             string               `json:"agent"`
	AccountID         string               `json:"accountId"`
	State             string               `json:"state"`
	Source            string               `json:"source"`
	CheckedAt         string               `json:"checkedAt"`
	Cached            bool                 `json:"cached"`
	EmailMasked       string               `json:"emailMasked,omitempty"`
	Reason            string               `json:"reason,omitempty"`
	RetryAfterSeconds int64                `json:"retryAfterSeconds,omitempty"`
	Windows           []accountQuotaWindow `json:"windows"`
}

type accountQuotaCacheEntry struct {
	result    accountQuotaResult
	expiresAt time.Time
}

type accountQuotaFlight struct {
	done   chan struct{}
	result accountQuotaResult
}

type accountQuotaState struct {
	mu       sync.Mutex
	cache    map[string]accountQuotaCacheEntry
	inFlight map[string]*accountQuotaFlight
}

func newAccountQuotaState() *accountQuotaState {
	return &accountQuotaState{
		cache:    map[string]accountQuotaCacheEntry{},
		inFlight: map[string]*accountQuotaFlight{},
	}
}

func (s *Server) quotaState() *accountQuotaState {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.accountQuotas == nil {
		s.accountQuotas = newAccountQuotaState()
	}
	return s.accountQuotas
}

func newQuotaResult(agent, accountID string, now time.Time) accountQuotaResult {
	return accountQuotaResult{
		Agent:     agent,
		AccountID: accountID,
		State:     quotaStateMissing,
		Source:    "none",
		CheckedAt: now.UTC().Format(time.RFC3339),
		Windows:   []accountQuotaWindow{},
	}
}

func quotaErrorResult(agent, accountID string, now time.Time, state, reason string) accountQuotaResult {
	r := newQuotaResult(agent, accountID, now)
	r.State = state
	r.Reason = reason
	return r
}

func (s *Server) runAccountQuotaSingleFlight(ctx context.Context, cacheKey string, force bool, agent, accountID string, fn func(context.Context) accountQuotaResult) accountQuotaResult {
	qs := s.quotaState()
	if !force {
		qs.mu.Lock()
		if entry, ok := qs.cache[cacheKey]; ok {
			if time.Now().Before(entry.expiresAt) {
				res := entry.result
				res.Cached = true
				res.Source = "cache"
				qs.mu.Unlock()
				return res
			}
			delete(qs.cache, cacheKey)
		}
		qs.mu.Unlock()
	}

	qs.mu.Lock()
	if flight, ok := qs.inFlight[cacheKey]; ok {
		qs.mu.Unlock()
		select {
		case <-flight.done:
			return flight.result
		case <-ctx.Done():
			return quotaErrorResult(agent, accountID, time.Now(), quotaStateNetworkError, "查询超时或已取消")
		}
	}
	flight := &accountQuotaFlight{done: make(chan struct{})}
	qs.inFlight[cacheKey] = flight
	qs.mu.Unlock()

	result := fn(ctx)
	if result.Windows == nil {
		result.Windows = []accountQuotaWindow{}
	}

	qs.mu.Lock()
	flight.result = result
	// Only cache deterministic/success results; network errors and upstream
	// rate limits must be retried by the next explicit request.
	if result.State != quotaStateNetworkError && result.State != quotaStateRateLimited {
		qs.cache[cacheKey] = accountQuotaCacheEntry{
			result:    result,
			expiresAt: time.Now().Add(accountQuotaCacheTTL),
		}
	}
	delete(qs.inFlight, cacheKey)
	close(flight.done)
	qs.mu.Unlock()
	return result
}

// ---------- handlers ----------

func (s *Server) handleAccountQuota(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Agent     string `json:"agent"`
		AccountID string `json:"accountId"`
		Force     bool   `json:"force"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	s.providerMu.Lock()
	state, err := s.store.LoadAccounts()
	s.providerMu.Unlock()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "ACCOUNTS_READ_FAILED", err.Error())
		return
	}

	agent := strings.ToLower(strings.TrimSpace(req.Agent))
	accountID := strings.TrimSpace(req.AccountID)
	if agent != "" && !accountAgentSupported(agent) {
		writeErr(w, http.StatusBadRequest, "INVALID_AGENT", "agent must be one of claude, codex, cmdc, agy")
		return
	}
	if accountID != "" {
		account, _, found := findAccount(state, accountID)
		if !found || (agent != "" && account.Agent != agent) {
			writeErr(w, http.StatusNotFound, "ACCOUNT_NOT_FOUND", "no account named "+accountID)
			return
		}
		agent = account.Agent
	}

	targetAgents := accountAgents
	if agent != "" {
		targetAgents = []string{agent}
	}

	results := map[string]accountQuotaResult{}
	var wg sync.WaitGroup
	var resMu sync.Mutex
	for _, targetAgent := range targetAgents {
		targetAgent := targetAgent
		reqAccountID := ""
		if accountID != "" && targetAgent == agent {
			reqAccountID = accountID
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			res := s.queryAgentQuota(r.Context(), state, targetAgent, reqAccountID, req.Force)
			resMu.Lock()
			results[targetAgent] = res
			resMu.Unlock()
		}()
	}
	wg.Wait()

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"results": results,
	})
}

func (s *Server) queryAgentQuota(ctx context.Context, state store.AccountsState, agent, requestedAccountID string, force bool) accountQuotaResult {
	activeID := state.ActiveByAgent[agent]
	resultAccountID := requestedAccountID
	if resultAccountID == "" {
		resultAccountID = activeID
	}
	keyAccount := requestedAccountID
	if keyAccount == "" {
		keyAccount = "active"
	}
	cacheKey := "quota:" + agent + ":" + keyAccount

	return s.runAccountQuotaSingleFlight(ctx, cacheKey, force, agent, resultAccountID, func(ctx context.Context) accountQuotaResult {
		now := time.Now()
		if agent == provider.AgentCmdc {
			return quotaErrorResult(agent, resultAccountID, now, quotaStateUnsupported, "Command Code 当前未提供公开的订阅额度查询接口")
		}

		cred := quotaCredential{agent: agent}
		useSnapshot := requestedAccountID != ""
		if agent == provider.AgentAgy && requestedAccountID != "" && requestedAccountID == activeID {
			// The active agy account can safely use the live HOME CLI path.
			useSnapshot = false
		}
		if useSnapshot {
			files, names, err := s.loadAccountSnapshot(agent, requestedAccountID)
			if err != nil || len(names) == 0 {
				return quotaErrorResult(agent, resultAccountID, now, quotaStateMissing, "账号快照缺失或校验未通过")
			}
			cred.data, cred.name = pickQuotaSnapshotFile(agent, files, names)
			if len(cred.data) == 0 {
				return quotaErrorResult(agent, resultAccountID, now, quotaStateMissing, "账号快照中未找到凭据文件")
			}
			cred.fromSnapshot = true
		} else {
			if data, home, name, ok := s.readActiveQuotaCredential(agent); ok {
				cred.data, cred.home, cred.name = data, home, name
			} else if activeID != "" {
				if files, names, err := s.loadAccountSnapshot(agent, activeID); err == nil && len(names) > 0 {
					cred.data, cred.name = pickQuotaSnapshotFile(agent, files, names)
					cred.fromSnapshot = len(cred.data) > 0
				}
			}
		}

		switch agent {
		case provider.AgentClaude:
			return s.fetchClaudeQuota(ctx, resultAccountID, cred, now)
		case provider.AgentCodex:
			return s.fetchCodexQuota(ctx, resultAccountID, cred, now)
		case provider.AgentAgy:
			return s.fetchAgyQuota(ctx, resultAccountID, activeID, cred, now)
		default:
			return quotaErrorResult(agent, resultAccountID, now, quotaStateUnsupported, "当前 Agent 暂不支持订阅额度查询")
		}
	})
}

func pickQuotaSnapshotFile(agent string, files map[string][]byte, names []string) ([]byte, string) {
	for _, file := range accountWhitelist(agent) {
		if data, ok := files[file.Name]; ok && len(data) > 0 {
			return data, file.Name
		}
	}
	if len(names) > 0 {
		return files[names[0]], names[0]
	}
	return nil, ""
}

func (s *Server) readActiveQuotaCredential(agent string) (data []byte, home, name string, ok bool) {
	whitelist := accountWhitelist(agent)
	if len(whitelist) == 0 {
		return nil, "", "", false
	}
	allowed := accountAllowedNames(agent)
	for _, candidate := range s.accountCredentialHomes(agent) {
		p := filepath.Join(append([]string{candidate}, whitelist[0].TargetParts...)...)
		d, exists, err := readSourceCredential(p, allowed)
		if err == nil && exists && len(d) > 0 {
			return d, candidate, whitelist[0].Name, true
		}
	}
	return nil, "", "", false
}

type quotaCredential struct {
	agent        string
	data         []byte
	name         string
	home         string
	fromSnapshot bool
}

// ---------- HTTP client & parsing helpers ----------

func quotaClient() *http.Client {
	if quotaHTTPClient != nil {
		return quotaHTTPClient
	}
	return &http.Client{
		Timeout: accountProbeTimeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 2 {
				return errors.New("too many redirects")
			}
			if len(via) == 0 || req.URL.Scheme != "https" || req.URL.Host != via[0].URL.Host {
				return errors.New("cross-origin redirect blocked")
			}
			return nil
		},
	}
}

func doQuotaHTTPGet(ctx context.Context, endpoint string, headers map[string]string) (status int, body []byte, retryAfter int64, err error) {
	runCtx, cancel := context.WithTimeout(ctx, accountProbeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(runCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return 0, nil, 0, err
	}
	for k, v := range headers {
		if strings.TrimSpace(v) != "" {
			req.Header.Set(k, v)
		}
	}
	if req.Header.Get("Accept") == "" {
		req.Header.Set("Accept", "application/json")
	}
	if req.Header.Get("User-Agent") == "" {
		req.Header.Set("User-Agent", "agents-hub/lwt")
	}
	resp, err := quotaClient().Do(req)
	if err != nil {
		return 0, nil, 0, err
	}
	defer resp.Body.Close()
	status = resp.StatusCode
	if status == http.StatusTooManyRequests {
		retryAfter = parseQuotaRetryAfter(resp.Header.Get("Retry-After"), time.Now())
	}
	if status < 200 || status >= 300 {
		return status, nil, retryAfter, nil
	}
	body, err = io.ReadAll(io.LimitReader(resp.Body, accountQuotaMaxBody))
	if err != nil {
		return status, nil, retryAfter, err
	}
	return status, body, retryAfter, nil
}

func parseQuotaRetryAfter(raw string, now time.Time) int64 {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0
	}
	var secs int64
	if n, err := strconv.ParseInt(s, 10, 64); err == nil {
		secs = n
	} else if t, err := http.ParseTime(s); err == nil {
		secs = int64(math.Ceil(t.Sub(now).Seconds()))
	} else {
		return 0
	}
	if secs <= 0 {
		return 0
	}
	if secs > 300 {
		secs = 300
	}
	return secs
}

func mapQuotaHTTPStatus(agent, accountID string, now time.Time, status int, retryAfter int64) accountQuotaResult {
	switch {
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return quotaErrorResult(agent, accountID, now, quotaStateRevoked, "上游返回未授权，凭据可能已失效或被撤销")
	case status == http.StatusTooManyRequests:
		r := quotaErrorResult(agent, accountID, now, quotaStateRateLimited, "请求过于频繁，请稍后再试")
		r.RetryAfterSeconds = retryAfter
		return r
	default:
		return quotaErrorResult(agent, accountID, now, quotaStateNetworkError, fmt.Sprintf("上游返回状态码 %d", status))
	}
}

func quotaFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0, false
		}
		return x, true
	case json.Number:
		f, err := x.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	}
	return 0, false
}

func quotaUnixTime(f float64) time.Time {
	if f <= 0 || math.IsNaN(f) || math.IsInf(f, 0) {
		return time.Time{}
	}
	if f >= 1e12 {
		return time.UnixMilli(int64(f)).UTC()
	}
	return time.Unix(int64(f), 0).UTC()
}

func quotaParseTimeValue(v any) time.Time {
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
		if f, err := strconv.ParseFloat(s, 64); err == nil {
			return quotaUnixTime(f)
		}
	case float64:
		return quotaUnixTime(x)
	case json.Number:
		if f, err := x.Float64(); err == nil {
			return quotaUnixTime(f)
		}
	case int64:
		return quotaUnixTime(float64(x))
	case int:
		return quotaUnixTime(float64(x))
	}
	return time.Time{}
}

func quotaPositiveSeconds(v any) int64 {
	f, ok := quotaFloat(v)
	if !ok || f <= 0 || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0
	}
	return int64(f)
}

func quotaRound2(v float64) float64 {
	return math.Round(v*100) / 100
}

func quotaClampPercent(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	if v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}

func quotaBuildWindow(id, label string, used float64, resetsAt time.Time, resetAfter int64, now time.Time) accountQuotaWindow {
	used = quotaRound2(quotaClampPercent(used))
	if used < 0 {
		used = 0
	}
	if resetAfter < 0 {
		resetAfter = 0
	}
	if resetsAt.IsZero() && resetAfter > 0 {
		resetsAt = now.Add(time.Duration(resetAfter) * time.Second)
	}
	if !resetsAt.IsZero() && resetAfter <= 0 {
		delta := int64(resetsAt.Sub(now).Seconds())
		if delta < 0 {
			delta = 0
		}
		resetAfter = delta
	}
	w := accountQuotaWindow{
		ID:                id,
		Label:             label,
		UsedPercent:       used,
		RemainingPercent:  quotaRound2(100 - used),
		ResetAfterSeconds: resetAfter,
	}
	if !resetsAt.IsZero() {
		w.ResetsAt = resetsAt.UTC().Format(time.RFC3339)
	}
	return w
}

func parseClaudeQuotaBody(body []byte, now time.Time) ([]accountQuotaWindow, bool) {
	var doc map[string]any
	if err := json.Unmarshal(body, &doc); err != nil || doc == nil {
		return nil, false
	}
	specs := []struct {
		id, label, key string
	}{
		{"five_hour", "5 小时", "five_hour"},
		{"seven_day", "7 天", "seven_day"},
	}
	windows := make([]accountQuotaWindow, 0, len(specs))
	for _, spec := range specs {
		raw, ok := doc[spec.key]
		if !ok || raw == nil {
			continue
		}
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		utilRaw, exists := m["utilization"]
		if !exists || utilRaw == nil {
			continue
		}
		used, ok := quotaFloat(utilRaw)
		if !ok {
			continue
		}
		resets := quotaParseTimeValue(m["resets_at"])
		resetAfter := quotaPositiveSeconds(m["reset_after_seconds"])
		windows = append(windows, quotaBuildWindow(spec.id, spec.label, used, resets, resetAfter, now))
	}
	if len(windows) == 0 {
		return nil, false
	}
	return windows, true
}

func quotaExtractUsedPercent(m map[string]any, keys ...string) (float64, bool) {
	for _, key := range keys {
		if v, ok := m[key]; ok && v != nil {
			if f, ok := quotaFloat(v); ok {
				return f, true
			}
		}
	}
	return 0, false
}

func parseCodexQuotaBody(body []byte, now time.Time) ([]accountQuotaWindow, bool) {
	var doc map[string]any
	if err := json.Unmarshal(body, &doc); err != nil || doc == nil {
		return nil, false
	}
	var primary, secondary map[string]any
	if rl, ok := doc["rate_limit"].(map[string]any); ok {
		primary, _ = rl["primary_window"].(map[string]any)
		secondary, _ = rl["secondary_window"].(map[string]any)
	}
	if primary == nil {
		primary, _ = doc["primary"].(map[string]any)
	}
	if secondary == nil {
		secondary, _ = doc["secondary"].(map[string]any)
	}
	specs := []struct {
		id, label string
		m         map[string]any
	}{
		{"primary", "主窗口", primary},
		{"secondary", "次窗口", secondary},
	}
	windows := make([]accountQuotaWindow, 0, len(specs))
	for _, spec := range specs {
		if spec.m == nil {
			continue
		}
		used, ok := quotaExtractUsedPercent(spec.m, "used_percent", "utilization", "usedPercent", "percent_used")
		if !ok {
			continue
		}
		resets := quotaParseTimeValue(spec.m["reset_at"])
		if resets.IsZero() {
			resets = quotaParseTimeValue(spec.m["resetAt"])
		}
		resetAfter := quotaPositiveSeconds(spec.m["reset_after_seconds"])
		if resetAfter == 0 {
			resetAfter = quotaPositiveSeconds(spec.m["resetAfterSeconds"])
		}
		windows = append(windows, quotaBuildWindow(spec.id, spec.label, used, resets, resetAfter, now))
	}
	if len(windows) == 0 {
		return nil, false
	}
	return windows, true
}

// ---------- per-agent fetch ----------

func (s *Server) fetchClaudeQuota(ctx context.Context, accountID string, cred quotaCredential, now time.Time) accountQuotaResult {
	base := newQuotaResult(provider.AgentClaude, accountID, now)
	if len(cred.data) == 0 {
		base.State = quotaStateMissing
		base.Reason = "未检测到 Claude 订阅凭据"
		return base
	}
	shape, expiresAt, _, emailMasked := extractCredentialMeta(provider.AgentClaude, cred.name, cred.data)
	base.EmailMasked = emailMasked
	switch shape {
	case "api-key":
		base.State = quotaStateAPIKey
		base.Reason = "当前为 API Key 形态，无订阅额度"
		return base
	case "oauth":
	default:
		base.State = quotaStateMissing
		base.Reason = "Claude 凭据文件结构不完整"
		return base
	}
	if expiresAt != "" {
		if exp, err := time.Parse(time.RFC3339, expiresAt); err == nil && now.After(exp) {
			base.State = quotaStateExpired
			base.Reason = "本地 access token 已过期（未自动刷新）"
			return base
		}
	}
	var parsed map[string]any
	if err := json.Unmarshal(cred.data, &parsed); err != nil {
		base.State = quotaStateMissing
		base.Reason = "Claude 凭据文件无法解析"
		return base
	}
	oauth, _ := parsed["claudeAiOauth"].(map[string]any)
	token, _ := oauth["accessToken"].(string)
	token = strings.TrimSpace(token)
	if token == "" {
		base.State = quotaStateMissing
		base.Reason = "缺少可用的 OAuth access token"
		return base
	}

	status, body, retryAfter, err := doQuotaHTTPGet(ctx, claudeQuotaEndpoint, map[string]string{
		"Authorization":     "Bearer " + token,
		"anthropic-version": "2023-06-01",
		"anthropic-beta":    "oauth-2025-04-20",
		"Accept":            "application/json",
		"User-Agent":        "agents-hub/lwt",
	})
	if err != nil {
		base.State = quotaStateNetworkError
		base.Reason = "请求 Claude 额度接口失败或超时"
		return base
	}
	if status < 200 || status >= 300 {
		return mapQuotaHTTPStatus(provider.AgentClaude, accountID, now, status, retryAfter)
	}
	windows, ok := parseClaudeQuotaBody(body, now)
	if !ok || len(windows) == 0 {
		base.State = quotaStateParseError
		base.Reason = "Claude 额度响应结构无法识别"
		return base
	}
	base.State = quotaStateOK
	base.Source = "quota_api"
	base.Windows = windows[:min(len(windows), accountQuotaMaxWin)]
	return base
}

func (s *Server) fetchCodexQuota(ctx context.Context, accountID string, cred quotaCredential, now time.Time) accountQuotaResult {
	base := newQuotaResult(provider.AgentCodex, accountID, now)
	if len(cred.data) == 0 {
		base.State = quotaStateMissing
		base.Reason = "未检测到 Codex 订阅凭据"
		return base
	}
	shape, _, _, emailMasked := extractCredentialMeta(provider.AgentCodex, cred.name, cred.data)
	base.EmailMasked = emailMasked
	var parsed map[string]any
	_ = json.Unmarshal(cred.data, &parsed)
	if shape == "api-key" {
		base.State = quotaStateAPIKey
		base.Reason = "当前为 API Key 形态，无订阅额度"
		return base
	}
	if shape != "oauth" {
		if parsed != nil {
			if k, _ := parsed["OPENAI_API_KEY"].(string); strings.TrimSpace(k) != "" {
				base.State = quotaStateAPIKey
				base.Reason = "当前为 API Key 形态，无订阅额度"
				return base
			}
		}
		base.State = quotaStateMissing
		base.Reason = "Codex 凭据文件结构不完整"
		return base
	}
	tokens, _ := parsed["tokens"].(map[string]any)
	if tokens == nil {
		base.State = quotaStateMissing
		base.Reason = "Codex 凭据缺少 tokens 字段"
		return base
	}
	token, _ := tokens["access_token"].(string)
	token = strings.TrimSpace(token)
	if token == "" {
		base.State = quotaStateMissing
		base.Reason = "缺少可用的 OAuth access token"
		return base
	}
	if expRaw, ok := tokens["expires_at"]; ok {
		if exp := quotaParseTimeValue(expRaw); !exp.IsZero() && now.After(exp) {
			base.State = quotaStateExpired
			base.Reason = "本地 access token 已过期（未自动刷新）"
			return base
		}
	}
	chatgptAccountID, _ := tokens["account_id"].(string)
	if strings.TrimSpace(chatgptAccountID) == "" {
		chatgptAccountID, _ = parsed["account_id"].(string)
	}

	headers := map[string]string{
		"Authorization": "Bearer " + token,
		"Accept":        "application/json",
		"User-Agent":    "agents-hub/lwt",
	}
	if strings.TrimSpace(chatgptAccountID) != "" {
		headers["ChatGPT-Account-Id"] = strings.TrimSpace(chatgptAccountID)
	}
	status, body, retryAfter, err := doQuotaHTTPGet(ctx, codexQuotaEndpoint, headers)
	if err != nil {
		base.State = quotaStateNetworkError
		base.Reason = "请求 Codex 额度接口失败或超时"
		return base
	}
	if status < 200 || status >= 300 {
		return mapQuotaHTTPStatus(provider.AgentCodex, accountID, now, status, retryAfter)
	}
	windows, ok := parseCodexQuotaBody(body, now)
	if !ok || len(windows) == 0 {
		base.State = quotaStateParseError
		base.Reason = "Codex 额度响应结构无法识别"
		return base
	}
	base.State = quotaStateOK
	base.Source = "quota_api"
	base.Windows = windows[:min(len(windows), accountQuotaMaxWin)]
	return base
}

type quotaLimitedBuffer struct {
	buf   bytes.Buffer
	limit int
}

func (b *quotaLimitedBuffer) Write(p []byte) (int, error) {
	rem := b.limit - b.buf.Len()
	if rem > 0 {
		if len(p) > rem {
			b.buf.Write(p[:rem])
		} else {
			b.buf.Write(p)
		}
	}
	return len(p), nil
}

func (s *Server) fetchAgyQuota(ctx context.Context, accountID, activeID string, cred quotaCredential, now time.Time) accountQuotaResult {
	base := newQuotaResult(provider.AgentAgy, accountID, now)
	if len(cred.data) == 0 {
		if cred.home != "" && s.homeHasAPIKeyEnv(provider.AgentAgy, cred.home) {
			base.State = quotaStateAPIKey
			base.Reason = "当前为 Gemini API Key 形态，无订阅额度"
			return base
		}
		base.State = quotaStateMissing
		base.Reason = "未检测到 agy 订阅凭据"
		return base
	}
	shape, expiresAt, _, emailMasked := extractCredentialMeta(provider.AgentAgy, cred.name, cred.data)
	base.EmailMasked = emailMasked
	if shape != "oauth" {
		if cred.home != "" && s.homeHasAPIKeyEnv(provider.AgentAgy, cred.home) {
			base.State = quotaStateAPIKey
			base.Reason = "当前为 Gemini API Key 形态，无订阅额度"
			return base
		}
		base.State = quotaStateMissing
		base.Reason = "agy 凭据文件结构不完整"
		return base
	}
	if expiresAt != "" {
		if exp, err := time.Parse(time.RFC3339, expiresAt); err == nil && now.After(exp) {
			if !credentialHasRefreshToken(provider.AgentAgy, cred.name, cred.data) {
				base.State = quotaStateExpired
				base.Reason = "本地 OAuth 凭据已过期且无 refresh_token，请重新登录"
				return base
			}
		}
	}
	if accountID != "" && accountID != activeID {
		base.State = quotaStateUnsupported
		base.Reason = "仅支持查询当前生效的 agy 账号额度，请先切换为当前账号"
		return base
	}
	if cred.home == "" {
		base.State = quotaStateUnsupported
		base.Reason = "当前生效的 agy 凭据文件未就绪，无法查询额度"
		return base
	}

	runCtx, cancel := context.WithTimeout(ctx, accountProbeTimeout)
	defer cancel()
	cmd := exec.CommandContext(runCtx, resolveAgentExecutable("agy"), "usage", "--json")
	cmd.Env = buildLiveHomeCLIEnv(provider.AgentAgy, cred.home)
	cmd.Stdin = nil
	out := &quotaLimitedBuffer{limit: accountQuotaMaxBody}
	cmd.Stdout = out
	cmd.Stderr = io.Discard
	err := cmd.Run()
	if runCtx.Err() == context.DeadlineExceeded {
		base.State = quotaStateNetworkError
		base.Reason = "执行 agy usage 超时（8s）"
		return base
	}
	if err != nil {
		var execErr *exec.Error
		if errors.As(err, &execErr) || errors.Is(err, exec.ErrNotFound) {
			base.State = quotaStateUnsupported
			base.Reason = "未找到或无法执行 agy CLI"
			return base
		}
		base.State = quotaStateUnsupported
		base.Reason = "agy usage 命令未返回可用额度信息"
		return base
	}
	windows, ok := parseAgyQuotaJSON(out.buf.Bytes(), now)
	if !ok || len(windows) == 0 {
		base.State = quotaStateUnsupported
		base.Reason = "当前版本 agy CLI 输出未提供可解析的额度字段"
		return base
	}
	base.State = quotaStateOK
	base.Source = "cli"
	base.Windows = windows[:min(len(windows), accountQuotaMaxWin)]
	return base
}

// ---------- agy JSON parser ----------

type agyQuotaEntry struct {
	label string
	obj   map[string]any
}

func parseAgyQuotaJSON(raw []byte, now time.Time) ([]accountQuotaWindow, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, false
	}
	var doc any
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return nil, false
	}
	var entries []agyQuotaEntry
	findAgyQuotaContainers(doc, &entries, 0)
	if len(entries) == 0 {
		// Fall back to scanning the root object/array for window-shaped objects.
		collectAgyWindowEntries(doc, "", &entries, 0)
	}
	seen := map[string]bool{}
	windows := make([]accountQuotaWindow, 0, accountQuotaMaxWin)
	for _, entry := range entries {
		used, ok := agyEntryUsedPercent(entry.obj)
		if !ok {
			continue
		}
		label := agyEntryLabel(entry.label, entry.obj)
		if label == "" {
			label = "额度窗口"
		}
		id := strings.ToLower(strings.TrimSpace(label))
		if id == "" {
			id = "window"
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		resets := time.Time{}
		for _, key := range []string{"reset_at", "resetAt", "reset_time", "resetTime", "resets_at", "resetsAt"} {
			if t := quotaParseTimeValue(entry.obj[key]); !t.IsZero() {
				resets = t
				break
			}
		}
		resetAfter := int64(0)
		for _, key := range []string{"reset_after_seconds", "resetAfterSeconds", "reset_in_seconds", "resetInSeconds", "seconds_until_reset", "secondsUntilReset"} {
			if v := quotaPositiveSeconds(entry.obj[key]); v > 0 {
				resetAfter = v
				break
			}
		}
		windows = append(windows, quotaBuildWindow(id, label, used, resets, resetAfter, now))
		if len(windows) >= accountQuotaMaxWin {
			break
		}
	}
	if len(windows) == 0 {
		return nil, false
	}
	return windows, true
}

func isAgyQuotaContainerKey(key string) bool {
	switch strings.ToLower(strings.TrimSpace(key)) {
	case "windows", "quotas", "buckets", "groups":
		return true
	}
	return false
}

func findAgyQuotaContainers(node any, out *[]agyQuotaEntry, depth int) {
	if depth > 8 || node == nil {
		return
	}
	switch v := node.(type) {
	case map[string]any:
		for k, child := range v {
			if isAgyQuotaContainerKey(k) && child != nil {
				collectAgyWindowEntries(child, "", out, depth+1)
				continue
			}
			findAgyQuotaContainers(child, out, depth+1)
		}
	case []any:
		for _, item := range v {
			findAgyQuotaContainers(item, out, depth+1)
		}
	}
}

func collectAgyWindowEntries(node any, label string, out *[]agyQuotaEntry, depth int) {
	if depth > 8 || node == nil {
		return
	}
	switch v := node.(type) {
	case map[string]any:
		if agyLooksLikeWindow(v) {
			*out = append(*out, agyQuotaEntry{label: label, obj: v})
			return
		}
		for k, child := range v {
			if child == nil {
				continue
			}
			collectAgyWindowEntries(child, k, out, depth+1)
		}
	case []any:
		for _, item := range v {
			collectAgyWindowEntries(item, label, out, depth+1)
		}
	}
}

func agyLooksLikeWindow(m map[string]any) bool {
	for _, key := range []string{
		"used_percent", "usedPercent", "utilization", "percent_used", "percentUsed",
		"remaining_percent", "remainingPercent", "remaining_fraction", "remainingFraction",
		"used_fraction", "usedFraction",
	} {
		if v, ok := m[key]; ok && v != nil {
			if _, ok := quotaFloat(v); ok {
				return true
			}
		}
	}
	return false
}

func agyEntryUsedPercent(m map[string]any) (float64, bool) {
	for _, key := range []string{"used_percent", "usedPercent", "utilization", "percent_used", "percentUsed"} {
		if v, ok := m[key]; ok && v != nil {
			if f, ok := quotaFloat(v); ok {
				return quotaClampPercent(f), true
			}
		}
	}
	for _, key := range []string{"remaining_percent", "remainingPercent"} {
		if v, ok := m[key]; ok && v != nil {
			if f, ok := quotaFloat(v); ok {
				return quotaClampPercent(100 - f), true
			}
		}
	}
	for _, key := range []string{"remaining_fraction", "remainingFraction"} {
		if v, ok := m[key]; ok && v != nil {
			if f, ok := quotaFloat(v); ok {
				return quotaClampPercent((1 - f) * 100), true
			}
		}
	}
	for _, key := range []string{"used_fraction", "usedFraction"} {
		if v, ok := m[key]; ok && v != nil {
			if f, ok := quotaFloat(v); ok {
				return quotaClampPercent(f * 100), true
			}
		}
	}
	return 0, false
}

func agyEntryLabel(fallback string, m map[string]any) string {
	candidates := []string{}
	for _, key := range []string{"name", "label", "title", "id", "window", "type"} {
		if s, ok := m[key].(string); ok {
			candidates = append(candidates, s)
		}
	}
	if fallback != "" {
		candidates = append(candidates, fallback)
	}
	for _, c := range candidates {
		clean := sanitizeQuotaLabel(c)
		if clean != "" {
			return clean
		}
	}
	return ""
}

func sanitizeQuotaLabel(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	var b strings.Builder
	count := 0
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
		count++
		if count >= 32 {
			break
		}
	}
	out := strings.TrimSpace(b.String())
	switch strings.ToLower(out) {
	case "five_hour", "five-hour", "5h":
		return "5 小时"
	case "seven_day", "seven-day", "7d":
		return "7 天"
	}
	return out
}
