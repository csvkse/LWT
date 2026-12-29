package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"lwt/shared/lwtkit"
)

type ClusterSummary struct {
	ID              string    `json:"id"`
	Name            string    `json:"name"`
	LwtRemoteHostID string    `json:"lwtRemoteHostId,omitempty"`
	KubeconfigPath  string    `json:"kubeconfigPath"`
	Distribution    string    `json:"distribution"`
	State           string    `json:"state"`
	NodeCount       int       `json:"nodeCount"`
	LastMessage     string    `json:"lastMessage,omitempty"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

type cachedResource struct {
	Data      string
	ExpiresAt time.Time
}

type managedCluster struct {
	Summary ClusterSummary
	FSM     *lwtkit.TargetStateMachine
}

type K8sManager struct {
	mu       sync.RWMutex
	clusters map[string]*managedCluster
	cache    map[string]cachedResource
	broker   *lwtkit.LwtBrokerClient
	notify   *lwtkit.NotifyClient
	sse      *lwtkit.SSEHub
	stateDir string
}

func NewK8sManager(stateDir string) *K8sManager {
	km := &K8sManager{
		clusters: make(map[string]*managedCluster),
		cache:    make(map[string]cachedResource),
		broker:   lwtkit.NewLwtBrokerClientFromEnv(),
		notify:   lwtkit.NewNotifyClient("k8s-manager"),
		sse:      lwtkit.NewSSEHub(),
		stateDir: stateDir,
	}
	var saved []ClusterSummary
	_ = lwtkit.LoadJSON(filepath.Join(stateDir, "clusters.json"), &saved)
	for _, s := range saved {
		km.clusters[s.ID] = &managedCluster{Summary: s, FSM: lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig())}
	}
	return km
}

func (km *K8sManager) persist() {
	_ = lwtkit.AtomicSaveJSON(filepath.Join(km.stateDir, "clusters.json"), km.snapshot(""))
}

func (km *K8sManager) DiscoverFromLwtHost(ctx context.Context, hostID, hostName string) (*ClusterSummary, error) {
	cmd := `if [ -f "$HOME/.kube/config" ]; then echo "k8s:$HOME/.kube/config"; elif [ -f "/etc/rancher/k3s/k3s.yaml" ]; then echo "k3s:/etc/rancher/k3s/k3s.yaml"; elif [ -f "/var/snap/microk8s/current/credentials/client.config" ]; then echo "microk8s:/var/snap/microk8s/current/credentials/client.config"; else echo "none"; fi`
	res, err := km.broker.ExecRemote(ctx, hostID, cmd, 15)
	if err != nil {
		return nil, err
	}
	out := strings.TrimSpace(res.StdOut)
	if out == "" || out == "none" {
		return nil, fmt.Errorf("no kubeconfig/k3s/microk8s detected on host %s", hostName)
	}
	parts := strings.SplitN(out, ":", 2)
	dist, path := parts[0], parts[1]

	id := "k8s-lwt-" + hostID
	summary := ClusterSummary{
		ID:              id,
		Name:            hostName + " (" + dist + ")",
		LwtRemoteHostID: hostID,
		KubeconfigPath:  path,
		Distribution:    dist,
		State:           string(lwtkit.StateInitializing),
		UpdatedAt:       time.Now(),
	}
	km.mu.Lock()
	km.clusters[id] = &managedCluster{Summary: summary, FSM: lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig())}
	km.mu.Unlock()
	km.persist()
	km.sse.Broadcast("clusters", km.snapshot(""))
	return &summary, nil
}

func (km *K8sManager) getResourcesCached(ctx context.Context, clusterID, kind, ns string) (string, error) {
	allowedKinds := map[string]bool{"nodes": true, "namespaces": true, "pods": true, "deployments": true, "services": true, "events": true}
	if !allowedKinds[kind] {
		return "", fmt.Errorf("unsupported resource kind: %s", kind)
	}
	cacheKey := clusterID + ":" + kind + ":" + ns
	km.mu.RLock()
	if item, ok := km.cache[cacheKey]; ok && time.Now().Before(item.ExpiresAt) {
		km.mu.RUnlock()
		return item.Data, nil
	}
	mc, ok := km.clusters[clusterID]
	km.mu.RUnlock()
	if !ok || mc.Summary.LwtRemoteHostID == "" {
		return "", fmt.Errorf("cluster not found")
	}

	nsFlag := "-A"
	if ns != "" && ns != "all" {
		nsFlag = "-n " + ns
	}
	if kind == "nodes" || kind == "namespaces" {
		nsFlag = ""
	}
	cmd := fmt.Sprintf("KUBECONFIG=%s kubectl get %s %s -o json", mc.Summary.KubeconfigPath, kind, nsFlag)
	res, err := km.broker.ExecRemote(ctx, mc.Summary.LwtRemoteHostID, cmd, 20)
	if err != nil {
		return "", err
	}
	if res.ExitCode != 0 {
		return "", fmt.Errorf("kubectl failed: %s", strings.TrimSpace(res.StdErr))
	}
	km.mu.Lock()
	km.cache[cacheKey] = cachedResource{Data: res.StdOut, ExpiresAt: time.Now().Add(10 * time.Second)}
	km.mu.Unlock()
	return res.StdOut, nil
}

func (km *K8sManager) pollClusters(ctx context.Context) {
	km.mu.RLock()
	list := make([]*managedCluster, 0, len(km.clusters))
	for _, c := range km.clusters {
		list = append(list, c)
	}
	km.mu.RUnlock()

	for _, mc := range list {
		if mc.FSM.ShouldSkipProbe(time.Now()) || mc.Summary.LwtRemoteHostID == "" {
			continue
		}
		cmd := fmt.Sprintf("KUBECONFIG=%s kubectl get nodes --no-headers 2>/dev/null | wc -l", mc.Summary.KubeconfigPath)
		start := time.Now()
		res, err := km.broker.ExecRemote(ctx, mc.Summary.LwtRemoteHostID, cmd, 15)
		lat := time.Since(start).Milliseconds()

		ok := err == nil && res != nil && res.ExitCode == 0
		msg := "ok"
		if !ok {
			if err != nil {
				msg = err.Error()
			} else if res != nil {
				msg = strings.TrimSpace(res.StdErr)
			}
		}
		tr := mc.FSM.Evaluate(lwtkit.SampleResult{Success: ok, LatencyMs: lat, Message: msg, ObservedAt: time.Now()})
		km.mu.Lock()
		mc.Summary.State = string(mc.FSM.State())
		mc.Summary.LastMessage = msg
		mc.Summary.UpdatedAt = time.Now()
		km.mu.Unlock()

		if tr.ShouldAlert {
			_ = km.notify.SendAlert(ctx, "critical",
				fmt.Sprintf("[k8s-manager] %s -> %s", mc.Summary.Name, tr.To),
				fmt.Sprintf("Cluster %s transitioned %s -> %s: %s", mc.Summary.Name, tr.From, tr.To, tr.Reason),
				"k8s-manager:"+mc.Summary.ID+":"+string(tr.To))
		}
	}
	km.persist()
	km.sse.Broadcast("clusters", km.snapshot(""))
}

func (km *K8sManager) snapshot(hostFilter string) []ClusterSummary {
	km.mu.RLock()
	defer km.mu.RUnlock()
	out := make([]ClusterSummary, 0, len(km.clusters))
	for _, c := range km.clusters {
		if hostFilter != "" && c.Summary.LwtRemoteHostID != hostFilter {
			continue
		}
		s := c.Summary
		s.State = string(c.FSM.State())
		out = append(out, s)
	}
	return out
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "serve" {
		os.Args = append(os.Args[:1], os.Args[2:]...)
	}
	listen := flag.String("listen", "127.0.0.1:18130", "listen address")
	stateDir := flag.String("state-dir", "./storage", "state directory")
	flag.Parse()

	_ = os.MkdirAll(*stateDir, 0o755)
	km := NewK8sManager(*stateDir)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				km.pollClusters(ctx)
			}
		}
	}()

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "plugin": "k8s-manager"})
	})
	mux.HandleFunc("/api/clusters", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(km.snapshot(r.URL.Query().Get("hostId")))
	})
	mux.HandleFunc("/api/remote-hosts", func(w http.ResponseWriter, r *http.Request) {
		hosts, err := km.broker.ListRemoteHosts(r.Context())
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(hosts)
	})
	mux.HandleFunc("/api/clusters/", func(w http.ResponseWriter, r *http.Request) {
		path := strings.TrimPrefix(r.URL.Path, "/api/clusters/")
		parts := strings.Split(path, "/")
		if len(parts) < 2 {
			http.NotFound(w, r)
			return
		}
		clusterID, sub := parts[0], parts[1]
		if sub == "resources" {
			kind := r.URL.Query().Get("kind")
			if kind == "" {
				kind = "pods"
			}
			raw, err := km.getResourcesCached(r.Context(), clusterID, kind, r.URL.Query().Get("ns"))
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadGateway)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(raw))
			return
		}
		if sub == "action" && r.Method == http.MethodPost {
			var req struct {
				Action       string `json:"action"` // delete-pod, cordon
				Namespace    string `json:"namespace"`
				Name         string `json:"name"`
				ConfirmToken string `json:"confirmToken"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, "invalid body", http.StatusBadRequest)
				return
			}
			km.mu.RLock()
			mc, ok := km.clusters[clusterID]
			km.mu.RUnlock()
			if !ok || mc.Summary.LwtRemoteHostID == "" {
				http.Error(w, "cluster not found", http.StatusNotFound)
				return
			}
			target := req.Namespace + "/" + req.Name
			if req.ConfirmToken == "" {
				prep, err := km.broker.PrepareConfirm(r.Context(), "k8s:"+req.Action, target, "{}", fmt.Sprintf("K8s %s %s on %s", req.Action, target, mc.Summary.Name), 3)
				if err != nil {
					http.Error(w, err.Error(), http.StatusBadGateway)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{"requiresConfirm": true, "confirm": prep})
				return
			}
			if err := km.broker.ConsumeConfirm(r.Context(), req.ConfirmToken, "k8s:"+req.Action, target, "{}"); err != nil {
				http.Error(w, err.Error(), http.StatusForbidden)
				return
			}
			var cmd string
			if req.Action == "delete-pod" {
				cmd = fmt.Sprintf("KUBECONFIG=%s kubectl delete pod %s -n %s", mc.Summary.KubeconfigPath, req.Name, req.Namespace)
			} else if req.Action == "cordon" {
				cmd = fmt.Sprintf("KUBECONFIG=%s kubectl cordon %s", mc.Summary.KubeconfigPath, req.Name)
			} else {
				http.Error(w, "unsupported action", http.StatusBadRequest)
				return
			}
			res, err := km.broker.ExecRemote(r.Context(), mc.Summary.LwtRemoteHostID, cmd, 20)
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
	mux.HandleFunc("/api/discover", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			HostID   string `json:"hostId"`
			HostName string `json:"hostName"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.HostID == "" {
			http.Error(w, "hostId required", http.StatusBadRequest)
			return
		}
		summary, err := km.DiscoverFromLwtHost(r.Context(), req.HostID, req.HostName)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(summary)
	})
	mux.Handle("/api/events/sse", km.sse)

	uiDir := filepath.Join(filepath.Dir(os.Args[0]), "ui")
	if _, err := os.Stat(uiDir); err != nil {
		uiDir = "ui"
	}
	mux.Handle("/", http.FileServer(http.Dir(uiDir)))

	log.Printf("[k8s-manager] listening on %s", *listen)
	log.Fatal(http.ListenAndServe(*listen, mux))
}
