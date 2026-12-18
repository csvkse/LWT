package netguard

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

// ErrBlockedAddress is returned when an upstream resolves to a forbidden network.
var ErrBlockedAddress = errors.New("upstream address is blocked by SSRF policy")

// ValidateBaseURL enforces https for public endpoints and loopback-only http.
func ValidateBaseURL(raw string, allowLoopback bool) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > 2048 {
		return nil, errors.New("baseUrl must be non-empty and <= 2048 chars")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.Hostname() == "" {
		return nil, errors.New("baseUrl must be an absolute URL")
	}
	if u.User != nil {
		return nil, errors.New("baseUrl must not embed credentials")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("baseUrl must not contain query or fragment")
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return nil, errors.New("baseUrl scheme must be https (or http for loopback)")
	}
	host := strings.ToLower(u.Hostname())
	if u.Scheme == "http" {
		if !IsLoopbackHost(host) {
			return nil, errors.New("http baseUrl is only allowed for loopback hosts")
		}
		if !allowLoopback {
			return nil, errors.New("loopback upstream is disabled (allowLoopbackUpstream=false)")
		}
		return u, nil
	}
	if ip := net.ParseIP(host); ip != nil {
		if !allowedIP(ip, allowLoopback) {
			return nil, fmt.Errorf("baseUrl host %s is not a permitted upstream address", host)
		}
	} else if IsLoopbackHost(host) && !allowLoopback {
		return nil, errors.New("loopback upstream is disabled (allowLoopbackUpstream=false)")
	}
	return u, nil
}

// IsLoopbackHost reports localhost names and loopback literals.
func IsLoopbackHost(host string) bool {
	h := strings.TrimSuffix(strings.ToLower(host), ".")
	if h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return ip.IsLoopback()
	}
	return false
}

func allowedIP(ip net.IP, allowLoopback bool) bool {
	if ip == nil {
		return false
	}
	if ip.IsLoopback() {
		return allowLoopback
	}
	if ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsUnspecified() || ip.IsMulticast() || !ip.IsGlobalUnicast() {
		return false
	}
	// Carrier-grade NAT and documentation/benchmark ranges are never valid upstreams.
	if v4 := ip.To4(); v4 != nil {
		switch {
		case v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127:
			return false
		case v4[0] == 169 && v4[1] == 254:
			return false
		case v4[0] == 192 && v4[1] == 0 && v4[2] == 0:
			return false
		case v4[0] == 198 && (v4[1] == 18 || v4[1] == 19):
			return false
		}
	}
	return true
}

// NewSafeHTTPClient builds a client that re-checks every resolved IP and redirect hop.
func NewSafeHTTPClient(allowLoopback bool, timeout time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		Proxy:                 nil, // never inherit environment proxies
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          16,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 0,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := resolveAllowed(ctx, host, allowLoopback)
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
				lastErr = ErrBlockedAddress
			}
			return nil, lastErr
		},
	}
	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return errors.New("too many redirects")
			}
			if _, err := ValidateBaseURL(req.URL.String(), allowLoopback); err != nil {
				return fmt.Errorf("redirect blocked: %w", err)
			}
			if len(via) > 0 && !strings.EqualFold(req.URL.Host, via[0].URL.Host) {
				req.Header.Del("Authorization")
				req.Header.Del("Cookie")
			}
			return nil
		},
	}
}

func resolveAllowed(ctx context.Context, host string, allowLoopback bool) ([]net.IP, error) {
	if ip := net.ParseIP(host); ip != nil {
		if !allowedIP(ip, allowLoopback) {
			return nil, fmt.Errorf("%w: %s", ErrBlockedAddress, host)
		}
		return []net.IP{ip}, nil
	}
	h := strings.ToLower(strings.TrimSuffix(host, "."))
	if (h == "localhost" || strings.HasSuffix(h, ".localhost")) && !allowLoopback {
		return nil, fmt.Errorf("%w: loopback host %s", ErrBlockedAddress, host)
	}
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, err
	}
	var out []net.IP
	for _, a := range addrs {
		if allowedIP(a.IP, allowLoopback) {
			out = append(out, a.IP)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("%w: %s", ErrBlockedAddress, host)
	}
	return out, nil
}
