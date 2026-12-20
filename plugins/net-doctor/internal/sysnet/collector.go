package sysnet

import (
	"bufio"
	"context"
	"fmt"
	"math"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

type devCounters struct {
	rxBytes, rxPkts, rxErrs, rxDrop, multicast uint64
	txBytes, txPkts, txErrs, txDrop, colls     uint64
}

// Collect takes two /proc snapshots separated by window to measure real rates and error deltas.
func Collect(ctx context.Context, scope string, window time.Duration) model.SysNetReport {
	if window <= 0 {
		window = 1500 * time.Millisecond
	}
	if scope == "" {
		scope = "container"
	}
	rep := model.SysNetReport{
		Scope:       scope,
		CollectedAt: time.Now(),
	}
	if runtime.GOOS != "linux" {
		return rep
	}

	dev1 := readProcNetDev("/proc/net/dev")
	snmp1 := readKVStats("/proc/net/snmp")
	ns1 := readKVStats("/proc/net/netstat")
	snDrop1, snSq1 := ReadSoftnetStat("/proc/net/softnet_stat")
	ss1, hasSS1 := captureSSSnapshot(ctx)
	t0 := time.Now()

	select {
	case <-ctx.Done():
	case <-time.After(window):
	}

	elapsed := time.Since(t0)
	if elapsed < 100*time.Millisecond {
		elapsed = 100 * time.Millisecond
	}
	secs := elapsed.Seconds()
	rep.SampleWindowMs = elapsed.Milliseconds()

	dev2 := readProcNetDev("/proc/net/dev")
	snmp2 := readKVStats("/proc/net/snmp")
	ns2 := readKVStats("/proc/net/netstat")
	snDrop2, snSq2 := ReadSoftnetStat("/proc/net/softnet_stat")
	ss2, hasSS2 := captureSSSnapshot(ctx)

	rep.Interfaces = diffDev(dev1, dev2, secs)
	rep.Deltas = diffKernelCounters(snmp1, snmp2, ns1, ns2)
	rep.Deltas.SoftnetDropped = subU64(snDrop2, snDrop1)
	rep.Deltas.SoftnetTimeSqueeze = subU64(snSq2, snSq1)
	if hasSS1 && hasSS2 {
		rep.PeerProbeSource = "ss"
		rep.TotalPeersTracked = len(ss2)
		rep.TopRetransPeers = DiffSocketPeers(ss1, ss2, 8)
	}
	rep.Sockets = readSockets()
	rep.TopConnIPs = ReadTopConnIPs(8)
	rep.Conntrack = readConntrack()
	rep.EphemeralPorts = readEphemeralQuota(rep.Sockets)
	rep.FileNR = readFileNR()
	rep.Findings = EvaluateFindings(rep)
	return rep
}

func formatTopConnHint(ips []model.PeerConnCount) string {
	if len(ips) == 0 {
		return ""
	}
	var parts []string
	for i := 0; i < len(ips) && i < 3; i++ {
		parts = append(parts, fmt.Sprintf("%s(%d)", ips[i].IP, ips[i].Total))
	}
	return " Top 连接对端: " + strings.Join(parts, ", ") + "。"
}

func formatPeerRetransHint(peers []model.PeerRetransStat, preferDelta bool) (detail string, localized bool) {
	if len(peers) == 0 {
		return "", false
	}
	var active []model.PeerRetransStat
	var totalDelta uint64
	if preferDelta {
		for _, p := range peers {
			if p.DeltaRetransCount > 0 || p.DeltaRetransBytes > 0 {
				active = append(active, p)
				totalDelta += p.DeltaRetransCount
			}
		}
	}
	source := active
	mode := "采样重传"
	if len(source) == 0 {
		source = peers
		mode = "历史累计重传参考"
	}
	var parts []string
	for i := 0; i < len(source) && i < 3; i++ {
		p := source[i]
		label := p.Remote
		if p.Process != "" {
			label = fmt.Sprintf("%s[%s]", p.Remote, p.Process)
		}
		if mode == "采样重传" {
			parts = append(parts, fmt.Sprintf("%s +%d次/%dB(%.2f%%, rtt=%.1fms)", label, p.DeltaRetransCount, p.DeltaRetransBytes, p.DeltaRetransPct, p.RTTMs))
		} else {
			parts = append(parts, fmt.Sprintf("%s %d次/%.1fKB(%.2f%%, rtt=%.1fms)", label, p.CumRetransCount, float64(p.CumRetransBytes)/1024.0, p.CumRetransPct, p.RTTMs))
		}
	}
	if mode == "采样重传" && totalDelta > 0 && float64(source[0].DeltaRetransCount)/float64(totalDelta) >= 0.7 {
		localized = true
		return fmt.Sprintf("主要集中于单对端（局部链路/无线抖动，占比 %.0f%%）：%s。", float64(source[0].DeltaRetransCount)/float64(totalDelta)*100, strings.Join(parts, "; ")), true
	}
	return fmt.Sprintf("%s：%s。", mode, strings.Join(parts, "; ")), false
}

// EvaluateFindings applies thresholds to detect connection exhaustion, drops, retransmissions, and queue overflows.
func EvaluateFindings(rep model.SysNetReport) []model.LanFinding {
	var findings []model.LanFinding

	if ct := rep.Conntrack; ct != nil && ct.Max > 0 {
		if ct.Percent >= 85 {
			findings = append(findings, model.LanFinding{
				Severity: "critical",
				Code:     "conntrack_critical",
				Title:    fmt.Sprintf("conntrack 连接跟踪表即将满 (%d/%d, %.1f%%)", ct.Used, ct.Max, ct.Percent),
				Detail:   "新连接可能被内核静默丢弃。建议排查异常并发并适当调高 net.netfilter.nf_conntrack_max。",
			})
		} else if ct.Percent >= 70 {
			findings = append(findings, model.LanFinding{
				Severity: "warn",
				Code:     "conntrack_warn",
				Title:    fmt.Sprintf("conntrack 连接跟踪表占用偏高 (%d/%d, %.1f%%)", ct.Used, ct.Max, ct.Percent),
				Detail:   "高并发/代理转发场景接近上限时需关注连接数增长与超时回收。",
			})
		}
	}

	if ep := rep.EphemeralPorts; ep != nil && ep.Max > 0 {
		if ep.Percent >= 85 {
			findings = append(findings, model.LanFinding{
				Severity: "critical",
				Code:     "ephemeral_ports_critical",
				Title:    fmt.Sprintf("临时出站端口即将耗尽 (%d/%d, %.1f%%)", ep.Used, ep.Max, ep.Percent),
				Detail:   "出站代理与 API 请求将报 cannot assign requested address。可开启 net.ipv4.tcp_tw_reuse 或扩大 ip_local_port_range。",
			})
		} else if ep.Percent >= 70 {
			findings = append(findings, model.LanFinding{
				Severity: "warn",
				Code:     "ephemeral_ports_warn",
				Title:    fmt.Sprintf("临时出站端口占用偏高 (%d/%d, %.1f%%)", ep.Used, ep.Max, ep.Percent),
				Detail:   "建议关注 TIME_WAIT/出站并发连接；可在宿主设置中启用 net.ipv4.tcp_tw_reuse=1。",
			})
		}
	}

	if fn := rep.FileNR; fn != nil && fn.Max > 0 {
		if fn.Percent >= 90 {
			findings = append(findings, model.LanFinding{
				Severity: "critical",
				Code:     "file_nr_critical",
				Title:    fmt.Sprintf("系统文件句柄接近上限 (%d/%d, %.1f%%)", fn.Used, fn.Max, fn.Percent),
				Detail:   "可能触发 too many open files，建议排查 FD 泄漏并调高 fs.file-max / ulimit -n。",
			})
		} else if fn.Percent >= 75 {
			findings = append(findings, model.LanFinding{
				Severity: "warn",
				Code:     "file_nr_warn",
				Title:    fmt.Sprintf("系统文件句柄占用偏高 (%d/%d, %.1f%%)", fn.Used, fn.Max, fn.Percent),
				Detail:   "关注高并发连接或未关闭句柄的进程。",
			})
		}
	}

	if cw := rep.Sockets.States["CLOSE_WAIT"]; cw >= 200 {
		findings = append(findings, model.LanFinding{
			Severity: "warn",
			Code:     "close_wait_high",
			Title:    fmt.Sprintf("CLOSE_WAIT 连接堆积 (%d)", cw),
			Detail:   "通常表示业务进程未及时 Close 对端已断开的 Socket，存在连接泄漏风险。" + formatTopConnHint(rep.TopConnIPs),
		})
	}
	if sr := rep.Sockets.States["SYN_RECV"]; sr >= 200 {
		findings = append(findings, model.LanFinding{
			Severity: "critical",
			Code:     "syn_recv_high",
			Title:    fmt.Sprintf("SYN_RECV 半连接数异常偏高 (%d)", sr),
			Detail:   "可能是半连接队列阻塞或疑似 SYN Flood 攻击。" + formatTopConnHint(rep.TopConnIPs),
		})
	}
	for _, pc := range rep.TopConnIPs {
		if pc.IP == "127.0.0.1" || pc.IP == "::1" {
			continue
		}
		if pc.Total >= 100 {
			findings = append(findings, model.LanFinding{
				Severity: "warn",
				Code:     "peer_conn_high",
				Title:    fmt.Sprintf("单对端连接数偏高 (%s: %d)", pc.IP, pc.Total),
				Detail:   fmt.Sprintf("EST=%d TW=%d CW=%d SYN_RECV=%d SYN_SENT=%d；建议确认是否存在连接池泄漏或高频短连接。", pc.Established, pc.TimeWait, pc.CloseWait, pc.SynRecv, pc.SynSent),
			})
			break
		}
	}
	if rep.Sockets.TCPOrphan >= 200 {
		findings = append(findings, model.LanFinding{
			Severity: "warn",
			Code:     "tcp_orphan_high",
			Title:    fmt.Sprintf("TCP 孤儿连接偏高 (%d)", rep.Sockets.TCPOrphan),
			Detail:   "无宿主进程管理的残留 TCP 连接过多，消耗内核内存。",
		})
	}

	d := rep.Deltas
	if d.ListenOverflows > 0 || d.ListenDrops > 0 || d.TCPBacklogDrop > 0 {
		findings = append(findings, model.LanFinding{
			Severity: "critical",
			Code:     "tcp_listen_overflow",
			Title:    fmt.Sprintf("TCP 监听队列溢出/丢包 (overflow=%d, drop=%d, backlogDrop=%d)", d.ListenOverflows, d.ListenDrops, d.TCPBacklogDrop),
			Detail:   "服务端 accept 速度跟不上建连速率，新连接在握手阶段被丢弃。",
		})
	}
	if d.TCPAbortOnMemory > 0 || d.TCPMemoryPressures > 0 {
		findings = append(findings, model.LanFinding{
			Severity: "critical",
			Code:     "tcp_memory_pressure",
			Title:    fmt.Sprintf("内核 TCP 内存压力 (pressure=%d, abort=%d)", d.TCPMemoryPressures, d.TCPAbortOnMemory),
			Detail:   "TCP 缓冲内存吃紧，内核可能强制重置现有连接。",
		})
	}
	if d.SoftnetDropped > 0 {
		findings = append(findings, model.LanFinding{
			Severity: "critical",
			Code:     "softnet_drop",
			Title:    fmt.Sprintf("内核 softnet 收包队列丢包 (+%d)", d.SoftnetDropped),
			Detail:   "采样期内软中断来不及处理收包队列，常见于网络风暴、突发大流量或 CPU 抢占。",
		})
	} else if d.SoftnetTimeSqueeze >= 10 {
		findings = append(findings, model.LanFinding{
			Severity: "warn",
			Code:     "softnet_time_squeeze",
			Title:    fmt.Sprintf("内核软中断收包时间片打满 (+%d)", d.SoftnetTimeSqueeze),
			Detail:   "尚未出现 softnet 丢包，但网络软中断已接近预算上限，需关注流量峰值或 CPU 负载。",
		})
	}
	if d.TCPOutSegs >= 50 {
		peerHint, localized := formatPeerRetransHint(rep.TopRetransPeers, true)
		scopeTag := ""
		if localized {
			scopeTag = " · 局部单对端"
		}
		if d.TCPRetransPercent >= 5 && (d.TCPOutSegs >= 500 || d.TCPRetransSegs >= 50) {
			findings = append(findings, model.LanFinding{
				Severity: "critical",
				Code:     "tcp_retrans_critical",
				Title:    fmt.Sprintf("TCP 重传率严重偏高 (%.2f%%, %d/%d%s)", d.TCPRetransPercent, d.TCPRetransSegs, d.TCPOutSegs, scopeTag),
				Detail:   "高置信样本期内存在明显丢包或拥塞，会导致 TLS 握手超时与吞吐骤降。" + peerHint,
			})
		} else if d.TCPRetransPercent >= 5 {
			findings = append(findings, model.LanFinding{
				Severity: "warn",
				Code:     "tcp_retrans_burst_low_sample",
				Title:    fmt.Sprintf("TCP 短时重传偏高 (%.2f%%, %d/%d · 低流量样本%s)", d.TCPRetransPercent, d.TCPRetransSegs, d.TCPOutSegs, scopeTag),
				Detail:   "采样分母较小但已保留告警（不吞并），易受单个无线/远端连接抖动放大。" + peerHint,
			})
		} else if d.TCPRetransPercent >= 2 {
			findings = append(findings, model.LanFinding{
				Severity: "warn",
				Code:     "tcp_retrans_warn",
				Title:    fmt.Sprintf("TCP 重传率偏高 (%.2f%%, %d/%d%s)", d.TCPRetransPercent, d.TCPRetransSegs, d.TCPOutSegs, scopeTag),
				Detail:   "上行链路或对端存在轻中度丢包/抖动。" + peerHint,
			})
		} else if d.TCPRetransSegs > 0 {
			findings = append(findings, model.LanFinding{
				Severity: "info",
				Code:     "tcp_retrans_localized",
				Title:    fmt.Sprintf("采样期内存在零星 TCP 重传 (%.2f%%, %d/%d%s)", d.TCPRetransPercent, d.TCPRetransSegs, d.TCPOutSegs, scopeTag),
				Detail:   "整体比例处于低位，但已保留明细便于追踪间歇丢包。" + peerHint,
			})
		}
	} else if d.TCPRetransSegs > 0 {
		peerHint, _ := formatPeerRetransHint(rep.TopRetransPeers, true)
		findings = append(findings, model.LanFinding{
			Severity: "info",
			Code:     "tcp_retrans_localized",
			Title:    fmt.Sprintf("低流量采样期存在 TCP 重传 (%d/%d, %.2f%%)", d.TCPRetransSegs, d.TCPOutSegs, d.TCPRetransPercent),
			Detail:   "出包基数极低，已保留原始计数不做吞并。" + peerHint,
		})
	}
	if d.TCPRetransSegs == 0 && len(rep.TopRetransPeers) > 0 {
		top := rep.TopRetransPeers[0]
		if top.CumRetransPct >= 1.0 && top.CumRetransBytes >= 4096 {
			peerHint, _ := formatPeerRetransHint(rep.TopRetransPeers, false)
			findings = append(findings, model.LanFinding{
				Severity: "info",
				Code:     "tcp_peer_retrans_history",
				Title:    fmt.Sprintf("当前窗口 0 重传，但活跃连接存在历史高重传 (最高 %.2f%%)", top.CumRetransPct),
				Detail:   peerHint,
			})
		}
	}
	if d.TCPTimeouts >= 5 {
		findings = append(findings, model.LanFinding{
			Severity: "warn",
			Code:     "tcp_timeouts",
			Title:    fmt.Sprintf("采样期内发生多次 TCP RTO 超时重传 (+%d)", d.TCPTimeouts),
			Detail:   "RTO 超时通常意味着尾包丢失或对端无响应，比快速重传更容易引起卡顿。",
		})
	} else if d.TCPTimeouts > 0 {
		findings = append(findings, model.LanFinding{
			Severity: "info",
			Code:     "tcp_timeouts",
			Title:    fmt.Sprintf("采样期内发生 TCP RTO 超时 (+%d)", d.TCPTimeouts),
			Detail:   "存在少量硬超时重传（fastRetrans=+" + strconv.FormatUint(d.TCPFastRetrans, 10) + "）。",
		})
	}
	if d.TCPSynRetrans > 0 {
		findings = append(findings, model.LanFinding{
			Severity: "info",
			Code:     "tcp_syn_retrans",
			Title:    fmt.Sprintf("采样期内存在建连 SYN 重传 (+%d / activeOpens +%d)", d.TCPSynRetrans, d.TCPActiveOpens),
			Detail:   "常见于离线内网设备或不可达直连节点重试，请结合 SYN_RECV 状态判断是否异常。",
		})
	}
	if d.UDPRcvbufErrors > 0 || d.UDPInErrors > 0 {
		findings = append(findings, model.LanFinding{
			Severity: "warn",
			Code:     "udp_errors",
			Title:    fmt.Sprintf("UDP 接收异常/缓冲溢出 (inErr=%d, rcvbufErr=%d)", d.UDPInErrors, d.UDPRcvbufErrors),
			Detail:   "可能导致 DNS 查询超时或 QUIC/HTTP3 丢包。",
		})
	}

	for _, ifd := range rep.Interfaces {
		if ifd.Name == "lo" {
			continue
		}
		if ifd.RxErrors > 0 || ifd.TxErrors > 0 || ifd.RxDropped > 0 || ifd.TxDropped > 0 || ifd.Collisions > 0 {
			findings = append(findings, model.LanFinding{
				Severity: "warn",
				Code:     "iface_drop_err",
				Title:    fmt.Sprintf("网卡 %s 采样期内出现丢包/错误 (rxDrop=%d, txDrop=%d, err=%d/%d)", ifd.Name, ifd.RxDropped, ifd.TxDropped, ifd.RxErrors, ifd.TxErrors),
				Detail:   "若持续增长，请排查网线/无线干扰、队列拥塞或网络风暴。",
			})
		}
		if ifd.MulticastPPS >= 1000 {
			findings = append(findings, model.LanFinding{
				Severity: "critical",
				Code:     "iface_multicast_storm",
				Title:    fmt.Sprintf("网卡 %s 组播速率严重偏高 (%.1f pps)", ifd.Name, ifd.MulticastPPS),
				Detail:   "高度疑似二层组播风暴或环路；建议启用特权模式做被动帧采样定位源 MAC。",
			})
		} else if ifd.MulticastPPS >= 200 {
			findings = append(findings, model.LanFinding{
				Severity: "warn",
				Code:     "iface_multicast_high",
				Title:    fmt.Sprintf("网卡 %s 组播速率偏高 (%.1f pps)", ifd.Name, ifd.MulticastPPS),
				Detail:   "持续偏高可能占用带宽并触发丢包，建议排查 mDNS/SSDP/IPTV 或交换机配置。",
			})
		}
		if ifd.RxPPS >= 15000 {
			findings = append(findings, model.LanFinding{
				Severity: "warn",
				Code:     "iface_rx_pps_high",
				Title:    fmt.Sprintf("网卡 %s 收包速率较高 (%.1f pps)", ifd.Name, ifd.RxPPS),
				Detail:   "若非正常大吞吐业务，需排查异常泛洪或短包风暴。",
			})
		}
	}
	return findings
}

func readProcNetDev(path string) map[string]devCounters {
	out := make(map[string]devCounters)
	f, err := os.Open(path)
	if err != nil {
		return out
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	lineNo := 0
	for sc.Scan() {
		lineNo++
		if lineNo <= 2 {
			continue
		}
		line := strings.TrimSpace(sc.Text())
		name, rest, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		fields := strings.Fields(rest)
		if len(fields) < 16 {
			continue
		}
		out[strings.TrimSpace(name)] = devCounters{
			rxBytes:   parseU64(fields[0]),
			rxPkts:    parseU64(fields[1]),
			rxErrs:    parseU64(fields[2]),
			rxDrop:    parseU64(fields[3]),
			multicast: parseU64(fields[7]),
			txBytes:   parseU64(fields[8]),
			txPkts:    parseU64(fields[9]),
			txErrs:    parseU64(fields[10]),
			txDrop:    parseU64(fields[11]),
			colls:     parseU64(fields[13]),
		}
	}
	return out
}

func diffDev(a, b map[string]devCounters, secs float64) []model.IfaceDelta {
	var out []model.IfaceDelta
	for name, cur := range b {
		prev, ok := a[name]
		if !ok {
			continue
		}
		dRxB := subU64(cur.rxBytes, prev.rxBytes)
		dTxB := subU64(cur.txBytes, prev.txBytes)
		dRxP := subU64(cur.rxPkts, prev.rxPkts)
		dTxP := subU64(cur.txPkts, prev.txPkts)
		dMcast := subU64(cur.multicast, prev.multicast)
		out = append(out, model.IfaceDelta{
			Name:         name,
			RxBps:        round1(float64(dRxB) / secs),
			TxBps:        round1(float64(dTxB) / secs),
			RxPPS:        round1(float64(dRxP) / secs),
			TxPPS:        round1(float64(dTxP) / secs),
			RxErrors:     subU64(cur.rxErrs, prev.rxErrs),
			TxErrors:     subU64(cur.txErrs, prev.txErrs),
			RxDropped:    subU64(cur.rxDrop, prev.rxDrop),
			TxDropped:    subU64(cur.txDrop, prev.txDrop),
			Collisions:   subU64(cur.colls, prev.colls),
			Multicast:    dMcast,
			MulticastPPS: round1(float64(dMcast) / secs),
		})
	}
	return out
}

// ParseKVStats parses paired header/value lines used by /proc/net/snmp and /proc/net/netstat.
func ParseKVStats(content string) map[string]uint64 {
	out := make(map[string]uint64)
	lines := strings.Split(content, "\n")
	for i := 0; i+1 < len(lines); i += 2 {
		hFields := strings.Fields(lines[i])
		vFields := strings.Fields(lines[i+1])
		if len(hFields) < 2 || len(vFields) != len(hFields) || hFields[0] != vFields[0] {
			continue
		}
		prefix := strings.TrimSuffix(hFields[0], ":")
		for j := 1; j < len(hFields); j++ {
			out[prefix+"."+hFields[j]] = parseU64(vFields[j])
		}
	}
	return out
}

func readKVStats(path string) map[string]uint64 {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	return ParseKVStats(string(data))
}

func diffKernelCounters(snmp1, snmp2, ns1, ns2 map[string]uint64) model.KernelDeltas {
	d := model.KernelDeltas{
		TCPOutSegs:         subU64(snmp2["Tcp.OutSegs"], snmp1["Tcp.OutSegs"]),
		TCPRetransSegs:     subU64(snmp2["Tcp.RetransSegs"], snmp1["Tcp.RetransSegs"]),
		TCPAttemptFails:    subU64(snmp2["Tcp.AttemptFails"], snmp1["Tcp.AttemptFails"]),
		TCPEstabResets:     subU64(snmp2["Tcp.EstabResets"], snmp1["Tcp.EstabResets"]),
		ListenOverflows:    subU64(ns2["TcpExt.ListenOverflows"], ns1["TcpExt.ListenOverflows"]),
		ListenDrops:        subU64(ns2["TcpExt.ListenDrops"], ns1["TcpExt.ListenDrops"]),
		TCPBacklogDrop:     subU64(ns2["TcpExt.TCPBacklogDrop"], ns1["TcpExt.TCPBacklogDrop"]),
		TCPAbortOnMemory:   subU64(ns2["TcpExt.TCPAbortOnMemory"], ns1["TcpExt.TCPAbortOnMemory"]),
		TCPMemoryPressures: subU64(ns2["TcpExt.TCPMemoryPressures"], ns1["TcpExt.TCPMemoryPressures"]),
		TCPSynRetrans:      subU64(ns2["TcpExt.TCPSynRetrans"], ns1["TcpExt.TCPSynRetrans"]),
		TCPTimeouts:        subU64(ns2["TcpExt.TCPTimeouts"], ns1["TcpExt.TCPTimeouts"]),
		TCPFastRetrans:     subU64(ns2["TcpExt.TCPFastRetrans"], ns1["TcpExt.TCPFastRetrans"]),
		TCPLostRetransmit:  subU64(ns2["TcpExt.TCPLostRetransmit"], ns1["TcpExt.TCPLostRetransmit"]),
		TCPSackFailures:    subU64(ns2["TcpExt.TCPSackFailures"], ns1["TcpExt.TCPSackFailures"]),
		TCPInErrs:          subU64(snmp2["Tcp.InErrs"], snmp1["Tcp.InErrs"]),
		TCPActiveOpens:     subU64(snmp2["Tcp.ActiveOpens"], snmp1["Tcp.ActiveOpens"]),
		TCPPassiveOpens:    subU64(snmp2["Tcp.PassiveOpens"], snmp1["Tcp.PassiveOpens"]),
		UDPInErrors:        subU64(snmp2["Udp.InErrors"], snmp1["Udp.InErrors"]),
		UDPRcvbufErrors:    subU64(snmp2["Udp.RcvbufErrors"], snmp1["Udp.RcvbufErrors"]),
	}
	if d.TCPOutSegs > 0 {
		d.TCPRetransPercent = round2(float64(d.TCPRetransSegs) / float64(d.TCPOutSegs) * 100)
	}
	return d
}

func readSockets() model.SocketStates {
	ss := model.SocketStates{States: make(map[string]int)}
	if data, err := os.ReadFile("/proc/net/sockstat"); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			fields := strings.Fields(line)
			if len(fields) < 3 {
				continue
			}
			switch fields[0] {
			case "sockets:":
				ss.SocketsUsed = int(parseU64(fields[2]))
			case "TCP:":
				for i := 1; i+1 < len(fields); i += 2 {
					switch fields[i] {
					case "inuse":
						ss.TCPInUse = int(parseU64(fields[i+1]))
					case "orphan":
						ss.TCPOrphan = int(parseU64(fields[i+1]))
					case "tw":
						ss.TCPTimeWait = int(parseU64(fields[i+1]))
					case "alloc":
						ss.TCPAlloc = int(parseU64(fields[i+1]))
					}
				}
			case "UDP:":
				if fields[1] == "inuse" {
					ss.UDPInUse = int(parseU64(fields[2]))
				}
			}
		}
	}
	for _, p := range []string{"/proc/net/tcp", "/proc/net/tcp6"} {
		countTCPStates(p, ss.States)
	}
	return ss
}

func countTCPStates(path string, dst map[string]int) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	first := true
	for sc.Scan() {
		if first {
			first = false
			continue
		}
		fields := strings.Fields(sc.Text())
		if len(fields) < 4 {
			continue
		}
		switch fields[3] {
		case "01":
			dst["ESTABLISHED"]++
		case "02":
			dst["SYN_SENT"]++
		case "03":
			dst["SYN_RECV"]++
		case "04":
			dst["FIN_WAIT1"]++
		case "05":
			dst["FIN_WAIT2"]++
		case "06":
			dst["TIME_WAIT"]++
		case "07":
			dst["CLOSE"]++
		case "08":
			dst["CLOSE_WAIT"]++
		case "09":
			dst["LAST_ACK"]++
		case "0A":
			dst["LISTEN"]++
		case "0B":
			dst["CLOSING"]++
		}
	}
}

func readConntrack() *model.ResourceQuota {
	cntBytes, err1 := os.ReadFile("/proc/sys/net/netfilter/nf_conntrack_count")
	maxBytes, err2 := os.ReadFile("/proc/sys/net/netfilter/nf_conntrack_max")
	if err1 != nil || err2 != nil {
		return nil
	}
	used := parseU64(strings.TrimSpace(string(cntBytes)))
	max := parseU64(strings.TrimSpace(string(maxBytes)))
	if max == 0 {
		return nil
	}
	return &model.ResourceQuota{
		Used:    used,
		Max:     max,
		Percent: round2(float64(used) / float64(max) * 100),
	}
}

func readEphemeralQuota(ss model.SocketStates) *model.ResourceQuota {
	data, err := os.ReadFile("/proc/sys/net/ipv4/ip_local_port_range")
	if err != nil {
		return nil
	}
	fields := strings.Fields(string(data))
	if len(fields) < 2 {
		return nil
	}
	lo := parseU64(fields[0])
	hi := parseU64(fields[1])
	if hi <= lo {
		return nil
	}
	maxPorts := hi - lo + 1
	used := uint64(ss.TCPTimeWait + ss.States["ESTABLISHED"] + ss.States["SYN_SENT"])
	return &model.ResourceQuota{
		Used:    used,
		Max:     maxPorts,
		Percent: round2(float64(used) / float64(maxPorts) * 100),
		Detail:  fmt.Sprintf("%d-%d", lo, hi),
	}
}

func readFileNR() *model.ResourceQuota {
	data, err := os.ReadFile("/proc/sys/fs/file-nr")
	if err != nil {
		return nil
	}
	fields := strings.Fields(string(data))
	if len(fields) < 3 {
		return nil
	}
	used := parseU64(fields[0])
	max := parseU64(fields[2])
	if max == 0 {
		return nil
	}
	return &model.ResourceQuota{
		Used:    used,
		Max:     max,
		Percent: round2(float64(used) / float64(max) * 100),
	}
}

func parseU64(s string) uint64 {
	v, _ := strconv.ParseUint(strings.TrimSpace(s), 10, 64)
	return v
}

func subU64(cur, prev uint64) uint64 {
	if cur >= prev {
		return cur - prev
	}
	return 0
}

func round1(v float64) float64 { return math.Round(v*10) / 10 }
func round2(v float64) float64 { return math.Round(v*100) / 100 }
