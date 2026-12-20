package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/remote-build/internal/model"
	"linuxwebtool.local/remote-build/internal/notify"
	"linuxwebtool.local/remote-build/internal/runner"
	"linuxwebtool.local/remote-build/internal/store"
)

func TestServerCRUDPlanAndSSEReplay(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	nt := notify.NewClient()
	rn := runner.New(st, nt)
	srv := New(st, rn, nt, "")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Create host
	hostBody, _ := json.Marshal(map[string]any{
		"name":          "test-box",
		"backend":       "ssh_cli",
		"host":          "192.0.2.10",
		"user":          "builder",
		"remoteBaseDir": "/var/lib/lwt-build",
	})
	resp, err := http.Post(ts.URL+"/api/hosts", "application/json", bytes.NewReader(hostBody))
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("create host failed: status=%v err=%v", resp.StatusCode, err)
	}
	var host model.HostConfig
	_ = json.NewDecoder(resp.Body).Decode(&host)
	_ = resp.Body.Close()

	// Create real Git project & plan
	srcDir := t.TempDir()
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.email", "test@example.com"},
		{"config", "user.name", "Test"},
	} {
		_ = exec.Command("git", append([]string{"-C", srcDir}, args...)...).Run()
	}
	_ = os.WriteFile(filepath.Join(srcDir, "hello.go"), []byte("package main\n"), 0o644)
	_ = exec.Command("git", "-C", srcDir, "add", "-A").Run()
	_ = exec.Command("git", "-C", srcDir, "commit", "-m", "init").Run()
	_ = os.WriteFile(filepath.Join(srcDir, ".env"), []byte("K=V"), 0o600)
	planReq, _ := json.Marshal(map[string]any{
		"project": map[string]any{
			"name":           "demo",
			"hostId":         host.ID,
			"localSourceDir": srcDir,
			"buildCommand":   "echo ok",
		},
	})
	pResp, err := http.Post(ts.URL+"/api/builds/plan", "application/json", bytes.NewReader(planReq))
	if err != nil || pResp.StatusCode != 200 {
		t.Fatalf("plan failed: status=%v err=%v", pResp.StatusCode, err)
	}
	var plan model.BuildPlan
	_ = json.NewDecoder(pResp.Body).Decode(&plan)
	_ = pResp.Body.Close()
	if plan.ArtifactPolicy != model.ArtifactRemoteOnly || len(plan.BlockedSecrets) != 1 {
		t.Fatalf("unexpected plan: %+v", plan)
	}

	// SSE replay with Last-Event-ID on a terminal job
	job := model.BuildJob{ID: "job-test", State: model.StateSucceeded, Phase: model.StateSucceeded, LastSeq: 2}
	_ = st.SaveJob(job)
	_ = st.AppendEvent(job.ID, model.BuildEvent{Seq: 1, Type: "log", Line: "first"})
	_ = st.AppendEvent(job.ID, model.BuildEvent{Seq: 2, Type: "done", State: model.StateSucceeded, Line: "ok"})

	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/builds/job-test/stream", nil)
	req.Header.Set("Last-Event-ID", "1")
	sResp, err := http.DefaultClient.Do(req)
	if err != nil || sResp.StatusCode != 200 {
		t.Fatalf("stream failed: %v", err)
	}
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(sResp.Body)
	_ = sResp.Body.Close()
	body := buf.String()
	if strings.Contains(body, `"line":"first"`) || !strings.Contains(body, `"line":"ok"`) {
		t.Fatalf("Last-Event-ID replay mismatch: %s", body)
	}

	// Incremental events endpoint
	evResp, err := http.Get(ts.URL + "/api/builds/job-test/events?afterSeq=1&limit=10")
	if err != nil || evResp.StatusCode != 200 {
		t.Fatalf("events endpoint failed: status=%v err=%v", evResp.StatusCode, err)
	}
	var evBody struct {
		JobID  string             `json:"jobId"`
		Events []model.BuildEvent `json:"events"`
	}
	_ = json.NewDecoder(evResp.Body).Decode(&evBody)
	_ = evResp.Body.Close()
	if len(evBody.Events) != 1 || evBody.Events[0].Seq != 2 {
		t.Fatalf("unexpected incremental events: %+v", evBody.Events)
	}

	// Compact Agent digest & wait endpoint on terminal job
	dResp, err := http.Get(ts.URL + "/api/builds/job-test/digest")
	if err != nil || dResp.StatusCode != 200 {
		t.Fatalf("digest failed: status=%v err=%v", dResp.StatusCode, err)
	}
	var digest model.BuildDigest
	_ = json.NewDecoder(dResp.Body).Decode(&digest)
	_ = dResp.Body.Close()
	if digest.JobID != "job-test" || digest.State != model.StateSucceeded {
		t.Fatalf("unexpected digest: %+v", digest)
	}

	// Pin endpoint
	pinResp, err := http.Post(ts.URL+"/api/builds/job-test/pin", "application/json", bytes.NewBufferString(`{"pinned":true,"note":"deploying"}`))
	if err != nil || pinResp.StatusCode != 200 {
		t.Fatalf("pin failed: status=%v err=%v", pinResp.StatusCode, err)
	}
	var pinnedJob model.BuildJob
	_ = json.NewDecoder(pinResp.Body).Decode(&pinnedJob)
	_ = pinResp.Body.Close()
	if !pinnedJob.Pinned || pinnedJob.PinNote != "deploying" {
		t.Fatalf("expected pinned job, got %+v", pinnedJob)
	}

	// Artifact traversal blocked cleanly without Content-Disposition attachment header
	aResp, _ := http.Get(ts.URL + "/api/builds/job-test/artifacts/..%2Fetc%2Fpasswd")
	if aResp.StatusCode != http.StatusBadRequest && aResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected traversal rejection, got %d", aResp.StatusCode)
	}
	if cd := aResp.Header.Get("Content-Disposition"); cd != "" {
		t.Fatalf("expected no Content-Disposition header on error response, got %q", cd)
	}
	_ = aResp.Body.Close()
}
