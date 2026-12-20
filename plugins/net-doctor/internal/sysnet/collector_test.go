package sysnet

import (
	"strings"
	"testing"

	"linuxwebtool.local/net-doctor/internal/model"
)

func TestParseKVStatsAndDiff(t *testing.T) {
	s1 := `Tcp: RtoAlgorithm OutSegs RetransSegs AttemptFails EstabResets InErrs ActiveOpens PassiveOpens
Tcp: 1 1000 10 1 2 0 100 50
Udp: InErrors RcvbufErrors
Udp: 0 0
`
	s2 := `Tcp: RtoAlgorithm OutSegs RetransSegs AttemptFails EstabResets InErrs ActiveOpens PassiveOpens
Tcp: 1 1200 22 3 5 1 106 52
Udp: InErrors RcvbufErrors
Udp: 2 1
`
	n1 := `TcpExt: ListenOverflows ListenDrops TCPBacklogDrop TCPAbortOnMemory TCPMemoryPressures TCPSynRetrans TCPTimeouts TCPFastRetrans TCPLostRetransmit TCPSackFailures
TcpExt: 0 0 0 0 0 0 0 10 1 0
`
	n2 := `TcpExt: ListenOverflows ListenDrops TCPBacklogDrop TCPAbortOnMemory TCPMemoryPressures TCPSynRetrans TCPTimeouts TCPFastRetrans TCPLostRetransmit TCPSackFailures
TcpExt: 3 4 0 0 1 2 5 18 3 1
`
	d := diffKernelCounters(ParseKVStats(s1), ParseKVStats(s2), ParseKVStats(n1), ParseKVStats(n2))
	if d.TCPOutSegs != 200 || d.TCPRetransSegs != 12 || d.TCPRetransPercent != 6 {
		t.Fatalf("unexpected TCP deltas: %+v", d)
	}
	if d.ListenOverflows != 3 || d.UDPRcvbufErrors != 1 || d.TCPFastRetrans != 8 || d.TCPLostRetransmit != 2 || d.TCPActiveOpens != 6 {
		t.Fatalf("unexpected extended deltas: %+v", d)
	}
}

func TestEvaluateFindingsHighConfidenceAndLowSample(t *testing.T) {
	// 高置信度大样本重传 → critical，且包含单对端归因
	rep := model.SysNetReport{
		Conntrack:      &model.ResourceQuota{Used: 90, Max: 100, Percent: 90},
		EphemeralPorts: &model.ResourceQuota{Used: 8000, Max: 10000, Percent: 80},
		Sockets:        model.SocketStates{States: map[string]int{"CLOSE_WAIT": 250, "SYN_RECV": 300}},
		Deltas: model.KernelDeltas{
			TCPOutSegs: 1000, TCPRetransSegs: 60, TCPRetransPercent: 6, ListenOverflows: 2,
			SoftnetDropped: 5, TCPSynRetrans: 3, TCPActiveOpens: 10, TCPTimeouts: 6,
		},
		Interfaces: []model.IfaceDelta{{Name: "eth0", MulticastPPS: 1200, RxPPS: 16000}},
		TopRetransPeers: []model.PeerRetransStat{
			{Remote: "10.126.1.22:5555", Process: "adb(25162)", DeltaRetransCount: 55, DeltaRetransBytes: 79000, DeltaRetransPct: 12.5, RTTMs: 22.3},
		},
		TopConnIPs: []model.PeerConnCount{{IP: "192.0.2.10", Total: 120, Established: 110, TimeWait: 10}},
	}
	findings := EvaluateFindings(rep)
	codes := make(map[string]model.LanFinding)
	for _, f := range findings {
		codes[f.Code] = f
	}
	for _, want := range []string{
		"conntrack_critical", "ephemeral_ports_warn", "close_wait_high", "syn_recv_high",
		"peer_conn_high", "tcp_retrans_critical", "tcp_listen_overflow", "softnet_drop",
		"tcp_syn_retrans", "tcp_timeouts", "iface_multicast_storm", "iface_rx_pps_high",
	} {
		if _, ok := codes[want]; !ok {
			t.Fatalf("missing expected finding %q in %+v", want, findings)
		}
	}
	if !strings.Contains(codes["tcp_retrans_critical"].Detail, "10.126.1.22:5555[adb(25162)]") {
		t.Fatalf("expected peer attribution in critical finding, got: %s", codes["tcp_retrans_critical"].Detail)
	}
	if !strings.Contains(codes["tcp_retrans_critical"].Title, "局部单对端") {
		t.Fatalf("expected single-peer localized tag, got: %s", codes["tcp_retrans_critical"].Title)
	}

	// 低流量样本 14/275 (5.09%) 不吞并，降为 warn 并保留原始数字与归因
	low := model.SysNetReport{
		Deltas: model.KernelDeltas{TCPOutSegs: 275, TCPRetransSegs: 14, TCPRetransPercent: 5.09},
		TopRetransPeers: []model.PeerRetransStat{
			{Remote: "10.126.1.22:5555", Process: "adb(25162)", DeltaRetransCount: 12, DeltaRetransBytes: 17000, DeltaRetransPct: 9.1, RTTMs: 22.3},
		},
	}
	lowFindings := EvaluateFindings(low)
	if len(lowFindings) != 1 || lowFindings[0].Code != "tcp_retrans_burst_low_sample" || lowFindings[0].Severity != "warn" {
		t.Fatalf("expected low-sample burst warn (not swallowed), got %+v", lowFindings)
	}

	// 零重传窗口但存在历史高重传活跃连接 → info 保留可见性
	hist := model.SysNetReport{
		Deltas: model.KernelDeltas{TCPOutSegs: 500, TCPRetransSegs: 0, TCPRetransPercent: 0},
		TopRetransPeers: []model.PeerRetransStat{
			{Remote: "10.126.1.15:40427", Process: "adb(25162)", CumBytesSent: 290267327, CumRetransBytes: 6058205, CumRetransCount: 4322, CumRetransPct: 2.09, RTTMs: 18.0},
		},
	}
	histFindings := EvaluateFindings(hist)
	if len(histFindings) != 1 || histFindings[0].Code != "tcp_peer_retrans_history" || histFindings[0].Severity != "info" {
		t.Fatalf("expected historical peer info finding, got %+v", histFindings)
	}
}

func TestParseSSTcpInfoAndDiffPeers(t *testing.T) {
	s1 := `Recv-Q Send-Q Local Address:Port Peer Address:Port Process
0 0 172.17.0.11:53822 10.126.1.22:5555 users:(("adb",pid=25162,fd=18))
	 cubic rto:228 rtt:22.33/20.44 bytes_sent:500000 bytes_retrans:10000 segs_out:400 segs_in:200 retrans:0/10 rcv_ooopack:2
0 0 [::ffff:172.17.0.11]:5270 [::ffff:10.126.1.108]:49228 users:(("dotnet",pid=3123,fd=20))
	 cubic rto:216 rtt:12.5/12.1 bytes_sent:700000 bytes_retrans:5000 segs_out:900 segs_in:700 retrans:0/4
`
	s2 := `Recv-Q Send-Q Local Address:Port Peer Address:Port Process
0 0 172.17.0.11:53822 10.126.1.22:5555 users:(("adb",pid=25162,fd=18))
	 cubic rto:228 rtt:25.1/19.2 bytes_sent:520000 bytes_retrans:14000 segs_out:420 segs_in:210 retrans:0/14 rcv_ooopack:3 reord_seen:1
0 0 [::ffff:172.17.0.11]:5270 [::ffff:10.126.1.108]:49228 users:(("dotnet",pid=3123,fd=20))
	 cubic rto:216 rtt:12.5/12.1 bytes_sent:710000 bytes_retrans:5000 segs_out:910 segs_in:705 retrans:0/4
`
	peers := DiffSocketPeers(ParseSSTcpInfo(s1), ParseSSTcpInfo(s2), 8)
	if len(peers) != 2 {
		t.Fatalf("expected 2 peers, got %d", len(peers))
	}
	if peers[0].RemoteIP != "10.126.1.22" || peers[0].Process != "adb(25162)" || peers[0].DeltaRetransCount != 4 || peers[0].DeltaRetransBytes != 4000 || peers[0].RcvOooPack != 3 {
		t.Fatalf("unexpected top peer: %+v", peers[0])
	}
	if peers[1].RemoteIP != "10.126.1.108" || peers[1].RemotePort != 49228 || peers[1].DeltaRetransCount != 0 {
		t.Fatalf("unexpected second peer (IPv4-mapped IPv6 normalization): %+v", peers[1])
	}
}

func TestParseProcNetTCPPeers(t *testing.T) {
	tcp6 := `  sl  local_address                         remote_address                        st
   0: 00000000000000000000000000000000:1496 00000000000000000000000000000000:0000 0A
   1: 0000000000000000FFFF00000B0011AC:1496 0000000000000000FFFF00004D017E0A:C044 01
   2: 0000000000000000FFFF00000B0011AC:1496 0000000000000000FFFF00004D017E0A:C045 06
   3: 0000000000000000FFFF00000B0011AC:1496 0000000000000000FFFF00004D017E0A:C046 08
`
	agg := make(map[string]*model.PeerConnCount)
	ParseProcNetTCPPeers(tcp6, agg)
	got := agg["10.126.1.77"]
	if got == nil || got.Total != 3 || got.Established != 1 || got.TimeWait != 1 || got.CloseWait != 1 {
		t.Fatalf("unexpected tcp6 peer aggregation: %+v", agg)
	}
}
