package security

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
)

// NetworkPolicy controls outbound HTTP validation.
// AllowHTTPForTest and AllowPrivateIPForTest are strictly programmatic knobs
// for offline unit/integration tests and are never exposed to user configs.
type NetworkPolicy struct {
	AllowedHosts          []string
	AllowedPorts          []int
	MaxRedirects          int
	Timeout               time.Duration
	AllowHTTPForTest      bool
	AllowPrivateIPForTest bool
}

// ValidateURL checks scheme, port, host allowlist, and literal IP restrictions.
func ValidateURL(rawURL string, policy NetworkPolicy) (*url.URL, error) {
	if strings.TrimSpace(rawURL) == "" {
		return nil, domain.ErrBadRequest("INVALID_URL", "URL 不能为空")
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, domain.ErrBadRequest("INVALID_URL", "URL 格式非法")
	}
	if u.User != nil {
		return nil, domain.ErrForbidden("URL_USERINFO_FORBIDDEN", "禁止在 URL 中嵌入凭据")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && !(policy.AllowHTTPForTest && scheme == "http") {
		return nil, domain.ErrForbidden("SCHEME_NOT_ALLOWED", fmt.Sprintf("仅允许 HTTPS 协议，收到 %q", u.Scheme))
	}

	host := strings.ToLower(u.Hostname())
	if host == "" {
		return nil, domain.ErrBadRequest("INVALID_HOST", "URL 缺少主机名")
	}

	portStr := u.Port()
	port := 443
	if scheme == "http" {
		port = 80
	}
	if portStr != "" {
		p, err := strconv.Atoi(portStr)
		if err != nil || p <= 0 || p > 65535 {
			return nil, domain.ErrBadRequest("INVALID_PORT", "端口非法")
		}
		port = p
	}
	if !isPortAllowed(port, policy) {
		return nil, domain.ErrForbidden("PORT_NOT_ALLOWED", fmt.Sprintf("端口 %d 不在允许列表中", port))
	}

	if !IsHostAllowed(host, policy.AllowedHosts) {
		return nil, domain.ErrForbidden("HOST_NOT_ALLOWED", fmt.Sprintf("域名 %q 不在来源允许列表中", host))
	}

	if ip, err := netip.ParseAddr(host); err == nil {
		if !policy.AllowPrivateIPForTest && !IsPublicIP(ip) {
			return nil, domain.ErrForbidden("PRIVATE_IP_BLOCKED", fmt.Sprintf("禁止访问非公网地址 %s", ip.String()))
		}
	}
	return u, nil
}

func isPortAllowed(port int, policy NetworkPolicy) bool {
	if len(policy.AllowedPorts) > 0 {
		for _, p := range policy.AllowedPorts {
			if p == port {
				return true
			}
		}
		return false
	}
	if policy.AllowHTTPForTest {
		return true
	}
	return port == 443
}

// IsHostAllowed checks exact host or subdomain match (e.g., "*.example.com" or "example.com").
func IsHostAllowed(host string, allowed []string) bool {
	host = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if host == "" || len(allowed) == 0 {
		return false
	}
	for _, entry := range allowed {
		e := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(entry), "."))
		if e == "" {
			continue
		}
		if strings.HasPrefix(e, "*.") {
			suffix := e[1:] // ".example.com"
			if strings.HasSuffix(host, suffix) && len(host) > len(suffix) {
				return true
			}
		} else if host == e {
			return true
		}
	}
	return false
}

// IsPublicIP returns true only for globally routable unicast IP addresses.
// It rejects loopback, private RFC1918/ULA, link-local, metadata, CGNAT,
// multicast, unspecified, and IPv4-mapped private IPv6 addresses.
func IsPublicIP(addr netip.Addr) bool {
	if !addr.IsValid() {
		return false
	}
	addr = addr.Unmap()
	if addr.IsLoopback() ||
		addr.IsPrivate() ||
		addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() ||
		addr.IsMulticast() ||
		addr.IsUnspecified() ||
		addr.IsInterfaceLocalMulticast() {
		return false
	}
	// Additional reserved ranges: CGNAT 100.64.0.0/10, benchmarking 198.18.0.0/15,
	// documentation, metadata 169.254.169.254 (already link-local), broadcast 255.255.255.255.
	if addr.Is4() {
		b := addr.As4()
		if b[0] == 0 {
			return false
		}
		if b[0] == 100 && (b[1]&0xc0) == 64 {
			return false
		}
		if b[0] == 198 && (b[1] == 18 || b[1] == 19) {
			return false
		}
		if b[0] >= 240 {
			return false
		}
	}
	return true
}

// NewSafeHTTPClient builds an http.Client that enforces URL allowlists,
// resolves and pins public IPs at dial time, and re-validates every redirect hop.
func NewSafeHTTPClient(policy NetworkPolicy) *http.Client {
	timeout := policy.Timeout
	if timeout <= 0 {
		timeout = 12 * time.Second
	}
	maxRedirects := policy.MaxRedirects
	if maxRedirects <= 0 {
		maxRedirects = 5
	}

	dialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
	}

	transport := &http.Transport{
		Proxy:                 nil, // prevent proxy bypass of IP validation
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          16,
		IdleConnTimeout:       30 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			if !IsHostAllowed(host, policy.AllowedHosts) {
				return nil, domain.ErrForbidden("HOST_NOT_ALLOWED", fmt.Sprintf("连接目标域名 %q 不被允许", host))
			}

			// Resolve IP addresses and dial only the validated IP to prevent DNS rebinding.
			var ips []netip.Addr
			if parsed, err := netip.ParseAddr(host); err == nil {
				ips = []netip.Addr{parsed}
			} else {
				resolved, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
				if err != nil {
					return nil, domain.ErrUpstream("DNS_LOOKUP_FAILED", fmt.Sprintf("域名解析失败: %s", host), true, err)
				}
				ips = resolved
			}

			var lastErr error
			validCount := 0
			for _, ip := range ips {
				if !policy.AllowPrivateIPForTest && !IsPublicIP(ip) {
					continue
				}
				validCount++
				conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			if validCount == 0 {
				return nil, domain.ErrForbidden("PRIVATE_IP_BLOCKED", fmt.Sprintf("域名 %s 解析结果全部为非公网地址，已拒绝连接", host))
			}
			if lastErr == nil {
				lastErr = errors.New("dial failed")
			}
			return nil, lastErr
		},
	}

	return &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxRedirects {
				return domain.ErrForbidden("TOO_MANY_REDIRECTS", fmt.Sprintf("重定向次数超过限制 (%d)", maxRedirects))
			}
			if _, err := ValidateURL(req.URL.String(), policy); err != nil {
				return err
			}
			// Drop sensitive auth headers on cross-host redirect.
			if len(via) > 0 && !strings.EqualFold(req.URL.Host, via[len(via)-1].URL.Host) {
				req.Header.Del("Authorization")
				req.Header.Del("Cookie")
			}
			return nil
		},
	}
}
