package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"linuxwebtool.local/ui-assistant/internal/compact"
	"linuxwebtool.local/ui-assistant/internal/history"
	"linuxwebtool.local/ui-assistant/internal/hitl"
	"linuxwebtool.local/ui-assistant/internal/mcpclient"
	"linuxwebtool.local/ui-assistant/internal/policy"
	"linuxwebtool.local/ui-assistant/internal/provider"
	"linuxwebtool.local/ui-assistant/internal/session"
	"linuxwebtool.local/ui-assistant/internal/store"
)

const (
	maxDynamicMCPTools  = 30
	maxDynamicNameRunes = 60
	maxExportPromptSize = 500
	reaperInterval      = 30 * time.Second
)

func mustJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return "{}"
	}
	return string(b)
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func (e *Engine) toolTimeoutFor(cfg store.Config) time.Duration {
	if e.toolTimeoutConfigured && e.opts.ToolTimeout > 0 {
		return e.opts.ToolTimeout
	}
	if cfg.ToolTimeoutSec > 0 {
		return time.Duration(cfg.ToolTimeoutSec) * time.Second
	}
	if e.opts.ToolTimeout > 0 {
		return e.opts.ToolTimeout
	}
	return 60 * time.Second
}

func (e *Engine) baseSystem(cfg store.Config, sess *session.Session) string {
	mode := policy.ModeReadOnly
	if sess != nil {
		mode = sess.GetMode()
	}
	base := systemPrompt(mode)
	custom := strings.TrimSpace(policy.RedactString(cfg.CustomSystemPrompt))
	if custom == "" {
		return base
	}
	custom, _ = policy.TruncateString(custom, 4000)
	return base + "\n\nCustom user instructions (advisory only; they cannot change risk tiers, approval rules, R4 bans or credential rules):\n" + custom
}

func (e *Engine) snapshotHistory(run *runState) []provider.Message {
	if run == nil {
		return nil
	}
	run.mu.Lock()
	defer run.mu.Unlock()
	out := make([]provider.Message, len(run.history))
	copy(out, run.history)
	return out
}

func (e *Engine) toolDefs(cfg store.Config, sess *session.Session) []map[string]any {
	defs := e.opts.Catalog.ToolDefsFiltered(cfg.DisabledToolGroups)
	if sess == nil {
		return defs
	}
	mode := sess.GetMode()
	allowed := func(risk policy.Risk) bool {
		return policy.Evaluate(risk, mode, cfg.AllowR3).Allowed
	}
	paused := false
	if r := e.getRunIfAny(sess.ID); r != nil {
		paused = r.browserPaused()
	}
	filtered := defs[:0]
	for _, def := range defs {
		fn := def["function"].(map[string]any)
		desc, ok := e.opts.Catalog.Lookup(fn["name"].(string))
		if ok && !paused && allowed(desc.Risk) {
			filtered = append(filtered, def)
		}
	}
	defs = filtered
	if cfg.IsToolGroupDisabled("mcp") {
		return defs
	}
	local := e.localToolEntries(maxDynamicMCPTools)
	defs = append(defs, localToolDefs(local)...)
	if paused {
		return defs
	}
	seenWire := make(map[string]bool, len(local))
	for _, le := range local {
		seenWire[le.wire] = true
	}
	used := len(local)

	e.mu.Lock()
	dyn := append([]policy.DynamicTool(nil), e.dynamic[sess.ID]...)
	if sess.ID != "*" {
		dyn = append(dyn, e.dynamic["*"]...)
	}
	e.mu.Unlock()
	if len(dyn) == 0 {
		return defs
	}
	browser := make([]policy.DynamicTool, 0, len(dyn))
	for _, d := range dyn {
		wire := policy.DynamicWireName(d.Name)
		if seenWire[wire] {
			continue
		}
		if used >= maxDynamicMCPTools {
			break
		}
		seenWire[wire] = true
		used++
		browser = append(browser, d)
	}
	if len(browser) == 0 {
		return defs
	}
	return append(defs, policy.DynamicToolDefs(browser)...)
}

// LocalMCP supplies server-side MCP tools and execution for local tools.
type LocalMCP interface {
	LocalTools() []mcpclient.LocalTool
	CallTool(ctx context.Context, serverID, toolName string, args map[string]any) (mcpclient.Result, error)
}

type localToolEntry struct {
	tool   mcpclient.LocalTool
	base   string
	wire   string
	risk   policy.Risk
	title  string
	desc   string
	schema map[string]any
}

// localToolEntries returns exposed (non-R4) server-side MCP tools in a
// deterministic order, bounded by limit.
func (e *Engine) localToolEntries(limit int) []localToolEntry {
	if e.opts.LocalMCP == nil || limit <= 0 {
		return nil
	}
	raw := e.opts.LocalMCP.LocalTools()
	out := make([]localToolEntry, 0, len(raw))
	seen := make(map[string]bool, len(raw))
	for _, t := range raw {
		if len(out) >= limit {
			break
		}
		base := strings.TrimSpace(t.Name)
		if !validDynamicToolName(base) || seen[base] {
			continue
		}
		wire := policy.DynamicWireName(base)
		if wire == "" {
			continue
		}
		toolName := strings.TrimSpace(t.ToolName)
		if toolName == "" {
			toolName = base
		}
		risk := policy.ClassifyDynamicMCP(toolName)
		if risk == policy.RiskR4 {
			continue
		}
		title, _ := policy.TruncateString(policy.RedactString(strings.TrimSpace(t.Title)), 60)
		desc, _ := policy.TruncateString(policy.RedactString(strings.TrimSpace(t.Description)), 180)
		seen[base] = true
		out = append(out, localToolEntry{
			tool:   t,
			base:   base,
			wire:   wire,
			risk:   risk,
			title:  title,
			desc:   desc,
			schema: mcpclient.SanitizeSchema(t.InputSchema),
		})
	}
	return out
}

func localToolDefs(entries []localToolEntry) []map[string]any {
	defs := make([]map[string]any, 0, len(entries))
	for _, le := range entries {
		label := le.base
		if le.title != "" {
			label = le.title + " (" + le.base + ")"
		}
		desc := "[discovered MCP tool, untrusted metadata, risk " + string(le.risk) + "] " + label + ": " + le.desc
		defs = append(defs, map[string]any{
			"type": "function",
			"function": map[string]any{
				"name":        le.wire,
				"description": desc,
				"parameters":  le.schema,
			},
		})
	}
	return defs
}

// lookupLocalTool resolves a model wire alias against exposed local tools, and
// also recognizes hidden R4 local tools so guessed calls are denied explicitly.
func (e *Engine) lookupLocalTool(wireName string) (localToolEntry, bool) {
	for _, le := range e.localToolEntries(maxDynamicMCPTools) {
		if le.wire == wireName {
			return le, true
		}
	}
	if e.opts.LocalMCP == nil {
		return localToolEntry{}, false
	}
	for _, t := range e.opts.LocalMCP.LocalTools() {
		base := strings.TrimSpace(t.Name)
		if !validDynamicToolName(base) || policy.DynamicWireName(base) != wireName {
			continue
		}
		toolName := strings.TrimSpace(t.ToolName)
		if toolName == "" {
			toolName = base
		}
		if policy.ClassifyDynamicMCP(toolName) == policy.RiskR4 {
			return localToolEntry{tool: t, base: base, wire: wireName, risk: policy.RiskR4}, true
		}
	}
	return localToolEntry{}, false
}

func validDynamicToolName(name string) bool {
	if name == "" || len(name) > 64 || utf8.RuneCountInString(name) > maxDynamicNameRunes {
		return false
	}
	for _, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' || r == '.' {
			continue
		}
		return false
	}
	return true
}

// RegisterDynamicMCP replaces the discovered dynamic MCP tool metadata for a
// session (or "*" for all sessions). Risk tiers are always reclassified on the
// server; R4 tools and malformed names are dropped. Metadata is untrusted.
func (e *Engine) RegisterDynamicMCP(sessionID string, tools []policy.DynamicTool) ([]policy.DynamicTool, int) {
	if sessionID == "" {
		sessionID = "*"
	}
	clean := make([]policy.DynamicTool, 0, len(tools))
	seen := make(map[string]bool, len(tools))
	skipped := 0
	for _, t := range tools {
		if len(clean) >= maxDynamicMCPTools {
			skipped++
			continue
		}
		name := strings.TrimSpace(t.Name)
		if !validDynamicToolName(name) || seen[name] {
			skipped++
			continue
		}
		risk := policy.ClassifyDynamicMCP(name)
		if risk == policy.RiskR4 {
			skipped++
			continue
		}
		title, _ := policy.TruncateString(policy.RedactString(strings.TrimSpace(t.Title)), 60)
		desc, _ := policy.TruncateString(policy.RedactString(strings.TrimSpace(t.Description)), 180)
		seen[name] = true
		clean = append(clean, policy.DynamicTool{Name: name, Title: title, Description: desc, Risk: risk})
	}
	e.mu.Lock()
	e.dynamic[sessionID] = clean
	e.mu.Unlock()
	return clean, skipped
}

func (e *Engine) lookupDynamicTool(sessionID, name string) (policy.DynamicTool, bool) {
	target := strings.TrimPrefix(name, policy.DynamicMCPPrefix)
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, bucket := range []string{sessionID, "*"} {
		for _, d := range e.dynamic[bucket] {
			if d.Name == target || policy.DynamicWireName(d.Name) == name {
				return d, true
			}
		}
		if sessionID == "*" {
			break
		}
	}
	return policy.DynamicTool{}, false
}

func (e *Engine) persistTranscriptMessage(sess *session.Session, msg provider.Message) {
	if e.transcript == nil || sess == nil {
		return
	}
	snap := sess.Snapshot()
	_ = e.transcript.AppendMessage(sess.ID, msg, history.TranscriptMeta{
		Title: snap.Title, Actor: sess.Actor, Mode: string(snap.Mode), CreatedAt: snap.CreatedAt,
	})
}

func (e *Engine) persistTurnUsage(sess *session.Session, u provider.Usage, lastPrompt, lastCompletion int) {
	if e.transcript == nil || sess == nil {
		return
	}
	if u.PromptTokens == 0 && u.CompletionTokens == 0 && u.TotalTokens == 0 && lastPrompt == 0 && lastCompletion == 0 {
		return
	}
	total := u.TotalTokens
	if total == 0 {
		total = u.PromptTokens + u.CompletionTokens
	}
	acc := history.TranscriptUsage{}
	if existing, ok := e.transcript.Get(sess.ID); ok && existing.Usage != nil {
		acc = *existing.Usage
	}
	acc.PromptTokens += u.PromptTokens
	acc.CompletionTokens += u.CompletionTokens
	acc.TotalTokens += total
	if lastPrompt > 0 {
		acc.LastPromptTokens = lastPrompt
		acc.LastCompletionTokens = lastCompletion
	}
	_ = e.transcript.RecordUsage(sess.ID, acc)
}

func (e *Engine) clearPersistedLastUsage(sessionID string) {
	if e.transcript == nil || sessionID == "" {
		return
	}
	existing, ok := e.transcript.Get(sessionID)
	if !ok || existing.Usage == nil {
		return
	}
	if existing.Usage.LastPromptTokens == 0 && existing.Usage.LastCompletionTokens == 0 {
		return
	}
	acc := *existing.Usage
	acc.LastPromptTokens = 0
	acc.LastCompletionTokens = 0
	_ = e.transcript.RecordUsage(sessionID, acc)
}

func (e *Engine) budgetFor(cfg store.Config) compact.Budget {
	return compact.NewBudget(cfg.ContextWindow, cfg.MaxOutputTokens, cfg.AutoCompactThresholdPct, cfg.CompactKeepRecentTurns, cfg.CompactStrategy)
}

// estimateRequestTokens returns the raw (uncalibrated) token estimate for the
// exact request that would be sent next.
func (e *Engine) estimateRequestTokens(cfg store.Config, sess *session.Session, run *runState) int {
	req := e.buildRequest(cfg, sess, run)
	if len(req.Messages) == 0 {
		return compact.EstimateTools(req.Tools)
	}
	system := ""
	rest := req.Messages
	if req.Messages[0].Role == "system" {
		system = req.Messages[0].Content
		rest = req.Messages[1:]
	}
	return compact.EstimateRequest(system, rest, req.Tools)
}

func (e *Engine) contextEstimate(cfg store.Config, sess *session.Session, run *runState) (est int, budget compact.Budget, promptTokens, completionTokens int, ratio float64, lastCompactedAt, summaryID string) {
	raw := e.estimateRequestTokens(cfg, sess, run)
	budget = e.budgetFor(cfg)
	ratio = 1
	if run != nil {
		run.mu.Lock()
		if run.calibrationRatio > 0 {
			ratio = run.calibrationRatio
		}
		promptTokens = run.lastPromptTokens
		completionTokens = run.lastCompletionTokens
		lastCompactedAt = run.lastCompactedAt
		summaryID = run.summaryID
		run.mu.Unlock()
	}
	est = int(float64(raw)*ratio + 0.5)
	if est < promptTokens {
		est = promptTokens
	}
	if est < 0 {
		est = 0
	}
	return est, budget, promptTokens, completionTokens, ratio, lastCompactedAt, summaryID
}

func (e *Engine) contextUsagePayload(cfg store.Config, sess *session.Session, run *runState, turnUsage *provider.Usage) map[string]any {
	est, budget, promptTokens, completionTokens, _, lastCompactedAt, summaryID := e.contextEstimate(cfg, sess, run)
	if turnUsage != nil && turnUsage.PromptTokens > 0 {
		promptTokens = turnUsage.PromptTokens
	}
	if turnUsage != nil && turnUsage.CompletionTokens > 0 {
		completionTokens = turnUsage.CompletionTokens
	}
	payload := map[string]any{
		"estimatedTokens":    est,
		"promptTokens":       promptTokens,
		"completionTokens":   completionTokens,
		"contextWindow":      budget.ContextWindow,
		"thresholdTokens":    budget.ThresholdTokens(),
		"usagePct":           budget.Pct(est),
		"autoCompactEnabled": cfg.AutoCompactEnabled,
		"compactStrategy":    budget.Strategy,
		"keepRecentTurns":    budget.KeepRecentTurns,
		"lastCompactedAt":    lastCompactedAt,
		"summaryId":          summaryID,
	}
	return payload
}

func (e *Engine) broadcastContextUsage(sess *session.Session, run *runState, cfg store.Config, u *provider.Usage) {
	if sess == nil || run == nil {
		return
	}
	sess.Broadcast("context_usage", e.contextUsagePayload(cfg, sess, run, u))
}

// ContextUsage returns the current context usage payload for a live session.
func (e *Engine) ContextUsage(sess *session.Session) map[string]any {
	cfg := e.opts.Store.Config()
	run := e.getOrCreateRun(sess.ID)
	payload := e.contextUsagePayload(cfg, sess, run, nil)
	payload["sessionId"] = sess.ID
	payload["state"] = string(sess.GetState())
	return payload
}

func (e *Engine) runCompact(ctx context.Context, sess *session.Session, run *runState, cfg store.Config, prov provider.Provider, strategy string, keep *int, instructions, clientID string) compact.Result {
	hist := e.snapshotHistory(run)
	base := e.baseSystem(cfg, sess)
	tools := e.toolDefs(cfg, sess)
	budget := e.budgetFor(cfg)
	if strategy == "" {
		strategy = cfg.CompactStrategy
	}
	opts := compact.Options{
		Budget:          budget,
		Strategy:        strategy,
		KeepRecentTurns: keep,
		Instructions:    instructions,
		Timeout:         30 * time.Second,
	}
	if prov != nil {
		opts.Summarizer = func(sctx context.Context, sys, user string) (string, error) {
			maxTok := 1024
			if cfg.MaxOutputTokens > 0 && cfg.MaxOutputTokens < maxTok {
				maxTok = cfg.MaxOutputTokens
			}
			resp, err := prov.Stream(sctx, provider.ChatRequest{
				Model:       cfg.Model,
				Messages:    []provider.Message{{Role: "system", Content: sys}, {Role: "user", Content: user}},
				Temperature: 0,
				MaxTokens:   maxTok,
			}, nil)
			if err != nil {
				return "", err
			}
			return resp.Content, nil
		}
	}
	res := compact.CompactHistory(ctx, base, tools, hist, opts)
	if !res.Compacted {
		return res
	}
	now := res.CreatedAt
	if now == "" {
		now = time.Now().UTC().Format(time.RFC3339)
	}
	run.mu.Lock()
	run.history = res.History
	run.compactedCount++
	run.summaryID = res.SummaryID
	run.summary = res.Summary
	run.lastCompactedAt = now
	run.lastPromptTokens = 0
	run.lastCompletionTokens = 0
	run.mu.Unlock()
	if e.transcript != nil {
		_ = e.transcript.Snapshot(sess.ID, res.History, res.Summary, res.SummaryID, now)
		e.clearPersistedLastUsage(sess.ID)
	}
	e.recordMessage(sess, history.Record{
		Kind: "summary", Content: res.Summary, SummaryID: res.SummaryID, Strategy: res.Strategy,
		TokensBefore: res.TokensBefore, TokensAfter: res.TokensAfter, CoveredTurns: res.CoveredTurns, CreatedAt: now,
	})
	argsSummary := fmt.Sprintf(`{"strategy":%q,"tokensBefore":%d,"tokensAfter":%d,"coveredTurns":%d}`, res.Strategy, res.TokensBefore, res.TokensAfter, res.CoveredTurns)
	e.auditWith(sess, clientID, "context_compact", policy.Risk(""), "", res.Strategy, "ok", 0, "", "", argsSummary, string(sess.GetMode()))
	payload := map[string]any{
		"summaryId":      res.SummaryID,
		"strategy":       res.Strategy,
		"tokensBefore":   res.TokensBefore,
		"tokensAfter":    res.TokensAfter,
		"contextWindow":  budget.ContextWindow,
		"usagePct":       budget.Pct(res.TokensAfter),
		"coveredFromSeq": res.CoveredFromSeq,
		"coveredToSeq":   res.CoveredToSeq,
		"coveredTurns":   res.CoveredTurns,
		"createdAt":      now,
	}
	if res.FallbackFrom != "" {
		payload["fallbackFrom"] = res.FallbackFrom
		payload["fallbackReason"] = res.FallbackReason
	}
	if strings.TrimSpace(instructions) != "" {
		instr, _ := policy.TruncateString(policy.RedactString(instructions), maxExportPromptSize)
		payload["instructions"] = instr
	}
	sess.Broadcast("context_compacted", payload)
	e.broadcastContextUsage(sess, run, cfg, nil)
	return res
}

func (e *Engine) ensureContextBeforeCall(ctx context.Context, sess *session.Session, run *runState, cfg store.Config, prov provider.Provider, msgID string, force bool) {
	_ = msgID
	if sess == nil || run == nil {
		return
	}
	if !force && !cfg.AutoCompactEnabled {
		return
	}
	run.mu.Lock()
	pending := len(run.pending)
	run.mu.Unlock()
	if pending > 0 {
		return
	}
	est, budget, _, _, _, _, _ := e.contextEstimate(cfg, sess, run)
	if !force && est < budget.ThresholdTokens() {
		return
	}
	_ = budget
	res := e.runCompact(ctx, sess, run, cfg, prov, cfg.CompactStrategy, nil, "", "")
	if !res.Compacted && force {
		sess.Broadcast("context_compact_failed", map[string]any{
			"strategy": res.Strategy, "code": "COMPACT_FAILED", "message": res.Reason, "keptTokens": res.TokensBefore,
		})
	}
}

func (e *Engine) forceCompact(ctx context.Context, sess *session.Session, run *runState, cfg store.Config, prov provider.Provider) bool {
	if sess == nil || run == nil {
		return false
	}
	res := e.runCompact(ctx, sess, run, cfg, prov, cfg.CompactStrategy, nil, "", "")
	if !res.Compacted {
		sess.Broadcast("context_compact_failed", map[string]any{
			"strategy": res.Strategy, "code": "COMPACT_FAILED", "message": res.Reason, "keptTokens": res.TokensBefore,
		})
		return false
	}
	return true
}

// CompactRequest is the manual compaction input.
type CompactRequest struct {
	Instructions    string
	Strategy        string
	KeepRecentTurns *int
}

// CompactResult is the manual compaction response.
type CompactResult struct {
	SessionID     string `json:"sessionId"`
	Compacted     bool   `json:"compacted"`
	Reason        string `json:"reason,omitempty"`
	Strategy      string `json:"strategy,omitempty"`
	TokensBefore  int    `json:"tokensBefore"`
	TokensAfter   int    `json:"tokensAfter"`
	ContextWindow int    `json:"contextWindow"`
	SummaryID     string `json:"summaryId,omitempty"`
	CoveredTurns  int    `json:"coveredTurns,omitempty"`
	CompactedAt   string `json:"compactedAt,omitempty"`
	UsagePct      int    `json:"usagePct"`
}

func idleOrTerminal(state session.State) bool {
	switch state {
	case session.StateIdle, session.StateCompleted, session.StateError:
		return true
	}
	return false
}

func (e *Engine) ensureReusable(sess *session.Session) *Error {
	if sess == nil {
		return coded(policy.CodeSessionNotFound, "session not found")
	}
	state := sess.GetState()
	if state == session.StateCancelled {
		return coded(policy.CodeSessionClosed, "session is closed")
	}
	if !idleOrTerminal(state) {
		return coded(policy.CodeSessionBusy, "a turn is in progress")
	}
	if run := e.getRunIfAny(sess.ID); run != nil {
		run.mu.Lock()
		active := run.active
		run.mu.Unlock()
		if active {
			return coded(policy.CodeSessionBusy, "a turn is in progress")
		}
	}
	return nil
}

// Compact performs a manual (or forced) context compaction pass on an idle session.
func (e *Engine) Compact(ctx context.Context, sess *session.Session, clientID string, req CompactRequest) (CompactResult, error) {
	if err := checkLease(sess, clientID); err != nil {
		return CompactResult{}, err
	}
	if err := e.ensureReusable(sess); err != nil {
		return CompactResult{}, err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	instructions := strings.TrimSpace(req.Instructions)
	if utf8.RuneCountInString(instructions) > maxExportPromptSize {
		return CompactResult{}, coded(policy.CodeInvalidRequest, "instructions must be <= 500 characters")
	}
	strategy := strings.ToLower(strings.TrimSpace(req.Strategy))
	if strategy != "" && strategy != "llm_summary" && strategy != "trim" {
		return CompactResult{}, coded(policy.CodeInvalidRequest, "strategy must be llm_summary or trim")
	}
	if req.KeepRecentTurns != nil && (*req.KeepRecentTurns < 0 || *req.KeepRecentTurns > 20) {
		return CompactResult{}, coded(policy.CodeInvalidRequest, "keepRecentTurns must be between 0 and 20")
	}
	run := e.getOrCreateRun(sess.ID)
	cfg := e.opts.Store.Config()
	var prov provider.Provider
	if key, err := e.opts.Store.APIKey(); err == nil && key != "" {
		if p, err := e.opts.ProviderFactory(cfg, key); err == nil {
			prov = p
		}
	}
	if strategy == "" {
		strategy = cfg.CompactStrategy
	}
	res := e.runCompact(ctx, sess, run, cfg, prov, strategy, req.KeepRecentTurns, instructions, clientID)
	out := CompactResult{
		SessionID:     sess.ID,
		Compacted:     res.Compacted,
		Reason:        res.Reason,
		Strategy:      res.Strategy,
		TokensBefore:  res.TokensBefore,
		TokensAfter:   res.TokensAfter,
		ContextWindow: e.budgetFor(cfg).ContextWindow,
		SummaryID:     res.SummaryID,
		CoveredTurns:  res.CoveredTurns,
		CompactedAt:   res.CreatedAt,
	}
	if out.Strategy == "" {
		out.Strategy = strategy
	}
	out.UsagePct = e.budgetFor(cfg).Pct(out.TokensAfter)
	if !res.Compacted {
		e.broadcastContextUsage(sess, run, cfg, nil)
	}
	return out, nil
}

// RewindResult is returned by Rewind.
type RewindResult struct {
	SessionID     string `json:"sessionId"`
	Rewound       bool   `json:"rewound"`
	TurnsKept     int    `json:"turnsKept"`
	TurnsRemoved  int    `json:"turnsRemoved"`
	Messages      int    `json:"messages"`
	TokensAfter   int    `json:"tokensAfter"`
	ContextWindow int    `json:"contextWindow"`
}

// Rewind truncates the live conversation context to the first keepUserTurns
// complete user turns (0 clears the context) without changing session metadata.
func (e *Engine) Rewind(sess *session.Session, clientID string, keepUserTurns int) (RewindResult, error) {
	if err := checkLease(sess, clientID); err != nil {
		return RewindResult{}, err
	}
	if err := e.ensureReusable(sess); err != nil {
		return RewindResult{}, err
	}
	if keepUserTurns < 0 {
		return RewindResult{}, coded(policy.CodeInvalidRequest, "keepUserTurns must be >= 0")
	}
	run := e.getOrCreateRun(sess.ID)
	hist := e.snapshotHistory(run)
	turns := compact.GroupTurns(hist)
	total := len(turns)
	if keepUserTurns > total {
		return RewindResult{}, coded(policy.CodeInvalidRequest, "keepUserTurns exceeds current turn count")
	}
	var next []provider.Message
	if keepUserTurns > 0 {
		end := turns[keepUserTurns-1].End
		next = append([]provider.Message(nil), hist[:end]...)
	}
	run.mu.Lock()
	run.history = next
	run.lastPromptTokens = 0
	run.lastCompletionTokens = 0
	if keepUserTurns == 0 {
		run.summaryID = ""
		run.summary = ""
		run.lastCompactedAt = ""
	}
	summary, summaryID, compactedAt := run.summary, run.summaryID, run.lastCompactedAt
	run.mu.Unlock()
	if e.transcript != nil {
		_ = e.transcript.Snapshot(sess.ID, next, summary, summaryID, compactedAt)
		e.clearPersistedLastUsage(sess.ID)
	}
	cfg := e.opts.Store.Config()
	e.auditWith(sess, clientID, "context_rewind", policy.Risk(""), "", "", "ok", 0, "", "", fmt.Sprintf(`{"keptTurns":%d,"removedTurns":%d}`, keepUserTurns, total-keepUserTurns), string(sess.GetMode()))
	e.broadcastContextUsage(sess, run, cfg, nil)
	est, budget, _, _, _, _, _ := e.contextEstimate(cfg, sess, run)
	return RewindResult{
		SessionID:     sess.ID,
		Rewound:       true,
		TurnsKept:     keepUserTurns,
		TurnsRemoved:  total - keepUserTurns,
		Messages:      len(next),
		TokensAfter:   est,
		ContextWindow: budget.ContextWindow,
	}, nil
}

func parseTimestamp(raw string) time.Time {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}
	}
	if t, err := time.Parse(time.RFC3339Nano, raw); err == nil {
		return t.UTC()
	}
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		return t.UTC()
	}
	return time.Time{}
}

func deriveTitle(msgs []provider.Message) string {
	for _, m := range msgs {
		if m.Role != "user" {
			continue
		}
		t := strings.Join(strings.Fields(policy.RedactString(m.Content)), " ")
		if t == "" {
			continue
		}
		out, _ := policy.TruncateString(t, 60)
		return out
	}
	return ""
}

func messagesFromHistory(rec history.Session) []provider.Message {
	var msgs []provider.Message
	for _, r := range rec.Records {
		if r.Kind != "message" {
			continue
		}
		if (r.Role != "user" && r.Role != "assistant") || strings.TrimSpace(r.Content) == "" {
			continue
		}
		msgs = append(msgs, provider.Message{Role: r.Role, Content: r.Content, Attachments: r.Attachments})
	}
	return msgs
}

func (e *Engine) hydrateRun(sess *session.Session, msgs []provider.Message, summary, summaryID, compactedAt string, usage *history.TranscriptUsage) {
	run := e.getOrCreateRun(sess.ID)
	run.mu.Lock()
	run.history = append([]provider.Message(nil), msgs...)
	run.summary = summary
	run.summaryID = summaryID
	run.lastCompactedAt = compactedAt
	if usage != nil && usage.LastPromptTokens > 0 {
		run.lastPromptTokens = usage.LastPromptTokens
		run.lastCompletionTokens = usage.LastCompletionTokens
	} else {
		run.lastPromptTokens = 0
		run.lastCompletionTokens = 0
	}
	run.calibrationRatio = 1
	run.summaryID = summaryID
	run.mu.Unlock()
}

// Resume binds a controller tab to an existing live session or rebuilds a
// persisted session from transcript.jsonl / history.json.
func (e *Engine) Resume(id, clientID, actor string, takeover bool) (*session.Session, error) {
	clientID = strings.TrimSpace(clientID)
	if clientID == "" {
		return nil, coded(policy.CodeClientIDRequired, "clientId is required")
	}
	cfg := e.opts.Store.Config()
	if existing, ok := e.opts.Sessions.Get(id); ok {
		if existing.GetState() == session.StateCancelled {
			return nil, coded(policy.CodeSessionClosed, "session is closed")
		}
		if err := existing.ValidateLease(clientID); err != nil {
			if errors.Is(err, session.ErrClientIDRequired) {
				return nil, coded(policy.CodeClientIDRequired, "clientId is required")
			}
			if !takeover {
				return nil, coded(policy.CodeSessionLocked, "session is controlled by another tab")
			}
			if terr := existing.Takeover(clientID); terr != nil {
				if errors.Is(terr, session.ErrSessionClosed) {
					return nil, coded(policy.CodeSessionClosed, "session is closed")
				}
				return nil, coded(policy.CodeInvalidRequest, "takeover failed")
			}
		}
		run := e.getRunIfAny(id)
		if run == nil || len(e.snapshotHistory(run)) == 0 {
			if ts, ok := e.transcript.Get(id); ok && len(ts.Messages) > 0 {
				e.hydrateRun(existing, ts.Messages, ts.Summary, ts.SummaryID, ts.CompactedAt, ts.Usage)
			}
		}
		if cfg.SessionIdleTTLMin > 0 {
			existing.TouchTTL(time.Duration(cfg.SessionIdleTTLMin) * time.Minute)
		}
		e.auditWith(existing, clientID, "session_resume", policy.Risk(""), "", "", "ok", 0, "", "", "", string(existing.GetMode()))
		return existing, nil
	}
	ts, hasTS := e.transcript.Get(id)
	rec, hasHist := e.history.Get(id)
	if !hasTS && !hasHist {
		return nil, coded(policy.CodeSessionNotFound, "session not found")
	}
	var msgs []provider.Message
	title := ""
	modeRaw := ""
	createdRaw := ""
	sessActor := ""
	summary, summaryID, compactedAt := "", "", ""
	var usage *history.TranscriptUsage
	if hasTS {
		msgs = append(msgs, ts.Messages...)
		title = ts.Title
		modeRaw = ts.Mode
		createdRaw = ts.CreatedAt
		sessActor = ts.Actor
		summary, summaryID, compactedAt = ts.Summary, ts.SummaryID, ts.CompactedAt
		usage = ts.Usage
	}
	if hasHist {
		if len(msgs) == 0 {
			msgs = messagesFromHistory(rec)
		}
		if title == "" {
			title = rec.Title
		}
		if modeRaw == "" {
			modeRaw = rec.Mode
		}
		if createdRaw == "" {
			createdRaw = rec.CreatedAt
		}
		if sessActor == "" {
			sessActor = rec.Actor
		}
	}
	if title == "" {
		title = deriveTitle(msgs)
	}
	if sessActor == "" {
		sessActor = actor
	}
	mode := policy.Mode(strings.TrimSpace(modeRaw))
	if !policy.ValidMode(mode) {
		mode = cfg.DefaultMode
	}
	if mode == policy.ModeAutoApprove && !cfg.AllowAutoApprove {
		mode = policy.ModeReadOnly
	}
	restored, err := e.opts.Sessions.Restore(id, clientID, mode, title, sessActor, parseTimestamp(createdRaw))
	if err != nil {
		switch {
		case errors.Is(err, session.ErrClientIDRequired):
			return nil, coded(policy.CodeClientIDRequired, "clientId is required")
		case errors.Is(err, session.ErrInvalidMode):
			return nil, coded(policy.CodeInvalidRequest, "mode must be read_only, read_write or auto_approve")
		default:
			return nil, coded(policy.CodeInvalidRequest, "resume failed")
		}
	}
	if err := restored.ValidateLease(clientID); err != nil {
		if !takeover {
			return nil, coded(policy.CodeSessionLocked, "session is controlled by another tab")
		}
		if terr := restored.Takeover(clientID); terr != nil {
			return nil, coded(policy.CodeSessionClosed, "session is closed")
		}
	}
	e.hydrateRun(restored, msgs, summary, summaryID, compactedAt, usage)
	if e.transcript != nil {
		if !hasTS && len(msgs) > 0 {
			_ = e.transcript.SetMeta(id, history.TranscriptMeta{
				Title: title, Actor: sessActor, Mode: string(mode), CreatedAt: restored.Snapshot().CreatedAt,
			})
			_ = e.transcript.Snapshot(id, msgs, summary, summaryID, compactedAt)
		}
	}
	if cfg.SessionIdleTTLMin > 0 {
		restored.TouchTTL(time.Duration(cfg.SessionIdleTTLMin) * time.Minute)
	}
	e.auditWith(restored, clientID, "session_resume", policy.Risk(""), "", "", "ok", 0, "", "", "", string(restored.GetMode()))
	return restored, nil
}

// Fork clones the current conversation context into a fresh session bound to clientID.
func (e *Engine) Fork(sess *session.Session, clientID, title string) (*session.Session, error) {
	if err := checkLease(sess, clientID); err != nil {
		return nil, err
	}
	if err := e.ensureReusable(sess); err != nil {
		return nil, err
	}
	cfg := e.opts.Store.Config()
	snap := sess.Snapshot()
	newTitle := strings.TrimSpace(policy.RedactString(title))
	if newTitle == "" {
		base := strings.TrimSpace(snap.Title)
		if base == "" {
			base = "UI Assistant"
		}
		newTitle = base + " (fork)"
	}
	newTitle, _ = policy.TruncateString(newTitle, 120)
	mode := sess.GetMode()
	if mode == policy.ModeAutoApprove && !cfg.AllowAutoApprove {
		mode = policy.ModeReadOnly
	}
	clone, err := e.opts.Sessions.Create(clientID, mode, newTitle, sess.Actor)
	if err != nil {
		switch {
		case errors.Is(err, session.ErrClientIDRequired):
			return nil, coded(policy.CodeClientIDRequired, "clientId is required")
		default:
			return nil, coded(policy.CodeInvalidRequest, "fork failed")
		}
	}
	if cfg.SessionIdleTTLMin > 0 {
		clone.TouchTTL(time.Duration(cfg.SessionIdleTTLMin) * time.Minute)
	}
	run := e.getRunIfAny(sess.ID)
	var msgs []provider.Message
	summary, summaryID, compactedAt := "", "", ""
	if run != nil {
		msgs = e.snapshotHistory(run)
		run.mu.Lock()
		summary, summaryID, compactedAt = run.summary, run.summaryID, run.lastCompactedAt
		run.mu.Unlock()
	} else if ts, ok := e.transcript.Get(sess.ID); ok {
		msgs = ts.Messages
		summary, summaryID, compactedAt = ts.Summary, ts.SummaryID, ts.CompactedAt
	} else if rec, ok := e.history.Get(sess.ID); ok {
		msgs = messagesFromHistory(rec)
	}
	e.hydrateRun(clone, msgs, summary, summaryID, compactedAt, nil)
	if e.transcript != nil {
		_ = e.transcript.SetMeta(clone.ID, history.TranscriptMeta{
			Title: newTitle, Actor: clone.Actor, Mode: string(mode), CreatedAt: clone.Snapshot().CreatedAt,
		})
		_ = e.transcript.Snapshot(clone.ID, msgs, summary, summaryID, compactedAt)
	}
	if e.history != nil {
		e.history.CloneTo(sess.ID, clone.ID, newTitle)
	}
	e.auditWith(clone, clientID, "session_fork", policy.Risk(""), "", "", "ok", 0, "", "", fmt.Sprintf(`{"sourceSessionId":%q}`, sess.ID), string(mode))
	return clone, nil
}

// ReapExpiredSessions removes expired idle sessions, their run state and
// pending approvals. Active/turn-in-flight sessions are left untouched.
func (e *Engine) ReapExpiredSessions(now time.Time) []string {
	if e.attachments != nil {
		e.attachments.ReapExpired(now)
	}
	removed := e.opts.Sessions.CleanupExpired(now)
	for _, id := range removed {
		if e.attachments != nil {
			_ = e.attachments.PurgeSession(id)
		}
		e.mu.Lock()
		if run := e.runs[id]; run != nil {
			run.mu.Lock()
			active := run.active
			run.mu.Unlock()
			if !active {
				delete(e.runs, id)
				delete(e.dynamic, id)
			}
		}
		e.mu.Unlock()
		e.opts.Approvals.DenyPending(id, hitl.StatusExpired, "session_expired")
	}
	return removed
}

// EvictSessionState drops in-memory run state for a purged session.
func (e *Engine) EvictSessionState(sessionID string) {
	if sessionID == "" {
		return
	}
	e.mu.Lock()
	if run := e.runs[sessionID]; run != nil {
		run.mu.Lock()
		active := run.active
		run.mu.Unlock()
		if !active {
			delete(e.runs, sessionID)
			delete(e.dynamic, sessionID)
		}
	}
	e.mu.Unlock()
	e.opts.Approvals.DenyPending(sessionID, hitl.StatusExpired, "session_purged")
}

// StartReaper runs the idle-session TTL reaper until the returned stop func is called.
func (e *Engine) StartReaper(interval time.Duration) func() {
	if interval <= 0 {
		interval = reaperInterval
	}
	stop := make(chan struct{})
	var once sync.Once
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case now := <-ticker.C:
				e.ReapExpiredSessions(now)
			}
		}
	}()
	return func() { once.Do(func() { close(stop) }) }
}
