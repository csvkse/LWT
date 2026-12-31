package netsec

import (
	"compress/gzip"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"golang.org/x/net/proxy"

	"lwt/plugins/signal-watch/internal/model"
)

const (
	MaxRedirects         = 5
	MaxWebBodyBytes      = 5 * 1024 * 1024
	MaxAPIBodyBytes      = 10 * 1024 * 1024
	MaxDecompressedBytes = 16 * 1024 * 1024
	DefaultProxyAddr     = "127.0.0.1:18080"
)

var (
	ErrBlockedURL      = errors.New("ssrf: blocked url or host")
	ErrBlockedIP       = errors.New("ssrf: blocked private or reserved ip")
	ErrTooManyRedirect = errors.New("ssrf: too many redirects")
	ErrProxyDNSDenied  = errors.New("ssrf: proxyDnsResolve is only allowed for official domain whitelist")
)

// OfficialProxyDNSWhitelist restricts proxy-side DNS resolution (SOCKS5h) to trusted vendor domains.
var OfficialProxyDNSWhitelist = map[string]bool{
	"api.x.com":         true,
	"api.twitter.com":   true,
	"www.anthropic.com": true,
	"anthropic.com":     true,
	"docs.anthropic.com": true,
	"openai.com":        true,
	"www.openai.com":    true,
	"api.openai.com":    true,
	"export.arxiv.org":  true,
	"arxiv.org":         true,
	"api.github.com":    true,
	"github.com":        true,
}

var blockedCIDRs []*net.IPNet

func init() {
	cidrs := []string{
		"0.0.0.0/8",
		"10.0.0.0/8",
		"100.64.0.0/10",
		"127.0.0.0/8",
		"169.254.0.0/16",
		"172.16.0.0/12",
		"192.0.0.0/24",
		"192.0.2.0/24",
		"192.168.0.0/16",
		"198.18.0.0/15",
		"224.0.0.0/4",
		"240.0.0.0/4",
		"::1/128",
		"::/128",
		"fc00::/7",
		"fe80::/10",
		"ff00::/8",
	}
	for _, c := range cidrs {
		_, ipNet, err := net.ParseCIDR(c)
		if err == nil {
			blockedCIDRs = append(blockedCIDRs, ipNet)
		}
	}
}

// IsBlockedIP returns true if ip is loopback, private, link-local, multicast, unspecified, or reserved.
func IsBlockedIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if ip4 := ip.To4(); ip4 != nil {
		ip = ip4
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return true
	}
	for _, n := range blockedCIDRs {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

// IsOfficialProxyDNSDomain checks whether a host is permitted to use proxy-side DNS resolution.
func IsOfficialProxyDNSDomain(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	return OfficialProxyDNSWhitelist[h]
}

// ValidateURL performs static SSRF validation on a URL before issuing requests.
func ValidateURL(rawURL string, allowPrivateForTest bool) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrBlockedURL, err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("%w: unsupported scheme %q", ErrBlockedURL, u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return nil, fmt.Errorf("%w: empty host", ErrBlockedURL)
	}
	lowerHost := strings.ToLower(strings.TrimSuffix(host, "."))
	if !allowPrivateForTest {
		if lowerHost == "localhost" || strings.HasSuffix(lowerHost, ".localhost") || strings.HasSuffix(lowerHost, ".local") || strings.HasSuffix(lowerHost, ".internal") {
			return nil, fmt.Errorf("%w: forbidden host %q", ErrBlockedURL, host)
		}
		if ip := net.ParseIP(host); ip != nil && IsBlockedIP(ip) {
			return nil, fmt.Errorf("%w: %s", ErrBlockedIP, ip.String())
		}
	}
	return u, nil
}

// ValidateNetworkConfig checks proxy settings against SSRF rules.
func ValidateNetworkConfig(rawURL string, netCfg model.NetworkConfig) error {
	u, err := ValidateURL(rawURL, false)
	if err != nil {
		return err
	}
	if netCfg.ProxyMode == "socks5_plugin" && netCfg.ProxyDNSResolve {
		if !IsOfficialProxyDNSDomain(u.Hostname()) {
			return fmt.Errorf("%w: host %q", ErrProxyDNSDenied, u.Hostname())
		}
	}
	return nil
}

// Options configures the SSRF-hardened HTTP client.
type Options struct {
	Timeout         time.Duration
	Network         model.NetworkConfig
	AllowPrivateNet bool // Only for local httptest unit tests
	Resolver        *net.Resolver
}

// NewSafeHTTPClient builds an http.Client with SSRF DialContext validation,
// redirect re-validation (<=5 hops), and SOCKS5 local-DNS-then-literal-IP dialing.
func NewSafeHTTPClient(opts Options) (*http.Client, error) {
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	resolver := opts.Resolver
	if resolver == nil {
		resolver = net.DefaultResolver
	}

	baseDialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
	}

	var socksDialer proxy.Dialer
	if opts.Network.ProxyMode == "socks5_plugin" {
		proxyAddr := strings.TrimSpace(opts.Network.ProxyAddr)
		if proxyAddr == "" {
			if envAddr := strings.TrimSpace(os.Getenv("LWT_SOCKS5_PROXY_ADDR")); envAddr != "" {
				proxyAddr = envAddr
			} else {
				proxyAddr = DefaultProxyAddr
			}
		}
		var auth *proxy.Auth
		if opts.Network.ProxyAuthEnvRef != "" {
			if raw := os.Getenv(opts.Network.ProxyAuthEnvRef); raw != "" {
				if u, p, ok := strings.Cut(raw, ":"); ok {
					auth = &proxy.Auth{User: u, Password: p}
				}
			}
		}
		d, err := proxy.SOCKS5("tcp", proxyAddr, auth, baseDialer)
		if err != nil {
			return nil, fmt.Errorf("init socks5 dialer: %w", err)
		}
		socksDialer = d
	}

	dialContext := func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid address %q", ErrBlockedURL, addr)
		}

		// If proxy mode with proxyDnsResolve enabled, strictly enforce official domain whitelist.
		if opts.Network.ProxyMode == "socks5_plugin" && opts.Network.ProxyDNSResolve {
			if !IsOfficialProxyDNSDomain(host) {
				return nil, fmt.Errorf("%w: %q", ErrProxyDNSDenied, host)
			}
			if cd, ok := socksDialer.(proxy.ContextDialer); ok {
				return cd.DialContext(ctx, network, addr)
			}
			return socksDialer.Dial(network, addr)
		}

		// Resolve DNS locally and validate EVERY returned IP before dialing.
		var targetIPs []net.IP
		if parsed := net.ParseIP(host); parsed != nil {
			targetIPs = []net.IP{parsed}
		} else {
			ipAddrs, err := resolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, fmt.Errorf("dns lookup %q: %w", host, err)
			}
			if len(ipAddrs) == 0 {
				return nil, fmt.Errorf("dns lookup %q returned no addresses", host)
			}
			for _, ia := range ipAddrs {
				targetIPs = append(targetIPs, ia.IP)
			}
		}

		var validIPs []net.IP
		for _, ip := range targetIPs {
			if !opts.AllowPrivateNet && IsBlockedIP(ip) {
				return nil, fmt.Errorf("%w: %s resolved to %s", ErrBlockedIP, host, ip.String())
			}
			validIPs = append(validIPs, ip)
		}

		var lastErr error
		for _, ip := range validIPs {
			literalAddr := net.JoinHostPort(ip.String(), port)
			var conn net.Conn
			if opts.Network.ProxyMode == "socks5_plugin" {
				// Dial literal validated IP via SOCKS5; HTTP Host & TLS SNI remain the original domain.
				if cd, ok := socksDialer.(proxy.ContextDialer); ok {
					conn, err = cd.DialContext(ctx, network, literalAddr)
				} else {
					conn, err = socksDialer.Dial(network, literalAddr)
				}
			} else {
				conn, err = baseDialer.DialContext(ctx, network, literalAddr)
			}
			if err == nil {
				return conn, nil
			}
			lastErr = err
		}
		if lastErr == nil {
			lastErr = ErrBlockedIP
		}
		return nil, lastErr
	}

	transport := &http.Transport{
		DialContext:           dialContext,
		TLSClientConfig:       &tls.Config{MinVersion: tls.VersionTLS12},
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          32,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: timeout,
		DisableCompression:    false,
	}

	client := &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= MaxRedirects {
				return ErrTooManyRedirect
			}
			if _, err := ValidateURL(req.URL.String(), opts.AllowPrivateNet); err != nil {
				return err
			}
			if opts.Network.ProxyMode == "socks5_plugin" && opts.Network.ProxyDNSResolve {
				if !IsOfficialProxyDNSDomain(req.URL.Hostname()) {
					return fmt.Errorf("%w: redirect to %q", ErrProxyDNSDenied, req.URL.Hostname())
				}
			}
			return nil
		},
	}
	return client, nil
}

// ReadBoundedBody reads an HTTP response body with raw and gzip decompression caps.
func ReadBoundedBody(resp *http.Response, maxRawBytes int64) ([]byte, error) {
	if maxRawBytes <= 0 {
		maxRawBytes = MaxWebBodyBytes
	}
	rawLimited := io.LimitReader(resp.Body, maxRawBytes+1)
	var reader io.Reader = rawLimited
	if strings.EqualFold(resp.Header.Get("Content-Encoding"), "gzip") {
		gz, err := gzip.NewReader(rawLimited)
		if err != nil {
			return nil, fmt.Errorf("gzip reader: %w", err)
		}
		defer gz.Close()
		reader = io.LimitReader(gz, MaxDecompressedBytes+1)
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > MaxDecompressedBytes {
		return data[:MaxDecompressedBytes], nil
	}
	if int64(len(data)) > maxRawBytes && !strings.EqualFold(resp.Header.Get("Content-Encoding"), "gzip") {
		return data[:maxRawBytes], nil
	}
	return data, nil
}
