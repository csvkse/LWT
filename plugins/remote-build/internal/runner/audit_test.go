package runner

import (
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/remote-build/internal/model"
)

func TestSummarizeResourcesNDJSON_Empty(t *testing.T) {
	s := SummarizeResourcesNDJSON("")
	if s == nil {
		t.Fatal("expected non-nil summary")
	}
	if s.Available {
		t.Fatalf("expected unavailable summary for empty input, got %+v", s)
	}
}

func TestSummarizeResourcesNDJSON_SkipsMalformedLines(t *testing.T) {
	raw := strings.Join([]string{
		`not-json`,
		`{"cpuPct":25.5,"memUsedMB":512,"memAvailMB":1024,"load1":1.2,"diskFreeMB":20000,"ioReadBytes":100,"ioWriteBytes":200}`,
		``,
		`{"cpuPct":78.3,"memUsedMB":900,"memAvailMB":640,"load1":2.8,"diskFreeMB":19950,"ioReadBytes":500,"ioWriteBytes":900}`,
		`{broken`,
	}, "\n")

	s := SummarizeResourcesNDJSON(raw)
	if !s.Available {
		t.Fatalf("expected available summary, got %+v", s)
	}
	if s.CPU.PeakUtilizationPct != 78.3 {
		t.Fatalf("unexpected peak cpu: %v", s.CPU.PeakUtilizationPct)
	}
	if s.CPU.Load1Peak != 2.8 {
		t.Fatalf("unexpected peak load1: %v", s.CPU.Load1Peak)
	}
	if s.Memory.PeakUsedMB != 900 {
		t.Fatalf("unexpected peak mem used: %v", s.Memory.PeakUsedMB)
	}
	if s.Disk.FreeMBStart != 20000 || s.Disk.FreeMBEnd != 19950 {
		t.Fatalf("unexpected disk bounds: %+v", s.Disk)
	}
	if s.Disk.ReadBytes != 500 || s.Disk.WriteBytes != 900 {
		t.Fatalf("unexpected disk IO: %+v", s.Disk)
	}
	if !strings.Contains(s.Note, "samples=2") {
		t.Fatalf("expected samples=2 in note, got %q", s.Note)
	}
}

func TestBuildJobAuditRecord_RedactsSecretsAndMapsFields(t *testing.T) {
	if BuildJobAuditRecord(nil, nil, nil) != nil {
		t.Fatal("expected nil for nil job")
	}
	started := time.Now().Add(-5 * time.Second).UTC()
	finished := time.Now().UTC()
	exit := 0
	job := &model.BuildJob{
		ID:             "job-audit-001",
		ProjectID:      "proj-1",
		HostID:         "host-1",
		State:          model.StateSucceeded,
		ExitCode:       &exit,
		ErrorClass:     "token=supersecret123",
		StartedAt:      &started,
		FinishedAt:     &finished,
		TotalElapsedMs: 5000,
		DurationByPhase: map[string]int64{
			model.StateBuilding: 3000,
		},
		GitCommit:     "abc1234",
		GitBranch:     "main",
		ToolchainInfo: "go:1.24.2|node:22.24.0|secret:api_key=sk-1234567890",
		Artifacts: []model.ArtifactEntry{
			{Name: "app.bin", Size: 42, SHA256: "deadbeef"},
		},
		TestCommand:   "go test ./...",
		TestElapsedMs: 800,
	}

	res := &model.ResourceSummary{Available: true}
	logMeta := &model.BuildLogAuditMeta{BuildLogBytes: 1234}
	rec := BuildJobAuditRecord(job, res, logMeta)
	if rec == nil {
		t.Fatal("expected non-nil record")
	}
	if rec.JobID != "job-audit-001" || rec.SchemaVersion != 1 {
		t.Fatalf("unexpected header: %+v", rec)
	}
	if strings.Contains(rec.ErrorClass, "supersecret123") {
		t.Fatalf("expected errorClass redacted, got %q", rec.ErrorClass)
	}
	if strings.Contains(rec.Environment.Tools["secret"], "sk-1234567890") {
		t.Fatalf("expected toolchain secret redacted, got %q", rec.Environment.Tools["secret"])
	}
	if !rec.Tests.Configured || !rec.Tests.Passed || rec.Tests.ElapsedMs != 800 {
		t.Fatalf("unexpected test summary: %+v", rec.Tests)
	}
	if len(rec.Artifacts) != 1 || !rec.Artifacts[0].Verified {
		t.Fatalf("unexpected artifacts: %+v", rec.Artifacts)
	}
	if rec.Audit.Status != "complete" || rec.Audit.Degraded {
		t.Fatalf("expected complete audit status, got %+v", rec.Audit)
	}
}
