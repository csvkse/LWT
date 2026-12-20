package store

import (
	"testing"
	"time"

	"linuxwebtool.local/system-cleaner/internal/model"
)

func TestStorePersistenceAndAuditOrder(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	enabled := false
	age := 14
	ov := []model.RuleOverride{{ID: "r1", Enabled: &enabled, MinAgeDays: &age, CustomRoots: []string{"/tmp/custom"}}}
	if err := st.SaveRuleOverrides(ov); err != nil {
		t.Fatal(err)
	}
	gotOv := st.LoadRuleOverrides()
	if len(gotOv) != 1 || gotOv[0].ID != "r1" || *gotOv[0].Enabled || *gotOv[0].MinAgeDays != 14 {
		t.Fatalf("unexpected rule overrides: %+v", gotOv)
	}

	rep := model.ScanReport{ID: "scan-1", Status: "completed", StartedAt: time.Now(), FinishedAt: time.Now()}
	if err := st.SaveScan(rep); err != nil {
		t.Fatal(err)
	}
	if got, ok := st.LatestScan(); !ok || got.ID != "scan-1" {
		t.Fatalf("unexpected latest scan: %+v %v", got, ok)
	}

	_ = st.AppendAudit(model.AuditEntry{ID: "a1", TotalReclaimed: 100})
	_ = st.AppendAudit(model.AuditEntry{ID: "a2", TotalReclaimed: 200})
	list := st.ListAudits(10)
	if len(list) != 2 || list[0].ID != "a2" || list[1].ID != "a1" {
		t.Fatalf("expected newest-first audit order, got %+v", list)
	}

	cfg := model.MonitorConfig{Enabled: true, IntervalSec: 120, HighWatermark: 90, LowWatermark: 80, CooldownSec: 300}
	if err := st.SaveMonitorConfig(cfg); err != nil {
		t.Fatal(err)
	}
	if gotCfg, ok := st.LoadMonitorConfig(); !ok || !gotCfg.Enabled || gotCfg.HighWatermark != 90 {
		t.Fatalf("unexpected monitor config: %+v %v", gotCfg, ok)
	}
}
