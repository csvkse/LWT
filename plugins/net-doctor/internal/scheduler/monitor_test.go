package scheduler

import (
	"testing"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

func TestAlertCooldownDedupe(t *testing.T) {
	m := &Monitor{lastAlert: make(map[string]time.Time)}
	findings := []model.LanFinding{{Severity: "critical", Code: "arp_storm_critical"}}
	t0 := time.Now()
	if !m.shouldAlertLocked("critical", findings, t0, 10*time.Minute) {
		t.Fatalf("first alert should fire")
	}
	if m.shouldAlertLocked("critical", findings, t0.Add(2*time.Minute), 10*time.Minute) {
		t.Fatalf("second alert within cooldown must be suppressed")
	}
	if m.status.Suppressed != 1 {
		t.Fatalf("expected suppressed=1, got %d", m.status.Suppressed)
	}
	if !m.shouldAlertLocked("critical", findings, t0.Add(11*time.Minute), 10*time.Minute) {
		t.Fatalf("alert after cooldown should fire")
	}
}
