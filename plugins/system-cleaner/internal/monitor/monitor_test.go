package monitor

import (
	"context"
	"testing"

	"linuxwebtool.local/system-cleaner/internal/capabilities"
	"linuxwebtool.local/system-cleaner/internal/store"
)

func TestMonitorDefaultsAndUpdate(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	det := capabilities.NewDetector(nil, func() bool { return false })
	mon := New(det, st, nil)

	if mon.Status().Config.Enabled {
		t.Fatal("monitor must be OFF by default")
	}
	upd, err := mon.Update(DefaultConfig())
	if err != nil {
		t.Fatal(err)
	}
	if upd.Config.LowWatermark >= upd.Config.HighWatermark {
		t.Fatalf("expected low < high watermark, got %+v", upd.Config)
	}
	// Run once should be read-only and never panic even without notifier.
	res := mon.RunCheckOnce(context.Background())
	if res.LastRunAt == nil {
		t.Fatal("expected LastRunAt to be set after RunCheckOnce")
	}
}
