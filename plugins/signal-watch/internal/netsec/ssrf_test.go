package netsec

import (
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"

	"lwt/plugins/signal-watch/internal/model"
)

func TestIsBlockedIP(t *testing.T) {
	blocked := []string{
		"127.0.0.1",
		"10.0.0.1",
		"172.16.5.10",
		"192.168.1.1",
		"169.254.169.254",
		"0.0.0.0",
		"::1",
		"fc00::1",
		"fe80::1",
	}
	for _, s := range blocked {
		ip := net.ParseIP(s)
		if !IsBlockedIP(ip) {
			t.Fatalf("expected IP %s to be blocked", s)
		}
	}

	allowed := []string{"1.1.1.1", "8.8.8.8", "93.184.216.34", "2001:db8::1"}
	for _, s := range allowed {
		ip := net.ParseIP(s)
		if IsBlockedIP(ip) {
			t.Fatalf("expected public IP %s to be allowed", s)
		}
	}
}

func TestValidateURLAndProxyDNSWhitelist(t *testing.T) {
	badURLs := []string{
		"file:///etc/passwd",
		"ftp://example.com/a",
		"http://127.0.0.1:5270/health",
		"http://localhost:8080/",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.1:5271/", // security-gate: allow-lan-ip
		"http://[::1]:18134/",
	}
	for _, u := range badURLs {
		if _, err := ValidateURL(u, false); err == nil {
			t.Fatalf("expected ValidateURL(%q) to fail", u)
		}
	}

	// SOCKS5 proxyDnsResolve allowed for official whitelist, denied for arbitrary domain.
	if err := ValidateNetworkConfig("https://api.x.com/2/users/by", model.NetworkConfig{
		ProxyMode:       "socks5_plugin",
		ProxyDNSResolve: true,
	}); err != nil {
		t.Fatalf("expected api.x.com with proxyDnsResolve to pass, got %v", err)
	}

	err := ValidateNetworkConfig("https://evil.example.com/feed", model.NetworkConfig{
		ProxyMode:       "socks5_plugin",
		ProxyDNSResolve: true,
	})
	if !errors.Is(err, ErrProxyDNSDenied) {
		t.Fatalf("expected ErrProxyDNSDenied for non-whitelisted domain, got %v", err)
	}
}

func TestSafeHTTPClientBlocksLoopbackAndRedirect(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	cli, err := NewSafeHTTPClient(Options{})
	if err != nil {
		t.Fatalf("NewSafeHTTPClient: %v", err)
	}
	// Direct request to loopback httptest server must be blocked.
	if _, err := cli.Get(srv.URL); err == nil {
		t.Fatalf("expected direct request to loopback server %s to be blocked", srv.URL)
	}

	// Verify CheckRedirect rejects 302 to loopback.
	req, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:5270/secret", nil)
	if err := cli.CheckRedirect(req, []*http.Request{{}}); err == nil {
		t.Fatalf("expected CheckRedirect to block 302 to 127.0.0.1")
	}
}
