package llm

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestValidateBaseURL(t *testing.T) {
	good := []string{"https://api.example.com/v1", "https://api.example.com", "https://gateway.example.com:8443/v1/"}
	for _, g := range good {
		out, err := ValidateBaseURL(g, false)
		if err != nil {
			t.Fatalf("%q unexpectedly rejected: %v", g, err)
		}
		if strings.HasSuffix(out, "/") {
			t.Fatalf("trailing slash not normalised: %q", out)
		}
	}
	bad := []string{
		"http://api.example.com/v1",
		"ftp://api.example.com/v1",
		"https://user:pass@api.example.com/v1",
		"https://api.example.com/v1?key=abc",
		"https://api.example.com/v1#frag",
		"https://api.example.com/v1//evil",
		"https://api.example.com/../x",
		"https://api.example.com/ v1",
		"",
		"not a url",
	}
	for _, b := range bad {
		if _, err := ValidateBaseURL(b, false); err == nil {
			t.Fatalf("%q should be rejected", b)
		}
	}
	// http loopback only permitted in test mode.
	if _, err := ValidateBaseURL("http://127.0.0.1:8080/v1", true); err != nil {
		t.Fatalf("loopback test mode should accept: %v", err)
	}
	if _, err := ValidateBaseURL("http://192.0.2.5:8080/v1", true); err == nil {
		t.Fatalf("non-loopback http must still be rejected in test mode")
	}
}

func TestValidateBaseURLLocalGatewayExactAllowlist(t *testing.T) {
	// The only non-https production endpoint is the fixed co-located gateway.
	out, err := ValidateBaseURL("http://127.0.0.1:18096/v1/", false)
	if err != nil || out != "http://127.0.0.1:18096/v1" {
		t.Fatalf("local gateway should be accepted and normalised: out=%q err=%v", out, err)
	}
	rejected := []string{
		"http://localhost:18096/v1",
		"http://[::1]:18096/v1",
		"http://127.0.0.1:18097/v1",
		"http://127.0.0.1:18096",
		"http://127.0.0.1:18096/v2",
		"http://127.0.0.1:18096/v1/extra",
		"http://127.0.0.1:18096/v1//evil",
		"http://127.0.0.1:18096/v1?x=1",
		"http://127.0.0.1:18096/v1#f",
		"http://user:pass@127.0.0.1:18096/v1",
		"http://127.0.0.1:18096/%76%31",
		"http://192.0.2.5:18096/v1",
		"http://127.0.0.2:18096/v1",
	}
	for _, b := range rejected {
		if _, err := ValidateBaseURL(b, false); err == nil {
			t.Fatalf("%q should be rejected in production mode", b)
		}
	}
}

func TestLocalGatewayDialOnlyExactAddressAndNoRedirect(t *testing.T) {
	dial := NewLocalGatewayDialContext()
	for _, addr := range []string{"127.0.0.1:18121", "127.0.0.1:80", "192.0.2.5:18096", "localhost:18096", "169.254.169.254:80"} {
		if _, err := dial(context.Background(), "tcp", addr); err == nil {
			t.Fatalf("dial to %s must be refused", addr)
		}
	}
	c, err := NewClient(Config{BaseURL: "http://127.0.0.1:18096/v1", ChatModel: "m", TimeoutSec: 5}, "sk-test")
	if err != nil {
		t.Fatal(err)
	}
	if c.httpClient.CheckRedirect == nil {
		t.Fatal("redirect check must be configured for the gateway client")
	}
	if err := c.httpClient.CheckRedirect(nil, nil); err != http.ErrUseLastResponse {
		t.Fatalf("redirects must be refused, got %v", err)
	}
	if c.httpClient.Transport == nil {
		t.Fatal("gateway client transport missing")
	}
}

func TestLocalGatewayClientCompletesAgainstLoopbackFixedPort(t *testing.T) {
	// Bind on the fixed gateway address only if it is free; otherwise skip.
	ln, err := net.Listen("tcp", localGatewayAddr)
	if err != nil {
		t.Skipf("fixed gateway address %s busy: %v", localGatewayAddr, err)
	}
	defer ln.Close()
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer sk-gw-test" {
			w.WriteHeader(401)
			return
		}
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}`))
	})}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	c, err := NewClient(Config{BaseURL: LocalGatewayBaseURL, ChatModel: "m", TimeoutSec: 5}, "sk-gw-test")
	if err != nil {
		t.Fatal(err)
	}
	out, _, err := c.Complete(context.Background(), []Message{{Role: "user", Content: "hi"}}, 0)
	if err != nil || out != "ok" {
		t.Fatalf("out=%q err=%v", out, err)
	}
}

func TestBlockedDialRejectsPrivateAddresses(t *testing.T) {
	if !isBlockedAddr(netip.MustParseAddr("127.0.0.1")) {
		t.Fatal("loopback must be blocked")
	}
	if !isBlockedAddr(netip.MustParseAddr("10.1.2.3")) || !isBlockedAddr(netip.MustParseAddr("192.168.1.1")) || !isBlockedAddr(netip.MustParseAddr("169.254.169.254")) || !isBlockedAddr(netip.MustParseAddr("100.64.0.1")) || !isBlockedAddr(netip.MustParseAddr("fc00::1")) {
		t.Fatal("private/link-local/metadata ranges must be blocked")
	}
	if isBlockedAddr(netip.MustParseAddr("93.184.216.34")) || isBlockedAddr(netip.MustParseAddr("2001:db8::1")) {
		t.Fatal("public addresses should be allowed")
	}
	dial := NewBlockedDialContext(false)
	if _, err := dial(context.Background(), "tcp", "127.0.0.1:80"); err == nil {
		t.Fatal("dial to loopback must fail")
	}
	// Production client uses the blocked dialer and refuses redirects.
	c, err := NewClient(Config{BaseURL: "https://api.example.com/v1", ChatModel: "m", TimeoutSec: 5}, "sk-test")
	if err != nil {
		t.Fatal(err)
	}
	if c.httpClient.CheckRedirect == nil {
		t.Fatal("redirect check must be configured")
	}
	if err := c.httpClient.CheckRedirect(nil, nil); err != http.ErrUseLastResponse {
		t.Fatalf("redirects must be refused, got %v", err)
	}
}

func TestCompleteParsesChoicesAndSanitisesErrors(t *testing.T) {
	var calls int32
	var sawAuth, sawPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		sawPath = r.URL.Path
		sawAuth = r.Header.Get("Authorization")
		body, _ := io.ReadAll(r.Body)
		var req map[string]any
		_ = json.Unmarshal(body, &req)
		if req["stream"] != false {
			t.Errorf("stream must be false")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"hello"},"finish_reason":"stop"}]}`))
	}))
	defer srv.Close()

	// Test-only factory: point client at the loopback test server using the
	// loopback-allowed option.
	c, err := NewClient(Config{BaseURL: srv.URL, ChatModel: "test-model", TimeoutSec: 5, MaxRetries: 0}, "sk-secret-tail", WithAllowLoopback())
	if err != nil {
		t.Fatal(err)
	}
	out, _, err := c.Complete(context.Background(), []Message{{Role: "user", Content: "hi"}}, 0.3)
	if err != nil || out != "hello" {
		t.Fatalf("out=%q err=%v", out, err)
	}
	if sawPath != "/chat/completions" {
		t.Fatalf("path = %q", sawPath)
	}
	if sawAuth != "Bearer sk-secret-tail" {
		t.Fatalf("auth header mismatch")
	}
	if atomic.LoadInt32(&calls) != 1 {
		t.Fatalf("calls = %d", calls)
	}
}

func TestCompleteErrorsAreSanitisedAndRetryClassification(t *testing.T) {
	cases := []struct {
		name      string
		status    int
		body      string
		retries   int
		wantCalls int32
		wantErr   string
	}{
		{"401", 401, `{"error":{"message":"bad key sk-should-not-leak"}}`, 2, 1, "upstream HTTP 401"},
		{"500", 500, `internal`, 1, 2, "upstream HTTP 500"},
		{"429", 429, `slow down`, 0, 1, "upstream HTTP 429"},
		{"nonjson", 200, `not json`, 2, 1, "不是合法 JSON"},
		{"truncated", 200, `{"choices":[{"message":{"content":"x"},"finish_reason":"length"}]}`, 0, 1, "截断"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var calls int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				atomic.AddInt32(&calls, 1)
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			c, err := NewClient(Config{BaseURL: srv.URL, ChatModel: "m", TimeoutSec: 5, MaxRetries: tc.retries}, "sk-should-not-leak", WithAllowLoopback())
			if err != nil {
				t.Fatal(err)
			}
			_, _, err = c.Complete(context.Background(), []Message{{Role: "user", Content: "x"}}, 0)
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("err = %v, want contains %q", err, tc.wantErr)
			}
			if strings.Contains(err.Error(), "sk-should-not-leak") {
				t.Fatalf("credential leaked into error: %v", err)
			}
			if atomic.LoadInt32(&calls) != tc.wantCalls {
				t.Fatalf("calls = %d, want %d", calls, tc.wantCalls)
			}
		})
	}
}

func TestCompleteTimeoutAndOversize(t *testing.T) {
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(2 * time.Second):
		case <-r.Context().Done():
		}
	}))
	defer slow.Close()
	c, _ := NewClient(Config{BaseURL: slow.URL, ChatModel: "m", TimeoutSec: 5, MaxRetries: 0}, "k", WithAllowLoopback())
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()
	if _, _, err := c.Complete(ctx, []Message{{Role: "user", Content: "x"}}, 0); err == nil {
		t.Fatal("expected timeout")
	}

	big := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"` + strings.Repeat("a", MaxResponseBytes+10) + `"}}]}`))
	}))
	defer big.Close()
	c2, _ := NewClient(Config{BaseURL: big.URL, ChatModel: "m", TimeoutSec: 5, MaxRetries: 0}, "k", WithAllowLoopback())
	if _, _, err := c2.Complete(context.Background(), []Message{{Role: "user", Content: "x"}}, 0); err == nil || !strings.Contains(err.Error(), "256 KiB") {
		t.Fatalf("oversize err = %v", err)
	}
}

func TestExtractJSONObject(t *testing.T) {
	cases := map[string]string{
		"prefix {\"a\":1} suffix":         `{"a":1}`,
		"```json\n{\"a\":{\"b\":2}}\n```": `{"a":{"b":2}}`,
		"{\"s\":\"brace } inside\"}":      `{"s":"brace } inside"}`,
	}
	for in, want := range cases {
		got, ok := ExtractJSONObject(in)
		if !ok || string(got) != want {
			t.Fatalf("ExtractJSONObject(%q) = %q, %v; want %q", in, got, ok, want)
		}
	}
	if _, ok := ExtractJSONObject("no json here"); ok {
		t.Fatal("should not find object")
	}
}
