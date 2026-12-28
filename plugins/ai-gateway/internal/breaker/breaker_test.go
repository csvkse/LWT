package breaker

import (
	"testing"
	"time"
)

func TestHalfOpenFailureUsesExponentialCooldownAndResetsOnSuccess(t *testing.T) {
	now := time.Date(2026, 12, 28, 3, 0, 0, 0, time.UTC)
	br := New(2, 10*time.Second)
	br.SetNow(func() time.Time { return now })

	// Two failures open the breaker for base cooldown (10s).
	br.Record("ch1", OutcomeRetryable, "503", 0)
	br.Record("ch1", OutcomeRetryable, "503", 0)
	if st, _ := br.State("ch1"); st != StateOpen {
		t.Fatalf("state = %s, want open", st)
	}

	// Advance 10s -> HalfOpen probe allowed.
	now = now.Add(10 * time.Second)
	allowed, probe := br.Allow("ch1")
	if !allowed || !probe {
		t.Fatalf("expected half-open probe allowed")
	}

	// Probe fails -> consecutiveOpens=1 -> cooldown doubles to 20s.
	br.Record("ch1", OutcomeRetryable, "503", 0)
	now = now.Add(15 * time.Second)
	if ok, _ := br.Allow("ch1"); ok {
		t.Fatalf("should still be open after 15s (expected 20s exponential cooldown)")
	}
	now = now.Add(5 * time.Second)
	if ok, _ := br.Allow("ch1"); !ok {
		t.Fatalf("should allow half-open probe after 20s")
	}

	// Probe succeeds -> resets consecutiveOpens and returns to Closed.
	br.Record("ch1", OutcomeSuccess, "", 0)
	if st, _ := br.State("ch1"); st != StateClosed {
		t.Fatalf("state = %s, want closed", st)
	}
}

func TestDefaultFullJitterBounds(t *testing.T) {
	base := 20 * time.Second
	for i := 0; i < 64; i++ {
		got := DefaultFullJitter(base)
		if got < 10*time.Second || got > 20*time.Second {
			t.Fatalf("DefaultFullJitter(%v) = %v, want in [10s, 20s]", base, got)
		}
	}
}
