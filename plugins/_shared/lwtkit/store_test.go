package lwtkit

import (
	"path/filepath"
	"testing"
)

func TestAtomicSaveAndMetricRing(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	in := map[string]string{"k": "v"}
	if err := AtomicSaveJSON(path, in); err != nil {
		t.Fatalf("AtomicSaveJSON failed: %v", err)
	}
	var out map[string]string
	if err := LoadJSON(path, &out); err != nil {
		t.Fatalf("LoadJSON failed: %v", err)
	}
	if out["k"] != "v" {
		t.Fatalf("expected v, got %s", out["k"])
	}

	ring := NewMetricRing(3)
	for i := 1; i <= 5; i++ {
		ring.Append("h1", MetricPoint{Value1: float64(i)})
	}
	pts := ring.Query("h1")
	if len(pts) != 3 || pts[0].Value1 != 3 || pts[2].Value1 != 5 {
		t.Fatalf("unexpected ring buffer contents: %+v", pts)
	}
}
