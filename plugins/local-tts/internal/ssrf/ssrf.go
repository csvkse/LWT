// Package ssrf centralises outbound URL validation and dial-time destination
// filtering for the local-tts plugin.
//
// Rules:
//   - Online endpoints must be https, without userinfo/query/fragment, and
//     must resolve only to public IP addresses at dial time (DNS rebinding
//     safe), with redirects refused and proxy env vars ignored.
//   - Local OpenAI-compatible endpoints must be loopback (127.0.0.0/8, ::1 or
//     literal localhost) and dial-time filtering also enforces loopback only.
package ssrf

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"
)

var (
	// ErrInvalidURL marks an unacceptable outbound endpoint.
	ErrInvalidURL = errors.New("invalid outbound url")
	// ErrBlockedDestination marks a private or loopback destination blocked at dial time.
	ErrBlockedDestination = errors.New("blocked outbound destination")
)

// Policy controls dial-time destination filtering.
type Policy struct {
	// AllowLoopback permits loopback destinations (tests only for online backends).
	AllowLoopback bool
	// LoopbackOnly permits only loopback destinations (local services).
	LoopbackOnly bool
}

// ValidateOnlineURL validates a remote (online) base URL. When allowLoopback
// is false only https + public destinations are accepted; allowLoopback exists
// for tests and never used by production entrypoints.
func ValidateOnlineURL(raw string, allowLoopback bool) (*url.URL, error) {
	u, err := parseBaseURL(raw)
	if err != nil {
		return nil, err
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "https":
	case "http":
		if !allowLoopback || !isLoopbackHost(u.Hostname()) {
			return nil, fmt.Errorf("%w: 在线端点必须使用 https", ErrInvalidURL)
		}
	default:
		return nil, fmt.Errorf("%w: 仅支持 https", ErrInvalidURL)
	}
	host := u.Hostname()
	if ip, err := netip.ParseAddr(host); err == nil {
		if !isAllowedIP(ip, allowLoopback, false) {
			return nil, fmt.Errorf("%w: 禁止访问内网或回环地址", ErrInvalidURL)
		}
	} else if !allowLoopback && isLocalHostname(host) {
		return nil, fmt.Errorf("%w: 禁止访问本机或内网主机名", ErrInvalidURL)
	}
	u.Path = strings.TrimRight(u.Path, "/")
	return u, nil
}

// ValidateLocalURL validates a loopback-only OpenAI-compatible base URL.
func ValidateLocalURL(raw string) (*url.URL, error) {
	u, err := parseBaseURL(raw)
	if err != nil {
		return nil, err
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("%w: 仅支持 http/https", ErrInvalidURL)
	}
	host := u.Hostname()
	if !isLoopbackHost(host) {
		return nil, fmt.Errorf("%w: 本机服务地址必须为回环地址 (127.0.0.1 / ::1 / localhost)", ErrInvalidURL)
	}
	u.Path = strings.TrimRight(u.Path, "/")
	return u, nil
}

func parseBaseURL(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > 512 {
		return nil, fmt.Errorf("%w: 地址不能为空且不超过 512 字符", ErrInvalidURL)
	}
	for _, r := range raw {
		if r <= 0x20 || r == 0x7f {
			return nil, fmt.Errorf("%w: 地址不能包含空白或控制字符", ErrInvalidURL)
		}
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("%w: 无法解析地址", ErrInvalidURL)
	}
	if u.User != nil {
		return nil, fmt.Errorf("%w: 不允许包含用户名或密码", ErrInvalidURL)
	}
	if u.RawQuery != "" || u.ForceQuery || strings.Contains(raw, "?") {
		return nil, fmt.Errorf("%w: 不允许携带查询参数", ErrInvalidURL)
	}
	if u.Fragment != "" || strings.Contains(raw, "#") {
		return nil, fmt.Errorf("%w: 不允许携带片段", ErrInvalidURL)
	}
	if u.Host == "" || u.Hostname() == "" {
		return nil, fmt.Errorf("%w: 缺少主机名", ErrInvalidURL)
	}
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 {
			return nil, fmt.Errorf("%w: 端口无效", ErrInvalidURL)
		}
	}
	if strings.Contains(u.Path, "..") || strings.Contains(u.Path, "\\") {
		return nil, fmt.Errorf("%w: 路径非法", ErrInvalidURL)
	}
	if u.Path != "" && path.Clean(u.Path) != strings.TrimRight(u.Path, "/") && path.Clean(u.Path) != u.Path {
		return nil, fmt.Errorf("%w: 路径非法", ErrInvalidURL)
	}
	return u, nil
}

func isLoopbackHost(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if host == "localhost" {
		return true
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip.IsLoopback()
	}
	return false
}

func isLocalHostname(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if host == "localhost" || strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") ||
		host == "metadata.google.internal" {
		return true
	}
	return false
}

// IsPublicIP reports whether ip is a globally routable unicast address.
func IsPublicIP(ip netip.Addr) bool {
	if !ip.IsValid() {
		return false
	}
	ip = ip.Unmap()
	if ip.IsUnspecified() || ip.IsLoopback() || ip.IsPrivate() ||
		ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsMulticast() || ip.IsInterfaceLocalMulticast() {
		return false
	}
	// Carrier-grade NAT 100.64.0.0/10, benchmark, documentation and reserved ranges.
	for _, p := range blockedPrefixes {
		if p.Contains(ip) {
			return false
		}
	}
	return true
}

var blockedPrefixes = func() []netip.Prefix {
	cidrs := []string{
		"100.64.0.0/10",
		"192.0.0.0/24",
		"192.0.2.0/24",
		"198.18.0.0/15",
		"198.51.100.0/24",
		"203.0.113.0/24",
		"240.0.0.0/4",
		"64:ff9b::/96",
		"2001:db8::/32",
		"2001:10::/28",
		"fc00::/7",
		"fe80::/10",
	}
	out := make([]netip.Prefix, 0, len(cidrs))
	for _, c := range cidrs {
		if p, err := netip.ParsePrefix(c); err == nil {
			out = append(out, p)
		}
	}
	return out
}()

func isAllowedIP(ip netip.Addr, allowLoopback, loopbackOnly bool) bool {
	if !ip.IsValid() {
		return false
	}
	ip = ip.Unmap()
	if loopbackOnly {
		return ip.IsLoopback()
	}
	if allowLoopback && ip.IsLoopback() {
		return true
	}
	return IsPublicIP(ip)
}

// NewHTTPClient returns a hardened HTTP client: no proxy env vars, no
// redirects, dial-time IP filtering, and a bounded total timeout.
func NewHTTPClient(policy Policy, timeout time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := resolveAllowed(ctx, host, policy)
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
				lastErr = ErrBlockedDestination
			}
			return nil, lastErr
		},
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          8,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       30 * time.Second,
		TLSHandshakeTimeout:   8 * time.Second,
		ResponseHeaderTimeout: 20 * time.Second,
	}
	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return errors.New("redirects are not allowed")
		},
	}
}

// ValidateModelRedirect validates a single redirect hop for one of the
// built-in trusted model sources. Only strict HTTPS redirects to the official
// CDN paths of GitHub Releases (release-assets.githubusercontent.com) and
// Hugging Face (huggingface.co resolve-cache / HF CDN hosts) are accepted.
// Every other outbound redirect stays refused.
func ValidateModelRedirect(sourceRaw string, target *url.URL) error {
	if target == nil {
		return fmt.Errorf("%w: 缺少跳转目标", ErrInvalidURL)
	}
	src, err := url.Parse(strings.TrimSpace(sourceRaw))
	if err != nil || src.Hostname() == "" {
		return fmt.Errorf("%w: 未知模型来源", ErrInvalidURL)
	}
	if strings.ToLower(target.Scheme) != "https" {
		return fmt.Errorf("%w: 模型下载跳转必须使用 https", ErrInvalidURL)
	}
	if target.User != nil || target.Fragment != "" || strings.Contains(target.RawQuery, "\n") {
		return fmt.Errorf("%w: 模型下载跳转地址非法", ErrInvalidURL)
	}
	host := strings.ToLower(target.Hostname())
	p := target.Path
	switch strings.ToLower(src.Hostname()) {
	case "github.com":
		if host != "release-assets.githubusercontent.com" ||
			!strings.HasPrefix(p, "/github-production-release-asset/") {
			return fmt.Errorf("%w: 仅允许 GitHub Release 官方 CDN 跳转", ErrInvalidURL)
		}
	case "huggingface.co":
		switch host {
		case "huggingface.co":
			if !strings.HasPrefix(p, "/api/resolve-cache/models/rhasspy/piper-voices/") {
				return fmt.Errorf("%w: 仅允许 Hugging Face 官方 resolve-cache 跳转", ErrInvalidURL)
			}
		case "us.aws.cdn.hf.co":
			if !strings.HasPrefix(p, "/xet-bridge-us/") {
				return fmt.Errorf("%w: 仅允许 Hugging Face 官方 CDN 路径", ErrInvalidURL)
			}
		case "cdn-lfs.hf.co", "cdn-lfs-us-1.hf.co":
			if !strings.HasPrefix(p, "/rhasspy/piper-voices/") {
				return fmt.Errorf("%w: 仅允许 Hugging Face 官方 CDN 路径", ErrInvalidURL)
			}
		case "cas-bridge.xethub.hf.co":
			// Hugging Face Xet CAS bridge serves blobs by content hash.
		default:
			return fmt.Errorf("%w: 仅允许 Hugging Face 官方 CDN 跳转", ErrInvalidURL)
		}
	default:
		return fmt.Errorf("%w: 该模型来源不允许跳转", ErrInvalidURL)
	}
	return nil
}

// NewHTTPClientForModelDownload returns the hardened HTTP client used for
// trusted-catalog model downloads. When sourceRaw is an official built-in
// source (GitHub Release / Hugging Face) and allowRedirects is true, only the
// strict CDN redirects validated by ValidateModelRedirect are followed (max 3
// hops); every hop still goes through the same dial-time SSRF IP filtering.
// All other sources keep redirects refused.
func NewHTTPClientForModelDownload(policy Policy, timeout time.Duration, sourceRaw string, allowRedirects bool) *http.Client {
	client := NewHTTPClient(policy, timeout)
	if !allowRedirects {
		return client
	}
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) > 3 {
			return errors.New("too many redirects")
		}
		if req.Method != http.MethodGet && req.Method != http.MethodHead {
			return errors.New("redirect method not allowed")
		}
		return ValidateModelRedirect(sourceRaw, req.URL)
	}
	return client
}

func resolveAllowed(ctx context.Context, host string, policy Policy) ([]netip.Addr, error) {
	if ip, err := netip.ParseAddr(strings.Trim(host, "[]")); err == nil {
		if !isAllowedIP(ip, policy.AllowLoopback, policy.LoopbackOnly) {
			return nil, ErrBlockedDestination
		}
		return []netip.Addr{ip.Unmap()}, nil
	}
	lookupCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupIPAddr(lookupCtx, host)
	if err != nil {
		return nil, err
	}
	out := make([]netip.Addr, 0, len(addrs))
	for _, a := range addrs {
		ip, ok := netip.AddrFromSlice(a.IP)
		if !ok {
			continue
		}
		ip = ip.Unmap()
		if isAllowedIP(ip, policy.AllowLoopback, policy.LoopbackOnly) {
			out = append(out, ip)
		}
	}
	if len(out) == 0 {
		return nil, ErrBlockedDestination
	}
	return out, nil
}
