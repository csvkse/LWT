package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"lwt/shared/lwtkit"
)

type ServiceTarget struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Type            string `json:"type"` // http, https-tls, tcp, dns, redis, postgres, mysql, systemd, docker
	Endpoint        string `json:"endpoint"`
	LwtRemoteHostID string `json:"lwtRemoteHostId,omitempty"`
	DependsOn       string `json:"dependsOn,omitempty"`
	State           string `json:"state"`
	LatencyMs       int64  `json:"latencyMs"`
	LastMessage     string `json:"lastMessage,omitempty"`
}

type ProbeStrategy interface {
	Protocol() string
	Execute(ctx context.Context, target ServiceTarget, broker *lwtkit.LwtBrokerClient) lwtkit.SampleResult
}

type HTTPProbeStrategy struct{ Client *http.Client }

func (HTTPProbeStrategy) Protocol() string { return "http" }
func (s HTTPProbeStrategy) Execute(ctx context.Context, t ServiceTarget, _ *lwtkit.LwtBrokerClient) lwtkit.SampleResult {
	start := time.Now()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, t.Endpoint, nil)
	if err != nil {
		return lwtkit.SampleResult{Success: false, Message: err.Error(), ObservedAt: time.Now()}
	}
	resp, err := s.Client.Do(req)
	lat := time.Since(start).Milliseconds()
	if err != nil {
		return lwtkit.SampleResult{Success: false, LatencyMs: lat, Message: err.Error(), ObservedAt: time.Now()}
	}
	_ = resp.Body.Close()
	ok := resp.StatusCode >= 200 && resp.StatusCode < 400
	return lwtkit.SampleResult{Success: ok, LatencyMs: lat, MetricVal: float64(lat), Message: resp.Status, ObservedAt: time.Now()}
}

type TLSCertProbeStrategy struct{}

func (TLSCertProbeStrategy) Protocol() string { return "https-tls" }
func (TLSCertProbeStrategy) Execute(ctx context.Context, t ServiceTarget, _ *lwtkit.LwtBrokerClient) lwtkit.SampleResult {
	start := time.Now()
	d := &tls.Dialer{NetDialer: &net.Dialer{Timeout: 5 * time.Second}}
	conn, err := d.DialContext(ctx, "tcp", t.Endpoint)
	lat := time.Since(start).Milliseconds()
	if err != nil {
		return lwtkit.SampleResult{Success: false, LatencyMs: lat, Message: err.Error(), ObservedAt: time.Now()}
	}
	defer conn.Close()
	tlsConn := conn.(*tls.Conn)
	certs := tlsConn.ConnectionState().PeerCertificates
	if len(certs) == 0 {
		return lwtkit.SampleResult{Success: false, LatencyMs: lat, Message: "no peer cert", ObservedAt: time.Now()}
	}
	days := int(time.Until(certs[0].NotAfter).Hours() / 24)
	return lwtkit.SampleResult{Success: days > 7, LatencyMs: lat, Message: fmt.Sprintf("cert expires in %d days", days), ObservedAt: time.Now()}
}

type TCPProbeStrategy struct{}

func (TCPProbeStrategy) Protocol() string { return "tcp" }
func (TCPProbeStrategy) Execute(ctx context.Context, t ServiceTarget, _ *lwtkit.LwtBrokerClient) lwtkit.SampleResult {
	start := time.Now()
	conn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "tcp", t.Endpoint)
	lat := time.Since(start).Milliseconds()
	if err != nil {
		return lwtkit.SampleResult{Success: false, LatencyMs: lat, Message: err.Error(), ObservedAt: time.Now()}
	}
	_ = conn.Close()
	return lwtkit.SampleResult{Success: true, LatencyMs: lat, MetricVal: float64(lat), Message: "tcp connected", ObservedAt: time.Now()}
}

type DNSProbeStrategy struct{}

func (DNSProbeStrategy) Protocol() string { return "dns" }
func (DNSProbeStrategy) Execute(ctx context.Context, t ServiceTarget, _ *lwtkit.LwtBrokerClient) lwtkit.SampleResult {
	start := time.Now()
	addrs, err := net.DefaultResolver.LookupHost(ctx, t.Endpoint)
	lat := time.Since(start).Milliseconds()
	if err != nil || len(addrs) == 0 {
		return lwtkit.SampleResult{Success: false, LatencyMs: lat, Message: fmt.Sprintf("dns failed: %v", err), ObservedAt: time.Now()}
	}
	return lwtkit.SampleResult{Success: true, LatencyMs: lat, Message: fmt.Sprintf("resolved %d addrs", len(addrs)), ObservedAt: time.Now()}
}

type RedisProbeStrategy struct{}

func (RedisProbeStrategy) Protocol() string { return "redis" }
func (RedisProbeStrategy) Execute(ctx context.Context, t ServiceTarget, _ *lwtkit.LwtBrokerClient) lwtkit.SampleResult {
	start := time.Now()
	conn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "tcp", t.Endpoint)
	if err != nil {
		return lwtkit.SampleResult{Success: false, LatencyMs: time.Since(start).Milliseconds(), Message: err.Error(), ObservedAt: time.Now()}
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	_, _ = conn.Write([]byte("*1\r\n$4\r\nPING\r\n"))
	line, err := bufio.NewReader(conn).ReadString('\n')
	lat := time.Since(start).Milliseconds()
	if err != nil || !strings.Contains(line, "PONG") {
		return lwtkit.SampleResult{Success: false, LatencyMs: lat, Message: fmt.Sprintf("redis err: %s %v", strings.TrimSpace(line), err), ObservedAt: time.Now()}
	}
	return lwtkit.SampleResult{Success: true, LatencyMs: lat, Message: "PONG", ObservedAt: time.Now()}
}

// PostgresProbeStrategy sends a PostgreSQL SSLRequest wire packet (8 bytes) and verifies S/N response.
type PostgresProbeStrategy struct{}

func (PostgresProbeStrategy) Protocol() string { return "postgres" }
func (PostgresProbeStrategy) Execute(ctx context.Context, t ServiceTarget, _ *lwtkit.LwtBrokerClient) lwtkit.SampleResult {
	start := time.Now()
	conn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "tcp", t.Endpoint)
	if err != nil {
		return lwtkit.SampleResult{Success: false, LatencyMs: time.Since(start).Milliseconds(), Message: err.Error(), ObservedAt: time.Now()}
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	// Length=8, SSLRequest code=80877103 (0x04d2162f)
	_, _ = conn.Write([]byte{0x00, 0x00, 0x00, 0x08, 0x04, 0xd2, 0x16, 0x2f})
	buf := make([]byte, 1)
	_, err = conn.Read(buf)
	lat := time.Since(start).Milliseconds()
	if err != nil || (buf[0] != 'S' && buf[0] != 'N') {
		return lwtkit.SampleResult{Success: false, LatencyMs: lat, Message: fmt.Sprintf("pg handshake failed: %v", err), ObservedAt: time.Now()}
	}
	return lwtkit.SampleResult{Success: true, LatencyMs: lat, Message: fmt.Sprintf("pg ready (ssl=%c)", buf[0]), ObservedAt: time.Now()}
}

// MySQLProbeStrategy reads the MySQL initial greeting packet (protocol v10).
type MySQLProbeStrategy struct{}

func (MySQLProbeStrategy) Protocol() string { return "mysql" }
func (MySQLProbeStrategy) Execute(ctx context.Context, t ServiceTarget, _ *lwtkit.LwtBrokerClient) lwtkit.SampleResult {
	start := time.Now()
	conn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "tcp", t.Endpoint)
	if err != nil {
		return lwtkit.SampleResult{Success: false, LatencyMs: time.Since(start).Milliseconds(), Message: err.Error(), ObservedAt: time.Now()}
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	buf := make([]byte, 32)
	n, err := conn.Read(buf)
	lat := time.Since(start).Milliseconds()
	if err != nil || n < 5 || buf[4] != 10 {
		return lwtkit.SampleResult{Success: false, LatencyMs: lat, Message: fmt.Sprintf("mysql handshake failed: %v", err), ObservedAt: time.Now()}
	}
	return lwtkit.SampleResult{Success: true, LatencyMs: lat, Message: "mysql v10 ready", ObservedAt: time.Now()}
}

type SystemdProbeStrategy struct{}

func (SystemdProbeStrategy) Protocol() string { return "systemd" }
func (SystemdProbeStrategy) Execute(ctx context.Context, t ServiceTarget, broker *lwtkit.LwtBrokerClient) lwtkit.SampleResult {
	start := time.Now()
	if t.LwtRemoteHostID == "" {
		return lwtkit.SampleResult{Success: false, Message: "lwtRemoteHostId required", ObservedAt: time.Now()}
	}
	res, err := broker.ExecRemote(ctx, t.LwtRemoteHostID, fmt.Sprintf("systemctl is-active %s", t.Endpoint), 10)
	lat := time.Since(start).Milliseconds()
	if err != nil {
		return lwtkit.SampleResult{Success: false, LatencyMs: lat, Message: err.Error(), ObservedAt: time.Now()}
	}
	out := strings.TrimSpace(res.StdOut)
	return lwtkit.SampleResult{Success: res.ExitCode == 0 && out == "active", LatencyMs: lat, Message: out, ObservedAt: time.Now()}
}

type DockerProbeStrategy struct{}

func (DockerProbeStrategy) Protocol() string { return "docker" }
func (DockerProbeStrategy) Execute(ctx context.Context, t ServiceTarget, broker *lwtkit.LwtBrokerClient) lwtkit.SampleResult {
	start := time.Now()
	if t.LwtRemoteHostID == "" {
		return lwtkit.SampleResult{Success: false, Message: "lwtRemoteHostId required", ObservedAt: time.Now()}
	}
	res, err := broker.ExecRemote(ctx, t.LwtRemoteHostID, fmt.Sprintf("docker inspect -f '{{.State.Running}}' %s", t.Endpoint), 10)
	lat := time.Since(start).Milliseconds()
	if err != nil {
		return lwtkit.SampleResult{Success: false, LatencyMs: lat, Message: err.Error(), ObservedAt: time.Now()}
	}
	out := strings.TrimSpace(res.StdOut)
	return lwtkit.SampleResult{Success: res.ExitCode == 0 && out == "true", LatencyMs: lat, Message: "running=" + out, ObservedAt: time.Now()}
}

type managedService struct {
	Target ServiceTarget
	FSM    *lwtkit.TargetStateMachine
}

type ServiceManager struct {
	mu         sync.RWMutex
	services   map[string]*managedService
	strategies map[string]ProbeStrategy
	broker     *lwtkit.LwtBrokerClient
	notify     *lwtkit.NotifyClient
	sse        *lwtkit.SSEHub
	stateDir   string
}

func NewServiceManager(stateDir string) *ServiceManager {
	sm := &ServiceManager{
		services:   make(map[string]*managedService),
		strategies: make(map[string]ProbeStrategy),
		broker:     lwtkit.NewLwtBrokerClientFromEnv(),
		notify:     lwtkit.NewNotifyClient("service-manager"),
		sse:        lwtkit.NewSSEHub(),
		stateDir:   stateDir,
	}
	sm.registerStrategy(HTTPProbeStrategy{Client: &http.Client{Timeout: 8 * time.Second}})
	sm.registerStrategy(TLSCertProbeStrategy{})
	sm.registerStrategy(TCPProbeStrategy{})
	sm.registerStrategy(DNSProbeStrategy{})
	sm.registerStrategy(RedisProbeStrategy{})
	sm.registerStrategy(PostgresProbeStrategy{})
	sm.registerStrategy(MySQLProbeStrategy{})
	sm.registerStrategy(SystemdProbeStrategy{})
	sm.registerStrategy(DockerProbeStrategy{})

	var saved []ServiceTarget
	_ = lwtkit.LoadJSON(filepath.Join(stateDir, "services.json"), &saved)
	for _, t := range saved {
		sm.services[t.ID] = &managedService{Target: t, FSM: lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig())}
	}
	return sm
}

func (sm *ServiceManager) registerStrategy(s ProbeStrategy) { sm.strategies[s.Protocol()] = s }
func (sm *ServiceManager) persist() {
	_ = lwtkit.AtomicSaveJSON(filepath.Join(sm.stateDir, "services.json"), sm.snapshot(""))
}

func (sm *ServiceManager) probeAll(ctx context.Context) {
	sm.mu.RLock()
	list := make([]*managedService, 0, len(sm.services))
	for _, s := range sm.services {
		list = append(list, s)
	}
	sm.mu.RUnlock()

	for _, ms := range list {
		if ms.FSM.ShouldSkipProbe(time.Now()) {
			continue
		}
		strat, ok := sm.strategies[ms.Target.Type]
		if !ok {
			continue
		}
		sample := strat.Execute(ctx, ms.Target, sm.broker)
		tr := ms.FSM.Evaluate(sample)

		sm.mu.Lock()
		ms.Target.State = string(ms.FSM.State())
		ms.Target.LatencyMs = sample.LatencyMs
		ms.Target.LastMessage = sample.Message
		depUnhealthy := false
		if ms.Target.DependsOn != "" {
			if dep, ok := sm.services[ms.Target.DependsOn]; ok && dep.FSM.State() == lwtkit.StateUnhealthy {
				depUnhealthy = true
			}
		}
		sm.mu.Unlock()

		if tr.ShouldAlert && !depUnhealthy {
			_ = sm.notify.SendAlert(ctx, "warning",
				fmt.Sprintf("[service-manager] %s -> %s", ms.Target.Name, tr.To),
				fmt.Sprintf("Service %s (%s) transitioned %s -> %s: %s", ms.Target.Name, ms.Target.Type, tr.From, tr.To, tr.Reason),
				"service-manager:"+ms.Target.ID+":"+string(tr.To))
		}
	}
	sm.persist()
	sm.sse.Broadcast("services", sm.snapshot(""))
}

func (sm *ServiceManager) snapshot(hostFilter string) []ServiceTarget {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	out := make([]ServiceTarget, 0, len(sm.services))
	for _, s := range sm.services {
		if hostFilter != "" && s.Target.LwtRemoteHostID != hostFilter {
			continue
		}
		t := s.Target
		t.State = string(s.FSM.State())
		out = append(out, t)
	}
	return out
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "serve" {
		os.Args = append(os.Args[:1], os.Args[2:]...)
	}
	listen := flag.String("listen", "127.0.0.1:18133", "listen address")
	stateDir := flag.String("state-dir", "./storage", "state directory")
	flag.Parse()

	_ = os.MkdirAll(*stateDir, 0o755)
	sm := NewServiceManager(*stateDir)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				sm.probeAll(ctx)
			}
		}
	}()

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "plugin": "service-manager"})
	})
	mux.HandleFunc("/api/services", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost {
			var t ServiceTarget
			if err := json.NewDecoder(r.Body).Decode(&t); err != nil || t.ID == "" {
				http.Error(w, "invalid service target", http.StatusBadRequest)
				return
			}
			sm.mu.Lock()
			sm.services[t.ID] = &managedService{Target: t, FSM: lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig())}
			sm.mu.Unlock()
			sm.persist()
			go sm.probeAll(context.Background())
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
			return
		}
		_ = json.NewEncoder(w).Encode(sm.snapshot(r.URL.Query().Get("hostId")))
	})
	mux.HandleFunc("/api/services/probe-now", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		sm.probeAll(r.Context())
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(sm.snapshot(r.URL.Query().Get("hostId")))
	})
	mux.HandleFunc("/api/services/", func(w http.ResponseWriter, r *http.Request) {
		path := strings.TrimPrefix(r.URL.Path, "/api/services/")
		parts := strings.Split(path, "/")
		id := parts[0]
		if r.Method == http.MethodDelete && len(parts) == 1 {
			sm.mu.Lock()
			delete(sm.services, id)
			sm.mu.Unlock()
			sm.persist()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
			return
		}
		if len(parts) == 2 && parts[1] == "action" && r.Method == http.MethodPost {
			var req struct {
				Action       string `json:"action"` // start, stop, restart, reload
				ConfirmToken string `json:"confirmToken"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, "invalid body", http.StatusBadRequest)
				return
			}
			sm.mu.RLock()
			ms, ok := sm.services[id]
			sm.mu.RUnlock()
			if !ok || ms.Target.LwtRemoteHostID == "" {
				http.Error(w, "service not controllable via LWT RemoteHost", http.StatusBadRequest)
				return
			}
			if req.ConfirmToken == "" {
				prep, err := sm.broker.PrepareConfirm(r.Context(), "service:"+req.Action, ms.Target.Endpoint, "{}", fmt.Sprintf("%s %s on %s", req.Action, ms.Target.Endpoint, ms.Target.LwtRemoteHostID), 2)
				if err != nil {
					http.Error(w, err.Error(), http.StatusBadGateway)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{"requiresConfirm": true, "confirm": prep})
				return
			}
			if err := sm.broker.ConsumeConfirm(r.Context(), req.ConfirmToken, "service:"+req.Action, ms.Target.Endpoint, "{}"); err != nil {
				http.Error(w, err.Error(), http.StatusForbidden)
				return
			}
			var cmd string
			if ms.Target.Type == "systemd" {
				cmd = fmt.Sprintf("systemctl %s %s", req.Action, ms.Target.Endpoint)
			} else if ms.Target.Type == "docker" {
				cmd = fmt.Sprintf("docker %s %s", req.Action, ms.Target.Endpoint)
			} else {
				http.Error(w, "unsupported lifecycle type", http.StatusBadRequest)
				return
			}
			res, err := sm.broker.ExecRemote(r.Context(), ms.Target.LwtRemoteHostID, cmd, 20)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadGateway)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(res)
			return
		}
		http.NotFound(w, r)
	})
	mux.Handle("/api/events/sse", sm.sse)

	uiDir := filepath.Join(filepath.Dir(os.Args[0]), "ui")
	if _, err := os.Stat(uiDir); err != nil {
		uiDir = "ui"
	}
	mux.Handle("/", http.FileServer(http.Dir(uiDir)))

	log.Printf("[service-manager] listening on %s", *listen)
	log.Fatal(http.ListenAndServe(*listen, mux))
}
