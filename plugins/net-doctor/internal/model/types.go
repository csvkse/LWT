package model

import "time"

// CapabilityReport describes runtime privileges, namespace visibility, and helper tools.
type CapabilityReport struct {
	OS                   string            `json:"os"`
	Arch                 string            `json:"arch"`
	GoVersion            string            `json:"goVersion"`
	IsContainer          bool              `json:"isContainer"`
	IsBridgeOnly         bool              `json:"isBridgeOnly"`
	BridgeNetworkHint    string            `json:"bridgeNetworkHint,omitempty"`
	CapNetRaw            bool              `json:"capNetRaw"`
	CapNetAdmin          bool              `json:"capNetAdmin"`
	CapSysAdmin          bool              `json:"capSysAdmin"`
	CanAccessHostNet     bool              `json:"canAccessHostNet"`
	HasNsenter           bool              `json:"hasNsenter"`
	RawSocketReady       bool              `json:"rawSocketReady"`
	HostNsReady          bool              `json:"hostNsReady"`
	DockerHostProbeReady bool              `json:"dockerHostProbeReady"`
	DockerVersion        string            `json:"dockerVersion,omitempty"`
	DockerProbeImage     string            `json:"dockerProbeImage,omitempty"`
	PrivilegedAvailable  bool              `json:"privilegedAvailable"`
	PrivilegedModes      []string          `json:"privilegedModes,omitempty"`
	PrivilegedReason     string            `json:"privilegedReason,omitempty"`
	EnvProxies           EnvProxyInfo      `json:"envProxies"`
	SystemResolvers      []string          `json:"systemResolvers"`
	CustomCAFiles        []string          `json:"customCAFiles"`
	CustomCAEnv          map[string]string `json:"customCAEnv,omitempty"`
	Tools                map[string]bool   `json:"tools"`
	DetectedAt           time.Time         `json:"detectedAt"`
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

// PrivilegedOptions controls optional privileged-mode probes.
type PrivilegedOptions struct {
	IncludeICMP     bool   `json:"includeIcmp"`
	IncludePMTU     bool   `json:"includePmtu"`
	IncludeTrace    bool   `json:"includeTrace"`
	IncludeARPSweep bool   `json:"includeArpSweep"`
	IncludeDHCP     bool   `json:"includeDhcp"`
	IncludeStorm    bool   `json:"includeStorm"`
	IncludeSysNet   bool   `json:"includeSysNet"`
	IncludeDocker   bool   `json:"includeDocker"`
	PMTUTarget      string `json:"pmtuTarget,omitempty"`
	TraceTarget     string `json:"traceTarget,omitempty"`
	ScanCIDR        string `json:"scanCidr,omitempty"`
	Interface       string `json:"interface,omitempty"`
	TimeoutSec      int    `json:"timeoutSec,omitempty"`
}

// IfaceDelta captures per-interface packet/error/drop rates over a sampling window.
type IfaceDelta struct {
	Name        string  `json:"name"`
	RxBps       float64 `json:"rxBps"`
	TxBps       float64 `json:"txBps"`
	RxPPS       float64 `json:"rxPps"`
	TxPPS       float64 `json:"txPps"`
	RxErrors    uint64  `json:"rxErrors"`
	TxErrors    uint64  `json:"txErrors"`
	RxDropped   uint64  `json:"rxDropped"`
	TxDropped   uint64  `json:"txDropped"`
	Collisions   uint64  `json:"collisions"`
	Multicast    uint64  `json:"multicast"`
	MulticastPPS float64 `json:"multicastPps"`
}

// SocketStates summarizes TCP/UDP socket counts and state breakdown.
type SocketStates struct {
	SocketsUsed int            `json:"socketsUsed"`
	TCPInUse    int            `json:"tcpInUse"`
	TCPOrphan   int            `json:"tcpOrphan"`
	TCPTimeWait int            `json:"tcpTimeWait"`
	TCPAlloc    int            `json:"tcpAlloc"`
	UDPInUse    int            `json:"udpInUse"`
	States      map[string]int `json:"states,omitempty"`
}

// ResourceQuota reports saturation of a bounded kernel resource.
type ResourceQuota struct {
	Used    uint64  `json:"used"`
	Max     uint64  `json:"max"`
	Percent float64 `json:"percent"`
	Detail  string  `json:"detail,omitempty"`
}

// KernelDeltas reports error/retrans/overflow deltas during the sampling interval.
type KernelDeltas struct {
	TCPOutSegs         uint64  `json:"tcpOutSegs"`
	TCPRetransSegs     uint64  `json:"tcpRetransSegs"`
	TCPRetransPercent  float64 `json:"tcpRetransPercent"`
	TCPAttemptFails    uint64  `json:"tcpAttemptFails"`
	TCPEstabResets     uint64  `json:"tcpEstabResets"`
	ListenOverflows    uint64  `json:"listenOverflows"`
	ListenDrops        uint64  `json:"listenDrops"`
	TCPBacklogDrop     uint64  `json:"tcpBacklogDrop"`
	TCPAbortOnMemory   uint64  `json:"tcpAbortOnMemory"`
	TCPMemoryPressures uint64  `json:"tcpMemoryPressures"`
	TCPSynRetrans      uint64  `json:"tcpSynRetrans"`
	TCPTimeouts        uint64  `json:"tcpTimeouts"`
	TCPFastRetrans     uint64  `json:"tcpFastRetrans"`
	TCPLostRetransmit  uint64  `json:"tcpLostRetransmit"`
	TCPSackFailures    uint64  `json:"tcpSackFailures"`
	TCPInErrs          uint64  `json:"tcpInErrs"`
	TCPActiveOpens     uint64  `json:"tcpActiveOpens"`
	TCPPassiveOpens    uint64  `json:"tcpPassiveOpens"`
	UDPInErrors        uint64  `json:"udpInErrors"`
	UDPRcvbufErrors    uint64  `json:"udpRcvbufErrors"`
	SoftnetDropped     uint64  `json:"softnetDropped"`
	SoftnetTimeSqueeze uint64  `json:"softnetTimeSqueeze"`
}

// PeerRetransStat attributes TCP retransmissions and jitter to a specific socket peer and process.
type PeerRetransStat struct {
	Local             string  `json:"local"`
	Remote            string  `json:"remote"`
	RemoteIP          string  `json:"remoteIp"`
	RemotePort        int     `json:"remotePort"`
	Process           string  `json:"process,omitempty"`
	DeltaSegsOut      uint64  `json:"deltaSegsOut"`
	DeltaBytesSent    uint64  `json:"deltaBytesSent"`
	DeltaRetransBytes uint64  `json:"deltaRetransBytes"`
	DeltaRetransCount uint64  `json:"deltaRetransCount"`
	DeltaRetransPct   float64 `json:"deltaRetransPct"`
	CumBytesSent      uint64  `json:"cumBytesSent"`
	CumRetransBytes   uint64  `json:"cumRetransBytes"`
	CumRetransCount   uint64  `json:"cumRetransCount"`
	CumRetransPct     float64 `json:"cumRetransPct"`
	RTTMs             float64 `json:"rttMs"`
	RTTVarMs          float64 `json:"rttVarMs"`
	RcvOooPack        uint64  `json:"rcvOooPack,omitempty"`
	ReordSeen         uint64  `json:"reordSeen,omitempty"`
}

// PeerConnCount summarizes TCP connection states grouped by remote IP.
type PeerConnCount struct {
	IP          string `json:"ip"`
	Total       int    `json:"total"`
	Established int    `json:"established"`
	TimeWait    int    `json:"timeWait"`
	CloseWait   int    `json:"closeWait"`
	SynRecv     int    `json:"synRecv"`
	SynSent     int    `json:"synSent"`
	Other       int    `json:"other"`
}

// SysNetReport captures Linux kernel network pressure & error deltas (container or host view).
type SysNetReport struct {
	Scope             string            `json:"scope"` // container or host
	SampleWindowMs    int64             `json:"sampleWindowMs"`
	Sockets           SocketStates      `json:"sockets"`
	Conntrack         *ResourceQuota    `json:"conntrack,omitempty"`
	EphemeralPorts    *ResourceQuota    `json:"ephemeralPorts,omitempty"`
	FileNR            *ResourceQuota    `json:"fileNr,omitempty"`
	Deltas            KernelDeltas      `json:"deltas"`
	Interfaces        []IfaceDelta      `json:"interfaces,omitempty"`
	TopRetransPeers   []PeerRetransStat `json:"topRetransPeers,omitempty"`
	TopConnIPs        []PeerConnCount   `json:"topConnIps,omitempty"`
	TotalPeersTracked int               `json:"totalPeersTracked,omitempty"`
	PeerProbeSource   string            `json:"peerProbeSource,omitempty"`
	Findings          []LanFinding      `json:"findings,omitempty"`
	CollectedAt       time.Time         `json:"collectedAt"`
}

// StormReport captures passive L2 broadcast/multicast/ARP frame rates.
type StormReport struct {
	Interface       string       `json:"interface"`
	SampleMs        int64        `json:"sampleMs"`
	TotalFrames     uint64       `json:"totalFrames"`
	BroadcastFrames uint64       `json:"broadcastFrames"`
	MulticastFrames uint64       `json:"multicastFrames"`
	ARPFrames       uint64       `json:"arpFrames"`
	ARPReplyFrames  uint64       `json:"arpReplyFrames"`
	TotalPPS        float64      `json:"totalPps"`
	BroadcastPPS    float64      `json:"broadcastPps"`
	MulticastPPS    float64      `json:"multicastPps"`
	ARPPPS          float64      `json:"arpPps"`
	TopSrcMAC       string       `json:"topSrcMac,omitempty"`
	TopSrcCount     uint64       `json:"topSrcCount,omitempty"`
	TopBroadcastMAC string       `json:"topBroadcastMac,omitempty"`
	TopBcastCount   uint64       `json:"topBroadcastCount,omitempty"`
	Error           string       `json:"error,omitempty"`
	Findings        []LanFinding `json:"findings,omitempty"`
}

// MonitorConfig configures optional low-frequency background monitoring with alert cooldown.
type MonitorConfig struct {
	Enabled           bool `json:"enabled"`
	IntervalSec       int  `json:"intervalSec"`
	CooldownSec       int  `json:"cooldownSec"`
	IncludePrivileged bool `json:"includePrivileged"`
	NotifyOnIssue     bool `json:"notifyOnIssue"`
}

// MonitorStatus exposes runtime scheduler status and last run summary.
type MonitorStatus struct {
	Config       MonitorConfig `json:"config"`
	Running      bool          `json:"running"`
	LastRunAt    *time.Time    `json:"lastRunAt,omitempty"`
	LastLevel    string        `json:"lastLevel,omitempty"`
	LastSummary  string        `json:"lastSummary,omitempty"`
	LastAlertAt  *time.Time    `json:"lastAlertAt,omitempty"`
	Suppressed   int           `json:"suppressedCount"`
	TotalRuns    int           `json:"totalRuns"`
	LastError    string        `json:"lastError,omitempty"`
}

// ICMPResult captures raw ICMP Echo probe statistics.
type ICMPResult struct {
	Target      string  `json:"target"`
	Sent        int     `json:"sent"`
	Received    int     `json:"received"`
	LossPercent float64 `json:"lossPercent"`
	MinMs       float64 `json:"minMs"`
	AvgMs       float64 `json:"avgMs"`
	MaxMs       float64 `json:"maxMs"`
	Error       string  `json:"error,omitempty"`
}

// PMTUResult captures IPv4 Don't-Fragment Path MTU discovery results.
type PMTUResult struct {
	Target    string `json:"target"`
	PathMTU   int    `json:"pathMtu"`
	ProbedMax int    `json:"probedMax"`
	ProbedMin int    `json:"probedMin"`
	Steps     []int  `json:"steps,omitempty"`
	Error     string `json:"error,omitempty"`
}

// TraceHop records a single hop in an ICMP traceroute.
type TraceHop struct {
	TTL   int     `json:"ttl"`
	IP    string  `json:"ip"`
	RTTMs float64 `json:"rttMs,omitempty"`
	Lost  bool    `json:"lost"`
}

// TraceResult holds ICMP traceroute output.
type TraceResult struct {
	Target  string     `json:"target"`
	Reached bool       `json:"reached"`
	Hops    []TraceHop `json:"hops"`
	Error   string     `json:"error,omitempty"`
}

// ARPHost represents a live host responding to an L2 ARP sweep.
type ARPHost struct {
	IP        string `json:"ip"`
	MAC       string `json:"mac"`
	Interface string `json:"interface"`
	IsGateway bool   `json:"isGateway"`
	IsDocker  bool   `json:"isDocker,omitempty"`
}

// DHCPServerInfo describes a responding DHCPv4 server from a passive-only DISCOVER probe.
type DHCPServerInfo struct {
	ServerIP   string   `json:"serverIp"`
	SourceMAC  string   `json:"sourceMac,omitempty"`
	OfferedIP  string   `json:"offeredIp,omitempty"`
	SubnetMask string   `json:"subnetMask,omitempty"`
	Routers    []string `json:"routers,omitempty"`
	DNSServers []string `json:"dnsServers,omitempty"`
	LeaseSec   uint32   `json:"leaseSec,omitempty"`
	Interface  string   `json:"interface"`
}

// DockerNetSummary describes a Docker daemon network.
type DockerNetSummary struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Driver  string   `json:"driver"`
	Subnets []string `json:"subnets,omitempty"`
}

// DockerContainerNet describes a running container's network identity (non-sensitive).
type DockerContainerNet struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Image       string `json:"image"`
	NetworkMode string `json:"networkMode"`
	IP          string `json:"ip,omitempty"`
	MAC         string `json:"mac,omitempty"`
	Network     string `json:"network,omitempty"`
}

// DockerInventory summarizes read-only Docker network topology.
type DockerInventory struct {
	Version    string               `json:"version"`
	Networks   []DockerNetSummary   `json:"networks"`
	Containers []DockerContainerNet `json:"containers"`
	Collected  time.Time            `json:"collectedAt"`
	Error      string               `json:"error,omitempty"`
}

// PrivilegedReport aggregates A/B/C tier privileged diagnostic output.
type PrivilegedReport struct {
	Mode            string           `json:"mode"` // raw_socket, host_ns, docker_ephemeral
	ProbeImage      string           `json:"probeImage,omitempty"`
	RawSocket       *RawSocketReport `json:"rawSocket,omitempty"`
	HostLAN         *LanReport       `json:"hostLan,omitempty"`
	ActiveARPHosts  []ARPHost        `json:"activeArpHosts,omitempty"`
	ScanCIDR        string           `json:"scanCidr,omitempty"`
	ScanInterface   string           `json:"scanInterface,omitempty"`
	DHCPServers     []DHCPServerInfo `json:"dhcpServers,omitempty"`
	DHCPError       string           `json:"dhcpError,omitempty"`
	ARPSweepError   string           `json:"arpSweepError,omitempty"`
	Storm           *StormReport     `json:"storm,omitempty"`
	HostSysNet      *SysNetReport    `json:"hostSysNet,omitempty"`
	DockerInventory *DockerInventory `json:"dockerInventory,omitempty"`
	Findings        []LanFinding     `json:"findings,omitempty"`
	DurationMs      int64            `json:"durationMs"`
	CollectedAt     time.Time        `json:"collectedAt"`
}

// RawSocketReport contains Tier-A container raw-socket probes.
type RawSocketReport struct {
	ICMP  *ICMPResult  `json:"icmp,omitempty"`
	PMTU  *PMTUResult  `json:"pmtu,omitempty"`
	Trace *TraceResult `json:"trace,omitempty"`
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
	Routes            []RouteSpec       `json:"routes,omitempty"`
	Targets           []TargetSpec      `json:"targets,omitempty"`
	Samples           int               `json:"samples,omitempty"`
	TimeoutSec        int               `json:"timeoutSec,omitempty"`
	IncludeLAN        bool              `json:"includeLan"`
	IncludeDNS        bool              `json:"includeDns"`
	IncludeMLKEM      bool              `json:"includeMlkem"`
	IncludeSysNet     bool              `json:"includeSysNet"`
	IncludeNmap       bool              `json:"includeNmap"`
	UseHostNetNS      bool              `json:"useHostNetNs"`
	PrivilegedMode    bool              `json:"privilegedMode"`
	PrivilegedOptions PrivilegedOptions `json:"privilegedOptions,omitempty"`
	DNSServers        []string          `json:"dnsServers,omitempty"`
	DNSDomains        []string          `json:"dnsDomains,omitempty"`
	NotifyOnIssue     bool              `json:"notifyOnIssue"`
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
	Verdict       string    `json:"verdict"`
	VerdictReason string    `json:"verdictReason,omitempty"`
	Error         string    `json:"error,omitempty"`
}

// RouteReport aggregates probe results for a single route.
type RouteReport struct {
	Route       RouteSpec           `json:"route"`
	ProxyTCPMs  int64               `json:"proxyTcpMs"`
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
	Domain  string           `json:"domain"`
	Plain   []DNSQueryResult `json:"plain"`
	DoH     []DNSQueryResult `json:"doh"`
	Status  string           `json:"status"` // consistent, polluted_suspect, nxdomain_hijacked, error, divergent_cdn
	Summary string           `json:"summary"`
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
	ID           string            `json:"id"`
	StartedAt    time.Time         `json:"startedAt"`
	CompletedAt  time.Time         `json:"completedAt"`
	DurationMs   int64             `json:"durationMs"`
	OverallLevel string            `json:"overallLevel"` // ok, warn, critical
	Summary      string            `json:"summary"`
	Capabilities CapabilityReport  `json:"capabilities"`
	LAN          *LanReport        `json:"lan,omitempty"`
	DNS          *DNSReport        `json:"dns,omitempty"`
	SysNet       *SysNetReport     `json:"sysNet,omitempty"`
	Privileged   *PrivilegedReport `json:"privileged,omitempty"`
	Routes       []RouteReport     `json:"routes"`
	Findings     []LanFinding      `json:"findings"`
	AlertSent    bool              `json:"alertSent"`
	AlertError   string            `json:"alertError,omitempty"`
}

// BaselineState stores known-good TLS fingerprints, gateway MACs, and trusted shared bridge/repeater MACs.
type BaselineState struct {
	UpdatedAt         time.Time               `json:"updatedAt"`
	GatewayMACs       map[string]string       `json:"gatewayMacs"`
	TrustedSharedMACs map[string]string       `json:"trustedSharedMacs,omitempty"` // MAC -> user note (e.g. Wi-Fi repeater)
	CertFingerprints  map[string]CertBaseline `json:"certFingerprints"`
}

// CertBaseline stores expected issuer/fingerprint info for a host.
type CertBaseline struct {
	Host              string    `json:"host"`
	Issuer            string    `json:"issuer"`
	SHA256Fingerprint string    `json:"sha256Fingerprint"`
	FirstSeenAt       time.Time `json:"firstSeenAt"`
	LastSeenAt        time.Time `json:"lastSeenAt"`
}
