package proxy

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

// DialFunc matches http.Transport.DialContext signature.
type DialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

// BuildDialer returns a DialContext function for direct, http, or socks5 routes.
func BuildDialer(route model.RouteSpec, dialTimeout time.Duration) (DialFunc, error) {
	if dialTimeout <= 0 {
		dialTimeout = 5 * time.Second
	}
	base := &net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}
	t := strings.ToLower(strings.TrimSpace(route.Type))
	if t == "" || t == "direct" || strings.TrimSpace(route.ProxyURL) == "" {
		return base.DialContext, nil
	}
	u, err := url.Parse(strings.TrimSpace(route.ProxyURL))
	if err != nil {
		return nil, fmt.Errorf("invalid proxy URL %q: %w", route.ProxyURL, err)
	}
	if u.Host == "" {
		return nil, fmt.Errorf("proxy URL %q missing host", route.ProxyURL)
	}
	proxyAddr := u.Host
	if _, _, err := net.SplitHostPort(proxyAddr); err != nil {
		defaultPort := "8080"
		if strings.HasPrefix(u.Scheme, "socks") {
			defaultPort = "1080"
		}
		proxyAddr = net.JoinHostPort(proxyAddr, defaultPort)
	}
	var user, pass string
	if u.User != nil {
		user = u.User.Username()
		pass, _ = u.User.Password()
	}

	scheme := strings.ToLower(u.Scheme)
	switch {
	case scheme == "socks5" || scheme == "socks5h" || t == "socks5":
		return func(ctx context.Context, network, target string) (net.Conn, error) {
			return dialSOCKS5(ctx, base, proxyAddr, user, pass, target)
		}, nil
	case scheme == "http" || scheme == "https" || t == "http":
		return func(ctx context.Context, network, target string) (net.Conn, error) {
			return dialHTTPConnect(ctx, base, proxyAddr, user, pass, target)
		}, nil
	default:
		return nil, fmt.Errorf("unsupported proxy scheme %q (use http or socks5)", u.Scheme)
	}
}

// ProbeProxyTCP checks raw TCP reachability and RTT to a proxy endpoint.
func ProbeProxyTCP(ctx context.Context, route model.RouteSpec, timeout time.Duration) (int64, bool, error) {
	if strings.EqualFold(route.Type, "direct") || strings.TrimSpace(route.ProxyURL) == "" {
		return 0, true, nil
	}
	u, err := url.Parse(strings.TrimSpace(route.ProxyURL))
	if err != nil {
		return 0, false, err
	}
	addr := u.Host
	if _, _, err := net.SplitHostPort(addr); err != nil {
		port := "8080"
		if strings.HasPrefix(strings.ToLower(u.Scheme), "socks") {
			port = "1080"
		}
		addr = net.JoinHostPort(addr, port)
	}
	d := net.Dialer{Timeout: timeout}
	start := time.Now()
	c, err := d.DialContext(ctx, "tcp", addr)
	lat := time.Since(start).Milliseconds()
	if err != nil {
		return lat, false, err
	}
	_ = c.Close()
	return lat, true, nil
}

func dialHTTPConnect(ctx context.Context, base *net.Dialer, proxyAddr, user, pass, target string) (net.Conn, error) {
	conn, err := base.DialContext(ctx, "tcp", proxyAddr)
	if err != nil {
		return nil, fmt.Errorf("proxyconnect tcp: %w", err)
	}
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
		defer conn.SetDeadline(time.Time{})
	}
	var sb strings.Builder
	sb.WriteString("CONNECT ")
	sb.WriteString(target)
	sb.WriteString(" HTTP/1.1\r\nHost: ")
	sb.WriteString(target)
	sb.WriteString("\r\nUser-Agent: lwt-net-doctor/1.0\r\nProxy-Connection: Keep-Alive\r\n")
	if user != "" {
		cred := base64.StdEncoding.EncodeToString([]byte(user + ":" + pass))
		sb.WriteString("Proxy-Authorization: Basic ")
		sb.WriteString(cred)
		sb.WriteString("\r\n")
	}
	sb.WriteString("\r\n")
	if _, err := io.WriteString(conn, sb.String()); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("proxyconnect write: %w", err)
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("proxyconnect read: %w", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_ = conn.Close()
		return nil, fmt.Errorf("proxyconnect status: %s", resp.Status)
	}
	if br.Buffered() > 0 {
		return &bufferedConn{Conn: conn, r: br}, nil
	}
	return conn, nil
}

type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (b *bufferedConn) Read(p []byte) (int, error) { return b.r.Read(p) }

// dialSOCKS5 implements RFC 1928 / RFC 1929 SOCKS5 CONNECT with remote DNS resolution (ATYP=domain).
func dialSOCKS5(ctx context.Context, base *net.Dialer, proxyAddr, user, pass, target string) (net.Conn, error) {
	host, portStr, err := net.SplitHostPort(target)
	if err != nil {
		return nil, err
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return nil, fmt.Errorf("invalid target port %q", portStr)
	}

	conn, err := base.DialContext(ctx, "tcp", proxyAddr)
	if err != nil {
		return nil, fmt.Errorf("socks5 dial: %w", err)
	}
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
		defer conn.SetDeadline(time.Time{})
	}

	// 1. Greeting
	var greeting []byte
	if user != "" {
		greeting = []byte{0x05, 0x02, 0x00, 0x02}
	} else {
		greeting = []byte{0x05, 0x01, 0x00}
	}
	if _, err := conn.Write(greeting); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("socks5 greeting write: %w", err)
	}
	methodResp := make([]byte, 2)
	if _, err := io.ReadFull(conn, methodResp); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("socks5 greeting read: %w", err)
	}
	if methodResp[0] != 0x05 {
		_ = conn.Close()
		return nil, fmt.Errorf("socks5 invalid version: 0x%02x", methodResp[0])
	}
	switch methodResp[1] {
	case 0x00:
		// No auth required
	case 0x02:
		if len(user) > 255 || len(pass) > 255 {
			_ = conn.Close()
			return nil, errors.New("socks5 credentials too long")
		}
		auth := make([]byte, 0, 3+len(user)+len(pass))
		auth = append(auth, 0x01, byte(len(user)))
		auth = append(auth, user...)
		auth = append(auth, byte(len(pass)))
		auth = append(auth, pass...)
		if _, err := conn.Write(auth); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("socks5 auth write: %w", err)
		}
		authResp := make([]byte, 2)
		if _, err := io.ReadFull(conn, authResp); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("socks5 auth read: %w", err)
		}
		if authResp[1] != 0x00 {
			_ = conn.Close()
			return nil, errors.New("socks5 authentication failed")
		}
	default:
		_ = conn.Close()
		return nil, fmt.Errorf("socks5 unsupported auth method: 0x%02x", methodResp[1])
	}

	// 2. CONNECT request
	req := make([]byte, 0, 7+len(host))
	req = append(req, 0x05, 0x01, 0x00)
	if ip := net.ParseIP(host); ip != nil {
		if v4 := ip.To4(); v4 != nil {
			req = append(req, 0x01)
			req = append(req, v4...)
		} else {
			req = append(req, 0x04)
			req = append(req, ip.To16()...)
		}
	} else {
		if len(host) > 255 {
			_ = conn.Close()
			return nil, errors.New("socks5 domain too long")
		}
		req = append(req, 0x03, byte(len(host)))
		req = append(req, host...)
	}
	req = append(req, byte(port>>8), byte(port&0xFF))
	if _, err := conn.Write(req); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("socks5 connect write: %w", err)
	}

	// 3. Reply header
	hdr := make([]byte, 4)
	if _, err := io.ReadFull(conn, hdr); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("socks5 reply read: %w", err)
	}
	if hdr[0] != 0x05 || hdr[1] != 0x00 {
		_ = conn.Close()
		return nil, fmt.Errorf("socks5 connect rejected: code=0x%02x", hdr[1])
	}
	var skipLen int
	switch hdr[3] {
	case 0x01:
		skipLen = 4 + 2
	case 0x04:
		skipLen = 16 + 2
	case 0x03:
		lb := make([]byte, 1)
		if _, err := io.ReadFull(conn, lb); err != nil {
			_ = conn.Close()
			return nil, err
		}
		skipLen = int(lb[0]) + 2
	default:
		_ = conn.Close()
		return nil, fmt.Errorf("socks5 invalid atyp: 0x%02x", hdr[3])
	}
	if _, err := io.CopyN(io.Discard, conn, int64(skipLen)); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return conn, nil
}

// DefaultRoutes returns direct + any proxy configured via environment variables.
func DefaultRoutes() []model.RouteSpec {
	routes := []model.RouteSpec{
		{ID: "direct", Name: "直连 (Direct)", Type: "direct", Source: "builtin"},
	}
	seen := make(map[string]struct{})
	addEnv := func(envKey, defaultType, label string) {
		val := strings.TrimSpace(os.Getenv(envKey))
		if val == "" {
			return
		}
		if _, ok := seen[val]; ok {
			return
		}
		seen[val] = struct{}{}
		rtype := defaultType
		if strings.HasPrefix(strings.ToLower(val), "socks") {
			rtype = "socks5"
		}
		routes = append(routes, model.RouteSpec{
			ID:       "env-" + rtype,
			Name:     label,
			Type:     rtype,
			ProxyURL: val,
			Source:   "env",
		})
	}
	addEnv("HTTPS_PROXY", "http", "环境代理 (HTTPS_PROXY)")
	addEnv("https_proxy", "http", "环境代理 (https_proxy)")
	addEnv("ALL_PROXY", "socks5", "环境代理 (ALL_PROXY)")
	addEnv("all_proxy", "socks5", "环境代理 (all_proxy)")
	return routes
}

type forwarderProfilesResponse struct {
	Inbounds []struct {
		ID      string `json:"id"`
		Name    string `json:"name"`
		Type    string `json:"type"`
		Listen  string `json:"listen"`
		Enabled bool   `json:"enabled"`
	} `json:"inbounds"`
}

// DiscoverForwarderRoutes attempts to read local socks5-forwarder inbound listeners (read-only).
func DiscoverForwarderRoutes(ctx context.Context) ([]model.RouteSpec, error) {
	base := strings.TrimRight(os.Getenv("SOCKS5_FORWARDER_URL"), "/")
	if base == "" {
		base = "http://127.0.0.1:18090"
	}
	c := &http.Client{Timeout: 2 * time.Second}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/profiles", nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("socks5-forwarder /api/profiles returned HTTP %d", resp.StatusCode)
	}
	var payload forwarderProfilesResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&payload); err != nil {
		return nil, err
	}
	var out []model.RouteSpec
	for _, in := range payload.Inbounds {
		if !in.Enabled || strings.TrimSpace(in.Listen) == "" {
			continue
		}
		addr := strings.ReplaceAll(strings.TrimSpace(in.Listen), "0.0.0.0", "127.0.0.1")
		scheme := "socks5"
		if strings.EqualFold(in.Type, "http") {
			scheme = "http"
		}
		label := in.Name
		if label == "" {
			label = in.ID
		}
		out = append(out, model.RouteSpec{
			ID:       "fwd-" + in.ID,
			Name:     "Forwarder: " + label,
			Type:     scheme,
			ProxyURL: scheme + "://" + addr,
			Source:   "forwarder",
		})
	}
	return out, nil
}
