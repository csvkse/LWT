package store

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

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

func TestBuildAuditAtomicWriteAndRoundTrip(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New store failed: %v", err)
	}
	started := time.Date(2026, 12, 22, 6, 34, 0, 0, time.UTC)
	finished := started.Add(157 * time.Second)
	exitCode := 0
	rec := &model.BuildAuditRecord{
		JobID:      "job-audit-1",
		ProjectID:  "webtool-for-linux",
		HostID:     "lwt-pfd71-host",
		State:      model.StateSucceeded,
		ExitCode:   &exitCode,
		StartedAt:  &started,
		FinishedAt: &finished,
		DurationMs: model.BuildAuditTiming{
			Total:   157000,
			ByPhase: map[string]int64{model.StatePreflight: 800, model.StateBuilding: 150000},
		},
		Source: model.BuildAuditSource{
			GitCommit: "abc123", GitBranch: "main", SourceDigest: "sha256:deadbeef",
			SourceFiles: 123, SourceBytes: 456789,
		},
		Environment: model.BuildAuditEnvironment{
			OS: "Linux", OsID: "debian", CPUCores: 8, MemTotalMB: 16384,
			Tools:  map[string]string{"go": "go1.24"},
			Docker: model.BuildAuditDocker{DaemonOK: true},
		},
		Artifacts: []model.BuildAuditArtifact{{Name: "app", Size: 1234567, SHA256: "hex", Exists: true, Verified: true}},
		Tests:     model.BuildAuditTests{Configured: true, ExitCode: 0, ElapsedMs: 1200, Passed: true},
		Resources: &model.ResourceSummary{
			Available: true, SampleIntervalMs: 1000,
			CPU: model.ResourceCPU{Cores: 8, PeakUtilizationPct: 73.5, Load1Peak: 5.2},
		},
		Logs:  &model.BuildLogAuditMeta{BuildLogBytes: 1234, Redacted: true, Truncated: true},
		Audit: model.BuildAuditAccuracy{Status: "complete"},
	}
	if err := st.SaveBuildAudit(rec); err != nil {
		t.Fatalf("SaveBuildAudit failed: %v", err)
	}
	auditFile := filepath.Join(dir, "audits", "job-audit-1.json")
	info, err := os.Stat(auditFile)
	if err != nil {
		t.Fatalf("audit file missing: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected 0600 audit file, got %o", perm)
	}
	if _, err := os.Stat(auditFile + ".tmp"); !os.IsNotExist(err) {
		t.Fatalf("atomic write must not leave tmp file behind, err=%v", err)
	}
	loaded, err := st.LoadBuildAudit("job-audit-1")
	if err != nil {
		t.Fatalf("LoadBuildAudit failed: %v", err)
	}
	if loaded.SchemaVersion != 1 || loaded.JobID != "job-audit-1" || loaded.State != model.StateSucceeded {
		t.Fatalf("unexpected loaded audit header: %+v", loaded)
	}
	if loaded.ExitCode == nil || *loaded.ExitCode != 0 || loaded.DurationMs.ByPhase[model.StateBuilding] != 150000 {
		t.Fatalf("unexpected loaded audit timing: %+v", loaded)
	}
	if loaded.Resources == nil || loaded.Resources.CPU.PeakUtilizationPct != 73.5 {
		t.Fatalf("unexpected loaded resources: %+v", loaded.Resources)
	}
	if len(loaded.Artifacts) != 1 || !loaded.Artifacts[0].Verified {
		t.Fatalf("unexpected loaded artifacts: %+v", loaded.Artifacts)
	}

	// Legacy record without newly added optional fields remains readable.
	legacy := filepath.Join(dir, "audits", "legacy-1.json")
	if err := os.WriteFile(legacy, []byte(`{"schemaVersion":1,"jobId":"legacy-1","state":"Failed"}`), 0o600); err != nil {
		t.Fatalf("write legacy audit failed: %v", err)
	}
	old, err := st.LoadBuildAudit("legacy-1")
	if err != nil || old.JobID != "legacy-1" || old.Resources != nil {
		t.Fatalf("legacy audit must remain readable: %+v err=%v", old, err)
	}

	list := st.ListBuildAudits(0)
	if len(list) != 2 {
		t.Fatalf("expected 2 audits, got %d", len(list))
	}
	if list[0].JobID != "job-audit-1" {
		t.Fatalf("expected newest audit first, got %q", list[0].JobID)
	}
	if limited := st.ListBuildAudits(1); len(limited) != 1 || limited[0].JobID != "job-audit-1" {
		t.Fatalf("unexpected limited list: %+v", limited)
	}
}

func TestBuildAuditPathTraversalRejected(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New store failed: %v", err)
	}
	badIDs := []string{
		"", ".", "..", "../escape", "a/b", `a\b`, "job/../../evil",
		"job..evil", "job id", " job", "job;rm", "job\x00x",
	}
	for _, id := range badIDs {
		if err := st.SaveBuildAudit(&model.BuildAuditRecord{JobID: id}); err == nil {
			t.Fatalf("SaveBuildAudit must reject jobId %q", id)
		}
		if _, err := st.LoadBuildAudit(id); err == nil {
			t.Fatalf("LoadBuildAudit must reject jobId %q", id)
		}
	}
	// Nothing may escape the audits directory.
	if _, err := os.Stat(filepath.Join(dir, "escape.json")); !os.IsNotExist(err) {
		t.Fatalf("path traversal wrote outside audits dir")
	}
	entries, err := os.ReadDir(filepath.Join(dir, "audits"))
	if err != nil {
		t.Fatalf("read audits dir failed: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected empty audits dir after rejected writes, got %d entries", len(entries))
	}
}

func TestCleanupBuildAuditsRetention(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New store failed: %v", err)
	}
	now := time.Now().UTC()
	for i := 0; i < 4; i++ {
		finished := now.Add(-time.Duration(40-i*10) * 24 * time.Hour) // 40,30,20,10 days old
		rec := &model.BuildAuditRecord{
			JobID:      "job-ret-" + string(rune('a'+i)),
			State:      model.StateSucceeded,
			FinishedAt: &finished,
		}
		if err := st.SaveBuildAudit(rec); err != nil {
			t.Fatalf("SaveBuildAudit failed: %v", err)
		}
	}
	// Expiring >25 days old: job-ret-a (40d) & job-ret-b (30d) expired; c (20d) & d (10d) retained.
	removed, err := st.CleanupBuildAudits(0, 25)
	if err != nil {
		t.Fatalf("CleanupBuildAudits failed: %v", err)
	}
	if removed != 2 {
		t.Fatalf("expected 2 expired audits removed, got %d", removed)
	}
	remaining := st.ListBuildAudits(0)
	if len(remaining) != 2 || remaining[0].JobID != "job-ret-d" || remaining[1].JobID != "job-ret-c" {
		t.Fatalf("unexpected remaining audits: %+v", remaining)
	}
	// keepLastN=1 with no age limit should drop the older of the two remaining.
	removed, err = st.CleanupBuildAudits(1, 0)
	if err != nil || removed != 1 {
		t.Fatalf("expected keepLastN cleanup removed=1 err=nil, got removed=%d err=%v", removed, err)
	}
	remaining = st.ListBuildAudits(0)
	if len(remaining) != 1 || remaining[0].JobID != "job-ret-d" {
		t.Fatalf("unexpected remaining after keepLastN: %+v", remaining)
	}
}
