package ssrf

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Policy controls outbound URL validation.
type Policy struct {
	AllowInsecureHTTP bool
	AllowPrivate      bool
}

// Resolver resolves hostnames; injected in tests to simulate DNS rebinding.
type Resolver interface {
	LookupIPAddr(ctx context.Context, host string) ([]net.IPAddr, error)
}

// Guard validates upstream URLs and builds SSRF-safe HTTP clients.
type Guard struct {
	Policy   Policy
	Resolver Resolver
}

func NewGuard(p Policy) *Guard {
	return &Guard{Policy: p, Resolver: net.DefaultResolver}
}

var (
	ErrURLUserInfo  = errors.New("url userinfo is not allowed")
	ErrURLQuery     = errors.New("url query or fragment is not allowed")
	ErrURLScheme    = errors.New("url scheme is not allowed")
	ErrURLHost      = errors.New("url host is required")
	ErrBlockedIP    = errors.New("target address is blocked")
	ErrRedirect     = errors.New("redirects are not allowed")
	ErrTooManyAddrs = errors.New("host resolves to too many addresses")
)

// ValidateBaseURL checks a channel base URL and resolves its host.
func (g *Guard) ValidateBaseURL(ctx context.Context, raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return fmt.Errorf("invalid url: %w", err)
	}
	if u.User != nil {
		return ErrURLUserInfo
	}
	if u.RawQuery != "" || u.Fragment != "" || u.ForceQuery {
		return ErrURLQuery
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "https":
	case "http":
		if !g.Policy.AllowInsecureHTTP {
			return fmt.Errorf("%w: http requires allowInsecureHttp", ErrURLScheme)
		}
	default:
		return fmt.Errorf("%w: %q", ErrURLScheme, u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return ErrURLHost
	}
	if _, err := g.resolveAndValidate(ctx, host); err != nil {
		return err
	}
	return nil
}

func (g *Guard) resolveAndValidate(ctx context.Context, host string) ([]net.IP, error) {
	if ip := net.ParseIP(host); ip != nil {
		if err := g.validateIP(ip); err != nil {
			return nil, err
		}
		return []net.IP{ip}, nil
	}
	lower := strings.ToLower(strings.TrimSuffix(host, "."))
	if lower == "metadata.google.internal" || lower == "metadata" {
		return nil, fmt.Errorf("%w: metadata host", ErrBlockedIP)
	}
	resolver := g.Resolver
	if resolver == nil {
		resolver = net.DefaultResolver
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	addrs, err := resolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, fmt.Errorf("resolve host: %w", err)
	}
	if len(addrs) == 0 {
		return nil, errors.New("host resolved to no addresses")
	}
	if len(addrs) > 64 {
		return nil, ErrTooManyAddrs
	}
	ips := make([]net.IP, 0, len(addrs))
	for _, a := range addrs {
		if err := g.validateIP(a.IP); err != nil {
			return nil, err
		}
		ips = append(ips, a.IP)
	}
	return ips, nil
}

func (g *Guard) validateIP(ip net.IP) error {
	if ip == nil {
		return fmt.Errorf("%w: nil ip", ErrBlockedIP)
	}
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	// Metadata and link-local are always blocked, even with AllowPrivate.
	if ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() || ip.IsMulticast() {
		return fmt.Errorf("%w: %s", ErrBlockedIP, ip.String())
	}
	if ip.Equal(net.ParseIP("169.254.169.254")) {
		return fmt.Errorf("%w: metadata address", ErrBlockedIP)
	}
	// IPv4 CGNAT 100.64.0.0/10
	if v4 := ip.To4(); v4 != nil && v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127 {
		if !g.Policy.AllowPrivate {
			return fmt.Errorf("%w: %s", ErrBlockedIP, ip.String())
		}
	}
	// 0.0.0.0/8
	if v4 := ip.To4(); v4 != nil && v4[0] == 0 {
		return fmt.Errorf("%w: %s", ErrBlockedIP, ip.String())
	}
	if ip.IsLoopback() || ip.IsPrivate() {
		if !g.Policy.AllowPrivate {
			return fmt.Errorf("%w: %s", ErrBlockedIP, ip.String())
		}
	}
	return nil
}

// NewHTTPClient returns a client that re-validates DNS at dial time, pins the
// resolved IP, refuses redirects, and disables transparent compression.
func (g *Guard) NewHTTPClient(settings ClientSettings) *http.Client {
	dialer := &net.Dialer{Timeout: settings.ConnectTimeout, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		ForceAttemptHTTP2:     true,
		DisableCompression:    true,
		MaxIdleConns:          64,
		MaxIdleConnsPerHost:   16,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   settings.TLSHandshakeTimeout,
		ResponseHeaderTimeout: settings.FirstByteTimeout,
		ExpectContinueTimeout: time.Second,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := g.resolveAndValidate(ctx, host)
			if err != nil {
				return nil, err
			}
			var lastErr error
			for _, ip := range ips {
				conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			if lastErr == nil {
				lastErr = errors.New("no dialable address")
			}
			return nil, lastErr
		},
	}
	return &http.Client{
		Transport: tr,
		Timeout:   0,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return ErrRedirect
		},
	}
}

type ClientSettings struct {
	ConnectTimeout      time.Duration
	TLSHandshakeTimeout time.Duration
	FirstByteTimeout    time.Duration
}

// DefaultClientSettings builds conservative timeouts.
func DefaultClientSettings() ClientSettings {
	return ClientSettings{
		ConnectTimeout:      10 * time.Second,
		TLSHandshakeTimeout: 10 * time.Second,
		FirstByteTimeout:    120 * time.Second,
	}
}
