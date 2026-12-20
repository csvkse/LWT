package hub

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAuth_InternalSecretAndRejectsUnverifiedJWT(t *testing.T) {
	srv, err := New(Config{
		Root:           t.TempDir(),
		VolumeDir:      t.TempDir(),
		BridgeTok:      "bridge-secret-123",
		InternalSecret: "internal-secret-xyz",
		Version:        "test",
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer srv.Close()

	handler := srv.auth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})

	cases := []struct {
		name string
		req  func() *http.Request
		want int
	}{
		{
			name: "valid internal secret",
			req: func() *http.Request {
				r := httptest.NewRequest(http.MethodGet, "/test", nil)
				r.Header.Set("X-LWT-Internal-Secret", "internal-secret-xyz")
				return r
			},
			want: http.StatusOK,
		},
		{
			name: "wrong internal secret",
			req: func() *http.Request {
				r := httptest.NewRequest(http.MethodGet, "/test", nil)
				r.Header.Set("X-LWT-Internal-Secret", "wrong")
				return r
			},
			want: http.StatusUnauthorized,
		},
		{
			name: "valid bridge token",
			req: func() *http.Request {
				r := httptest.NewRequest(http.MethodGet, "/test", nil)
				r.Header.Set("X-Agents-Hub-Token", "bridge-secret-123")
				return r
			},
			want: http.StatusOK,
		},
		{
			name: "reject unsigned fake jwt in Authorization",
			req: func() *http.Request {
				r := httptest.NewRequest(http.MethodGet, "/test", nil)
				r.Header.Set("Authorization", "Bearer aaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbb.cccccccccccccccc")
				return r
			},
			want: http.StatusUnauthorized,
		},
		{
			name: "reject unsigned fake jwt in Cookie",
			req: func() *http.Request {
				r := httptest.NewRequest(http.MethodGet, "/test", nil)
				r.AddCookie(&http.Cookie{Name: "lwt_token", Value: "aaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbb.cccccccccccccccc"})
				return r
			},
			want: http.StatusUnauthorized,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, tc.req())
			if rec.Code != tc.want {
				t.Fatalf("got %d, want %d (body=%s)", rec.Code, tc.want, rec.Body.String())
			}
		})
	}
}
