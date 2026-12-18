package ssrf

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

type fakeResolver struct {
	addrs []net.IPAddr
	err   error
	calls int
}

func (f *fakeResolver) LookupIPAddr(ctx context.Context, host string) ([]net.IPAddr, error) {
	f.calls++
	if f.err != nil {
		return nil, f.err
	}
	return f.addrs, nil
}

func ipAddr(s string) net.IPAddr {
	return net.IPAddr{IP: net.ParseIP(s)}
}

func TestValidateBaseURLRejectsPrivateAndSensitiveTargets(t *testing.T) {
	resolver := &fakeResolver{addrs: []net.IPAddr{ipAddr("93.184.216.34")}}
	guard := &Guard{Resolver: resolver}
	cases := []struct {
		name    string
		raw     string
		wantErr error
	}{
		{"loopback_v4", "https://127.0.0.1/v1", ErrBlockedIP},
		{"private_10", "https://10.1.2.3/v1", ErrBlockedIP},
		{"private_172", "https://172.16.5.4/v1", ErrBlockedIP},
		{"private_192", "https://192.168.1.20/v1", ErrBlockedIP},
		{"link_local", "https://169.254.10.10/v1", ErrBlockedIP},
		{"metadata_ip", "https://169.254.169.254/latest/meta-data", ErrBlockedIP},
		{"metadata_host", "https://metadata.google.internal/computeMetadata/v1", ErrBlockedIP},
		{"metadata_short_host", "https://metadata/", ErrBlockedIP},
		{"metadata_trailing_dot", "https://metadata.google.internal./", ErrBlockedIP},
		{"loopback_v6", "https://[::1]/v1", ErrBlockedIP},
		{"link_local_v6", "https://[fe80::1]/v1", ErrBlockedIP},
		{"unique_local_v6", "https://[fc00::1]/v1", ErrBlockedIP},
		{"mapped_loopback", "https://[::ffff:127.0.0.1]/v1", ErrBlockedIP},
		{"unspecified", "https://0.0.0.0/v1", ErrBlockedIP},
		{"multicast", "https://224.0.0.1/v1", ErrBlockedIP},
		{"cgnat", "https://100.64.0.1/v1", ErrBlockedIP},
		{"userinfo", "https://user:pass@example.test/v1", ErrURLUserInfo},
		{"userinfo_user_only", "https://user@example.test/v1", ErrURLUserInfo},
		{"query", "https://example.test/v1?key=1", ErrURLQuery},
		{"fragment", "https://example.test/v1#frag", ErrURLQuery},
		{"force_query", "https://example.test/v1?", ErrURLQuery},
		{"http_denied", "http://example.test/v1", ErrURLScheme},
		{"ftp_denied", "ftp://example.test/v1", ErrURLScheme},
		{"ssh_denied", "ssh://example.test/v1", ErrURLScheme},
		{"missing_host", "https:///v1", ErrURLHost},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := guard.ValidateBaseURL(context.Background(), tc.raw)
			if err == nil {
				t.Fatalf("ValidateBaseURL(%q) = nil, want %v", tc.raw, tc.wantErr)
			}
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("ValidateBaseURL(%q) = %v, want errors.Is %v", tc.raw, err, tc.wantErr)
			}
		})
	}

	if err := guard.ValidateBaseURL(context.Background(), "::bad-url"); err == nil {
		t.Fatalf("ValidateBaseURL accepted malformed url")
	}
	if err := guard.ValidateBaseURL(context.Background(), "https://example.test/v1"); err != nil {
		t.Fatalf("public host rejected: %v", err)
	}
}

func TestValidateBaseURLAllowsPrivateWhenConfigured(t *testing.T) {
	resolver := &fakeResolver{addrs: []net.IPAddr{ipAddr("10.0.0.9")}}
	guard := &Guard{
		Policy:   Policy{AllowInsecureHTTP: true, AllowPrivate: true},
		Resolver: resolver,
	}
	allowed := []string{
		"https://127.0.0.1/v1",
		"http://10.0.0.5/v1",
		"http://192.168.0.10/v1",
		"http://[::1]/v1",
		"http://internal.test/v1",
		"https://100.64.0.1/v1",
	}
	for _, raw := range allowed {
		if err := guard.ValidateBaseURL(context.Background(), raw); err != nil {
			t.Fatalf("ValidateBaseURL(%q) rejected with AllowPrivate: %v", raw, err)
		}
	}

	stillBlocked := []string{
		"https://169.254.169.254/",
		"http://169.254.1.1/",
		"https://0.0.0.0/",
		"http://metadata.google.internal/",
		"https://224.0.0.1/",
		"https://[fe80::1]/",
	}
	for _, raw := range stillBlocked {
		err := guard.ValidateBaseURL(context.Background(), raw)
		if !errors.Is(err, ErrBlockedIP) {
			t.Fatalf("ValidateBaseURL(%q) = %v, want ErrBlockedIP", raw, err)
		}
	}

	noHTTP := &Guard{Policy: Policy{AllowPrivate: true}, Resolver: resolver}
	if err := noHTTP.ValidateBaseURL(context.Background(), "http://127.0.0.1/"); !errors.Is(err, ErrURLScheme) {
		t.Fatalf("http allowed without AllowInsecureHTTP: %v", err)
	}
}

func TestResolverResolutionAndLimits(t *testing.T) {
	ctx := context.Background()

	private := &Guard{Resolver: &fakeResolver{addrs: []net.IPAddr{ipAddr("10.0.0.7")}}}
	if err := private.ValidateBaseURL(ctx, "https://internal.test/v1"); !errors.Is(err, ErrBlockedIP) {
		t.Fatalf("private resolution not blocked: %v", err)
	}

	public := &fakeResolver{addrs: []net.IPAddr{ipAddr("93.184.216.34")}}
	mixed := &Guard{Resolver: public}
	if err := mixed.ValidateBaseURL(ctx, "https://public.test/v1"); err != nil {
		t.Fatalf("public resolution rejected: %v", err)
	}
	if public.calls == 0 {
		t.Fatalf("resolver was not called")
	}

	mixedResolver := &Guard{Resolver: &fakeResolver{addrs: []net.IPAddr{ipAddr("93.184.216.34"), ipAddr("10.0.0.1")}}}
	if err := mixedResolver.ValidateBaseURL(ctx, "https://mixed.test/v1"); !errors.Is(err, ErrBlockedIP) {
		t.Fatalf("mixed public/private resolution not blocked: %v", err)
	}

	empty := &Guard{Resolver: &fakeResolver{}}
	if err := empty.ValidateBaseURL(ctx, "https://empty.test/v1"); err == nil {
		t.Fatalf("empty resolution accepted")
	}

	failed := &Guard{Resolver: &fakeResolver{err: errors.New("dns failure")}}
	if err := failed.ValidateBaseURL(ctx, "https://fail.test/v1"); err == nil {
		t.Fatalf("resolver error accepted")
	}

	tooMany := make([]net.IPAddr, 65)
	for i := range tooMany {
		tooMany[i] = ipAddr("93.184.216.34")
	}
	many := &Guard{Resolver: &fakeResolver{addrs: tooMany}}
	if err := many.ValidateBaseURL(ctx, "https://many.test/v1"); !errors.Is(err, ErrTooManyAddrs) {
		t.Fatalf("too many addresses = %v, want ErrTooManyAddrs", err)
	}

	nilIP := &Guard{Resolver: &fakeResolver{addrs: []net.IPAddr{{}}}}
	if err := nilIP.ValidateBaseURL(ctx, "https://nil.test/v1"); !errors.Is(err, ErrBlockedIP) {
		t.Fatalf("nil IP resolution = %v, want ErrBlockedIP", err)
	}
}

func TestHTTPClientRejectsRedirectAndPrivateDial(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))
	defer target.Close()

	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusFound)
	}))
	defer redirector.Close()

	guard := &Guard{Policy: Policy{AllowInsecureHTTP: true, AllowPrivate: true}}
	client := guard.NewHTTPClient(DefaultClientSettings())
	req, err := http.NewRequest(http.MethodGet, redirector.URL, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	resp, err := client.Do(req)
	if err == nil {
		_ = resp.Body.Close()
		t.Fatalf("redirect was followed, want ErrRedirect")
	}
	if !errors.Is(err, ErrRedirect) {
		t.Fatalf("redirect error = %v, want ErrRedirect", err)
	}

	strict := &Guard{Policy: Policy{AllowInsecureHTTP: true}}
	strictClient := strict.NewHTTPClient(DefaultClientSettings())
	req, err = http.NewRequest(http.MethodGet, target.URL, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	resp, err = strictClient.Do(req)
	if err == nil {
		_ = resp.Body.Close()
		t.Fatalf("private dial succeeded without AllowPrivate")
	}
	if !errors.Is(err, ErrBlockedIP) {
		t.Fatalf("private dial error = %v, want ErrBlockedIP", err)
	}

	req, err = http.NewRequest(http.MethodGet, target.URL, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("allowed private dial failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Encoding"); ct != "" {
		t.Fatalf("transparent compression unexpectedly enabled: %q", ct)
	}
}
