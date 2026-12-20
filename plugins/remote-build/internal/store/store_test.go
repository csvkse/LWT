package store

import (
	"testing"

	"linuxwebtool.local/remote-build/internal/model"
)

func TestEncryptAndBaselineRecovery(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store failed: %v", err)
	}
	enc, err := st.EncryptSecret("super-secret-password")
	if err != nil || enc == "super-secret-password" {
		t.Fatalf("EncryptSecret failed: %v", err)
	}
	plain, err := st.DecryptSecret(enc)
	if err != nil || plain != "super-secret-password" {
		t.Fatalf("DecryptSecret mismatch: %q %v", plain, err)
	}

	// Build baseline -> regression -> failure -> recovery.
	st.RecordBuildOutcome("p1", model.StateSucceeded, 1000, 0)
	st.RecordBuildOutcome("p1", model.StateSucceeded, 1000, 0)
	st.RecordBuildOutcome("p1", model.StateSucceeded, 1000, 0)
	_, reg, _ := st.RecordBuildOutcome("p1", model.StateSucceeded, 3500, 2)
	if !reg {
		t.Fatalf("expected duration regression detection")
	}
	st.RecordBuildOutcome("p1", model.StateFailed, 500, 1)
	st.RecordBuildOutcome("p1", model.StateFailed, 500, 1)
	rec, _, _ := st.RecordBuildOutcome("p1", model.StateSucceeded, 1100, 0)
	if rec != 2 {
		t.Fatalf("expected recoveredFrom=2, got %d", rec)
	}
}

func TestEventReplayAfterSeq(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store failed: %v", err)
	}
	for i := int64(1); i <= 5; i++ {
		_ = st.AppendEvent("job1", model.BuildEvent{Seq: i, Type: "log", Line: "line"})
	}
	evs := st.ReadEventsAfter("job1", 2, 10)
	if len(evs) != 3 || evs[0].Seq != 3 || evs[2].Seq != 5 {
		t.Fatalf("unexpected replay: %+v", evs)
	}
}
