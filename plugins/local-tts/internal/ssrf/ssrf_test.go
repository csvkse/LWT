package ssrf

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestValidateOnlineURL(t *testing.T) {
	ok := []string{
		"https://api.example.com/v1",
		"https://api.example.com/v1/",
		"https://speech.example.com:8443/api",
	}
	for _, raw := range ok {
		if _, err := ValidateOnlineURL(raw, false); err != nil {
			t.Fatalf("%s rejected: %v", raw, err)
		}
	}
	bad := []string{
		"http://api.example.com/v1",
		"https://user:pass@api.example.com/v1",
		"https://api.example.com/v1?x=1",
		"https://api.example.com/v1#frag",
		"https://127.0.0.1/v1",
		"https://10.0.0.5/v1",
		"https://192.168.1.2/v1",
		"https://169.254.169.254/latest",
		"https://[::1]/v1",
		"https://localhost/v1",
		"https://metadata.google.internal/v1",
		"ftp://api.example.com/v1",
		"https://api.example.com/v1/../x",
		"",
		"https://api.example.com/v1 with space",
	}
	for _, raw := range bad {
		if _, err := ValidateOnlineURL(raw, false); err == nil {
			t.Fatalf("%s accepted", raw)
		}
	}
}

func TestValidateLocalURL(t *testing.T) {
	for _, raw := range []string{"http://127.0.0.1:8880/v1", "http://localhost:8880/v1", "http://[::1]:8880/v1"} {
		if _, err := ValidateLocalURL(raw); err != nil {
			t.Fatalf("%s rejected: %v", raw, err)
		}
	}
	for _, raw := range []string{"http://192.0.2.1:8880/v1", "https://api.example.com/v1", "http://127.0.0.1:8880/v1?x=1", "http://user@127.0.0.1/v1"} {
		if _, err := ValidateLocalURL(raw); err == nil {
			t.Fatalf("%s accepted", raw)
		}
	}
}

func TestIsPublicIP(t *testing.T) {
	public := []string{"8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"} // security-gate: allow-ipv6 reason=public-ip-test-sample
	for _, s := range public {
		ip := net.ParseIP(s)
		addr, ok := netipFromSlice(ip)
		if !ok || !IsPublicIP(addr) {
			t.Fatalf("%s should be public", s)
		}
	}
	private := []string{"127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fe80::1", "fc00::1", "2001:db8::1"}
	for _, s := range private {
		ip := net.ParseIP(s)
		addr, ok := netipFromSlice(ip)
		if !ok || IsPublicIP(addr) {
			t.Fatalf("%s should not be public", s)
		}
	}
}

func TestDialTimeBlocking(t *testing.T) {
	// A loopback httptest server must be blocked for online policy even though
	// the URL itself is syntactically allowed with AllowLoopback.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
	}))
	defer srv.Close()

	client := NewHTTPClient(Policy{}, 3*time.Second)
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL, nil)
	_, err := client.Do(req)
	if err == nil {
		t.Fatalf("expected loopback dial to be blocked")
	}
	if !errors.Is(err, ErrBlockedDestination) {
		t.Fatalf("expected ErrBlockedDestination, got %v", err)
	}

	// Loopback-only policy allows the loopback test server.
	loopClient := NewHTTPClient(Policy{LoopbackOnly: true}, 3*time.Second)
	req2, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL, nil)
	resp, err := loopClient.Do(req2)
	if err != nil {
		t.Fatalf("loopback policy blocked loopback: %v", err)
	}
	resp.Body.Close()
}

func TestNoRedirects(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://example.com/", http.StatusFound)
	}))
	defer srv.Close()
	client := NewHTTPClient(Policy{LoopbackOnly: true}, 3*time.Second)
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL, nil)
	if _, err := client.Do(req); err == nil {
		t.Fatalf("redirect should be refused")
	}
}
