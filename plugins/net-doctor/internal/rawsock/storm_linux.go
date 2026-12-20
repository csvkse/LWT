//go:build linux

package rawsock

import (
	"context"
	"encoding/binary"
	"fmt"
	"math"
	"net"
	"syscall"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

const ethPAll = 0x0003

// SampleStorm passively listens on ifaceName via AF_PACKET (transmits ZERO packets)
// to measure broadcast, multicast, and ARP packet rates and identify top talker MACs.
func SampleStorm(ctx context.Context, ifaceName string, duration time.Duration) model.StormReport {
	if duration <= 0 {
		duration = 2500 * time.Millisecond
	}
	rep := model.StormReport{Interface: ifaceName}
	iface, err := net.InterfaceByName(ifaceName)
	if err != nil {
		rep.Error = err.Error()
		return rep
	}

	fd, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW, int(htons(ethPAll)))
	if err != nil {
		rep.Error = fmt.Sprintf("AF_PACKET passive socket failed: %v", err)
		return rep
	}
	defer syscall.Close(fd)

	addr := &syscall.SockaddrLinklayer{
		Protocol: htons(ethPAll),
		Ifindex:  iface.Index,
	}
	if err := syscall.Bind(fd, addr); err != nil {
		rep.Error = fmt.Sprintf("bind passive socket to %s failed: %v", ifaceName, err)
		return rep
	}

	srcCounts := make(map[string]uint64)
	bcastCounts := make(map[string]uint64)
	buf := make([]byte, 2048)

	start := time.Now()
	deadline := start.Add(duration)
	for time.Now().Before(deadline) && ctx.Err() == nil {
		setRecvTimeout(fd, time.Until(deadline))
		n, _, err := syscall.Recvfrom(fd, buf, 0)
		if err != nil {
			continue
		}
		if n < 14 {
			continue
		}
		rep.TotalFrames++
		dst := buf[0:6]
		srcMAC := net.HardwareAddr(buf[6:12]).String()
		etherType := binary.BigEndian.Uint16(buf[12:14])
		srcCounts[srcMAC]++

		if dst[0] == 0xff && dst[1] == 0xff && dst[2] == 0xff && dst[3] == 0xff && dst[4] == 0xff && dst[5] == 0xff {
			rep.BroadcastFrames++
			bcastCounts[srcMAC]++
		} else if (dst[0] & 0x01) != 0 {
			rep.MulticastFrames++
		}
		if etherType == ethPArp {
			rep.ARPFrames++
			if n >= 22 && binary.BigEndian.Uint16(buf[20:22]) == arpOpReply {
				rep.ARPReplyFrames++
			}
		}
	}

	elapsed := time.Since(start)
	if elapsed < 100*time.Millisecond {
		elapsed = 100 * time.Millisecond
	}
	secs := elapsed.Seconds()
	rep.SampleMs = elapsed.Milliseconds()
	rep.TotalPPS = round1(float64(rep.TotalFrames) / secs)
	rep.BroadcastPPS = round1(float64(rep.BroadcastFrames) / secs)
	rep.MulticastPPS = round1(float64(rep.MulticastFrames) / secs)
	rep.ARPPPS = round1(float64(rep.ARPFrames) / secs)
	rep.TopSrcMAC, rep.TopSrcCount = maxKey(srcCounts)
	rep.TopBroadcastMAC, rep.TopBcastCount = maxKey(bcastCounts)
	rep.Findings = ClassifyStorm(rep)
	return rep
}

// ClassifyStorm evaluates passive L2 rate thresholds for broadcast and ARP storms.
func ClassifyStorm(rep model.StormReport) []model.LanFinding {
	var findings []model.LanFinding
	if rep.ARPPPS >= 300 {
		findings = append(findings, model.LanFinding{
			Severity: "critical",
			Code:     "arp_storm_critical",
			Title:    fmt.Sprintf("检测到严重 ARP 风暴 (%.1f pps)", rep.ARPPPS),
			Detail:   fmt.Sprintf("网卡 %s，Top 广播源 MAC: %s (%d 帧)。请立即排查二层环路或恶意泛洪设备。", rep.Interface, rep.TopBroadcastMAC, rep.TopBcastCount),
		})
	} else if rep.ARPPPS >= 100 {
		findings = append(findings, model.LanFinding{
			Severity: "warn",
			Code:     "arp_storm_warn",
			Title:    fmt.Sprintf("ARP 报文速率偏高 (%.1f pps)", rep.ARPPPS),
			Detail:   fmt.Sprintf("网卡 %s，Top 广播源 MAC: %s (%d 帧)。", rep.Interface, rep.TopBroadcastMAC, rep.TopBcastCount),
		})
	}
	if rep.BroadcastPPS >= 1500 {
		findings = append(findings, model.LanFinding{
			Severity: "critical",
			Code:     "broadcast_storm_critical",
			Title:    fmt.Sprintf("检测到严重广播风暴 (%.1f pps)", rep.BroadcastPPS),
			Detail:   fmt.Sprintf("网卡 %s，Top 广播源 MAC: %s (%d 帧)。高度疑似交换机/中继环路。", rep.Interface, rep.TopBroadcastMAC, rep.TopBcastCount),
		})
	} else if rep.BroadcastPPS >= 500 {
		findings = append(findings, model.LanFinding{
			Severity: "warn",
			Code:     "broadcast_storm_warn",
			Title:    fmt.Sprintf("广播报文速率偏高 (%.1f pps)", rep.BroadcastPPS),
			Detail:   fmt.Sprintf("网卡 %s，Top 广播源 MAC: %s (%d 帧)。", rep.Interface, rep.TopBroadcastMAC, rep.TopBcastCount),
		})
	}
	return findings
}

func maxKey(m map[string]uint64) (string, uint64) {
	var bestK string
	var bestV uint64
	for k, v := range m {
		if v > bestV {
			bestK = k
			bestV = v
		}
	}
	return bestK, bestV
}

func round1(v float64) float64 { return math.Round(v*10) / 10 }
