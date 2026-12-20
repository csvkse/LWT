package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/system-cleaner/internal/capabilities"
	"linuxwebtool.local/system-cleaner/internal/model"
	"linuxwebtool.local/system-cleaner/internal/monitor"
	"linuxwebtool.local/system-cleaner/internal/notify"
	"linuxwebtool.local/system-cleaner/internal/planner"
	"linuxwebtool.local/system-cleaner/internal/scanner"
	"linuxwebtool.local/system-cleaner/internal/store"
)

func newTestServer(t *testing.T, secret string) *Server {
	t.Helper()
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	uiDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(uiDir, "index.html"), []byte("<html>ok</html>"), 0o644)
	nt := notify.NewClient()
	det := capabilities.NewDetector(nil, nt.Configured)
	eng := scanner.NewEngine(det)
	eng.SkipHostGap = true
	return New(Options{
		UIDir:    uiDir,
		Secret:   secret,
		Detector: det,
		Scanner:  eng,
		Planner:  planner.NewPlanner(),
		Store:    st,
		Notifier: nt,
		Monitor:  monitor.New(det, st, nt),
	})
}

func TestServerAuthAndEndpoints(t *testing.T) {
	srv := newTestServer(t, "test-secret")
	h := srv.Handler()

	// /health must bypass secret.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/health", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected /health 200, got %d", rec.Code)
	}

	// /api/* must enforce secret.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/capabilities", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without secret, got %d", rec.Code)
	}

	// Authorized request succeeds.
	req := httptest.NewRequest(http.MethodGet, "/api/rules", nil)
	req.Header.Set("X-LWT-Internal-Secret", "test-secret")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "cache.npm.cacache") {
		t.Fatalf("unexpected /api/rules response: %d %s", rec.Code, rec.Body.String())
	}

	// Static UI served.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "ok") {
		t.Fatalf("unexpected UI response: %d", rec.Code)
	}

	// Save rule overrides with customRoots.
	body := `{"overrides":[{"id":"cache.npm.cacache","enabled":false,"minAgeDays":3,"customRoots":["/tmp/x"]}]}`
	req = httptest.NewRequest(http.MethodPut, "/api/rules", bytes.NewBufferString(body))
	req.Header.Set("X-LWT-Internal-Secret", "test-secret")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/rules failed: %d %s", rec.Code, rec.Body.String())
	}
	var rr struct {
		Rules []model.Rule `json:"rules"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &rr); err != nil {
		t.Fatal(err)
	}
	var found bool
	for _, r := range rr.Rules {
		if r.ID == "cache.npm.cacache" && !r.Enabled && r.MinAgeDays == 3 && len(r.Roots) == 1 && r.Roots[0] == "/tmp/x" {
			found = true
		}
	}
	if !found {
		t.Fatalf("override not applied: %+v", rr.Rules[0])
	}

	// Duplicates endpoint smoke test.
	dReq := httptest.NewRequest(http.MethodPost, "/api/duplicates/scan", bytes.NewBufferString(`{"roots":["`+t.TempDir()+`"],"minSizeBytes":1024}`))
	dReq.Header.Set("X-LWT-Internal-Secret", "test-secret")
	dRec := httptest.NewRecorder()
	h.ServeHTTP(dRec, dReq)
	if dRec.Code != http.StatusOK {
		t.Fatalf("duplicates scan failed: %d %s", dRec.Code, dRec.Body.String())
	}
}
