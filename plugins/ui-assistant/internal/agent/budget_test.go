package agent

import (
	"testing"

	"linuxwebtool.local/ui-assistant/internal/provider"
)

func TestBudgetTrackerStepLimitAndDoomLoop(t *testing.T) {
	b := newBudgetTracker(3)
	c1 := []provider.ToolCall{{Function: provider.FunctionCall{Name: "ui.snapshot", Arguments: `{"keyword":"a"}`}}}
	c2 := []provider.ToolCall{{Function: provider.FunctionCall{Name: "ui.snapshot", Arguments: `{"keyword":"b"}`}}}

	if d := b.EvaluateNext(c1); d.Action != BudgetContinue {
		t.Fatalf("step 1 = %v, want continue", d.Action)
	}
	b.RecordBatch(c1)
	if d := b.EvaluateNext(c2); d.Action != BudgetContinue {
		t.Fatalf("step 2 = %v, want continue", d.Action)
	}
	b.RecordBatch(c2)
	if d := b.EvaluateNext(c1); d.Action != BudgetContinue {
		t.Fatalf("step 3 = %v, want continue", d.Action)
	}
	b.RecordBatch(c1)

	// Step 4 exceeds maxSteps=3 -> PauseLimit.
	if d := b.EvaluateNext(c2); d.Action != BudgetPauseLimit || d.StepsUsed != 3 || d.MaxSteps != 3 || d.PendingTools != 1 {
		t.Fatalf("step 4 = %+v, want PauseLimit(3/3, pending=1)", d)
	}

	// Doom-loop: 3 identical consecutive single-tool calls -> StopDoomLoop.
	b2 := newBudgetTracker(25)
	b2.RecordBatch(c1)
	b2.RecordBatch(c1)
	if d := b2.EvaluateNext(c1); d.Action != BudgetStopDoomLoop {
		t.Fatalf("3rd identical call = %v, want StopDoomLoop", d.Action)
	}
}
