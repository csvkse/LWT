//go:build linux

package rawsock

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"net"
	"os"
	"syscall"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

const (
	icmpEchoRequest   = 8
	icmpEchoReply     = 0
	icmpTimeExceeded  = 11
	icmpDestUnreach   = 3
	icmpFragNeeded    = 4
	ipMTU             = 14 // IP_MTU
	ipMTUDiscover     = 10 // IP_MTU_DISCOVER
	ipPMTUDiscDo      = 2  // IP_PMTUDISC_DO
	ipv4HeaderBytes   = 20
	icmpHeaderBytes   = 8
	maxSafeCIDRPrefix = 22
)

// ICMPChecksum computes the RFC 1071 Internet checksum.
func ICMPChecksum(data []byte) uint16 {
	var sum uint32
	for i := 0; i+1 < len(data); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(data[i : i+2]))
	}
	if len(data)%2 == 1 {
		sum += uint32(data[len(data)-1]) << 8
	}
	for sum > 0xFFFF {
		sum = (sum & 0xFFFF) + (sum >> 16)
	}
	return ^uint16(sum)
}

// BuildICMPEcho constructs an ICMPv4 Echo Request packet.
func BuildICMPEcho(id, seq uint16, payloadLen int) []byte {
	if payloadLen < 0 {
		payloadLen = 0
	}
	pkt := make([]byte, icmpHeaderBytes+payloadLen)
	pkt[0] = icmpEchoRequest
	pkt[1] = 0
	binary.BigEndian.PutUint16(pkt[4:6], id)
	binary.BigEndian.PutUint16(pkt[6:8], seq)
	for i := 0; i < payloadLen; i++ {
		pkt[icmpHeaderBytes+i] = byte('a' + (i % 26))
	}
	cs := ICMPChecksum(pkt)
	binary.BigEndian.PutUint16(pkt[2:4], cs)
	return pkt
}

// ICMPPing sends raw ICMPv4 Echo Requests (requires CAP_NET_RAW).
func ICMPPing(ctx context.Context, target string, count int, timeout time.Duration) model.ICMPResult {
	res := model.ICMPResult{Target: target, Sent: count}
	if count <= 0 {
		count = 4
	}
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	res.Sent = count
	ip, err := resolveIPv4(ctx, target)
	if err != nil {
		res.Error = err.Error()
		res.LossPercent = 100
		return res
	}
	res.Target = ip.String()

	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_RAW, syscall.IPPROTO_ICMP)
	if err != nil {
		res.Error = fmt.Sprintf("raw icmp socket failed: %v", err)
		res.LossPercent = 100
		return res
	}
	defer syscall.Close(fd)

	sa := &syscall.SockaddrInet4{}
	copy(sa.Addr[:], ip.To4())
	id := uint16(os.Getpid() & 0xFFFF)
	if id == 0 {
		id = 0x1234
	}

	var rtts []float64
	buf := make([]byte, 2048)

	for seq := 1; seq <= count; seq++ {
		if ctx.Err() != nil {
			break
		}
		pkt := BuildICMPEcho(id, uint16(seq), 32)
		start := time.Now()
		if err := syscall.Sendto(fd, pkt, 0, sa); err != nil {
			res.Error = err.Error()
			continue
		}
		deadline := time.Now().Add(timeout)
		for time.Now().Before(deadline) {
			setRecvTimeout(fd, time.Until(deadline))
			n, from, err := syscall.Recvfrom(fd, buf, 0)
			if err != nil {
				break
			}
			rtt := float64(time.Since(start).Microseconds()) / 1000.0
			if fromSa, ok := from.(*syscall.SockaddrInet4); !ok || !net.IP(fromSa.Addr[:]).Equal(ip.To4()) {
				continue
			}
			icmpData := stripIPv4Header(buf[:n])
			if len(icmpData) >= icmpHeaderBytes && icmpData[0] == icmpEchoReply {
				gotID := binary.BigEndian.Uint16(icmpData[4:6])
				gotSeq := binary.BigEndian.Uint16(icmpData[6:8])
				if gotID == id && gotSeq == uint16(seq) {
					rtts = append(rtts, rtt)
					res.Received++
					break
				}
			}
		}
	}

	if len(rtts) > 0 {
		minV, maxV, sum := rtts[0], rtts[0], 0.0
		for _, v := range rtts {
			if v < minV {
				minV = v
			}
			if v > maxV {
				maxV = v
			}
			sum += v
		}
		res.MinMs = round2(minV)
		res.MaxMs = round2(maxV)
		res.AvgMs = round2(sum / float64(len(rtts)))
	}
	res.LossPercent = round2(float64(res.Sent-res.Received) / float64(res.Sent) * 100)
	return res
}

// ProbePMTU performs a binary search for IPv4 Path MTU using Don't-Fragment (IP_PMTUDISC_DO).
func ProbePMTU(ctx context.Context, target string, timeout time.Duration) model.PMTUResult {
	res := model.PMTUResult{Target: target, ProbedMin: 576, ProbedMax: 1500}
	if timeout <= 0 {
		timeout = 1200 * time.Millisecond
	}
	ip, err := resolveIPv4(ctx, target)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	res.Target = ip.String()

	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_RAW, syscall.IPPROTO_ICMP)
	if err != nil {
		res.Error = fmt.Sprintf("raw icmp socket failed: %v", err)
		return res
	}
	defer syscall.Close(fd)

	// Enforce Don't Fragment bit on outgoing IPv4 packets.
	if err := syscall.SetsockoptInt(fd, syscall.IPPROTO_IP, ipMTUDiscover, ipPMTUDiscDo); err != nil {
		res.Error = fmt.Sprintf("set IP_MTU_DISCOVER failed: %v", err)
		return res
	}

	sa := &syscall.SockaddrInet4{}
	copy(sa.Addr[:], ip.To4())
	id := uint16((os.Getpid() ^ 0x5A5A) & 0xFFFF)
	buf := make([]byte, 2048)

	// Quick reachability check at minimum MTU.
	low, high := 576, 1500
	best := 0
	seq := uint16(1)

	tryMTU := func(mtu int) (bool, int) {
		payloadLen := mtu - ipv4HeaderBytes - icmpHeaderBytes
		if payloadLen < 0 {
			return false, 0
		}
		pkt := BuildICMPEcho(id, seq, payloadLen)
		seq++
		if err := syscall.Sendto(fd, pkt, 0, sa); err != nil {
			if errors.Is(err, syscall.EMSGSIZE) {
				if kernelMTU, mErr := syscall.GetsockoptInt(fd, syscall.IPPROTO_IP, ipMTU); mErr == nil && kernelMTU >= 576 {
					return false, kernelMTU
				}
			}
			return false, 0
		}
		deadline := time.Now().Add(timeout)
		for time.Now().Before(deadline) {
			setRecvTimeout(fd, time.Until(deadline))
			n, from, err := syscall.Recvfrom(fd, buf, 0)
			if err != nil {
				break
			}
			icmpData := stripIPv4Header(buf[:n])
			if len(icmpData) < icmpHeaderBytes {
				continue
			}
			if icmpData[0] == icmpEchoReply {
				if fromSa, ok := from.(*syscall.SockaddrInet4); ok && net.IP(fromSa.Addr[:]).Equal(ip.To4()) {
					if binary.BigEndian.Uint16(icmpData[4:6]) == id {
						return true, 0
					}
				}
			}
			if icmpData[0] == icmpDestUnreach && icmpData[1] == icmpFragNeeded {
				nextHopMTU := int(binary.BigEndian.Uint16(icmpData[6:8]))
				return false, nextHopMTU
			}
		}
		return false, 0
	}

	// Test 1500 first (fast path when no MTU clamping).
	res.Steps = append(res.Steps, 1500)
	if ok, hint := tryMTU(1500); ok {
		res.PathMTU = 1500
		return res
	} else if hint >= 576 && hint < high {
		high = hint
	}

	for low <= high && ctx.Err() == nil {
		mid := (low + high) / 2
		res.Steps = append(res.Steps, mid)
		ok, hint := tryMTU(mid)
		if ok {
			best = mid
			low = mid + 1
		} else {
			if hint >= 576 && hint < mid {
				high = hint
			} else {
				high = mid - 1
			}
		}
	}
	res.PathMTU = best
	if best == 0 {
		res.Error = "目标未响应带 DF 位的 ICMP Echo（可能被防火墙丢弃）"
	}
	return res
}

// Traceroute performs an ICMP TTL-stepping trace (requires CAP_NET_RAW).
func Traceroute(ctx context.Context, target string, maxHops int, timeout time.Duration) model.TraceResult {
	res := model.TraceResult{Target: target}
	if maxHops <= 0 || maxHops > 30 {
		maxHops = 16
	}
	if timeout <= 0 {
		timeout = 1200 * time.Millisecond
	}
	ip, err := resolveIPv4(ctx, target)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	res.Target = ip.String()

	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_RAW, syscall.IPPROTO_ICMP)
	if err != nil {
		res.Error = fmt.Sprintf("raw icmp socket failed: %v", err)
		return res
	}
	defer syscall.Close(fd)

	sa := &syscall.SockaddrInet4{}
	copy(sa.Addr[:], ip.To4())
	id := uint16((os.Getpid() ^ 0x3C3C) & 0xFFFF)
	buf := make([]byte, 2048)

	for ttl := 1; ttl <= maxHops && ctx.Err() == nil; ttl++ {
		if err := syscall.SetsockoptInt(fd, syscall.IPPROTO_IP, syscall.IP_TTL, ttl); err != nil {
			res.Error = err.Error()
			break
		}
		pkt := BuildICMPEcho(id, uint16(ttl), 16)
		start := time.Now()
		if err := syscall.Sendto(fd, pkt, 0, sa); err != nil {
			res.Hops = append(res.Hops, model.TraceHop{TTL: ttl, Lost: true})
			continue
		}
		hop := model.TraceHop{TTL: ttl, Lost: true}
		deadline := time.Now().Add(timeout)
		for time.Now().Before(deadline) {
			setRecvTimeout(fd, time.Until(deadline))
			n, from, err := syscall.Recvfrom(fd, buf, 0)
			if err != nil {
				break
			}
			rtt := float64(time.Since(start).Microseconds()) / 1000.0
			fromSa, ok := from.(*syscall.SockaddrInet4)
			if !ok {
				continue
			}
			hopIP := net.IP(fromSa.Addr[:]).String()
			icmpData := stripIPv4Header(buf[:n])
			if len(icmpData) < icmpHeaderBytes {
				continue
			}
			if icmpData[0] == icmpEchoReply && binary.BigEndian.Uint16(icmpData[4:6]) == id {
				hop = model.TraceHop{TTL: ttl, IP: hopIP, RTTMs: round2(rtt)}
				res.Reached = true
				break
			}
			if icmpData[0] == icmpTimeExceeded {
				hop = model.TraceHop{TTL: ttl, IP: hopIP, RTTMs: round2(rtt)}
				break
			}
		}
		res.Hops = append(res.Hops, hop)
		if res.Reached {
			break
		}
	}
	return res
}

func resolveIPv4(ctx context.Context, target string) (net.IP, error) {
	if ip := net.ParseIP(target); ip != nil {
		if v4 := ip.To4(); v4 != nil {
			return v4, nil
		}
		return nil, fmt.Errorf("only IPv4 supported for raw probe: %s", target)
	}
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip4", target)
	if err != nil || len(ips) == 0 {
		return nil, fmt.Errorf("resolve IPv4 failed for %s: %v", target, err)
	}
	return ips[0].To4(), nil
}

func stripIPv4Header(raw []byte) []byte {
	if len(raw) < ipv4HeaderBytes {
		return raw
	}
	ihl := int(raw[0]&0x0F) * 4
	if ihl < ipv4HeaderBytes || ihl > len(raw) {
		return raw
	}
	return raw[ihl:]
}

func setRecvTimeout(fd int, d time.Duration) {
	if d <= 0 {
		d = time.Millisecond
	}
	tv := syscall.NsecToTimeval(d.Nanoseconds())
	_ = syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv)
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}
