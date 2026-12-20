package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"linuxwebtool.local/net-doctor/internal/store"
)

func TestHealthAndSecretAuth(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv := New(Options{
		Secret: "topsecret",
		UIDir:  t.TempDir(),
		Store:  st,
	})

	// /health must always be accessible.
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/health", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 on /health, got %d", w.Code)
	}

	// /api/* without secret or AdminSession must be rejected.
	w = httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/capabilities", nil))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without secret, got %d", w.Code)
	}

	// /api/* with matching internal secret must succeed.
	req := httptest.NewRequest(http.MethodGet, "/api/capabilities", nil)
	req.Header.Set("X-LWT-Internal-Secret", "topsecret")
	w = httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 with secret, got %d", w.Code)
	}

	// /api/* with spoofed AdminSession header and NO internal secret must be rejected.
	reqSpoof := httptest.NewRequest(http.MethodGet, "/api/defaults", nil)
	reqSpoof.Header.Set("X-LWT-Auth-Type", "AdminSession")
	w = httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, reqSpoof)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for spoofed AdminSession without secret, got %d", w.Code)
	}

	// /api/* with AdminSession header AND valid internal secret from host proxy must succeed.
	req2 := httptest.NewRequest(http.MethodGet, "/api/defaults", nil)
	req2.Header.Set("X-LWT-Internal-Secret", "topsecret")
	req2.Header.Set("X-LWT-Auth-Type", "AdminSession")
	w = httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, req2)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 with AdminSession and valid secret, got %d", w.Code)
	}
}
