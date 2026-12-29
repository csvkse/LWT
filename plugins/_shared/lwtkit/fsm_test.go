package lwtkit

import (
	"testing"
	"time"
)

func TestAntiFlappingNOfMAndCircuitBreaker(t *testing.T) {
	cfg := DefaultFSMConfig()
	cfg.FailThreshold = 3
	cfg.RecoverThreshold = 2
	cfg.CircuitThreshold = 5
	cfg.AlertCooldown = 0
	fsm := NewTargetStateMachine(cfg)

	now := time.Now()
	// 1. First success -> Healthy
	tr := fsm.Evaluate(SampleResult{Success: true, MetricVal: 20, ObservedAt: now})
	if tr.To != StateHealthy {
		t.Fatalf("expected Healthy, got %s", tr.To)
	}

	// 2. Transient 2 failures -> Suspect (no alert!)
	for i := 0; i < 2; i++ {
		tr = fsm.Evaluate(SampleResult{Success: false, Message: "timeout", ObservedAt: now.Add(time.Duration(i+1) * time.Second)})
		if tr.To != StateSuspect || tr.ShouldAlert {
			t.Fatalf("transient failure %d should stay Suspect without alert, got %s alert=%v", i+1, tr.To, tr.ShouldAlert)
		}
	}

	// 3. Recovery on 3rd sample -> back to Healthy (jitter absorbed!)
	tr = fsm.Evaluate(SampleResult{Success: true, MetricVal: 30, ObservedAt: now.Add(3 * time.Second)})
	if tr.To != StateHealthy {
		t.Fatalf("expected jitter absorption back to Healthy, got %s", tr.To)
	}

	// 4. 3 consecutive failures -> Unhealthy + Alert
	for i := 0; i < 3; i++ {
		tr = fsm.Evaluate(SampleResult{Success: false, Message: "conn refused", ObservedAt: now.Add(time.Duration(10+i) * time.Second)})
	}
	if tr.To != StateUnhealthy || !tr.ShouldAlert {
		t.Fatalf("expected Unhealthy + ShouldAlert, got %s alert=%v", tr.To, tr.ShouldAlert)
	}

	// 5. Continue failing to CircuitThreshold -> CircuitOpen
	for i := 0; i < 2; i++ {
		tr = fsm.Evaluate(SampleResult{Success: false, Message: "conn refused", ObservedAt: now.Add(time.Duration(20+i) * time.Second)})
	}
	if tr.To != StateCircuitOpen {
		t.Fatalf("expected CircuitOpen, got %s", tr.To)
	}
	if !fsm.ShouldSkipProbe(now.Add(22 * time.Second)) {
		t.Fatalf("expected ShouldSkipProbe=true during CircuitOpen backoff")
	}
}

func TestHysteresisDegraded(t *testing.T) {
	cfg := DefaultFSMConfig()
	cfg.DegradeHighMark = 85
	cfg.DegradeLowMark = 75
	fsm := NewTargetStateMachine(cfg)

	fsm.Evaluate(SampleResult{Success: true, MetricVal: 50})
	// Cross 85 -> Degraded
	tr := fsm.Evaluate(SampleResult{Success: true, MetricVal: 88})
	if tr.To != StateDegraded {
		t.Fatalf("expected Degraded at 88, got %s", tr.To)
	}
	// Drop to 80 (between 75 and 85) -> must stay Degraded (hysteresis!)
	tr = fsm.Evaluate(SampleResult{Success: true, MetricVal: 80})
	if tr.To != StateDegraded {
		t.Fatalf("expected hysteresis to keep Degraded at 80, got %s", tr.To)
	}
	// Drop to 70 (<= 75) -> Healthy
	tr = fsm.Evaluate(SampleResult{Success: true, MetricVal: 70})
	if tr.To != StateHealthy {
		t.Fatalf("expected Healthy at 70, got %s", tr.To)
	}
}
