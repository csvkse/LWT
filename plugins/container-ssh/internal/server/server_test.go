package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"linuxwebtool.local/container-ssh/internal/model"
	"linuxwebtool.local/container-ssh/internal/sshd"
)

func testEd25519Key(comment string) string {
	payload := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x42}, 32))
	if comment == "" {
		return "ssh-ed25519 " + payload
	}
	return "ssh-ed25519 " + payload + " " + comment
}

func TestConfigValidationAndRender(t *testing.T) {
	cfg := model.DefaultConfig()
	cfg.Port = 2222
	cfg.AllowPasswordAuth = false
	cfg.ExtraPath = "/usr/local/bin:/usr/bin"
	got, err := sshd.ValidateConfig(cfg)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	mgr := sshd.NewManager(t.TempDir())
	rendered := mgr.RenderConfig(got)
	for _, want := range []string{
		"Port 2222",
		"PasswordAuthentication no",
		"PermitRootLogin prohibit-password",
		"AllowTcpForwarding yes",
		"AuthorizedKeysFile ",
		"SetEnv PATH=/usr/local/bin:/usr/bin",
		"Subsystem sftp internal-sftp",
	} {
		if !strings.Contains(rendered, want) {
			t.Fatalf("rendered sshd_config missing %q:\n%s", want, rendered)
		}
	}

	bad := model.DefaultConfig()
	bad.ExtraPath = "/bin;rm -rf /"
	if _, err := sshd.ValidateConfig(bad); err == nil {
		t.Fatal("expected shell metacharacters in extraPath to be rejected")
	}
}

func TestAuthorizedKeyLifecycleAndExport(t *testing.T) {
	t.Setenv("LWT_INTERNAL_SECRET", "test-secret")
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}
	h := srv.Handler()

	// Missing secret rejected
	req := httptest.NewRequest(http.MethodGet, "/api/v1/status", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}

	// Add valid key
	body, _ := json.Marshal(map[string]string{"label": "dev-laptop", "publicKey": testEd25519Key("alice@host")})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/keys", bytes.NewReader(body))
	req.Header.Set("X-LWT-Internal-Secret", "test-secret")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	var addResp struct {
		OK  bool                `json:"ok"`
		Key model.AuthorizedKey `json:"key"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &addResp); err != nil {
		t.Fatalf("decode addResp: %v", err)
	}
	if !strings.HasPrefix(addResp.Key.Fingerprint, "SHA256:") {
		t.Fatalf("expected SHA256 fingerprint, got %q", addResp.Key.Fingerprint)
	}

	// Reject malformed / multiline key
	badBody, _ := json.Marshal(map[string]string{"publicKey": "ssh-ed25519 AAAA\ncommand=\"id\""})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/keys", bytes.NewReader(badBody))
	req.Header.Set("X-LWT-Internal-Secret", "test-secret")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for multiline key, got %d", rec.Code)
	}

	// Export ssh-cli bundle
	req = httptest.NewRequest(http.MethodGet, "/api/v1/export/ssh-cli", nil)
	req.Header.Set("X-LWT-Internal-Secret", "test-secret")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 export, got %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), `"adapter":"ssh-cli"`) ||
		!strings.Contains(rec.Body.String(), "StrictHostKeyChecking yes") ||
		!strings.Contains(rec.Body.String(), "ssh -N -L 18104:127.0.0.1:18104") {
		t.Fatalf("unexpected export body: %s", rec.Body.String())
	}

	// Delete key
	req = httptest.NewRequest(http.MethodDelete, "/api/v1/keys/"+addResp.Key.ID, nil)
	req.Header.Set("X-LWT-Internal-Secret", "test-secret")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 delete, got %d", rec.Code)
	}
}
