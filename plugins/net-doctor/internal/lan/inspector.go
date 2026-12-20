package lan

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

var (
	nmapHostRe = regexp.MustCompile(`Nmap scan report for (?:.+ \()?([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)\)?`)
	nmapMacRe  = regexp.MustCompile(`MAC Address:\s*([0-9A-Fa-f:]{17})\s*(?:\(([^)]*)\))?`)
)

// Inspect gathers local interfaces, routes, ARP neighbors, and optional host-ns / nmap checks.
func Inspect(ctx context.Context, caps model.CapabilityReport, useHostNS, runNmap bool, knownGateways map[string]string) model.LanReport {
	scope := "container"
	if !caps.IsContainer || (useHostNS && caps.CanAccessHostNet) {
		scope = "host"
	}

	report := model.LanReport{
		Scope:             scope,
		IsBridgeOnly:      caps.IsBridgeOnly && scope == "container",
		BridgeNetworkHint: caps.BridgeNetworkHint,
		CollectedAt:       time.Now(),
	}

	if scope == "host" && caps.IsContainer && caps.HasNsenter {
		report.Routes = readHostRoutes(ctx)
		report.Neighbors = readHostARP(ctx)
		report.Interfaces = listLocalInterfaces() // safe fallback
	} else {
		report.Interfaces = listLocalInterfaces()
		if runtime.GOOS == "linux" {
			if data, err := os.ReadFile("/proc/net/route"); err == nil {
				report.Routes = ParseProcNetRoute(string(data))
			}
			if data, err := os.ReadFile("/proc/net/arp"); err == nil {
				report.Neighbors = ParseProcNetARP(string(data))
			}
		}
	}

	// Mark default gateway & gateway MAC.
	for _, r := range report.Routes {
		if r.IsDefault && r.Gateway != "" && r.Gateway != "0.0.0.0" {
			report.DefaultGateway = r.Gateway
			break
		}
	}
	for i := range report.Neighbors {
		if report.DefaultGateway != "" && report.Neighbors[i].IP == report.DefaultGateway {
			report.Neighbors[i].IsGateway = true
			report.GatewayMAC = report.Neighbors[i].MAC
		}
	}

	// Evaluate findings.
	if report.IsBridgeOnly {
		report.Findings = append(report.Findings, model.LanFinding{
			Severity: "info",
			Code:     "docker_bridge_scope",
			Title:    "处于 Docker 桥接视角",
			Detail:   caps.BridgeNetworkHint,
		})
	}
	report.Findings = append(report.Findings, AnalyzeNeighbors(report.Neighbors, report.DefaultGateway, knownGateways)...)
	for _, iface := range report.Interfaces {
		if !iface.IsLoopback && iface.MTU > 0 && iface.MTU < 1400 {
			report.Findings = append(report.Findings, model.LanFinding{
				Severity: "info",
				Code:     "low_mtu",
				Title:    fmt.Sprintf("接口 %s MTU 偏低 (%d)", iface.Name, iface.MTU),
				Detail:   "隧道/VPN 接口常用较低 MTU；若与上游不一致可能触发分片或 TLS 握手超时。",
			})
		}
	}

	if runNmap && caps.Tools["nmap"] {
		targetCIDR := pickScanCIDR(report.Interfaces)
		if targetCIDR != "" {
			report.NmapHosts = runNmapPingScan(ctx, targetCIDR, scope == "host" && caps.IsContainer && caps.HasNsenter)
		}
	}

	return report
}

// IsLocallyAdministeredMAC checks IEEE 802 U/L bit (bit 1 of first octet).
func IsLocallyAdministeredMAC(mac string) bool {
	hw, err := net.ParseMAC(strings.TrimSpace(mac))
	if err != nil || len(hw) < 1 {
		return false
	}
	return (hw[0] & 0x02) != 0
}

// AnalyzeNeighbors detects duplicate MAC addresses (ARP spoofing indicator) and gateway MAC drift.
func AnalyzeNeighbors(neighbors []model.ArpEntry, defaultGW string, knownGateways map[string]string) []model.LanFinding {
	var findings []model.LanFinding
	macToIPs := make(map[string][]string)
	for _, n := range neighbors {
		if n.MAC == "" || n.MAC == "00:00:00:00:00:00" {
			continue
		}
		mac := strings.ToLower(n.MAC)
		macToIPs[mac] = append(macToIPs[mac], n.IP)
		if defaultGW != "" && n.IP == defaultGW && knownGateways != nil {
			if prev, ok := knownGateways[defaultGW]; ok && prev != "" && !strings.EqualFold(prev, mac) {
				findings = append(findings, model.LanFinding{
					Severity: "critical",
					Code:     "gateway_mac_changed",
					Title:    fmt.Sprintf("网关 %s MAC 地址发生变化（疑似 ARP 欺骗）", defaultGW),
					Detail:   fmt.Sprintf("基线 MAC: %s，当前 MAC: %s", prev, mac),
				})
			}
		}
	}
	for mac, ips := range macToIPs {
		if len(ips) >= 2 {
			hint := "可能是代理 ARP/虚拟网卡，也可能是 ARP 欺骗中间人。"
			if IsLocallyAdministeredMAC(mac) {
				hint = "该地址为本地管理 MAC（常见于无线中继/Mesh 桥接、ARPNAT 或 macvlan），建议确认所属中继设备。"
			}
			findings = append(findings, model.LanFinding{
				Severity: "warn",
				Code:     "duplicate_mac",
				Title:    fmt.Sprintf("多个 IP 映射到同一 MAC (%s)", mac),
				Detail:   fmt.Sprintf("涉及 IP: %s。%s", strings.Join(ips, ", "), hint),
			})
		}
	}
	return findings
}

func listLocalInterfaces() []model.InterfaceInfo {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var out []model.InterfaceInfo
	for _, iface := range ifaces {
		info := model.InterfaceInfo{
			Name:       iface.Name,
			MTU:        iface.MTU,
			MAC:        iface.HardwareAddr.String(),
			Flags:      iface.Flags.String(),
			IsLoopback: iface.Flags&net.FlagLoopback != 0,
			IsDocker:   strings.HasPrefix(iface.Name, "docker") || strings.HasPrefix(iface.Name, "veth") || strings.HasPrefix(iface.Name, "br-"),
		}
		addrs, err := iface.Addrs()
		if err == nil {
			for _, a := range addrs {
				info.Addrs = append(info.Addrs, a.String())
			}
		}
		out = append(out, info)
	}
	return out
}

// ParseProcNetRoute parses Linux /proc/net/route text into RouteInfo entries.
func ParseProcNetRoute(content string) []model.RouteInfo {
	var out []model.RouteInfo
	sc := bufio.NewScanner(strings.NewReader(content))
	first := true
	for sc.Scan() {
		if first {
			first = false
			continue
		}
		fields := strings.Fields(sc.Text())
		if len(fields) < 8 {
			continue
		}
		dest := hexLittleEndianIP(fields[1])
		gw := hexLittleEndianIP(fields[2])
		mask := hexLittleEndianIP(fields[7])
		metric, _ := strconv.Atoi(fields[6])
		out = append(out, model.RouteInfo{
			Interface:   fields[0],
			Destination: dest,
			Gateway:     gw,
			Mask:        mask,
			Flags:       fields[3],
			Metric:      metric,
			IsDefault:   dest == "0.0.0.0" && mask == "0.0.0.0",
		})
	}
	return out
}

// ParseProcNetARP parses Linux /proc/net/arp text into ArpEntry entries.
func ParseProcNetARP(content string) []model.ArpEntry {
	var out []model.ArpEntry
	sc := bufio.NewScanner(strings.NewReader(content))
	first := true
	for sc.Scan() {
		if first {
			first = false
			continue
		}
		fields := strings.Fields(sc.Text())
		if len(fields) < 6 {
			continue
		}
		if fields[2] == "0x0" {
			continue
		}
		out = append(out, model.ArpEntry{
			IP:        fields[0],
			Flags:     fields[2],
			MAC:       strings.ToLower(fields[3]),
			Interface: fields[5],
		})
	}
	return out
}

func hexLittleEndianIP(hexStr string) string {
	v, err := strconv.ParseUint(hexStr, 16, 32)
	if err != nil {
		return ""
	}
	var b [4]byte
	binary.LittleEndian.PutUint32(b[:], uint32(v))
	return net.IPv4(b[0], b[1], b[2], b[3]).String()
}

func readHostRoutes(ctx context.Context) []model.RouteInfo {
	tctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(tctx, "nsenter", "-t", "1", "-n", "cat", "/proc/net/route").Output()
	if err != nil {
		return nil
	}
	return ParseProcNetRoute(string(out))
}

func readHostARP(ctx context.Context) []model.ArpEntry {
	tctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(tctx, "nsenter", "-t", "1", "-n", "cat", "/proc/net/arp").Output()
	if err != nil {
		return nil
	}
	return ParseProcNetARP(string(out))
}

func pickScanCIDR(ifaces []model.InterfaceInfo) string {
	for _, iface := range ifaces {
		if iface.IsLoopback || iface.IsDocker {
			continue
		}
		for _, a := range iface.Addrs {
			ip, ipNet, err := net.ParseCIDR(a)
			if err != nil || ip.To4() == nil {
				continue
			}
			ones, _ := ipNet.Mask.Size()
			// Cap to /22 to avoid scanning huge networks.
			if ones < 22 {
				return fmt.Sprintf("%s/24", ip.Mask(net.CIDRMask(24, 32)).String())
			}
			return ipNet.String()
		}
	}
	return ""
}

func runNmapPingScan(ctx context.Context, cidr string, useHostNS bool) []model.NmapHost {
	tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	var cmd *exec.Cmd
	if useHostNS {
		cmd = exec.CommandContext(tctx, "nsenter", "-t", "1", "-n", "nmap", "-sn", "-n", cidr)
	} else {
		cmd = exec.CommandContext(tctx, "nmap", "-sn", "-n", cidr)
	}
	raw, err := cmd.Output()
	if err != nil && len(raw) == 0 {
		return nil
	}
	var hosts []model.NmapHost
	var cur *model.NmapHost
	sc := bufio.NewScanner(bytes.NewReader(raw))
	for sc.Scan() {
		line := sc.Text()
		if m := nmapHostRe.FindStringSubmatch(line); m != nil {
			if cur != nil {
				hosts = append(hosts, *cur)
			}
			cur = &model.NmapHost{IP: m[1], Status: "up"}
		} else if cur != nil {
			if m := nmapMacRe.FindStringSubmatch(line); m != nil {
				cur.MAC = strings.ToLower(m[1])
				cur.Vendor = strings.TrimSpace(m[2])
			}
		}
	}
	if cur != nil {
		hosts = append(hosts, *cur)
	}
	return hosts
}
