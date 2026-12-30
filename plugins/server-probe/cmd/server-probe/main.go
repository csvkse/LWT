package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"lwt/shared/lwtkit"
)

type HostMetrics struct {
	HostID          string    `json:"hostId"`
	Name            string    `json:"name"`
	LwtRemoteHostID string    `json:"lwtRemoteHostId,omitempty"`
	Platform        string    `json:"platform"`
	Arch            string    `json:"arch"`
	Mode            string    `json:"mode"`
	CPUPercent      float64   `json:"cpuPercent"`
	MemPercent      float64   `json:"memPercent"`
	DiskPercent     float64   `json:"diskPercent"`
	Load1           float64   `json:"load1"`
	State           string    `json:"state"`
	LastMessage     string    `json:"lastMessage,omitempty"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

type ProbeNode struct {
	ID              string
	Name            string
	LwtRemoteHostID string
	Platform        string
	Arch            string
	Mode            string
	FSM             *lwtkit.TargetStateMachine
	Latest          HostMetrics
}

type cpuSample struct {
	total uint64
	idle  uint64
	valid bool
}

type ProbeServer struct {
	mu           sync.RWMutex
	nodes        map[string]*ProbeNode
	history      *lwtkit.MetricRing
	broker       *lwtkit.LwtBrokerClient
	notify       *lwtkit.NotifyClient
	sse          *lwtkit.SSEHub
	stateDir     string
	lastLocalCPU cpuSample
}

func normalizePlatform(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return "unknown"
	}
	switch {
	case strings.HasPrefix(s, "linux") || strings.Contains(s, "android"):
		return "linux"
	case strings.HasPrefix(s, "darwin") || s == "macos" || s == "osx":
		return "darwin"
	case strings.HasPrefix(s, "freebsd"):
		return "freebsd"
	case strings.HasPrefix(s, "windows") || strings.HasPrefix(s, "mingw") || strings.HasPrefix(s, "msys") || strings.HasPrefix(s, "cygwin"):
		return "windows"
	default:
		return s
	}
}

func normalizeArch(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return "unknown"
	}
	switch s {
	case "x86_64", "amd64", "x64":
		return "amd64"
	case "aarch64", "arm64", "armv8", "armv8l", "arm64v8":
		return "arm64"
	case "i386", "i486", "i586", "i686", "x86", "386":
		return "386"
	case "armv7l", "armv6l", "armv7", "armhf", "arm":
		return "arm"
	case "riscv64":
		return "riscv64"
	default:
		if strings.HasPrefix(s, "aarch64") || strings.HasPrefix(s, "arm64") {
			return "arm64"
		}
		if strings.HasPrefix(s, "arm") {
			return "arm"
		}
		return s
	}
}

func clampPercent(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return math.Round(v*100) / 100
}

func maxFloat(vals ...float64) float64 {
	var m float64
	for _, v := range vals {
		if v > m {
			m = v
		}
	}
	return m
}

func readProcStatCPU() cpuSample {
	raw, err := os.ReadFile("/proc/stat")
	if err != nil {
		return cpuSample{}
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.HasPrefix(line, "cpu ") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 5 {
			return cpuSample{}
		}
		var total, idle uint64
		for i := 1; i < len(fields); i++ {
			v, err := strconv.ParseUint(fields[i], 10, 64)
			if err != nil {
				continue
			}
			total += v
			if i == 4 || i == 5 {
				idle += v
			}
		}
		return cpuSample{total: total, idle: idle, valid: total > 0}
	}
	return cpuSample{}
}

func calcCPUPercent(prev, curr cpuSample) (float64, bool) {
	if !prev.valid || !curr.valid || curr.total <= prev.total {
		return 0, false
	}
	totalDelta := curr.total - prev.total
	var idleDelta uint64
	if curr.idle >= prev.idle {
		idleDelta = curr.idle - prev.idle
	}
	if idleDelta > totalDelta {
		idleDelta = totalDelta
	}
	busy := float64(totalDelta - idleDelta)
	return clampPercent(busy / float64(totalDelta) * 100), true
}

func readDiskPercent(path string) float64 {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil || st.Blocks == 0 {
		return 0
	}
	var used uint64
	if st.Blocks > st.Bfree {
		used = st.Blocks - st.Bfree
	}
	denom := used + st.Bavail
	if denom == 0 {
		denom = st.Blocks
	}
	return clampPercent(float64(used) / float64(denom) * 100)
}

func NewProbeServer(stateDir string) *ProbeServer {
	s := &ProbeServer{
		nodes:    make(map[string]*ProbeNode),
		history:  lwtkit.NewMetricRing(120),
		broker:   lwtkit.NewLwtBrokerClientFromEnv(),
		notify:   lwtkit.NewNotifyClient("server-probe"),
		sse:      lwtkit.NewSSEHub(),
		stateDir: stateDir,
	}
	var saved []HostMetrics
	_ = lwtkit.LoadJSON(filepath.Join(stateDir, "nodes.json"), &saved)
	for _, m := range saved {
		m.Platform = normalizePlatform(m.Platform)
		m.Arch = normalizeArch(m.Arch)
		s.nodes[m.HostID] = &ProbeNode{
			ID:              m.HostID,
			Name:            m.Name,
			LwtRemoteHostID: m.LwtRemoteHostID,
			Platform:        m.Platform,
			Arch:            m.Arch,
			Mode:            m.Mode,
			FSM:             lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig()),
			Latest:          m,
		}
	}
	if _, ok := s.nodes["local"]; !ok {
		s.nodes["local"] = &ProbeNode{
			ID:       "local",
			Name:     "Local LWT Host",
			Platform: normalizePlatform(runtime.GOOS),
			Arch:     normalizeArch(runtime.GOARCH),
			Mode:     "local",
			FSM:      lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig()),
		}
	} else {
		s.nodes["local"].Platform = normalizePlatform(runtime.GOOS)
		s.nodes["local"].Arch = normalizeArch(runtime.GOARCH)
	}
	return s
}

func (s *ProbeServer) persist() {
	_ = lwtkit.AtomicSaveJSON(filepath.Join(s.stateDir, "nodes.json"), s.snapshotNodes())
}

func (s *ProbeServer) syncLwtRemoteHosts(ctx context.Context) {
	hosts, err := s.broker.ListRemoteHosts(ctx)
	if err != nil {
		return
	}
	seen := map[string]bool{"local": true}
	s.mu.Lock()
	for _, h := range hosts {
		id := "lwt-" + h.Id
		seen[id] = true
		if _, exists := s.nodes[id]; !exists {
			s.nodes[id] = &ProbeNode{
				ID:              id,
				Name:            h.Name,
				LwtRemoteHostID: h.Id,
				Platform:        "unknown",
				Arch:            "unknown",
				Mode:            "agentless-ssh",
				FSM:             lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig()),
			}
		}
	}
	for id, node := range s.nodes {
		if node.LwtRemoteHostID != "" && !seen[id] {
			node.FSM.MarkOrphaned("LWT RemoteHost removed")
		}
	}
	s.mu.Unlock()
	s.persist()
}

func (s *ProbeServer) pollLocalNode(ctx context.Context) {
	var load1, cpuPct, memPct float64
	if raw, err := os.ReadFile("/proc/loadavg"); err == nil {
		if f := strings.Fields(string(raw)); len(f) > 0 {
			load1, _ = strconv.ParseFloat(f[0], 64)
		}
	}
	if raw, err := os.ReadFile("/proc/meminfo"); err == nil {
		var total, avail, freeMem, buffers, cached float64
		var hasAvail bool
		for _, line := range strings.Split(string(raw), "\n") {
			f := strings.Fields(line)
			if len(f) < 2 {
				continue
			}
			val, _ := strconv.ParseFloat(f[1], 64)
			switch {
			case strings.HasPrefix(line, "MemTotal:"):
				total = val
			case strings.HasPrefix(line, "MemAvailable:"):
				avail = val
				hasAvail = true
			case strings.HasPrefix(line, "MemFree:"):
				freeMem = val
			case strings.HasPrefix(line, "Buffers:"):
				buffers = val
			case strings.HasPrefix(line, "Cached:"):
				cached = val
			}
		}
		if total > 0 {
			if !hasAvail {
				avail = freeMem + buffers + cached
			}
			memPct = clampPercent((total - avail) / total * 100)
		}
	}

	s.mu.RLock()
	prevCPU := s.lastLocalCPU
	s.mu.RUnlock()

	if !prevCPU.valid {
		first := readProcStatCPU()
		if first.valid {
			select {
			case <-ctx.Done():
			case <-time.After(150 * time.Millisecond):
			}
			curr := readProcStatCPU()
			if pct, ok := calcCPUPercent(first, curr); ok {
				cpuPct = pct
			}
			if curr.valid {
				prevCPU = curr
			} else {
				prevCPU = first
			}
		}
	} else {
		curr := readProcStatCPU()
		if pct, ok := calcCPUPercent(prevCPU, curr); ok {
			cpuPct = pct
		}
		if curr.valid {
			prevCPU = curr
		}
	}

	diskPct := readDiskPercent("/")
	now := time.Now()

	s.mu.Lock()
	s.lastLocalCPU = prevCPU
	node, ok := s.nodes["local"]
	if ok {
		peak := maxFloat(cpuPct, memPct, diskPct)
		tr := node.FSM.Evaluate(lwtkit.SampleResult{Success: true, MetricVal: peak, Message: "local proc ok"})
		node.Platform = normalizePlatform(runtime.GOOS)
		node.Arch = normalizeArch(runtime.GOARCH)
		node.Latest = HostMetrics{
			HostID:      "local",
			Name:        node.Name,
			Platform:    node.Platform,
			Arch:        node.Arch,
			Mode:        "local",
			CPUPercent:  cpuPct,
			MemPercent:  memPct,
			DiskPercent: diskPct,
			Load1:       load1,
			State:       string(node.FSM.State()),
			UpdatedAt:   now,
		}
		s.mu.Unlock()
		s.history.Append("local", lwtkit.MetricPoint{Timestamp: now, Value1: load1, Value2: memPct, Value3: diskPct})
		s.handleTransition(ctx, node, tr)
		return
	}
	s.mu.Unlock()
}

const remoteSSHProbeCmd = `sh -c '
printf "OS=%s\n" "$(uname -s 2>/dev/null || echo unknown)"
printf "ARCH=%s\n" "$(uname -m 2>/dev/null || echo unknown)"
if [ -r /proc/loadavg ]; then
  awk "{printf \"LOAD=%s\\n\", \$1}" /proc/loadavg 2>/dev/null
elif command -v uptime >/dev/null 2>&1; then
  uptime 2>/dev/null | awk -F"load average[s]?: " "NF>1{split(\$2,a,\",\"); gsub(/^[ \\t]+/,\"\",a[1]); printf \"LOAD=%s\\n\", a[1]}"
fi
if [ -r /proc/meminfo ]; then
  awk "/^MemTotal:/{t=\$2} /^MemAvailable:/{a=\$2; ha=1} /^MemFree:/{f=\$2} /^Buffers:/{b=\$2} /^Cached:/{c=\$2} END{if(t>0){if(!ha) a=f+b+c; printf \"MEM=%.2f\\n\", (t-a)/t*100}}" /proc/meminfo 2>/dev/null
elif command -v free >/dev/null 2>&1; then
  free 2>/dev/null | awk "/Mem:/{if(\$2>0) printf \"MEM=%.2f\\n\", \$3/\$2*100}"
fi
(df -P / 2>/dev/null || df -P . 2>/dev/null) | awk "NR==2{gsub(\"%\",\"\",\$5); if(\$5 ~ /^[0-9.]+$/) printf \"DISK=%s\\n\", \$5}"
if [ -r /proc/stat ]; then
  c1=$(awk "/^cpu /{print \$2,\$3,\$4,\$5,\$6,\$7,\$8,\$9}" /proc/stat 2>/dev/null)
  sleep 0.2 2>/dev/null || sleep 1
  c2=$(awk "/^cpu /{print \$2,\$3,\$4,\$5,\$6,\$7,\$8,\$9}" /proc/stat 2>/dev/null)
  if [ -n "$c1" ] && [ -n "$c2" ]; then
    awk -v a="$c1" -v b="$c2" "BEGIN{na=split(a,x,\" \"); nb=split(b,y,\" \"); t1=0; t2=0; for(i=1;i<=na;i++) t1+=x[i]; for(i=1;i<=nb;i++) t2+=y[i]; i1=x[4]+x[5]; i2=y[4]+y[5]; dt=t2-t1; di=i2-i1; if(dt>0){if(di<0) di=0; if(di>dt) di=dt; printf \"CPU=%.2f\\n\", (dt-di)/dt*100}}"
  fi
fi
'`

type sshProbeSample struct {
	load1    float64
	memPct   float64
	diskPct  float64
	cpuPct   float64
	platform string
	arch     string
	hasAny   bool
}

func parseTaggedProbeOutput(stdout string) sshProbeSample {
	var out sshProbeSample
	for _, rawLine := range strings.Split(stdout, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		idx := strings.IndexByte(line, '=')
		if idx <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:idx])
		val := strings.TrimSpace(line[idx+1:])
		if val == "" {
			continue
		}
		switch key {
		case "LOAD":
			if v, err := strconv.ParseFloat(val, 64); err == nil && !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 {
				out.load1 = v
				out.hasAny = true
			}
		case "MEM":
			val = strings.TrimSuffix(val, "%")
			if v, err := strconv.ParseFloat(val, 64); err == nil {
				out.memPct = clampPercent(v)
				out.hasAny = true
			}
		case "DISK":
			val = strings.TrimSuffix(val, "%")
			if v, err := strconv.ParseFloat(val, 64); err == nil {
				out.diskPct = clampPercent(v)
				out.hasAny = true
			}
		case "CPU":
			val = strings.TrimSuffix(val, "%")
			if v, err := strconv.ParseFloat(val, 64); err == nil {
				out.cpuPct = clampPercent(v)
				out.hasAny = true
			}
		case "OS":
			if p := normalizePlatform(val); p != "unknown" {
				out.platform = p
				out.hasAny = true
			}
		case "ARCH":
			if a := normalizeArch(val); a != "unknown" {
				out.arch = a
				out.hasAny = true
			}
		}
	}
	return out
}

func (s *ProbeServer) pollAgentlessNodes(ctx context.Context) {
	s.mu.RLock()
	targets := make([]*ProbeNode, 0, len(s.nodes))
	for _, n := range s.nodes {
		if n.Mode == "agentless-ssh" && n.LwtRemoteHostID != "" {
			targets = append(targets, n)
		}
	}
	s.mu.RUnlock()

	for _, n := range targets {
		if n.FSM.ShouldSkipProbe(time.Now()) {
			continue
		}
		start := time.Now()
		res, err := s.broker.ExecRemote(ctx, n.LwtRemoteHostID, remoteSSHProbeCmd, 15)
		latency := time.Since(start).Milliseconds()

		if err != nil || res == nil || res.ExitCode != 0 {
			msg := fmt.Sprintf("ssh probe failed: %v", err)
			if res != nil && res.StdErr != "" {
				msg = strings.TrimSpace(res.StdErr)
			}
			tr := n.FSM.Evaluate(lwtkit.SampleResult{Success: false, LatencyMs: latency, Message: msg})
			s.handleTransition(ctx, n, tr)
			continue
		}

		sample := parseTaggedProbeOutput(res.StdOut)
		if !sample.hasAny {
			tr := n.FSM.Evaluate(lwtkit.SampleResult{Success: false, LatencyMs: latency, Message: "ssh probe returned no tagged metrics"})
			s.handleTransition(ctx, n, tr)
			continue
		}

		peak := maxFloat(sample.cpuPct, sample.memPct, sample.diskPct)
		tr := n.FSM.Evaluate(lwtkit.SampleResult{Success: true, MetricVal: peak, LatencyMs: latency, Message: "ok"})
		now := time.Now()
		s.mu.Lock()
		if sample.platform != "" {
			n.Platform = sample.platform
		} else if n.Platform == "" {
			n.Platform = "unknown"
		}
		if sample.arch != "" {
			n.Arch = sample.arch
		} else if n.Arch == "" {
			n.Arch = "unknown"
		}
		n.Latest = HostMetrics{
			HostID:          n.ID,
			Name:            n.Name,
			LwtRemoteHostID: n.LwtRemoteHostID,
			Platform:        n.Platform,
			Arch:            n.Arch,
			Mode:            n.Mode,
			CPUPercent:      sample.cpuPct,
			MemPercent:      sample.memPct,
			DiskPercent:     sample.diskPct,
			Load1:           sample.load1,
			State:           string(n.FSM.State()),
			UpdatedAt:       now,
		}
		s.mu.Unlock()
		s.history.Append(n.ID, lwtkit.MetricPoint{Timestamp: now, Value1: sample.load1, Value2: sample.memPct, Value3: sample.diskPct})
		s.handleTransition(ctx, n, tr)
	}
	s.persist()
}

func (s *ProbeServer) handleTransition(ctx context.Context, n *ProbeNode, tr lwtkit.StateTransition) {
	if tr.ShouldAlert {
		sev := "warning"
		if tr.To == lwtkit.StateUnhealthy {
			sev = "critical"
		} else if tr.To == lwtkit.StateHealthy {
			sev = "info"
		}
		_ = s.notify.SendAlert(ctx, sev,
			fmt.Sprintf("[server-probe] %s -> %s", n.Name, tr.To),
			fmt.Sprintf("Host %s transitioned from %s to %s: %s", n.Name, tr.From, tr.To, tr.Reason),
			"server-probe:"+n.ID+":"+string(tr.To))
	}
	s.sse.Broadcast("metrics", s.snapshotNodes())
}

func (s *ProbeServer) snapshotNodes() []HostMetrics {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]HostMetrics, 0, len(s.nodes))
	for _, n := range s.nodes {
		m := n.Latest
		m.HostID = n.ID
		m.Name = n.Name
		m.LwtRemoteHostID = n.LwtRemoteHostID
		m.Platform = n.Platform
		m.Arch = n.Arch
		m.Mode = n.Mode
		m.State = string(n.FSM.State())
		out = append(out, m)
	}
	return out
}

func (s *ProbeServer) handleIngest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		http.Error(w, "read error", http.StatusBadRequest)
		return
	}
	var batch []HostMetrics
	trimmed := strings.TrimSpace(string(body))
	if strings.HasPrefix(trimmed, "[") {
		if err := json.Unmarshal(body, &batch); err != nil {
			http.Error(w, "invalid batch payload", http.StatusBadRequest)
			return
		}
	} else {
		var single HostMetrics
		if err := json.Unmarshal(body, &single); err != nil || single.HostID == "" {
			http.Error(w, "invalid metrics payload", http.StatusBadRequest)
			return
		}
		batch = []HostMetrics{single}
	}

	var lastState string
	for _, m := range batch {
		if m.HostID == "" {
			continue
		}
		m.Mode = "push-agent"
		m.CPUPercent = clampPercent(m.CPUPercent)
		m.MemPercent = clampPercent(m.MemPercent)
		m.DiskPercent = clampPercent(m.DiskPercent)
		normPlatform := normalizePlatform(m.Platform)
		normArch := normalizeArch(m.Arch)
		trimmedName := strings.TrimSpace(m.Name)
		if m.UpdatedAt.IsZero() {
			m.UpdatedAt = time.Now()
		}
		s.mu.Lock()
		node, exists := s.nodes[m.HostID]
		if !exists {
			name := trimmedName
			if name == "" {
				name = m.HostID
			}
			node = &ProbeNode{
				ID:       m.HostID,
				Name:     name,
				Platform: normPlatform,
				Arch:     normArch,
				Mode:     "push-agent",
				FSM:      lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig()),
			}
			s.nodes[m.HostID] = node
		} else {
			if trimmedName != "" {
				node.Name = trimmedName
			}
			if normPlatform != "unknown" {
				node.Platform = normPlatform
			} else if node.Platform == "" {
				node.Platform = "unknown"
			}
			if normArch != "unknown" {
				node.Arch = normArch
			} else if node.Arch == "" {
				node.Arch = "unknown"
			}
		}
		peak := maxFloat(m.CPUPercent, m.MemPercent, m.DiskPercent)
		tr := node.FSM.Evaluate(lwtkit.SampleResult{Success: true, MetricVal: peak, Message: "agent push", ObservedAt: m.UpdatedAt})
		m.Name = node.Name
		m.Platform = node.Platform
		m.Arch = node.Arch
		m.State = string(node.FSM.State())
		lastState = m.State
		node.Latest = m
		s.mu.Unlock()

		s.history.Append(m.HostID, lwtkit.MetricPoint{Timestamp: m.UpdatedAt, Value1: m.Load1, Value2: m.MemPercent, Value3: m.DiskPercent})
		s.handleTransition(r.Context(), node, tr)
	}
	s.persist()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "ingested": len(batch), "state": lastState})
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "serve" {
		os.Args = append(os.Args[:1], os.Args[2:]...)
	}
	listen := flag.String("listen", "127.0.0.1:18131", "listen address")
	stateDir := flag.String("state-dir", "./storage", "state directory")
	flag.Parse()

	_ = os.MkdirAll(*stateDir, 0o755)
	srv := NewProbeServer(*stateDir)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go func() {
		srv.pollLocalNode(ctx)
		srv.syncLwtRemoteHosts(ctx)
		srv.pollAgentlessNodes(ctx)
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				srv.pollLocalNode(ctx)
				srv.syncLwtRemoteHosts(ctx)
				srv.pollAgentlessNodes(ctx)
			}
		}
	}()

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "plugin": "server-probe"})
	})
	mux.HandleFunc("/api/nodes", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(srv.snapshotNodes())
	})
	mux.HandleFunc("/api/nodes/", func(w http.ResponseWriter, r *http.Request) {
		path := strings.TrimPrefix(r.URL.Path, "/api/nodes/")
		parts := strings.Split(path, "/")
		if len(parts) == 2 && parts[1] == "history" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(srv.history.Query(parts[0]))
			return
		}
		if len(parts) == 2 && parts[1] == "install-agent" && r.Method == http.MethodPost {
			srv.mu.RLock()
			node, ok := srv.nodes[parts[0]]
			srv.mu.RUnlock()
			if !ok || node.LwtRemoteHostID == "" {
				http.Error(w, "node not backed by LWT RemoteHost", http.StatusBadRequest)
				return
			}
			res, err := srv.broker.ExecRemote(r.Context(), node.LwtRemoteHostID, "uname -s -m && which systemctl || true", 15)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadGateway)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "probe": strings.TrimSpace(res.StdOut)})
			return
		}
		http.NotFound(w, r)
	})
	mux.HandleFunc("/api/remote-hosts", func(w http.ResponseWriter, r *http.Request) {
		hosts, err := srv.broker.ListRemoteHosts(r.Context())
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(hosts)
	})
	mux.HandleFunc("/api/agent/ingest", srv.handleIngest)
	mux.Handle("/api/events/sse", srv.sse)

	uiDir := filepath.Join(filepath.Dir(os.Args[0]), "ui")
	if _, err := os.Stat(uiDir); err != nil {
		uiDir = "ui"
	}
	mux.Handle("/", http.FileServer(http.Dir(uiDir)))

	log.Printf("[server-probe] listening on %s", *listen)
	log.Fatal(http.ListenAndServe(*listen, mux))
}
