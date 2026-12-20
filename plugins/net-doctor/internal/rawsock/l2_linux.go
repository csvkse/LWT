//go:build linux

package rawsock

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"os"
	"sort"
	"strings"
	"syscall"
	"time"

	"linuxwebtool.local/net-doctor/internal/lan"
	"linuxwebtool.local/net-doctor/internal/model"
	"linuxwebtool.local/net-doctor/internal/sysnet"
)

const (
	ethPArp    = 0x0806
	arpOpReq   = 1
	arpOpReply = 2
	dhcpMagic  = 0x63825363
)

// BuildARPRequest builds a 42-byte Ethernet + RFC 826 ARP Request frame.
func BuildARPRequest(srcMAC net.HardwareAddr, srcIP, dstIP net.IP) ([]byte, error) {
	s4, d4 := srcIP.To4(), dstIP.To4()
	if len(srcMAC) != 6 || s4 == nil || d4 == nil {
		return nil, errors.New("invalid ARP parameters")
	}
	frame := make([]byte, 42)
	// Ethernet header: broadcast dst, src MAC, EtherType ARP (0x0806)
	copy(frame[0:6], []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff})
	copy(frame[6:12], srcMAC)
	binary.BigEndian.PutUint16(frame[12:14], ethPArp)
	// ARP payload
	binary.BigEndian.PutUint16(frame[14:16], 1)      // HTYPE Ethernet
	binary.BigEndian.PutUint16(frame[16:18], 0x0800) // PTYPE IPv4
	frame[18] = 6                                    // HLEN
	frame[19] = 4                                    // PLEN
	binary.BigEndian.PutUint16(frame[20:22], arpOpReq)
	copy(frame[22:28], srcMAC)
	copy(frame[28:32], s4)
	// Target hardware address stays zeroed
	copy(frame[38:42], d4)
	return frame, nil
}

// ParseARPReply extracts sender IP and MAC from an Ethernet+ARP reply frame.
func ParseARPReply(frame []byte) (ip string, mac string, ok bool) {
	if len(frame) < 42 {
		return "", "", false
	}
	if binary.BigEndian.Uint16(frame[12:14]) != ethPArp {
		return "", "", false
	}
	if binary.BigEndian.Uint16(frame[20:22]) != arpOpReply {
		return "", "", false
	}
	hw := net.HardwareAddr(frame[22:28]).String()
	senderIP := net.IPv4(frame[28], frame[29], frame[30], frame[31]).String()
	return senderIP, strings.ToLower(hw), true
}

// ExpandPrivateCIDR validates private IPv4 and enforces prefix >= 22 (max 1024 addresses).
func ExpandPrivateCIDR(cidr string) ([]net.IP, error) {
	ip, ipNet, err := net.ParseCIDR(strings.TrimSpace(cidr))
	if err != nil {
		return nil, err
	}
	v4 := ip.To4()
	if v4 == nil {
		return nil, errors.New("only IPv4 CIDR supported")
	}
	if !isPrivateIPv4(v4) {
		return nil, fmt.Errorf("refusing to ARP-scan non-private CIDR: %s", cidr)
	}
	ones, bits := ipNet.Mask.Size()
	if bits != 32 || ones < maxSafeCIDRPrefix {
		return nil, fmt.Errorf("CIDR prefix /%d too broad (minimum /%d, max 1024 hosts)", ones, maxSafeCIDRPrefix)
	}
	start := binary.BigEndian.Uint32(v4.Mask(ipNet.Mask))
	count := uint32(1) << uint32(32-ones)
	out := make([]net.IP, 0, count)
	for i := uint32(1); i+1 < count; i++ {
		var b [4]byte
		binary.BigEndian.PutUint32(b[:], start+i)
		out = append(out, net.IPv4(b[0], b[1], b[2], b[3]))
	}
	return out, nil
}

// ARPSweep performs a pure-Go L2 ARP sweep on the specified interface.
func ARPSweep(ctx context.Context, ifaceName, cidr, gatewayIP string, timeout time.Duration) ([]model.ARPHost, error) {
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	iface, err := net.InterfaceByName(ifaceName)
	if err != nil {
		return nil, err
	}
	srcIP := firstIPv4OnInterface(iface)
	if srcIP == nil {
		return nil, fmt.Errorf("interface %s has no IPv4 address", ifaceName)
	}
	targets, err := ExpandPrivateCIDR(cidr)
	if err != nil {
		return nil, err
	}

	fd, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW, int(htons(ethPArp)))
	if err != nil {
		return nil, fmt.Errorf("AF_PACKET ARP socket failed: %w", err)
	}
	defer syscall.Close(fd)

	addr := &syscall.SockaddrLinklayer{
		Protocol: htons(ethPArp),
		Ifindex:  iface.Index,
	}
	if err := syscall.Bind(fd, addr); err != nil {
		return nil, fmt.Errorf("bind ARP socket to %s failed: %w", ifaceName, err)
	}

	// Send ARP requests spaced gently to avoid packet drops.
	for _, dst := range targets {
		if ctx.Err() != nil {
			break
		}
		if dst.Equal(srcIP) {
			continue
		}
		frame, err := BuildARPRequest(iface.HardwareAddr, srcIP, dst)
		if err != nil {
			continue
		}
		_ = syscall.Sendto(fd, frame, 0, addr)
		if len(targets) > 64 {
			time.Sleep(1500 * time.Microsecond)
		}
	}

	// Collect replies until timeout.
	seen := make(map[string]string)
	buf := make([]byte, 1500)
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) && ctx.Err() == nil {
		setRecvTimeout(fd, time.Until(deadline))
		n, _, err := syscall.Recvfrom(fd, buf, 0)
		if err != nil {
			break
		}
		ip, mac, ok := ParseARPReply(buf[:n])
		if ok && ip != "" && mac != "" {
			seen[ip] = mac
		}
	}

	hosts := make([]model.ARPHost, 0, len(seen)+1)
	seen[srcIP.String()] = strings.ToLower(iface.HardwareAddr.String())
	for ip, mac := range seen {
		hosts = append(hosts, model.ARPHost{
			IP:        ip,
			MAC:       mac,
			Interface: ifaceName,
			IsGateway: gatewayIP != "" && ip == gatewayIP,
		})
	}
	sort.Slice(hosts, func(i, j int) bool {
		a := net.ParseIP(hosts[i].IP).To4()
		b := net.ParseIP(hosts[j].IP).To4()
		return bytes.Compare(a, b) < 0
	})
	return hosts, nil
}

// BuildDHCPDiscover constructs a minimal RFC 2131 DHCPv4 DISCOVER payload.
func BuildDHCPDiscover(mac net.HardwareAddr, xid uint32) []byte {
	pkt := make([]byte, 0, 300)
	hdr := make([]byte, 236)
	hdr[0] = 1 // BOOTREQUEST
	hdr[1] = 1 // Ethernet
	hdr[2] = 6 // MAC length
	binary.BigEndian.PutUint32(hdr[4:8], xid)
	binary.BigEndian.PutUint16(hdr[10:12], 0x8000) // Broadcast flag so servers reply to 255.255.255.255
	copy(hdr[28:28+len(mac)], mac)
	pkt = append(pkt, hdr...)
	var cookie [4]byte
	binary.BigEndian.PutUint32(cookie[:], dhcpMagic)
	pkt = append(pkt, cookie[:]...)
	// Option 53: DHCPDISCOVER (1)
	pkt = append(pkt, 53, 1, 1)
	// Option 55: Parameter Request List (subnet, router, DNS, lease time)
	pkt = append(pkt, 55, 4, 1, 3, 6, 51)
	// End option
	pkt = append(pkt, 255)
	return pkt
}

// ParseDHCPOffer extracts server metadata from a DHCPv4 OFFER packet.
func ParseDHCPOffer(pkt []byte, expectedXID uint32) (model.DHCPServerInfo, bool) {
	var info model.DHCPServerInfo
	if len(pkt) < 240 {
		return info, false
	}
	if pkt[0] != 2 { // BOOTREPLY
		return info, false
	}
	if binary.BigEndian.Uint32(pkt[4:8]) != expectedXID {
		return info, false
	}
	if binary.BigEndian.Uint32(pkt[236:240]) != dhcpMagic {
		return info, false
	}
	info.OfferedIP = net.IPv4(pkt[16], pkt[17], pkt[18], pkt[19]).String()
	msgType := byte(0)
	i := 240
	for i < len(pkt) {
		opt := pkt[i]
		if opt == 255 {
			break
		}
		if opt == 0 {
			i++
			continue
		}
		if i+1 >= len(pkt) {
			break
		}
		l := int(pkt[i+1])
		if i+2+l > len(pkt) {
			break
		}
		val := pkt[i+2 : i+2+l]
		switch opt {
		case 53:
			if len(val) == 1 {
				msgType = val[0]
			}
		case 54: // Server Identifier
			if len(val) == 4 {
				info.ServerIP = net.IPv4(val[0], val[1], val[2], val[3]).String()
			}
		case 1: // Subnet mask
			if len(val) == 4 {
				info.SubnetMask = net.IPv4(val[0], val[1], val[2], val[3]).String()
			}
		case 3: // Routers
			for j := 0; j+4 <= len(val); j += 4 {
				info.Routers = append(info.Routers, net.IPv4(val[j], val[j+1], val[j+2], val[j+3]).String())
			}
		case 6: // DNS servers
			for j := 0; j+4 <= len(val); j += 4 {
				info.DNSServers = append(info.DNSServers, net.IPv4(val[j], val[j+1], val[j+2], val[j+3]).String())
			}
		case 51: // Lease time
			if len(val) == 4 {
				info.LeaseSec = binary.BigEndian.Uint32(val)
			}
		}
		i += 2 + l
	}
	if msgType != 2 { // DHCPOFFER
		return info, false
	}
	if info.ServerIP == "" && len(pkt) >= 24 {
		si := net.IPv4(pkt[20], pkt[21], pkt[22], pkt[23])
		if !si.Equal(net.IPv4zero) {
			info.ServerIP = si.String()
		}
	}
	return info, true
}

// DiscoverDHCP broadcasts a read-only DHCPDISCOVER (never sends DHCPREQUEST) to detect rogue DHCP servers.
func DiscoverDHCP(ctx context.Context, ifaceName string, timeout time.Duration) ([]model.DHCPServerInfo, error) {
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	iface, err := net.InterfaceByName(ifaceName)
	if err != nil {
		return nil, err
	}
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM, syscall.IPPROTO_UDP)
	if err != nil {
		return nil, err
	}
	defer syscall.Close(fd)

	_ = syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_REUSEADDR, 1)
	if err := syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_BROADCAST, 1); err != nil {
		return nil, err
	}
	if err := syscall.SetsockoptString(fd, syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, ifaceName); err != nil {
		return nil, fmt.Errorf("SO_BINDTODEVICE %s: %w", ifaceName, err)
	}
	if err := syscall.Bind(fd, &syscall.SockaddrInet4{Port: 68}); err != nil {
		return nil, fmt.Errorf("bind udp/68 failed (port in use by DHCP client?): %w", err)
	}

	var xb [4]byte
	_, _ = rand.Read(xb[:])
	xid := binary.BigEndian.Uint32(xb[:])
	pkt := BuildDHCPDiscover(iface.HardwareAddr, xid)

	dst := &syscall.SockaddrInet4{Port: 67, Addr: [4]byte{255, 255, 255, 255}}
	if err := syscall.Sendto(fd, pkt, 0, dst); err != nil {
		return nil, fmt.Errorf("send DHCPDISCOVER failed: %w", err)
	}

	seen := make(map[string]model.DHCPServerInfo)
	buf := make([]byte, 1500)
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) && ctx.Err() == nil {
		setRecvTimeout(fd, time.Until(deadline))
		n, from, err := syscall.Recvfrom(fd, buf, 0)
		if err != nil {
			break
		}
		info, ok := ParseDHCPOffer(buf[:n], xid)
		if !ok {
			continue
		}
		if info.ServerIP == "" {
			if sa, ok := from.(*syscall.SockaddrInet4); ok {
				info.ServerIP = net.IP(sa.Addr[:]).String()
			}
		}
		info.Interface = ifaceName
		seen[info.ServerIP] = info
	}

	out := make([]model.DHCPServerInfo, 0, len(seen))
	for _, s := range seen {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ServerIP < out[j].ServerIP })
	return out, nil
}

// CollectHostL2 executes privileged L2/raw probes in the current network namespace (used by B/C tiers).
func CollectHostL2(ctx context.Context, opts model.PrivilegedOptions, mode string) model.PrivilegedReport {
	start := time.Now()
	rep := model.PrivilegedReport{
		Mode:        mode,
		CollectedAt: start,
	}
	timeout := time.Duration(opts.TimeoutSec) * time.Second
	if timeout <= 0 {
		timeout = 3 * time.Second
	}

	// Host LAN snapshot (interfaces, routes, kernel ARP table)
	lanRep := lan.Inspect(ctx, model.CapabilityReport{IsContainer: false, CanAccessHostNet: true}, false, false, nil)
	rep.HostLAN = &lanRep
	rep.Findings = append(rep.Findings, lanRep.Findings...)

	// Pick default physical interface + CIDR if not explicitly supplied.
	ifaceName := strings.TrimSpace(opts.Interface)
	if ifaceName == "" {
		for _, r := range lanRep.Routes {
			if r.IsDefault && r.Interface != "" {
				ifaceName = r.Interface
				break
			}
		}
	}
	scanCIDR := strings.TrimSpace(opts.ScanCIDR)
	if scanCIDR == "" && ifaceName != "" {
		scanCIDR = cidrForInterface(lanRep.Interfaces, ifaceName)
	}
	rep.ScanInterface = ifaceName
	rep.ScanCIDR = scanCIDR

	if opts.IncludeARPSweep && ifaceName != "" && scanCIDR != "" {
		hosts, err := ARPSweep(ctx, ifaceName, scanCIDR, lanRep.DefaultGateway, timeout)
		if err != nil {
			rep.ARPSweepError = err.Error()
		} else {
			rep.ActiveARPHosts = hosts
			// Check duplicate MACs among active ARP responders.
			macIPs := make(map[string][]string)
			for _, h := range hosts {
				macIPs[h.MAC] = append(macIPs[h.MAC], h.IP)
			}
			for mac, ips := range macIPs {
				if len(ips) >= 2 {
					rep.Findings = append(rep.Findings, model.LanFinding{
						Severity: "warn",
						Code:     "arp_sweep_duplicate_mac",
						Title:    fmt.Sprintf("宿主机 ARP 扫描发现同 MAC 多 IP (%s)", mac),
						Detail:   fmt.Sprintf("涉及 IP: %s", strings.Join(ips, ", ")),
					})
				}
			}
		}
	}

	if opts.IncludeDHCP && ifaceName != "" {
		servers, err := DiscoverDHCP(ctx, ifaceName, timeout)
		if err != nil {
			rep.DHCPError = err.Error()
		} else {
			rep.DHCPServers = servers
			if len(servers) > 1 {
				var ids []string
				for _, s := range servers {
					ids = append(ids, s.ServerIP)
				}
				rep.Findings = append(rep.Findings, model.LanFinding{
					Severity: "critical",
					Code:     "rogue_dhcp_detected",
					Title:    fmt.Sprintf("检测到多个 DHCP 服务器 (%d 个)", len(servers)),
					Detail:   fmt.Sprintf("响应服务器: %s。请核对是否存在流氓 DHCP / 私接路由器。", strings.Join(ids, ", ")),
				})
			}
		}
	}

	if opts.IncludeStorm && ifaceName != "" {
		stormDur := 2500 * time.Millisecond
		st := SampleStorm(ctx, ifaceName, stormDur)
		rep.Storm = &st
		rep.Findings = append(rep.Findings, st.Findings...)
	}

	if opts.IncludeSysNet {
		sn := sysnet.Collect(ctx, "host", 1500*time.Millisecond)
		rep.HostSysNet = &sn
		rep.Findings = append(rep.Findings, sn.Findings...)
	}

	if opts.IncludeICMP || opts.IncludePMTU || opts.IncludeTrace {
		raw := &model.RawSocketReport{}
		pmtuTarget := strings.TrimSpace(opts.PMTUTarget)
		if pmtuTarget == "" {
			if lanRep.DefaultGateway != "" {
				pmtuTarget = lanRep.DefaultGateway
			} else {
				pmtuTarget = "1.1.1.1"
			}
		}
		traceTarget := strings.TrimSpace(opts.TraceTarget)
		if traceTarget == "" {
			traceTarget = pmtuTarget
		}
		if opts.IncludeICMP {
			r := ICMPPing(ctx, pmtuTarget, 3, 1500*time.Millisecond)
			raw.ICMP = &r
		}
		if opts.IncludePMTU {
			r := ProbePMTU(ctx, pmtuTarget, 1200*time.Millisecond)
			raw.PMTU = &r
			if r.PathMTU > 0 && r.PathMTU < 1492 {
				rep.Findings = append(rep.Findings, model.LanFinding{
					Severity: "warn",
					Code:     "pmtu_low",
					Title:    fmt.Sprintf("路径 MTU 偏低 (%d) -> %s", r.PathMTU, r.Target),
					Detail:   "小于常见以太网 1500 / PPPoE 1492，可能在大包 TLS 握手时引起超时或分片问题。",
				})
			}
		}
		if opts.IncludeTrace {
			r := Traceroute(ctx, traceTarget, 16, 1200*time.Millisecond)
			raw.Trace = &r
		}
		rep.RawSocket = raw
	}

	rep.DurationMs = time.Since(start).Milliseconds()
	return rep
}

func firstIPv4OnInterface(iface *net.Interface) net.IP {
	addrs, err := iface.Addrs()
	if err != nil {
		return nil
	}
	for _, a := range addrs {
		ipNet, ok := a.(*net.IPNet)
		if ok && ipNet.IP.To4() != nil {
			return ipNet.IP.To4()
		}
	}
	return nil
}

func cidrForInterface(ifaces []model.InterfaceInfo, name string) string {
	for _, iface := range ifaces {
		if iface.Name != name {
			continue
		}
		for _, a := range iface.Addrs {
			ip, ipNet, err := net.ParseCIDR(a)
			if err != nil || ip.To4() == nil || !isPrivateIPv4(ip.To4()) {
				continue
			}
			ones, _ := ipNet.Mask.Size()
			if ones < maxSafeCIDRPrefix {
				return fmt.Sprintf("%s/24", ip.To4().Mask(net.CIDRMask(24, 32)).String())
			}
			return ipNet.String()
		}
	}
	return ""
}

func isPrivateIPv4(ip net.IP) bool {
	v4 := ip.To4()
	if v4 == nil {
		return false
	}
	return v4[0] == 10 || (v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31) || (v4[0] == 192 && v4[1] == 168)
}

func htons(v uint16) uint16 {
	var b [2]byte
	binary.BigEndian.PutUint16(b[:], v)
	return binary.LittleEndian.Uint16(b[:])
}

func _() {
	_ = os.Stdout
}
