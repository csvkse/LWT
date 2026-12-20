package store

import (
	"encoding/json"
	"strings"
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

func TestStorePersistsEncryptedSecretAcrossReopen(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New store failed: %v", err)
	}
	enc, err := st.EncryptSecret("fake-ssh-key-content")
	if err != nil {
		t.Fatalf("EncryptSecret failed: %v", err)
	}
	if err := st.UpsertHost(model.HostConfig{
		ID:              "h-persist",
		Name:            "Persist Host",
		Backend:         model.BackendSSHNative,
		RemoteBaseDir:   "/var/lib/lwt-build",
		EncryptedSecret: enc,
	}); err != nil {
		t.Fatalf("UpsertHost failed: %v", err)
	}

	st2, err := New(dir)
	if err != nil {
		t.Fatalf("reopen store failed: %v", err)
	}
	h, ok := st2.GetHost("h-persist")
	if !ok || !h.HasStoredSecret || h.EncryptedSecret == "" {
		t.Fatalf("expected encrypted secret to survive reopen, got ok=%v has=%v len=%d", ok, h.HasStoredSecret, len(h.EncryptedSecret))
	}
	plain, err := st2.DecryptSecret(h.EncryptedSecret)
	if err != nil || plain != "fake-ssh-key-content" {
		t.Fatalf("DecryptSecret after reopen mismatch: %q %v", plain, err)
	}
	rawJSON, err := json.Marshal(h)
	if err != nil {
		t.Fatalf("marshal failed: %v", err)
	}
	if strings.Contains(string(rawJSON), "encryptedSecret") || strings.Contains(string(rawJSON), h.EncryptedSecret) {
		t.Fatalf("HTTP JSON serialization must never leak encryptedSecret: %s", string(rawJSON))
	}
}
