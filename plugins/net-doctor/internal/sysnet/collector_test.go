package sysnet

import (
	"testing"

	"linuxwebtool.local/net-doctor/internal/model"
)

func TestParseKVStatsAndDiff(t *testing.T) {
	s1 := `Tcp: RtoAlgorithm OutSegs RetransSegs AttemptFails EstabResets
Tcp: 1 1000 10 1 2
Udp: InErrors RcvbufErrors
Udp: 0 0
`
	s2 := `Tcp: RtoAlgorithm OutSegs RetransSegs AttemptFails EstabResets
Tcp: 1 1200 22 3 5
Udp: InErrors RcvbufErrors
Udp: 2 1
`
	n1 := `TcpExt: ListenOverflows ListenDrops TCPBacklogDrop TCPAbortOnMemory TCPMemoryPressures TCPSynRetrans TCPTimeouts
TcpExt: 0 0 0 0 0 0 0
`
	n2 := `TcpExt: ListenOverflows ListenDrops TCPBacklogDrop TCPAbortOnMemory TCPMemoryPressures TCPSynRetrans TCPTimeouts
TcpExt: 3 4 0 0 1 2 5
`
	d := diffKernelCounters(ParseKVStats(s1), ParseKVStats(s2), ParseKVStats(n1), ParseKVStats(n2))
	if d.TCPOutSegs != 200 || d.TCPRetransSegs != 12 || d.TCPRetransPercent != 6 {
		t.Fatalf("unexpected TCP deltas: %+v", d)
	}
	if d.ListenOverflows != 3 || d.UDPRcvbufErrors != 1 {
		t.Fatalf("unexpected overflow/udp deltas: %+v", d)
	}
}

func TestEvaluateFindings(t *testing.T) {
	rep := model.SysNetReport{
		Conntrack:      &model.ResourceQuota{Used: 90, Max: 100, Percent: 90},
		EphemeralPorts: &model.ResourceQuota{Used: 8000, Max: 10000, Percent: 80},
		Sockets:        model.SocketStates{States: map[string]int{"CLOSE_WAIT": 250, "SYN_RECV": 300}},
		Deltas:         model.KernelDeltas{TCPOutSegs: 100, TCPRetransSegs: 6, TCPRetransPercent: 6, ListenOverflows: 2},
	}
	findings := EvaluateFindings(rep)
	codes := make(map[string]bool)
	for _, f := range findings {
		codes[f.Code] = true
	}
	for _, want := range []string{"conntrack_critical", "ephemeral_ports_warn", "close_wait_high", "syn_recv_high", "tcp_retrans_critical", "tcp_listen_overflow"} {
		if !codes[want] {
			t.Fatalf("missing expected finding %q in %+v", want, findings)
		}
	}
}
