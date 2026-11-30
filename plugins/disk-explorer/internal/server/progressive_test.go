package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lwt/disk-explorer/internal/fsm"
	"lwt/disk-explorer/internal/model"
	"lwt/disk-explorer/internal/target"
)

type pausedScanner struct {
	started chan struct{}
	release chan struct{}
	calls   atomic.Int32
}

func (*pausedScanner) EngineName() string                               { return "fastwalk" }
func (*pausedScanner) IsAvailable(target.IExecutionTargetStrategy) bool { return true }
func (s *pausedScanner) Scan(context.Context, target.IExecutionTargetStrategy, model.ScanRequest, func(model.ScanProgress)) (*model.FolderNode, error) {
	s.calls.Add(1)
	return nil, context.Canceled
}
func (s *pausedScanner) Probe(context.Context, target.IExecutionTargetStrategy, model.ProbeRequest) (*model.FolderNode, error) {
	s.calls.Add(1)
	return nil, context.Canceled
}
func (s *pausedScanner) ScanProgressive(ctx context.Context, _ target.IExecutionTargetStrategy, req model.ScanRequest, _ func(model.ScanProgress), publish func(*model.FolderNode, bool)) (*model.FolderNode, error) {
	s.calls.Add(1)
	lib := &model.FolderNode{Name: "lib", Path: filepath.Join(req.Path, "var", "lib"), IsDir: true}
	child := &model.FolderNode{Name: "var", Path: filepath.Dir(lib.Path), IsDir: true, Children: []*model.FolderNode{lib}}
	root := &model.FolderNode{Name: "root", Path: req.Path, IsDir: true, Children: []*model.FolderNode{child}}
	publish(root, false)
	publish(child, false)
	publish(lib, true)
	close(s.started)
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-s.release:
	}
	publish(child, true)
	publish(root, true)
	return root, nil
}

func TestDirectoryQueriesWhileScanningAndReuseCompletedSnapshot(t *testing.T) {
	engine := &pausedScanner{started: make(chan struct{}), release: make(chan struct{})}
	defer close(engine.release)
	manager := fsm.NewTaskManager()
	manager.RegisterEngine(engine)
	handler := NewServer(ServerOptions{Manager: manager}).Handler()
	call := func(method, path, body string) map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		var result struct{ Data map[string]any }
		if w.Code >= http.StatusBadRequest || json.Unmarshal(w.Body.Bytes(), &result) != nil {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
		return result.Data
	}
	root := t.TempDir()
	request, _ := json.Marshal(model.ScanRequest{Path: root})
	started := call("POST", "/api/scans", string(request))
	base := "/api/scans/" + started["taskId"].(string)
	select {
	case <-engine.started:
	case <-time.After(time.Second):
		t.Fatal("no directory publication")
	}
	joined := call("POST", "/api/scans", string(request))
	if joined["taskId"] != started["taskId"] {
		t.Fatalf("equivalent requests did not join the running scan: %v", joined)
	}
	probe := httptest.NewRecorder()
	handler.ServeHTTP(probe, httptest.NewRequest("POST", base+"/probe", strings.NewReader(`{"subPath":"/var"}`)))
	if probe.Code != http.StatusConflict {
		t.Fatalf("running task allowed an independent probe: %d", probe.Code)
	}
	for _, q := range []string{"", "?path=var&filter=lib", "?path=var/lib"} {
		result := call("GET", base+"/directory"+q, "")
		if result["status"] != "Scanning" || result["node"] == nil {
			t.Fatalf("expected directory while scanning, got %v", result)
		}
		if q == "?path=var&filter=lib" {
			children := result["node"].(map[string]any)["children"].([]any)
			if len(children) != 1 || children[0].(map[string]any)["name"] != "lib" {
				t.Fatalf("filter did not use the running snapshot: %v", children)
			}
		}
	}
	engine.release <- struct{}{}
	deadline := time.Now().Add(time.Second)
	for call("GET", base+"/status", "")["status"] != "Completed" {
		if time.Now().After(deadline) {
			t.Fatal("scan did not complete")
		}
		time.Sleep(time.Millisecond)
	}
	hit := call("POST", "/api/scans", string(request))
	if hit["status"] != "Completed" || hit["source"] != "cache" || hit["snapshotId"] != started["snapshotId"] || engine.calls.Load() != 1 {
		t.Fatalf("expected a cached snapshot and one scan: %v vs %v, calls=%d", started, hit, engine.calls.Load())
	}
}
