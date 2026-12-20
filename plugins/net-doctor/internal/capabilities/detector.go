package capabilities

import (
	"bufio"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

const (
	capNetAdminBit = 12
	capNetRawBit   = 13
)

// Detector inspects runtime environment, network privileges, CA store, and helper binaries.
type Detector struct {
	mu           sync.RWMutex
	cached       *model.CapabilityReport
	lastDetected time.Time
	ttl          time.Duration
}

// NewDetector returns a detector with a short cache TTL.
func NewDetector() *Detector {
	return &Detector{ttl: 10 * time.Second}
}

// Detect returns cached or freshly probed capabilities.
func (d *Detector) Detect(force bool) model.CapabilityReport {
	if !force {
		d.mu.RLock()
		if d.cached != nil && time.Since(d.lastDetected) < d.ttl {
			rep := *d.cached
			d.mu.RUnlock()
			return rep
		}
		d.mu.RUnlock()
	}

	d.mu.Lock()
	defer d.mu.Unlock()
	if !force && d.cached != nil && time.Since(d.lastDetected) < d.ttl {
		return *d.cached
	}
	rep := performDetection()
	d.cached = &rep
	d.lastDetected = time.Now()
	return rep
}

func performDetection() model.CapabilityReport {
	rep := model.CapabilityReport{
		OS:              runtime.GOOS,
		Arch:            runtime.GOARCH,
		GoVersion:       runtime.Version(),
		EnvProxies:      readEnvProxies(),
		SystemResolvers: ReadResolvConf("/etc/resolv.conf"),
		CustomCAFiles:   listCustomCAFiles(),
		CustomCAEnv:     readCustomCAEnv(),
		Tools:           probeTools([]string{"ip", "arp", "dig", "nslookup", "nmap", "tcpdump", "traceroute", "mtr", "ping", "nsenter", "curl", "openssl"}),
		DetectedAt:      time.Now(),
	}

	if runtime.GOOS == "linux" {
		rep.IsContainer = detectContainer()
		rep.HasNsenter = rep.Tools["nsenter"]
		rep.CapNetRaw, rep.CapNetAdmin = readLinuxCaps("/proc/self/status")

		if rep.IsContainer {
			if _, err := os.Stat("/proc/1/ns/net"); err == nil && rep.HasNsenter {
				rep.CanAccessHostNet = isDifferentNetNS() && (rep.CapNetAdmin || os.Geteuid() == 0)
			}
			rep.IsBridgeOnly = detectDockerBridgeOnly()
			if rep.IsBridgeOnly && !rep.CanAccessHostNet {
				rep.BridgeNetworkHint = "当前运行在 Docker 桥接网络中，二层广播（ARP 欺骗 / 流氓 DHCP / 局域网陌生设备）无法穿透网桥。请在宿主机或具备 host 网络/nsenter 权限的节点执行局域网二层排查。"
			}
		} else {
			rep.CanAccessHostNet = true
		}
	} else {
		rep.CanAccessHostNet = true
	}

	return rep
}

func readEnvProxies() model.EnvProxyInfo {
	httpU := firstNonEmpty(os.Getenv("HTTPS_PROXY"), os.Getenv("https_proxy"))
	httpP := firstNonEmpty(os.Getenv("HTTP_PROXY"), os.Getenv("http_proxy"))
	allP := firstNonEmpty(os.Getenv("ALL_PROXY"), os.Getenv("all_proxy"))
	noP := firstNonEmpty(os.Getenv("NO_PROXY"), os.Getenv("no_proxy"))
	lower := os.Getenv("http_proxy") != "" || os.Getenv("https_proxy") != "" || os.Getenv("all_proxy") != ""
	return model.EnvProxyInfo{
		HTTPProxy:  redactProxyURL(httpP),
		HTTPSProxy: redactProxyURL(httpU),
		AllProxy:   redactProxyURL(allP),
		NoProxy:    noP,
		Lowercase:  lower,
	}
}

func redactProxyURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	if u.User != nil {
		u.User = url.UserPassword("***", "***")
	}
	return u.String()
}

// ReadResolvConf extracts nameserver entries from resolv.conf.
func ReadResolvConf(path string) []string {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	var out []string
	seen := make(map[string]struct{})
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[0] == "nameserver" {
			ns := strings.TrimSpace(fields[1])
			if _, ok := seen[ns]; !ok {
				seen[ns] = struct{}{}
				out = append(out, ns)
			}
		}
	}
	return out
}

func listCustomCAFiles() []string {
	dirs := []string{
		"/usr/local/share/ca-certificates",
		"/etc/pki/ca-trust/source/anchors",
	}
	var files []string
	for _, dir := range dirs {
		_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return nil
			}
			ext := strings.ToLower(filepath.Ext(d.Name()))
			if ext == ".crt" || ext == ".pem" || ext == ".cer" {
				files = append(files, p)
			}
			return nil
		})
	}
	return files
}

func readCustomCAEnv() map[string]string {
	keys := []string{"SSL_CERT_FILE", "SSL_CERT_DIR", "CODEX_CA_CERTIFICATE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE"}
	out := make(map[string]string)
	for _, k := range keys {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			out[k] = v
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func probeTools(names []string) map[string]bool {
	out := make(map[string]bool, len(names))
	for _, name := range names {
		_, err := exec.LookPath(name)
		out[name] = err == nil
	}
	return out
}

func detectContainer() bool {
	if _, err := os.Stat("/.dockerenv"); err == nil {
		return true
	}
	data, err := os.ReadFile("/proc/1/cgroup")
	if err != nil {
		return false
	}
	s := string(data)
	return strings.Contains(s, "docker") || strings.Contains(s, "kubepods") || strings.Contains(s, "containerd") || strings.Contains(s, "lxc")
}

func isDifferentNetNS() bool {
	self, err1 := os.Readlink("/proc/self/ns/net")
	pid1, err2 := os.Readlink("/proc/1/ns/net")
	if err1 != nil || err2 != nil {
		return false
	}
	return self != pid1
}

func readLinuxCaps(statusPath string) (capNetRaw, capNetAdmin bool) {
	f, err := os.Open(statusPath)
	if err != nil {
		return false, false
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, "CapEff:") {
			continue
		}
		hexStr := strings.TrimSpace(strings.TrimPrefix(line, "CapEff:"))
		mask, err := strconv.ParseUint(hexStr, 16, 64)
		if err != nil {
			return false, false
		}
		capNetAdmin = (mask & (1 << capNetAdminBit)) != 0
		capNetRaw = (mask & (1 << capNetRawBit)) != 0
		return capNetRaw, capNetAdmin
	}
	return false, false
}

func detectDockerBridgeOnly() bool {
	ifaces, err := net.Interfaces()
	if err != nil {
		return false
	}
	hasNonLoopback := false
	allPrivateBridge := true
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 || iface.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok || ipNet.IP == nil {
				continue
			}
			v4 := ipNet.IP.To4()
			if v4 == nil {
				continue
			}
			hasNonLoopback = true
			// Docker default bridge is typically 172.17.0.0/16 - 172.31.0.0/16.
			if !(v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31) {
				allPrivateBridge = false
			}
		}
	}
	return hasNonLoopback && allPrivateBridge
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
