package capabilities

import (
	"bufio"
	"context"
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

	"linuxwebtool.local/net-doctor/internal/dockerprobe"
	"linuxwebtool.local/net-doctor/internal/model"
)

const (
	capNetAdminBit = 12
	capNetRawBit   = 13
	capSysAdminBit = 21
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
		rep.CapNetRaw, rep.CapNetAdmin, rep.CapSysAdmin = readLinuxCaps("/proc/self/status")

		// Tier A: container raw sockets (ICMP / PMTU DF / Traceroute)
		rep.RawSocketReady = rep.CapNetRaw && rep.CapNetAdmin

		// Tier B: direct host netns (bare metal or --pid=host + nsenter)
		if !rep.IsContainer {
			rep.HostNsReady = rep.CapNetRaw && rep.CapNetAdmin
			rep.CanAccessHostNet = true
		} else {
			if _, err := os.Stat("/proc/1/ns/net"); err == nil && rep.HasNsenter && isDifferentNetNS() && rep.CapSysAdmin {
				rep.HostNsReady = true
				rep.CanAccessHostNet = true
			}
			rep.IsBridgeOnly = detectDockerBridgeOnly()
		}

		// Tier C: docker.sock ephemeral host-network minimal-privilege probe container
		if _, err := os.Stat(dockerprobe.DefaultSocketPath); err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			ver, img, ok := dockerprobe.NewClient(dockerprobe.DefaultSocketPath).ProbeDaemon(ctx)
			cancel()
			if ok {
				rep.DockerHostProbeReady = true
				rep.DockerVersion = ver
				rep.DockerProbeImage = img
			}
		}

		var modes []string
		if rep.RawSocketReady {
			modes = append(modes, "raw_socket")
		}
		if rep.HostNsReady {
			modes = append(modes, "host_ns")
		}
		if rep.DockerHostProbeReady {
			modes = append(modes, "docker_ephemeral")
		}
		rep.PrivilegedModes = modes
		rep.PrivilegedAvailable = len(modes) > 0

		if rep.IsBridgeOnly && !rep.HostNsReady {
			if rep.DockerHostProbeReady {
				rep.BridgeNetworkHint = "当前容器运行在 Docker 桥接网络且未共享宿主 PID 命名空间，但检测到可用 /var/run/docker.sock：可按需启用下方「特权模式」拉起一次性 host 网络最小权限探针容器执行真实局域网二层检测。"
			} else {
				rep.BridgeNetworkHint = "当前运行在 Docker 桥接网络中，二层广播（ARP 欺骗 / 流氓 DHCP / 局域网陌生设备）无法穿透网桥。请在宿主机或具备 host 网络/docker.sock 特权的节点执行。"
			}
		}
		if !rep.PrivilegedAvailable {
			rep.PrivilegedReason = "当前环境未具备特权能力（缺少 CAP_NET_RAW/CAP_NET_ADMIN、宿主命名空间或 /var/run/docker.sock），特权模式已锁定禁用。"
		}
	} else {
		rep.PrivilegedReason = "当前操作系统非 Linux，不支持 Linux 特权模式探针。"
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

func readLinuxCaps(statusPath string) (capNetRaw, capNetAdmin, capSysAdmin bool) {
	f, err := os.Open(statusPath)
	if err != nil {
		return false, false, false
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
			return false, false, false
		}
		capNetAdmin = (mask & (1 << capNetAdminBit)) != 0
		capNetRaw = (mask & (1 << capNetRawBit)) != 0
		capSysAdmin = (mask & (1 << capSysAdminBit)) != 0
		return capNetRaw, capNetAdmin, capSysAdmin
	}
	return false, false, false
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
