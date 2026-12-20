package runner

import (
	"context"
	"testing"

	"linuxwebtool.local/remote-build/internal/model"
	"linuxwebtool.local/remote-build/internal/notify"
	"linuxwebtool.local/remote-build/internal/store"
)

func TestConfirmTokenSingleUseAndDebugBindGuard(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	_ = st.UpsertHost(model.HostConfig{ID: "h1", Name: "h1", Backend: model.BackendSSHNative, RemoteBaseDir: "/var/lib/lwt-build"})
	_ = st.SaveJob(model.BuildJob{ID: "j1", ProjectID: "p1", ProjectName: "p1", HostID: "h1", State: model.StateSucceeded, Phase: model.StateSucceeded})

	mgr := New(st, notify.NewClient())

	prep, err := mgr.PrepareArtifactExec(context.Background(), "j1", "systemctl restart demo")
	if err != nil {
		t.Fatalf("PrepareArtifactExec failed: %v", err)
	}
	if !prep.IsHighRisk || prep.ConfirmToken == "" {
		t.Fatalf("expected high-risk confirm token, got %+v", prep)
	}
	// First consume succeeds.
	if err := mgr.consumeConfirmToken(context.Background(), "j1", "systemctl restart demo", prep.ConfirmToken); err != nil {
		t.Fatalf("expected valid token consume, got %v", err)
	}
	// Replay fails.
	if err := mgr.consumeConfirmToken(context.Background(), "j1", "systemctl restart demo", prep.ConfirmToken); err == nil {
		t.Fatalf("expected replayed token to be rejected")
	}

	// Debug 0.0.0.0 binding must be hard-blocked.
	_, err = mgr.StartDebugSession(context.Background(), "j1", model.StartDebugRequest{
		Preset:     "custom",
		RemotePort: 2345,
		Command:    "dlv exec --headless --listen=0.0.0.0:2345 ./app",
	})
	if err == nil {
		t.Fatalf("expected 0.0.0.0 debug binding to be rejected")
	}
}
