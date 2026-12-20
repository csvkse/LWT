package sysnet

import (
	"bufio"
	"context"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

type socketPeerSample struct {
	local       string
	remote      string
	remoteIP    string
	remotePort  int
	process     string
	segsOut     uint64
	bytesSent   uint64
	bytesRetran uint64
	retransTot  uint64
	rttMs       float64
	rttVarMs    float64
	rcvOooPack  uint64
	reordSeen   uint64
}

var (
	reSegsOut     = regexp.MustCompile(`\bsegs_out:(\d+)`)
	reBytesSent   = regexp.MustCompile(`\bbytes_sent:(\d+)`)
	reBytesRetran = regexp.MustCompile(`\bbytes_retrans:(\d+)`)
	reRetransPair = regexp.MustCompile(`\bretrans:(\d+)/(\d+)`)
	reRTTPair     = regexp.MustCompile(`\brtt:([0-9.]+)/([0-9.]+)`)
	reRcvOoo      = regexp.MustCompile(`\brcv_ooopack:(\d+)`)
	reReordSeen   = regexp.MustCompile(`\breord_seen:(\d+)`)
	reProcUser    = regexp.MustCompile(`users:\(\("([^"]+)",pid=(\d+)`)
)

// ReadSoftnetStat aggregates dropped and time_squeeze counters across all CPUs from /proc/net/softnet_stat.
func ReadSoftnetStat(path string) (dropped, timeSqueeze uint64) {
	f, err := os.Open(path)
	if err != nil {
		return 0, 0
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 3 {
			continue
		}
		if v, err := strconv.ParseUint(fields[1], 16, 64); err == nil {
			dropped += v
		}
		if v, err := strconv.ParseUint(fields[2], 16, 64); err == nil {
			timeSqueeze += v
		}
	}
	return dropped, timeSqueeze
}

// ParseSSTcpInfo parses `ss -tinp state established` output into per-socket counters.
func ParseSSTcpInfo(output string) map[string]socketPeerSample {
	out := make(map[string]socketPeerSample)
	lines := strings.Split(output, "\n")
	for i := 0; i < len(lines); i++ {
		hdr := strings.TrimSpace(lines[i])
		if hdr == "" || strings.HasPrefix(hdr, "Recv-Q") || strings.HasPrefix(hdr, "State") {
			continue
		}
		if strings.HasPrefix(lines[i], "\t") || strings.HasPrefix(lines[i], " ") {
			continue
		}
		fields := strings.Fields(hdr)
		if len(fields) < 4 {
			continue
		}
		local := fields[2]
		remote := fields[3]
		procTail := strings.Join(fields[4:], " ")
		if !strings.Contains(remote, ":") {
			continue
		}
		info := ""
		if i+1 < len(lines) && (strings.HasPrefix(lines[i+1], "\t") || strings.HasPrefix(lines[i+1], " ")) {
			info = strings.TrimSpace(lines[i+1])
			i++
		}
		rip, rport := splitHostPortClean(remote)
		proc := ""
		if m := reProcUser.FindStringSubmatch(procTail); m != nil {
			proc = fmt.Sprintf("%s(%s)", m[1], m[2])
		}
		s := socketPeerSample{
			local:       local,
			remote:      remote,
			remoteIP:    rip,
			remotePort:  rport,
			process:     proc,
			segsOut:     matchU64(reSegsOut, info),
			bytesSent:   matchU64(reBytesSent, info),
			bytesRetran: matchU64(reBytesRetran, info),
			rcvOooPack:  matchU64(reRcvOoo, info),
			reordSeen:   matchU64(reReordSeen, info),
		}
		if m := reRetransPair.FindStringSubmatch(info); m != nil {
			s.retransTot = parseU64(m[2])
		}
		if m := reRTTPair.FindStringSubmatch(info); m != nil {
			s.rttMs, _ = strconv.ParseFloat(m[1], 64)
			s.rttVarMs, _ = strconv.ParseFloat(m[2], 64)
			s.rttMs = round2(s.rttMs)
			s.rttVarMs = round2(s.rttVarMs)
		}
		key := local + "->" + remote
		out[key] = s
	}
	return out
}

// DiffSocketPeers computes per-socket retransmission deltas and ranks active offenders ahead of historical ones.
func DiffSocketPeers(before, after map[string]socketPeerSample, limit int) []model.PeerRetransStat {
	if limit <= 0 {
		limit = 8
	}
	var list []model.PeerRetransStat
	for k, cur := range after {
		prev, hadPrev := before[k]
		var dSegs, dSent, dRetB, dRetC uint64
		if hadPrev {
			dSegs = subU64(cur.segsOut, prev.segsOut)
			dSent = subU64(cur.bytesSent, prev.bytesSent)
			dRetB = subU64(cur.bytesRetran, prev.bytesRetran)
			dRetC = subU64(cur.retransTot, prev.retransTot)
		}
		if dRetC == 0 && dRetB == 0 && cur.bytesRetran == 0 && cur.retransTot == 0 {
			continue
		}
		st := model.PeerRetransStat{
			Local:             cur.local,
			Remote:            cur.remote,
			RemoteIP:          cur.remoteIP,
			RemotePort:        cur.remotePort,
			Process:           cur.process,
			DeltaSegsOut:      dSegs,
			DeltaBytesSent:    dSent,
			DeltaRetransBytes: dRetB,
			DeltaRetransCount: dRetC,
			CumBytesSent:      cur.bytesSent,
			CumRetransBytes:   cur.bytesRetran,
			CumRetransCount:   cur.retransTot,
			RTTMs:             cur.rttMs,
			RTTVarMs:          cur.rttVarMs,
			RcvOooPack:        cur.rcvOooPack,
			ReordSeen:         cur.reordSeen,
		}
		if dSegs > 0 && dRetC > 0 {
			st.DeltaRetransPct = round2(float64(dRetC) / float64(dSegs) * 100)
		} else if dSent > 0 && dRetB > 0 {
			st.DeltaRetransPct = round2(float64(dRetB) / float64(dSent) * 100)
		}
		if cur.bytesSent > 0 && cur.bytesRetran > 0 {
			st.CumRetransPct = round2(float64(cur.bytesRetran) / float64(cur.bytesSent) * 100)
		}
		list = append(list, st)
	}
	sort.Slice(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if a.DeltaRetransCount != b.DeltaRetransCount {
			return a.DeltaRetransCount > b.DeltaRetransCount
		}
		if a.DeltaRetransBytes != b.DeltaRetransBytes {
			return a.DeltaRetransBytes > b.DeltaRetransBytes
		}
		if a.CumRetransBytes != b.CumRetransBytes {
			return a.CumRetransBytes > b.CumRetransBytes
		}
		if a.CumRetransCount != b.CumRetransCount {
			return a.CumRetransCount > b.CumRetransCount
		}
		return a.Remote < b.Remote
	})
	if len(list) > limit {
		list = list[:limit]
	}
	return list
}

func captureSSSnapshot(ctx context.Context) (map[string]socketPeerSample, bool) {
	ssPath, err := exec.LookPath("ss")
	if err != nil {
		return nil, false
	}
	tctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(tctx, ssPath, "-tinp", "state", "established").Output()
	if err != nil {
		return nil, false
	}
	return ParseSSTcpInfo(string(out)), true
}

// ParseProcNetTCPPeers accumulates connection counts grouped by remote IP across all TCP states.
func ParseProcNetTCPPeers(content string, dst map[string]*model.PeerConnCount) {
	sc := bufio.NewScanner(strings.NewReader(content))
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
		stateHex := fields[3]
		if stateHex == "0A" { // LISTEN has no peer
			continue
		}
		ipHex, _, ok := strings.Cut(fields[2], ":")
		if !ok {
			continue
		}
		ip := parseProcHexIP(ipHex)
		if ip == "" || ip == "0.0.0.0" || ip == "::" {
			continue
		}
		entry, exists := dst[ip]
		if !exists {
			entry = &model.PeerConnCount{IP: ip}
			dst[ip] = entry
		}
		entry.Total++
		switch stateHex {
		case "01":
			entry.Established++
		case "02":
			entry.SynSent++
		case "03":
			entry.SynRecv++
		case "06":
			entry.TimeWait++
		case "08":
			entry.CloseWait++
		default:
			entry.Other++
		}
	}
}

// ReadTopConnIPs returns the top remote IPs by total TCP socket count across /proc/net/tcp and tcp6.
func ReadTopConnIPs(limit int) []model.PeerConnCount {
	if limit <= 0 {
		limit = 8
	}
	agg := make(map[string]*model.PeerConnCount)
	for _, p := range []string{"/proc/net/tcp", "/proc/net/tcp6"} {
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		ParseProcNetTCPPeers(string(data), agg)
	}
	list := make([]model.PeerConnCount, 0, len(agg))
	for _, v := range agg {
		list = append(list, *v)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].Total != list[j].Total {
			return list[i].Total > list[j].Total
		}
		return list[i].IP < list[j].IP
	})
	if len(list) > limit {
		list = list[:limit]
	}
	return list
}

func splitHostPortClean(addr string) (string, int) {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		idx := strings.LastIndex(addr, ":")
		if idx <= 0 {
			return addr, 0
		}
		host = addr[:idx]
		portStr = addr[idx+1:]
	}
	host = strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")
	host = strings.TrimPrefix(host, "::ffff:")
	port, _ := strconv.Atoi(portStr)
	return host, port
}

func parseProcHexIP(h string) string {
	switch len(h) {
	case 8:
		b, err := hex.DecodeString(h)
		if err != nil || len(b) != 4 {
			return ""
		}
		return net.IPv4(b[3], b[2], b[1], b[0]).String()
	case 32:
		b, err := hex.DecodeString(h)
		if err != nil || len(b) != 16 {
			return ""
		}
		// Linux encodes IPv6 in 4 little-endian 32-bit words.
		var raw [16]byte
		for w := 0; w < 4; w++ {
			o := w * 4
			raw[o], raw[o+1], raw[o+2], raw[o+3] = b[o+3], b[o+2], b[o+1], b[o]
		}
		ip := net.IP(raw[:])
		if v4 := ip.To4(); v4 != nil {
			return v4.String()
		}
		return ip.String()
	default:
		return ""
	}
}

func matchU64(re *regexp.Regexp, s string) uint64 {
	m := re.FindStringSubmatch(s)
	if m == nil {
		return 0
	}
	return parseU64(m[1])
}
