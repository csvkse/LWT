package dns

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

// DefaultAuditDomains covers common high-value endpoints and a random NXDOMAIN canary.
var DefaultAuditDomains = []string{
	"oauth2.googleapis.com",
	"api.openai.com",
	"chatgpt.com",
	"example.com",
}

// Known Meta/Facebook IPv4 prefixes commonly injected by upstream UDP/53 DNS poisoning for non-Meta domains.
var poisonMetaCIDRs = mustParseCIDRs([]string{
	"31.13.64.0/18",
	"31.13.24.0/21",
	"69.63.176.0/20",
	"157.240.0.0/16",
	"173.252.64.0/18",
	"179.60.192.0/22",
	"185.60.216.0/22",
	"199.201.64.0/22",
	"204.15.20.0/22",
})

// QueryUDP sends a minimal RFC 1035 DNS A query over UDP without external dependencies.
func QueryUDP(ctx context.Context, server, domain string, timeout time.Duration) model.DNSQueryResult {
	res := model.DNSQueryResult{
		Resolver: server,
		Protocol: "udp",
		Domain:   domain,
	}
	addr := server
	if _, _, err := net.SplitHostPort(server); err != nil {
		addr = net.JoinHostPort(server, "53")
	}

	txID, pkt, err := BuildQuery(domain, 1) // Type A
	if err != nil {
		res.Error = err.Error()
		return res
	}

	start := time.Now()
	d := net.Dialer{Timeout: timeout}
	conn, err := d.DialContext(ctx, "udp", addr)
	if err != nil {
		res.LatencyMs = time.Since(start).Milliseconds()
		res.Error = err.Error()
		return res
	}
	defer conn.Close()

	deadline := time.Now().Add(timeout)
	if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	_ = conn.SetDeadline(deadline)

	if _, err := conn.Write(pkt); err != nil {
		res.LatencyMs = time.Since(start).Milliseconds()
		res.Error = err.Error()
		return res
	}

	buf := make([]byte, 1500)
	n, err := conn.Read(buf)
	res.LatencyMs = time.Since(start).Milliseconds()
	if err != nil {
		res.Error = err.Error()
		return res
	}

	rcode, ips, ttl, err := ParseResponse(buf[:n], txID)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	res.RCode = rcode
	res.RCodeText = rcodeName(rcode)
	res.IPs = ips
	res.TTL = ttl
	return res
}

type dohJSONResponse struct {
	Status int `json:"Status"`
	Answer []struct {
		Type int    `json:"type"`
		TTL  uint32 `json:"TTL"`
		Data string `json:"data"`
	} `json:"Answer"`
}

// QueryDoH queries Cloudflare DoH JSON API using the provided HTTP client (so it can run over a proxy route).
func QueryDoH(ctx context.Context, client *http.Client, endpoint, domain string) model.DNSQueryResult {
	res := model.DNSQueryResult{
		Resolver: endpoint,
		Protocol: "doh",
		Domain:   domain,
	}
	if client == nil {
		client = &http.Client{Timeout: 6 * time.Second}
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	q := u.Query()
	q.Set("name", domain)
	q.Set("type", "A")
	u.RawQuery = q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	req.Header.Set("Accept", "application/dns-json")

	start := time.Now()
	resp, err := client.Do(req)
	res.LatencyMs = time.Since(start).Milliseconds()
	if err != nil {
		res.Error = err.Error()
		return res
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		res.Error = fmt.Sprintf("HTTP %d", resp.StatusCode)
		return res
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		res.Error = err.Error()
		return res
	}
	var parsed dohJSONResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		res.Error = err.Error()
		return res
	}
	res.RCode = parsed.Status
	res.RCodeText = rcodeName(parsed.Status)
	var ips []string
	var minTTL uint32
	for _, ans := range parsed.Answer {
		if ans.Type == 1 && net.ParseIP(ans.Data) != nil {
			ips = append(ips, ans.Data)
			if minTTL == 0 || (ans.TTL > 0 && ans.TTL < minTTL) {
				minTTL = ans.TTL
			}
		}
	}
	sort.Strings(ips)
	res.IPs = ips
	res.TTL = minTTL
	return res
}

// RunAudit compares plaintext UDP DNS against DoH across target domains plus a random NXDOMAIN canary.
func RunAudit(ctx context.Context, resolvers, domains []string, dohClient *http.Client, dohRouteID string, timeout time.Duration) model.DNSReport {
	if len(resolvers) == 0 {
		resolvers = []string{"8.8.8.8"}
	}
	if len(domains) == 0 {
		domains = append([]string(nil), DefaultAuditDomains...)
	}
	if timeout <= 0 {
		timeout = 3 * time.Second
	}

	report := model.DNSReport{
		DoHRouteID: dohRouteID,
	}

	// Pick up to 2 plaintext resolvers to keep probes fast.
	if len(resolvers) > 2 {
		resolvers = resolvers[:2]
	}

	canary := randomCanaryDomain()
	allDomains := append(append([]string(nil), domains...), canary)

	for _, domain := range allDomains {
		isCanary := domain == canary
		audit := model.DNSDomainAudit{Domain: domain}
		for _, r := range resolvers {
			audit.Plain = append(audit.Plain, QueryUDP(ctx, r, domain, timeout))
		}
		dohRes := QueryDoH(ctx, dohClient, "https://1.1.1.1/dns-query", domain)
		if dohRes.Error != "" {
			dohRes = QueryDoH(ctx, dohClient, "https://dns.google/resolve", domain)
		}
		audit.DoH = append(audit.DoH, dohRes)
		classifyAudit(&audit, isCanary)
		if audit.Status == "nxdomain_hijacked" {
			report.NXDOMAINHijacked = true
			report.Findings = append(report.Findings, model.LanFinding{
				Severity: "critical",
				Code:     "dns_nxdomain_hijack",
				Title:    "检测到 NXDOMAIN 域名劫持",
				Detail:   audit.Summary,
			})
		} else if audit.Status == "polluted_suspect" {
			report.Findings = append(report.Findings, model.LanFinding{
				Severity: "warn",
				Code:     "dns_pollution",
				Title:    fmt.Sprintf("明文 DNS 疑似污染：%s", domain),
				Detail:   audit.Summary,
			})
		}
		report.Audits = append(report.Audits, audit)
	}

	return report
}

func classifyAudit(audit *model.DNSDomainAudit, isCanary bool) {
	if isCanary {
		for _, p := range audit.Plain {
			if p.Error == "" && p.RCode == 0 && len(p.IPs) > 0 {
				audit.Status = "nxdomain_hijacked"
				audit.Summary = fmt.Sprintf("不存在的域名 %s 被 %s 解析为 %s", audit.Domain, p.Resolver, strings.Join(p.IPs, ", "))
				return
			}
		}
		audit.Status = "consistent"
		audit.Summary = "随机不存在域名正常返回 NXDOMAIN，未发现全域名劫持"
		return
	}

	var dohIPs []string
	for _, d := range audit.DoH {
		if d.Error == "" && d.RCode == 0 {
			dohIPs = append(dohIPs, d.IPs...)
		}
	}
	var plainIPs []string
	plainOK := false
	for _, p := range audit.Plain {
		if p.Error == "" && p.RCode == 0 {
			plainOK = true
			plainIPs = append(plainIPs, p.IPs...)
		}
	}
	if !plainOK || len(dohIPs) == 0 {
		audit.Status = "error"
		audit.Summary = "部分 DNS 查询失败，无法完成完整比对"
		return
	}

	if hasIntersection(plainIPs, dohIPs) {
		audit.Status = "consistent"
		audit.Summary = "明文 DNS 与 DoH 结果一致"
		return
	}
	if sharesSlash16(plainIPs, dohIPs) {
		audit.Status = "divergent_cdn"
		audit.Summary = fmt.Sprintf("IP 不完全相同但同网段（CDN 调度差异）：明文 %s vs DoH %s", strings.Join(unique(plainIPs), ","), strings.Join(unique(dohIPs), ","))
		return
	}
	if !isMetaDomain(audit.Domain) && anyInCIDRs(plainIPs, poisonMetaCIDRs) && !anyInCIDRs(dohIPs, poisonMetaCIDRs) {
		audit.Status = "polluted_suspect"
		audit.Summary = fmt.Sprintf("明文 DNS 返回典型污染网段（Meta IP %s），DoH 返回 %s", strings.Join(unique(plainIPs), ","), strings.Join(unique(dohIPs), ","))
		return
	}
	audit.Status = "divergent_cdn"
	audit.Summary = fmt.Sprintf("明文 DNS (%s) 与 DoH (%s) 无交集，可能为 CDN 就近调度或上游分流/污染", strings.Join(unique(plainIPs), ","), strings.Join(unique(dohIPs), ","))
}

// BuildQuery builds a minimal DNS query packet for the requested record type (1=A, 28=AAAA).
func BuildQuery(domain string, qtype uint16) (uint16, []byte, error) {
	domain = strings.TrimSuffix(strings.TrimSpace(domain), ".")
	if domain == "" {
		return 0, nil, errors.New("empty domain")
	}
	var idBuf [2]byte
	if _, err := rand.Read(idBuf[:]); err != nil {
		return 0, nil, err
	}
	txID := binary.BigEndian.Uint16(idBuf[:])

	pkt := make([]byte, 0, 12+len(domain)+6)
	header := make([]byte, 12)
	binary.BigEndian.PutUint16(header[0:2], txID)
	binary.BigEndian.PutUint16(header[2:4], 0x0100) // RD=1
	binary.BigEndian.PutUint16(header[4:6], 1)      // QDCOUNT=1
	pkt = append(pkt, header...)

	for _, label := range strings.Split(domain, ".") {
		if len(label) == 0 || len(label) > 63 {
			return 0, nil, fmt.Errorf("invalid DNS label in %q", domain)
		}
		pkt = append(pkt, byte(len(label)))
		pkt = append(pkt, label...)
	}
	pkt = append(pkt, 0) // root terminator
	tail := make([]byte, 4)
	binary.BigEndian.PutUint16(tail[0:2], qtype)
	binary.BigEndian.PutUint16(tail[2:4], 1) // IN
	pkt = append(pkt, tail...)
	return txID, pkt, nil
}

// ParseResponse parses an RFC 1035 DNS response and extracts RCODE, IPv4 A records, and minimum TTL.
func ParseResponse(msg []byte, expectedID uint16) (rcode int, ips []string, minTTL uint32, err error) {
	if len(msg) < 12 {
		return 0, nil, 0, errors.New("DNS response too short")
	}
	id := binary.BigEndian.Uint16(msg[0:2])
	if id != expectedID {
		return 0, nil, 0, fmt.Errorf("DNS transaction id mismatch: got %d want %d", id, expectedID)
	}
	flags := binary.BigEndian.Uint16(msg[2:4])
	rcode = int(flags & 0x000F)
	qdCount := int(binary.BigEndian.Uint16(msg[4:6]))
	anCount := int(binary.BigEndian.Uint16(msg[6:8]))

	offset := 12
	for i := 0; i < qdCount; i++ {
		next, err := skipDNSName(msg, offset)
		if err != nil {
			return rcode, nil, 0, err
		}
		offset = next + 4
		if offset > len(msg) {
			return rcode, nil, 0, errors.New("truncated DNS question")
		}
	}

	for i := 0; i < anCount; i++ {
		next, err := skipDNSName(msg, offset)
		if err != nil {
			return rcode, nil, 0, err
		}
		offset = next
		if offset+10 > len(msg) {
			return rcode, nil, 0, errors.New("truncated DNS answer header")
		}
		atype := binary.BigEndian.Uint16(msg[offset : offset+2])
		ttl := binary.BigEndian.Uint32(msg[offset+4 : offset+8])
		rdLen := int(binary.BigEndian.Uint16(msg[offset+8 : offset+10]))
		offset += 10
		if offset+rdLen > len(msg) {
			return rcode, nil, 0, errors.New("truncated DNS answer rdata")
		}
		if atype == 1 && rdLen == 4 {
			ip := net.IPv4(msg[offset], msg[offset+1], msg[offset+2], msg[offset+3]).String()
			ips = append(ips, ip)
			if minTTL == 0 || (ttl > 0 && ttl < minTTL) {
				minTTL = ttl
			}
		}
		offset += rdLen
	}
	sort.Strings(ips)
	return rcode, ips, minTTL, nil
}

func skipDNSName(msg []byte, offset int) (int, error) {
	for steps := 0; steps < 128; steps++ {
		if offset >= len(msg) {
			return 0, errors.New("DNS name out of bounds")
		}
		l := int(msg[offset])
		if l == 0 {
			return offset + 1, nil
		}
		if (l & 0xC0) == 0xC0 {
			if offset+2 > len(msg) {
				return 0, errors.New("truncated DNS pointer")
			}
			return offset + 2, nil
		}
		offset += 1 + l
	}
	return 0, errors.New("DNS name exceeded max depth")
}

func randomCanaryDomain() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return "lwt-netdoctor-" + hex.EncodeToString(b[:]) + ".invalid"
}

func rcodeName(code int) string {
	switch code {
	case 0:
		return "NOERROR"
	case 1:
		return "FORMERR"
	case 2:
		return "SERVFAIL"
	case 3:
		return "NXDOMAIN"
	case 5:
		return "REFUSED"
	default:
		return fmt.Sprintf("RCODE_%d", code)
	}
}

func mustParseCIDRs(raw []string) []*net.IPNet {
	var out []*net.IPNet
	for _, s := range raw {
		_, n, err := net.ParseCIDR(s)
		if err == nil {
			out = append(out, n)
		}
	}
	return out
}

func anyInCIDRs(ips []string, nets []*net.IPNet) bool {
	for _, s := range ips {
		ip := net.ParseIP(s)
		if ip == nil {
			continue
		}
		for _, n := range nets {
			if n.Contains(ip) {
				return true
			}
		}
	}
	return false
}

func isMetaDomain(domain string) bool {
	d := strings.ToLower(domain)
	return strings.Contains(d, "facebook.") || strings.Contains(d, "fbcdn.") || strings.Contains(d, "instagram.") || strings.Contains(d, "meta.")
}

func hasIntersection(a, b []string) bool {
	set := make(map[string]struct{}, len(a))
	for _, x := range a {
		set[x] = struct{}{}
	}
	for _, y := range b {
		if _, ok := set[y]; ok {
			return true
		}
	}
	return false
}

func sharesSlash16(a, b []string) bool {
	prefix := func(s string) string {
		ip := net.ParseIP(s).To4()
		if ip == nil {
			return ""
		}
		return fmt.Sprintf("%d.%d", ip[0], ip[1])
	}
	set := make(map[string]struct{}, len(a))
	for _, x := range a {
		if p := prefix(x); p != "" {
			set[p] = struct{}{}
		}
	}
	for _, y := range b {
		if p := prefix(y); p != "" {
			if _, ok := set[p]; ok {
				return true
			}
		}
	}
	return false
}

func unique(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	var out []string
	for _, s := range in {
		if _, ok := seen[s]; !ok {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	sort.Strings(out)
	return out
}
