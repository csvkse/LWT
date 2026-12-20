package probe

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/net-doctor/internal/capabilities"
	"linuxwebtool.local/net-doctor/internal/dns"
	"linuxwebtool.local/net-doctor/internal/lan"
	"linuxwebtool.local/net-doctor/internal/model"
	"linuxwebtool.local/net-doctor/internal/notify"
	"linuxwebtool.local/net-doctor/internal/proxy"
	"linuxwebtool.local/net-doctor/internal/store"
	"linuxwebtool.local/net-doctor/internal/sysnet"
)

// DefaultTargets cover Google OAuth/API, OpenAI/ChatGPT, and GitHub for real-world reachability & hijack checks.
var DefaultTargets = []model.TargetSpec{
	{ID: "google-oauth", Name: "Google OAuth", URL: "https://oauth2.googleapis.com/token", Method: http.MethodPost, Category: "google"},
	{ID: "google-cloudcode", Name: "CloudCode API", URL: "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", Method: http.MethodPost, Category: "google"},
	{ID: "openai-api", Name: "OpenAI API", URL: "https://api.openai.com/v1/models", Method: http.MethodGet, Category: "openai"},
	{ID: "chatgpt", Name: "ChatGPT", URL: "https://chatgpt.com/", Method: http.MethodGet, Category: "openai"},
	{ID: "github", Name: "GitHub", URL: "https://github.com/", Method: http.MethodHead, Category: "github"},
}

// Engine executes multi-layer network diagnostics.
type Engine struct {
	detector *capabilities.Detector
	store    *store.Store
	notifier *notify.Client
}

// NewEngine builds a diagnostic engine.
func NewEngine(d *capabilities.Detector, s *store.Store, n *notify.Client) *Engine {
	return &Engine{detector: d, store: s, notifier: n}
}

// Run executes a full diagnostic pass according to req.
func (e *Engine) Run(ctx context.Context, req model.DiagnoseRequest) model.DiagnoseReport {
	started := time.Now()
	caps := e.detector.Detect(false)
	baseline := e.store.GetBaseline()

	routes := req.Routes
	if len(routes) == 0 {
		routes = proxy.DefaultRoutes()
	}
	targets := req.Targets
	if len(targets) == 0 {
		targets = append([]model.TargetSpec(nil), DefaultTargets...)
	}
	samples := req.Samples
	if samples <= 0 {
		samples = 2
	}
	if samples > 5 {
		samples = 5
	}
	timeoutSec := req.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 8
	}
	if timeoutSec > 20 {
		timeoutSec = 20
	}
	timeout := time.Duration(timeoutSec) * time.Second

	report := model.DiagnoseReport{
		ID:           newReportID(),
		StartedAt:    started,
		Capabilities: caps,
		Routes:       make([]model.RouteReport, len(routes)),
	}

	var wg sync.WaitGroup

	// LAN inspection
	if req.IncludeLAN {
		wg.Add(1)
		go func() {
			defer wg.Done()
			lanRep := lan.Inspect(ctx, caps, req.UseHostNetNS, req.IncludeNmap, baseline.GatewayMACs)
			applyTrustedSharedMACs(&lanRep.Findings, baseline.TrustedSharedMACs)
			report.LAN = &lanRep
			if lanRep.DefaultGateway != "" && lanRep.GatewayMAC != "" {
				if _, exists := baseline.GatewayMACs[lanRep.DefaultGateway]; !exists {
					_ = e.store.UpdateGatewayBaseline(lanRep.DefaultGateway, lanRep.GatewayMAC)
				}
			}
		}()
	}

	// Container/local kernel network pressure & error delta analysis (unprivileged /proc)
	if req.IncludeSysNet {
		wg.Add(1)
		go func() {
			defer wg.Done()
			scope := "container"
			if !caps.IsContainer {
				scope = "host"
			}
			sn := sysnet.Collect(ctx, scope, 1500*time.Millisecond)
			report.SysNet = &sn
		}()
	}

	// Route probes in parallel
	for i, r := range routes {
		wg.Add(1)
		go func(idx int, route model.RouteSpec) {
			defer wg.Done()
			report.Routes[idx] = e.probeRoute(ctx, route, targets, samples, timeout, req.IncludeMLKEM, baseline.CertFingerprints)
		}(i, r)
	}

	wg.Wait()

	// DNS audit: run DoH via the first reachable proxy route (falling back to direct).
	if req.IncludeDNS {
		dohRoute := routes[0]
		for _, rr := range report.Routes {
			if !strings.EqualFold(rr.Route.Type, "direct") && rr.ProxyReach {
				dohRoute = rr.Route
				break
			}
		}
		dohClient := newHTTPClient(dohRoute, timeout, nil)
		resolvers := req.DNSServers
		if len(resolvers) == 0 {
			resolvers = caps.SystemResolvers
		}
		dnsRep := dns.RunAudit(ctx, resolvers, req.DNSDomains, dohClient, dohRoute.ID, minDuration(timeout, 4*time.Second))
		report.DNS = &dnsRep
	}

	// Optional privileged-mode probes (Tier A/B/C) — strictly gated by capability checks.
	if req.PrivilegedMode && caps.PrivilegedAvailable {
		pOpts := req.PrivilegedOptions
		if !pOpts.IncludeICMP && !pOpts.IncludePMTU && !pOpts.IncludeTrace && !pOpts.IncludeARPSweep && !pOpts.IncludeDHCP && !pOpts.IncludeStorm && !pOpts.IncludeSysNet && !pOpts.IncludeDocker {
			pOpts.IncludeICMP = true
			pOpts.IncludePMTU = true
			pOpts.IncludeARPSweep = caps.HostNsReady || caps.DockerHostProbeReady
			pOpts.IncludeDHCP = caps.HostNsReady || caps.DockerHostProbeReady
			pOpts.IncludeStorm = caps.HostNsReady || caps.DockerHostProbeReady
			pOpts.IncludeSysNet = caps.HostNsReady || caps.DockerHostProbeReady
			pOpts.IncludeDocker = caps.DockerHostProbeReady
		}
		if prep, err := e.RunPrivileged(ctx, pOpts); err == nil {
			report.Privileged = &prep
			report.Findings = append(report.Findings, prep.Findings...)
		} else {
			report.Findings = append(report.Findings, model.LanFinding{
				Severity: "warn",
				Code:     "privileged_probe_failed",
				Title:    "特权模式探测执行失败",
				Detail:   err.Error(),
			})
		}
	}

	// Aggregate findings and overall health.
	if report.LAN != nil {
		report.Findings = append(report.Findings, report.LAN.Findings...)
	}
	if report.DNS != nil {
		report.Findings = append(report.Findings, report.DNS.Findings...)
	}
	if report.SysNet != nil {
		report.Findings = append(report.Findings, report.SysNet.Findings...)
	}
	for _, rr := range report.Routes {
		report.Findings = append(report.Findings, rr.Findings...)
	}

	report.OverallLevel = computeOverallLevel(report.Findings, report.Routes)
	report.Summary = buildSummary(report)
	report.CompletedAt = time.Now()
	report.DurationMs = time.Since(started).Milliseconds()

	if req.NotifyOnIssue && report.OverallLevel != "ok" && e.notifier != nil && e.notifier.Configured() {
		err := e.notifier.Send(
			ctx,
			fmt.Sprintf("[net-doctor] 网络异常告警 (%s)", report.OverallLevel),
			report.Summary,
			report.OverallLevel,
			"net-doctor-"+report.OverallLevel,
			[]string{"net-doctor", "network"},
		)
		if err != nil {
			report.AlertError = err.Error()
		} else {
			report.AlertSent = true
		}
	}

	_ = e.store.AppendReport(report)
	return report
}

func (e *Engine) probeRoute(
	ctx context.Context,
	route model.RouteSpec,
	targets []model.TargetSpec,
	samples int,
	timeout time.Duration,
	includeMLKEM bool,
	certBaselines map[string]model.CertBaseline,
) model.RouteReport {
	rr := model.RouteReport{
		Route:   route,
		Targets: make([]model.TargetProbeResult, len(targets)),
	}
	tcpMs, reach, err := proxy.ProbeProxyTCP(ctx, route, minDuration(timeout, 4*time.Second))
	rr.ProxyTCPMs = tcpMs
	rr.ProxyReach = reach
	if !reach {
		reason := fmt.Sprintf("代理 %s TCP 不可达: %v", route.ProxyURL, err)
		rr.Findings = append(rr.Findings, model.LanFinding{
			Severity: "critical",
			Code:     "proxy_unreachable",
			Title:    fmt.Sprintf("线路 [%s] 代理不可达", route.Name),
			Detail:   reason,
		})
		for i, t := range targets {
			rr.Targets[i] = model.TargetProbeResult{
				TargetID:      t.ID,
				TargetName:    t.Name,
				URL:           t.URL,
				Category:      t.Category,
				OK:            false,
				LossPercent:   100,
				Samples:       samples,
				Verdict:       "proxy_unreachable",
				VerdictReason: reason,
				Error:         err.Error(),
			}
		}
		rr.HealthScore = 0
		return rr
	}

	var wg sync.WaitGroup
	// Cloudflare egress trace
	wg.Add(1)
	go func() {
		defer wg.Done()
		eg := fetchCloudflareTrace(ctx, route, timeout)
		rr.Egress = &eg
	}()

	// Optional Go 1.24 PQ X25519MLKEM768 vs classic X25519 test
	if includeMLKEM {
		wg.Add(1)
		go func() {
			defer wg.Done()
			mc := probeMLKEM(ctx, route, "oauth2.googleapis.com:443", timeout)
			rr.MLKEM = &mc
			if mc.BlackholeSuspect {
				rr.Findings = append(rr.Findings, model.LanFinding{
					Severity: "critical",
					Code:     "tls_mlkem_blackhole",
					Title:    fmt.Sprintf("线路 [%s] 疑似大 ClientHello (X25519MLKEM768) 丢包", route.Name),
					Detail:   "经典 X25519 TLS 握手正常，但开启 X25519MLKEM768 后失败。可临时使用 GODEBUG=tlsmlkem=0 规避并排查上游 MTU。",
				})
			}
		}()
	}

	// Target matrix
	for i, t := range targets {
		wg.Add(1)
		go func(idx int, target model.TargetSpec) {
			defer wg.Done()
			res := e.probeTarget(ctx, route, target, samples, timeout, certBaselines)
			rr.Targets[idx] = res
		}(i, t)
	}

	wg.Wait()

	// Route-level findings and health score
	var okCount int
	for _, t := range rr.Targets {
		if t.OK {
			okCount++
		}
		if t.Verdict == "tls_mitm_suspect" {
			rr.Findings = append(rr.Findings, model.LanFinding{
				Severity: "critical",
				Code:     "tls_mitm_suspect",
				Title:    fmt.Sprintf("线路 [%s] 目标 %s 疑似 TLS 劫持/证书异常", route.Name, t.TargetName),
				Detail:   t.VerdictReason,
			})
		} else if t.Verdict == "region_blocked_403" {
			loc := ""
			if rr.Egress != nil && rr.Egress.Loc != "" {
				loc = fmt.Sprintf("（当前出口 %s / %s）", rr.Egress.Colo, rr.Egress.Loc)
			}
			rr.Findings = append(rr.Findings, model.LanFinding{
				Severity: "warn",
				Code:     "region_blocked_403",
				Title:    fmt.Sprintf("线路 [%s] 访问 %s 返回 403%s", route.Name, t.TargetName, loc),
				Detail:   t.VerdictReason,
			})
		} else if t.Verdict == "tls_handshake_timeout" {
			rr.Findings = append(rr.Findings, model.LanFinding{
				Severity: "warn",
				Code:     "tls_handshake_timeout",
				Title:    fmt.Sprintf("线路 [%s] 访问 %s TLS 握手超时", route.Name, t.TargetName),
				Detail:   t.VerdictReason,
			})
		}
	}
	if len(rr.Targets) > 0 {
		rr.HealthScore = int(math.Round(float64(okCount) / float64(len(rr.Targets)) * 100))
	}
	return rr
}

func (e *Engine) probeTarget(
	ctx context.Context,
	route model.RouteSpec,
	target model.TargetSpec,
	samples int,
	timeout time.Duration,
	certBaselines map[string]model.CertBaseline,
) model.TargetProbeResult {
	res := model.TargetProbeResult{
		TargetID:   target.ID,
		TargetName: target.Name,
		URL:        target.URL,
		Category:   target.Category,
		Samples:    samples,
	}
	method := strings.ToUpper(strings.TrimSpace(target.Method))
	if method == "" {
		method = http.MethodGet
	}
	parsedURL, err := url.Parse(target.URL)
	if err != nil {
		res.Verdict = "unknown_error"
		res.Error = err.Error()
		res.LossPercent = 100
		return res
	}
	host := parsedURL.Hostname()

	var totalDurations []int64
	var lastErr error
	var lastBodySnippet string
	var lastCert *model.CertInfo

	for i := 0; i < samples; i++ {
		sample, certInfo, bodySnippet, err := singleHTTPProbe(ctx, route, method, target.URL, timeout)
		if certInfo != nil && lastCert == nil {
			lastCert = certInfo
		}
		if err != nil {
			lastErr = err
			continue
		}
		res.SuccessCount++
		totalDurations = append(totalDurations, sample.totalMs)
		res.StatusCode = sample.statusCode
		res.Proto = sample.proto
		res.CFRay = sample.cfRay
		res.DNSMs = sample.dnsMs
		res.TCPMs = sample.tcpMs
		res.TLSMs = sample.tlsMs
		res.TTFBMs = sample.ttfbMs
		res.TotalMs = sample.totalMs
		lastBodySnippet = bodySnippet
	}

	if lastCert != nil {
		if prev, ok := certBaselines[host]; ok {
			matched := strings.EqualFold(prev.SHA256Fingerprint, lastCert.SHA256Fingerprint)
			lastCert.BaselineMatched = &matched
			lastCert.BaselinePrevFP = prev.SHA256Fingerprint
		} else if lastCert.Verified && lastCert.SHA256Fingerprint != "" {
			_ = e.store.UpdateCertBaseline(host, lastCert.Issuer, lastCert.SHA256Fingerprint)
		}
		res.Cert = lastCert
	}

	if len(totalDurations) > 0 {
		sort.Slice(totalDurations, func(i, j int) bool { return totalDurations[i] < totalDurations[j] })
		res.MinMs = totalDurations[0]
		var sum int64
		for _, v := range totalDurations {
			sum += v
		}
		res.AvgMs = sum / int64(len(totalDurations))
		p95Idx := int(math.Ceil(0.95*float64(len(totalDurations)))) - 1
		if p95Idx < 0 {
			p95Idx = 0
		}
		if p95Idx >= len(totalDurations) {
			p95Idx = len(totalDurations) - 1
		}
		res.P95Ms = totalDurations[p95Idx]
		if len(totalDurations) >= 2 {
			var diffSum float64
			for i := 1; i < len(totalDurations); i++ {
				diffSum += math.Abs(float64(totalDurations[i] - totalDurations[i-1]))
			}
			res.JitterMs = int64(math.Round(diffSum / float64(len(totalDurations)-1)))
		}
	}
	res.LossPercent = float64(samples-res.SuccessCount) / float64(samples) * 100
	if lastErr != nil && res.SuccessCount == 0 {
		res.Error = lastErr.Error()
	}

	var verdictErr error
	if res.SuccessCount == 0 {
		verdictErr = lastErr
	}
	res.Verdict, res.VerdictReason, res.OK = classifyTargetResult(target, res.StatusCode, res.Cert, verdictErr, lastBodySnippet, route)
	if res.SuccessCount > 0 && res.SuccessCount < samples && res.OK {
		res.VerdictReason = fmt.Sprintf("%s（存在抖动/丢包 %.0f%%）", res.VerdictReason, res.LossPercent)
	}
	return res
}

type sampleMetrics struct {
	statusCode int
	proto      string
	cfRay      string
	dnsMs      int64
	tcpMs      int64
	tlsMs      int64
	ttfbMs     int64
	totalMs    int64
}

func singleHTTPProbe(ctx context.Context, route model.RouteSpec, method, rawURL string, timeout time.Duration) (sampleMetrics, *model.CertInfo, string, error) {
	var m sampleMetrics
	var certMu sync.Mutex
	var capturedCert *model.CertInfo

	tlsCfg := &tls.Config{
		MinVersion: tls.VersionTLS12,
		// Capture peer cert details even on verification failure (without weakening trust decision).
		VerifyConnection: func(cs tls.ConnectionState) error {
			info := buildCertInfo(cs)
			certMu.Lock()
			capturedCert = info
			certMu.Unlock()
			return nil
		},
	}

	client := newHTTPClient(route, timeout, tlsCfg)
	tctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var dnsStart, connStart, tlsStart, reqStart time.Time
	trace := &httptrace.ClientTrace{
		DNSStart:             func(_ httptrace.DNSStartInfo) { dnsStart = time.Now() },
		DNSDone:              func(_ httptrace.DNSDoneInfo) { if !dnsStart.IsZero() { m.dnsMs = time.Since(dnsStart).Milliseconds() } },
		ConnectStart:         func(_, _ string) { connStart = time.Now() },
		ConnectDone:          func(_, _ string, _ error) { if !connStart.IsZero() { m.tcpMs = time.Since(connStart).Milliseconds() } },
		TLSHandshakeStart:    func() { tlsStart = time.Now() },
		TLSHandshakeDone:     func(_ tls.ConnectionState, _ error) { if !tlsStart.IsZero() { m.tlsMs = time.Since(tlsStart).Milliseconds() } },
		GotFirstResponseByte: func() { if !reqStart.IsZero() { m.ttfbMs = time.Since(reqStart).Milliseconds() } },
	}
	req, err := http.NewRequestWithContext(httptrace.WithClientTrace(tctx, trace), method, rawURL, nil)
	if err != nil {
		return m, nil, "", err
	}
	req.Header.Set("User-Agent", "lwt-net-doctor/1.0")

	reqStart = time.Now()
	resp, err := client.Do(req)
	m.totalMs = time.Since(reqStart).Milliseconds()

	certMu.Lock()
	ci := capturedCert
	certMu.Unlock()

	if err != nil {
		if ci == nil {
			var xErr x509.UnknownAuthorityError
			if errors.As(err, &xErr) {
				ci = &model.CertInfo{Verified: false, VerifyError: err.Error()}
			}
		} else {
			var ua x509.UnknownAuthorityError
			var hi x509.HostnameError
			var ce x509.CertificateInvalidError
			if errors.As(err, &ua) || errors.As(err, &hi) || errors.As(err, &ce) {
				ci.Verified = false
				ci.VerifyError = err.Error()
			}
		}
		return m, ci, "", err
	}
	defer resp.Body.Close()

	m.statusCode = resp.StatusCode
	m.proto = resp.Proto
	m.cfRay = resp.Header.Get("cf-ray")
	if ci != nil {
		ci.Verified = true
	}

	var snippet string
	if resp.StatusCode == http.StatusForbidden || resp.StatusCode >= 500 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		snippet = strings.ToLower(string(b))
	} else {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	}
	return m, ci, snippet, nil
}

func buildCertInfo(cs tls.ConnectionState) *model.CertInfo {
	if len(cs.PeerCertificates) == 0 {
		return nil
	}
	leaf := cs.PeerCertificates[0]
	sum := sha256.Sum256(leaf.Raw)
	var fpParts []string
	for _, b := range sum {
		fpParts = append(fpParts, strings.ToUpper(fmt.Sprintf("%02x", b)))
	}
	var issuers []string
	for i := 1; i < len(cs.PeerCertificates); i++ {
		issuers = append(issuers, cs.PeerCertificates[i].Subject.String())
	}
	return &model.CertInfo{
		Subject:           leaf.Subject.String(),
		Issuer:            leaf.Issuer.String(),
		DNSNames:          leaf.DNSNames,
		NotBefore:         leaf.NotBefore.UTC().Format(time.RFC3339),
		NotAfter:          leaf.NotAfter.UTC().Format(time.RFC3339),
		SHA256Fingerprint: strings.Join(fpParts, ":"),
		ChainIssuers:      issuers,
		Verified:          true,
	}
}

func fetchCloudflareTrace(ctx context.Context, route model.RouteSpec, timeout time.Duration) model.EgressTrace {
	var trace model.EgressTrace
	client := newHTTPClient(route, minDuration(timeout, 6*time.Second), nil)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://www.cloudflare.com/cdn-cgi/trace", nil)
	if err != nil {
		trace.Error = err.Error()
		return trace
	}
	start := time.Now()
	resp, err := client.Do(req)
	trace.LatencyMs = time.Since(start).Milliseconds()
	if err != nil {
		trace.Error = err.Error()
		return trace
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8192))
	if err != nil {
		trace.Error = err.Error()
		return trace
	}
	for _, line := range strings.Split(string(body), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		switch k {
		case "ip":
			trace.IP = v
			if strings.Contains(v, ":") {
				trace.IPVersion = "ipv6"
			} else if net.ParseIP(v) != nil {
				trace.IPVersion = "ipv4"
			}
		case "colo":
			trace.Colo = v
		case "loc":
			trace.Loc = v
		case "tls":
			trace.TLS = v
		case "kex":
			trace.Kex = v
		}
	}
	return trace
}

// probeMLKEM tests whether Go 1.24's post-quantum X25519MLKEM768 ClientHello gets blackholed vs classic X25519.
func probeMLKEM(ctx context.Context, route model.RouteSpec, addr string, timeout time.Duration) model.MLKEMCheck {
	mc := model.MLKEMCheck{Host: addr}
	dialFn, err := proxy.BuildDialer(route, minDuration(timeout, 5*time.Second))
	if err != nil {
		mc.PQError = err.Error()
		mc.ClassicError = err.Error()
		return mc
	}
	host, _, _ := net.SplitHostPort(addr)
	testCurve := func(curves []tls.CurveID) (bool, int64, string) {
		tctx, cancel := context.WithTimeout(ctx, minDuration(timeout, 6*time.Second))
		defer cancel()
		start := time.Now()
		rawConn, err := dialFn(tctx, "tcp", addr)
		if err != nil {
			return false, time.Since(start).Milliseconds(), err.Error()
		}
		defer rawConn.Close()
		tlsConn := tls.Client(rawConn, &tls.Config{
			ServerName:       host,
			MinVersion:       tls.VersionTLS13,
			CurvePreferences: curves,
		})
		if dl, ok := tctx.Deadline(); ok {
			_ = tlsConn.SetDeadline(dl)
		}
		if err := tlsConn.Handshake(); err != nil {
			return false, time.Since(start).Milliseconds(), err.Error()
		}
		_ = tlsConn.Close()
		return true, time.Since(start).Milliseconds(), ""
	}
	mc.PQOK, mc.PQLatencyMs, mc.PQError = testCurve([]tls.CurveID{tls.X25519MLKEM768, tls.X25519})
	mc.ClassicOK, mc.ClassicLatencyMs, mc.ClassicError = testCurve([]tls.CurveID{tls.X25519})
	mc.BlackholeSuspect = !mc.PQOK && mc.ClassicOK
	return mc
}

func classifyTargetResult(target model.TargetSpec, status int, cert *model.CertInfo, err error, bodySnippet string, route model.RouteSpec) (verdict, reason string, ok bool) {
	if cert != nil && !cert.Verified {
		return "tls_mitm_suspect", "TLS 证书校验失败（疑似中间人劫持或自签代理证书）: " + cert.VerifyError, false
	}
	if err != nil {
		s := strings.ToLower(err.Error())
		switch {
		case strings.Contains(s, "tls handshake timeout"):
			return "tls_handshake_timeout", "代理/链路已建连，但 TLS 握手超时（排查上游节点丢包、MTU 黑洞或 PQ ClientHello）", false
		case strings.Contains(s, "proxyconnect") || strings.Contains(s, "socks5"):
			return "proxy_unreachable", fmt.Sprintf("代理 %s 建立隧道失败: %v", route.ProxyURL, err), false
		case strings.Contains(s, "no such host") || strings.Contains(s, "server misbehaving"):
			return "dns_error", "DNS 解析失败", false
		case strings.Contains(s, "timeout") || strings.Contains(s, "deadline exceeded"):
			return "connect_timeout", "连接超时（直连环境通常需走代理）", false
		default:
			return "unknown_error", err.Error(), false
		}
	}
	if status == http.StatusForbidden && (target.Category == "openai" || strings.Contains(bodySnippet, "cloudflare") || strings.Contains(bodySnippet, "unable to load site") || strings.Contains(bodySnippet, "vpn")) {
		return "region_blocked_403", "目标返回 HTTP 403（Cloudflare/地区或出口 IP 风控拦截，非 TLS 劫持）", false
	}
	// Google OAuth/CloudCode/OpenAI return 400/401/404/405 for unauthenticated probes — that confirms healthy reachability.
	if status > 0 && status < 500 && !(status == http.StatusForbidden && target.Category == "openai") {
		return "ok", fmt.Sprintf("连通正常 (HTTP %d)", status), true
	}
	return "http_error", fmt.Sprintf("远端返回 HTTP %d", status), false
}

func newHTTPClient(route model.RouteSpec, timeout time.Duration, tlsCfg *tls.Config) *http.Client {
	dialFn, err := proxy.BuildDialer(route, minDuration(timeout, 6*time.Second))
	if err != nil {
		dialFn = (&net.Dialer{Timeout: timeout}).DialContext
	}
	tr := &http.Transport{
		DialContext:           dialFn,
		TLSClientConfig:       tlsCfg,
		TLSHandshakeTimeout:   minDuration(timeout, 8*time.Second),
		DisableKeepAlives:     true, // Ensure fresh TLS handshake & accurate timings on each probe.
		ForceAttemptHTTP2:     true,
		ResponseHeaderTimeout: timeout,
	}
	return &http.Client{
		Transport: tr,
		Timeout:   timeout + 2*time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func computeOverallLevel(findings []model.LanFinding, routes []model.RouteReport) string {
	for _, f := range findings {
		if f.Severity == "critical" {
			return "critical"
		}
	}
	for _, f := range findings {
		if f.Severity == "warn" {
			return "warn"
		}
	}
	for _, r := range routes {
		if !strings.EqualFold(r.Route.Type, "direct") && r.HealthScore < 100 {
			return "warn"
		}
	}
	return "ok"
}

func buildSummary(rep model.DiagnoseReport) string {
	var parts []string
	for _, r := range rep.Routes {
		eg := ""
		if r.Egress != nil && r.Egress.Colo != "" {
			eg = fmt.Sprintf(" %s/%s", r.Egress.Colo, r.Egress.Loc)
		}
		parts = append(parts, fmt.Sprintf("%s: %d/100%s", r.Route.Name, r.HealthScore, eg))
	}
	if len(rep.Findings) > 0 {
		parts = append(parts, fmt.Sprintf("发现 %d 项告警/提示", len(rep.Findings)))
	}
	return strings.Join(parts, " | ")
}

func newReportID() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("nd-%d-%s", time.Now().Unix(), hex.EncodeToString(b[:]))
}

func minDuration(a, b time.Duration) time.Duration {
	if a <= 0 {
		return b
	}
	if a < b {
		return a
	}
	return b
}
