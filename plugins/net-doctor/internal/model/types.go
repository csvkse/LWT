package model

import "time"

// CapabilityReport describes runtime privileges, namespace visibility, and helper tools.
type CapabilityReport struct {
	OS                string          `json:"os"`
	Arch              string          `json:"arch"`
	GoVersion         string          `json:"goVersion"`
	IsContainer       bool            `json:"isContainer"`
	IsBridgeOnly      bool            `json:"isBridgeOnly"`
	BridgeNetworkHint string          `json:"bridgeNetworkHint,omitempty"`
	CapNetRaw         bool            `json:"capNetRaw"`
	CapNetAdmin       bool            `json:"capNetAdmin"`
	CanAccessHostNet  bool            `json:"canAccessHostNet"`
	HasNsenter        bool            `json:"hasNsenter"`
	EnvProxies        EnvProxyInfo    `json:"envProxies"`
	SystemResolvers   []string        `json:"systemResolvers"`
	CustomCAFiles     []string        `json:"customCAFiles"`
	CustomCAEnv       map[string]string `json:"customCAEnv,omitempty"`
	Tools             map[string]bool `json:"tools"`
	DetectedAt        time.Time       `json:"detectedAt"`
}

// EnvProxyInfo records proxy-related environment variables (credentials redacted).
type EnvProxyInfo struct {
	HTTPProxy  string `json:"httpProxy,omitempty"`
	HTTPSProxy string `json:"httpsProxy,omitempty"`
	AllProxy   string `json:"allProxy,omitempty"`
	NoProxy    string `json:"noProxy,omitempty"`
	Lowercase  bool   `json:"lowercaseSet"`
}

// InterfaceInfo describes a local network interface and its IPv4/IPv6 addresses.
type InterfaceInfo struct {
	Name       string   `json:"name"`
	MTU        int      `json:"mtu"`
	MAC        string   `json:"mac,omitempty"`
	Flags      string   `json:"flags"`
	Addrs      []string `json:"addrs"`
	IsLoopback bool     `json:"isLoopback"`
	IsDocker   bool     `json:"isDocker"`
}

// RouteInfo represents a kernel IPv4 routing entry.
type RouteInfo struct {
	Interface   string `json:"interface"`
	Destination string `json:"destination"`
	Gateway     string `json:"gateway"`
	Mask        string `json:"mask"`
	Flags       string `json:"flags"`
	Metric      int    `json:"metric"`
	IsDefault   bool   `json:"isDefault"`
}

// ArpEntry represents a neighbor cache entry.
type ArpEntry struct {
	IP        string `json:"ip"`
	MAC       string `json:"mac"`
	Interface string `json:"interface"`
	Flags     string `json:"flags"`
	IsGateway bool   `json:"isGateway"`
}

// LanFinding highlights anomalies such as duplicate MACs, gateway MAC drift, or low MTU.
type LanFinding struct {
	Severity string `json:"severity"` // info, warn, critical
	Code     string `json:"code"`
	Title    string `json:"title"`
	Detail   string `json:"detail"`
}

// LanReport is the result of inspecting L1/L2 local network state.
type LanReport struct {
	Scope             string          `json:"scope"` // container or host
	IsBridgeOnly      bool            `json:"isBridgeOnly"`
	BridgeNetworkHint string          `json:"bridgeNetworkHint,omitempty"`
	DefaultGateway    string          `json:"defaultGateway,omitempty"`
	GatewayMAC        string          `json:"gatewayMac,omitempty"`
	Interfaces        []InterfaceInfo `json:"interfaces"`
	Routes            []RouteInfo     `json:"routes"`
	Neighbors         []ArpEntry      `json:"neighbors"`
	NmapHosts         []NmapHost      `json:"nmapHosts,omitempty"`
	Findings          []LanFinding    `json:"findings"`
	CollectedAt       time.Time       `json:"collectedAt"`
}

// NmapHost describes a host discovered via optional nmap -sn scan.
type NmapHost struct {
	IP     string `json:"ip"`
	MAC    string `json:"mac,omitempty"`
	Vendor string `json:"vendor,omitempty"`
	Status string `json:"status"`
}

// RouteSpec defines one outbound line to probe (direct, http proxy, or socks5 proxy).
type RouteSpec struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Type     string `json:"type"` // direct, http, socks5
	ProxyURL string `json:"proxyUrl,omitempty"`
	Source   string `json:"source,omitempty"` // env, manual, forwarder
}

// TargetSpec defines an HTTP/HTTPS endpoint to test over each route.
type TargetSpec struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	URL      string `json:"url"`
	Method   string `json:"method,omitempty"`
	Category string `json:"category,omitempty"` // google, openai, github, custom
}

// DiagnoseRequest configures a full diagnostic run.
type DiagnoseRequest struct {
	Routes        []RouteSpec  `json:"routes,omitempty"`
	Targets       []TargetSpec `json:"targets,omitempty"`
	Samples       int          `json:"samples,omitempty"`
	TimeoutSec    int          `json:"timeoutSec,omitempty"`
	IncludeLAN    bool         `json:"includeLan"`
	IncludeDNS    bool         `json:"includeDns"`
	IncludeMLKEM  bool         `json:"includeMlkem"`
	IncludeNmap   bool         `json:"includeNmap"`
	UseHostNetNS  bool         `json:"useHostNetNs"`
	DNSServers    []string     `json:"dnsServers,omitempty"`
	DNSDomains    []string     `json:"dnsDomains,omitempty"`
	NotifyOnIssue bool         `json:"notifyOnIssue"`
}

// EgressTrace captures Cloudflare cdn-cgi/trace metadata for a route.
type EgressTrace struct {
	IP        string `json:"ip,omitempty"`
	IPVersion string `json:"ipVersion,omitempty"` // ipv4, ipv6
	Colo      string `json:"colo,omitempty"`
	Loc       string `json:"loc,omitempty"`
	TLS       string `json:"tls,omitempty"`
	Kex       string `json:"kex,omitempty"`
	LatencyMs int64  `json:"latencyMs"`
	Error     string `json:"error,omitempty"`
}

// CertInfo describes the peer TLS leaf and issuer chain.
type CertInfo struct {
	Subject           string   `json:"subject"`
	Issuer            string   `json:"issuer"`
	DNSNames          []string `json:"dnsNames,omitempty"`
	NotBefore         string   `json:"notBefore"`
	NotAfter          string   `json:"notAfter"`
	SHA256Fingerprint string   `json:"sha256Fingerprint"`
	ChainIssuers      []string `json:"chainIssuers,omitempty"`
	Verified          bool     `json:"verified"`
	VerifyError       string   `json:"verifyError,omitempty"`
	BaselineMatched   *bool    `json:"baselineMatched,omitempty"`
	BaselinePrevFP    string   `json:"baselinePrevFingerprint,omitempty"`
}

// MLKEMCheck compares Go TLS handshakes with X25519MLKEM768 vs classic X25519.
type MLKEMCheck struct {
	Host             string `json:"host"`
	PQOK             bool   `json:"pqOk"`
	PQLatencyMs      int64  `json:"pqLatencyMs"`
	PQError          string `json:"pqError,omitempty"`
	ClassicOK        bool   `json:"classicOk"`
	ClassicLatencyMs int64  `json:"classicLatencyMs"`
	ClassicError     string `json:"classicError,omitempty"`
	BlackholeSuspect bool   `json:"blackholeSuspect"`
}

// TargetProbeResult captures segmented timings, HTTP status, TLS cert, and classification.
type TargetProbeResult struct {
	TargetID      string    `json:"targetId"`
	TargetName    string    `json:"targetName"`
	URL           string    `json:"url"`
	Category      string    `json:"category,omitempty"`
	OK            bool      `json:"ok"`
	StatusCode    int       `json:"statusCode,omitempty"`
	Proto         string    `json:"proto,omitempty"`
	DNSMs         int64     `json:"dnsMs"`
	TCPMs         int64     `json:"tcpMs"`
	TLSMs         int64     `json:"tlsMs"`
	TTFBMs        int64     `json:"ttfbMs"`
	TotalMs       int64     `json:"totalMs"`
	MinMs         int64     `json:"minMs"`
	AvgMs         int64     `json:"avgMs"`
	P95Ms         int64     `json:"p95Ms"`
	JitterMs      int64     `json:"jitterMs"`
	LossPercent   float64   `json:"lossPercent"`
	Samples       int       `json:"samples"`
	SuccessCount  int       `json:"successCount"`
	CFRay         string    `json:"cfRay,omitempty"`
	Cert          *CertInfo `json:"cert,omitempty"`
	Verdict       string    `json:"verdict"` // ok, region_blocked_403, tls_handshake_timeout, tls_mitm_suspect, proxy_unreachable, connect_timeout, dns_error, http_error, unknown_error
	VerdictReason string    `json:"verdictReason,omitempty"`
	Error         string    `json:"error,omitempty"`
}

// RouteReport aggregates probe results for a single route.
type RouteReport struct {
	Route       RouteSpec           `json:"route"`
	ProxyTCPMs  int64               `json:"proxyTcpMs,omitempty"`
	ProxyReach  bool                `json:"proxyReachable"`
	Egress      *EgressTrace        `json:"egress,omitempty"`
	MLKEM       *MLKEMCheck         `json:"mlkem,omitempty"`
	Targets     []TargetProbeResult `json:"targets"`
	Findings    []LanFinding        `json:"findings,omitempty"`
	HealthScore int                 `json:"healthScore"` // 0-100
}

// DNSQueryResult records one resolver's response.
type DNSQueryResult struct {
	Resolver  string   `json:"resolver"`
	Protocol  string   `json:"protocol"` // udp, doh
	Domain    string   `json:"domain"`
	RCode     int      `json:"rcode"`
	RCodeText string   `json:"rcodeText"`
	IPs       []string `json:"ips"`
	TTL       uint32   `json:"ttl,omitempty"`
	LatencyMs int64    `json:"latencyMs"`
	Error     string   `json:"error,omitempty"`
}

// DNSDomainAudit compares plaintext resolver(s) against DoH for one domain.
type DNSDomainAudit struct {
	Domain   string           `json:"domain"`
	Plain    []DNSQueryResult `json:"plain"`
	DoH      []DNSQueryResult `json:"doh"`
	Status   string           `json:"status"` // consistent, polluted_suspect, nxdomain_hijacked, error, divergent_cdn
	Summary  string           `json:"summary"`
}

// DNSReport summarizes DNS pollution and NXDOMAIN hijacking checks.
type DNSReport struct {
	DoHRouteID       string           `json:"dohRouteId"`
	NXDOMAINHijacked bool             `json:"nxdomainHijacked"`
	Audits           []DNSDomainAudit `json:"audits"`
	Findings         []LanFinding     `json:"findings"`
}

// DiagnoseReport is the full output of a diagnostic run.
type DiagnoseReport struct {
	ID           string           `json:"id"`
	StartedAt    time.Time        `json:"startedAt"`
	CompletedAt  time.Time        `json:"completedAt"`
	DurationMs   int64            `json:"durationMs"`
	OverallLevel string           `json:"overallLevel"` // ok, warn, critical
	Summary      string           `json:"summary"`
	Capabilities CapabilityReport `json:"capabilities"`
	LAN          *LanReport       `json:"lan,omitempty"`
	DNS          *DNSReport       `json:"dns,omitempty"`
	Routes       []RouteReport    `json:"routes"`
	Findings     []LanFinding     `json:"findings"`
	AlertSent    bool             `json:"alertSent"`
	AlertError   string           `json:"alertError,omitempty"`
}

// BaselineState stores known-good TLS fingerprints and LAN gateway MACs.
type BaselineState struct {
	UpdatedAt     time.Time            `json:"updatedAt"`
	GatewayMACs   map[string]string    `json:"gatewayMacs"`   // gatewayIP -> MAC
	CertFingerprints map[string]CertBaseline `json:"certFingerprints"` // host -> baseline
}

// CertBaseline stores expected issuer/fingerprint info for a host.
type CertBaseline struct {
	Host              string    `json:"host"`
	Issuer            string    `json:"issuer"`
	SHA256Fingerprint string    `json:"sha256Fingerprint"`
	FirstSeenAt       time.Time `json:"firstSeenAt"`
	LastSeenAt        time.Time `json:"lastSeenAt"`
}
