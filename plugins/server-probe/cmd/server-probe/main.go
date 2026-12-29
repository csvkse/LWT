package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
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

type ProbeServer struct {
	mu       sync.RWMutex
	nodes    map[string]*ProbeNode
	history  *lwtkit.MetricRing
	broker   *lwtkit.LwtBrokerClient
	notify   *lwtkit.NotifyClient
	sse      *lwtkit.SSEHub
	stateDir string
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
			Platform: runtime.GOOS,
			Arch:     runtime.GOARCH,
			Mode:     "local",
			FSM:      lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig()),
		}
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
				Platform:        "linux",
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
	var load1, memPct float64
	if raw, err := os.ReadFile("/proc/loadavg"); err == nil {
		if f := strings.Fields(string(raw)); len(f) > 0 {
			load1, _ = strconv.ParseFloat(f[0], 64)
		}
	}
	if raw, err := os.ReadFile("/proc/meminfo"); err == nil {
		var total, avail float64
		for _, line := range strings.Split(string(raw), "\n") {
			f := strings.Fields(line)
			if len(f) < 2 {
				continue
			}
			val, _ := strconv.ParseFloat(f[1], 64)
			if strings.HasPrefix(line, "MemTotal:") {
				total = val
			} else if strings.HasPrefix(line, "MemAvailable:") {
				avail = val
			}
		}
		if total > 0 {
			memPct = (total - avail) / total * 100
		}
	}
	s.mu.Lock()
	node, ok := s.nodes["local"]
	if ok {
		tr := node.FSM.Evaluate(lwtkit.SampleResult{Success: true, MetricVal: memPct, Message: "local proc ok"})
		node.Latest = HostMetrics{
			HostID:     "local",
			Name:       node.Name,
			Platform:   node.Platform,
			Arch:       node.Arch,
			Mode:       "local",
			MemPercent: memPct,
			Load1:      load1,
			State:      string(node.FSM.State()),
			UpdatedAt:  time.Now(),
		}
		s.mu.Unlock()
		s.history.Append("local", lwtkit.MetricPoint{Timestamp: time.Now(), Value1: load1, Value2: memPct})
		s.handleTransition(ctx, node, tr)
		return
	}
	s.mu.Unlock()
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
		cmd := `awk '{print $1}' /proc/loadavg; free | awk '/Mem:/{printf "%.1f\n", $3/$2*100}'; df / | awk 'NR==2{gsub("%",""); print $5}'; uname -m`
		start := time.Now()
		res, err := s.broker.ExecRemote(ctx, n.LwtRemoteHostID, cmd, 15)
		latency := time.Since(start).Milliseconds()

		if err != nil || res.ExitCode != 0 {
			msg := fmt.Sprintf("ssh probe failed: %v", err)
			if res != nil && res.StdErr != "" {
				msg = strings.TrimSpace(res.StdErr)
			}
			tr := n.FSM.Evaluate(lwtkit.SampleResult{Success: false, LatencyMs: latency, Message: msg})
			s.handleTransition(ctx, n, tr)
			continue
		}

		lines := strings.Split(strings.TrimSpace(res.StdOut), "\n")
		var load1, memPct, diskPct float64
		arch := "amd64"
		if len(lines) >= 1 {
			load1, _ = strconv.ParseFloat(strings.TrimSpace(lines[0]), 64)
		}
		if len(lines) >= 2 {
			memPct, _ = strconv.ParseFloat(strings.TrimSpace(lines[1]), 64)
		}
		if len(lines) >= 3 {
			diskPct, _ = strconv.ParseFloat(strings.TrimSpace(lines[2]), 64)
		}
		if len(lines) >= 4 {
			arch = strings.TrimSpace(lines[3])
		}

		tr := n.FSM.Evaluate(lwtkit.SampleResult{Success: true, MetricVal: memPct, LatencyMs: latency, Message: "ok"})
		s.mu.Lock()
		n.Arch = arch
		n.Latest = HostMetrics{
			HostID:          n.ID,
			Name:            n.Name,
			LwtRemoteHostID: n.LwtRemoteHostID,
			Platform:        n.Platform,
			Arch:            arch,
			Mode:            n.Mode,
			MemPercent:      memPct,
			DiskPercent:     diskPct,
			Load1:           load1,
			State:           string(n.FSM.State()),
			UpdatedAt:       time.Now(),
		}
		s.mu.Unlock()
		s.history.Append(n.ID, lwtkit.MetricPoint{Timestamp: time.Now(), Value1: load1, Value2: memPct, Value3: diskPct})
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
		if m.UpdatedAt.IsZero() {
			m.UpdatedAt = time.Now()
		}
		s.mu.Lock()
		node, exists := s.nodes[m.HostID]
		if !exists {
			node = &ProbeNode{
				ID:       m.HostID,
				Name:     m.Name,
				Platform: m.Platform,
				Arch:     m.Arch,
				Mode:     "push-agent",
				FSM:      lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig()),
			}
			s.nodes[m.HostID] = node
		}
		peak := m.CPUPercent
		if m.MemPercent > peak {
			peak = m.MemPercent
		}
		tr := node.FSM.Evaluate(lwtkit.SampleResult{Success: true, MetricVal: peak, Message: "agent push", ObservedAt: m.UpdatedAt})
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
