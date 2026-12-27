package agent

import (
	"fmt"
	"time"

	"linuxwebtool.local/ui-assistant/internal/policy"
	"linuxwebtool.local/ui-assistant/internal/provider"
	"linuxwebtool.local/ui-assistant/internal/session"
	"linuxwebtool.local/ui-assistant/internal/store"
)

// BudgetAction is the deterministic outcome of the turn execution budget strategy.
type BudgetAction string

const (
	BudgetContinue     BudgetAction = "continue"
	BudgetPauseLimit   BudgetAction = "paused_limit"
	BudgetStopDoomLoop BudgetAction = "stopped_doom_loop"
)

// BudgetDecision captures the policy decision and structured metadata for UI adapters.
type BudgetDecision struct {
	Action       BudgetAction
	StepsUsed    int
	MaxSteps     int
	PendingTools int
	Reason       string
}

type doomSig struct {
	name string
	args string
}

// budgetTracker implements the per-turn StepBudget + DoomLoopGuard strategy.
type budgetTracker struct {
	maxSteps  int
	stepsUsed int
	recent    []doomSig
}

func newBudgetTracker(maxSteps int) *budgetTracker {
	if maxSteps < 1 {
		maxSteps = 25
	}
	return &budgetTracker{maxSteps: maxSteps}
}

// EvaluateNext checks whether executing nextCalls exceeds the step budget or repeats a doom-loop.
func (b *budgetTracker) EvaluateNext(nextCalls []provider.ToolCall) BudgetDecision {
	if b.stepsUsed+len(nextCalls) > b.maxSteps {
		return BudgetDecision{
			Action:       BudgetPauseLimit,
			StepsUsed:    b.stepsUsed,
			MaxSteps:     b.maxSteps,
			PendingTools: len(nextCalls),
			Reason:       fmt.Sprintf("已执行 %d/%d 步，达到单轮上限（剩余 %d 个待执行操作），可点击「继续执行」接着完成。", b.stepsUsed, b.maxSteps, len(nextCalls)),
		}
	}
	if len(nextCalls) == 1 {
		sig := doomSig{name: nextCalls[0].Function.Name, args: nextCalls[0].Function.Arguments}
		if len(b.recent) >= 2 && b.recent[len(b.recent)-1] == sig && b.recent[len(b.recent)-2] == sig {
			return BudgetDecision{
				Action:       BudgetStopDoomLoop,
				StepsUsed:    b.stepsUsed,
				MaxSteps:     b.maxSteps,
				PendingTools: len(nextCalls),
				Reason:       fmt.Sprintf("检测到连续 3 次重复调用 %s 且无新进展，已自动暂停以避免空耗步数。", sig.name),
			}
		}
	}
	return BudgetDecision{Action: BudgetContinue, StepsUsed: b.stepsUsed, MaxSteps: b.maxSteps}
}

// RecordBatch updates step count and recent call signatures after a batch is accepted.
func (b *budgetTracker) RecordBatch(calls []provider.ToolCall) {
	b.stepsUsed += len(calls)
	for _, tc := range calls {
		b.recent = append(b.recent, doomSig{name: tc.Function.Name, args: tc.Function.Arguments})
		if len(b.recent) > 4 {
			b.recent = b.recent[len(b.recent)-4:]
		}
	}
}

// finishTurnPaused is the TurnOutcomeAdapter that maps recoverable budget pauses
// (PAUSED_LIMIT / STOPPED_DOOM_LOOP) into a backward-compatible turn_completed event.
func (e *Engine) finishTurnPaused(cfg store.Config, sess *session.Session, run *runState, clientID, msgID, pageRoute string, turnStart time.Time, turnUsage provider.Usage, decision BudgetDecision) {
	run.mu.Lock()
	lastPrompt := run.lastPromptTokens
	lastCompletion := run.lastCompletionTokens
	run.mu.Unlock()
	e.persistTurnUsage(sess, turnUsage, lastPrompt, lastCompletion)
	e.touchHistory(sess)
	_ = sess.Transition(session.StateCompleted)
	e.audit(sess, clientID, "agent", "", "", "", string(decision.Action), time.Since(turnStart).Milliseconds(), policy.CodeLimitReached, pageRoute, decision.Reason)
	sess.Broadcast("phase", map[string]any{"phase": "idle"})
	payload := map[string]any{
		"messageId":    msgID,
		"finishReason": string(decision.Action),
		"durationMs":   time.Since(turnStart).Milliseconds(),
		"usage":        usagePayload(turnUsage),
		"contextUsage": e.contextUsagePayload(cfg, sess, run, &turnUsage),
		"limitReached": decision.Action == BudgetPauseLimit,
		"doomLoop":     decision.Action == BudgetStopDoomLoop,
		"stepsUsed":    decision.StepsUsed,
		"maxSteps":     decision.MaxSteps,
		"pendingTools": decision.PendingTools,
		"limitReason":  decision.Reason,
		"error":        map[string]any{"code": policy.CodeLimitReached, "message": decision.Reason},
	}
	if cfg.SessionIdleTTLMin > 0 {
		sess.TouchTTL(time.Duration(cfg.SessionIdleTTLMin) * time.Minute)
	}
	run.mu.Lock()
	run.active = false
	run.cancel = nil
	run.done = nil
	run.pending = make(map[string]*pendingTool)
	run.activeTools = 0
	run.mu.Unlock()
	sess.Broadcast("context_usage", e.contextUsagePayload(cfg, sess, run, &turnUsage))
	sess.Broadcast("turn_completed", payload)
	sess.Broadcast("error", map[string]any{"code": policy.CodeLimitReached, "message": decision.Reason})
	sess.Broadcast("turn_end", payload)
}
