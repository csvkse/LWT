package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"log"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// AgentPayload represents a normalized cross-platform host metric sample.
type AgentPayload struct {
	HostID      string    `json:"hostId"`
	Name        string    `json:"name"`
	Platform    string    `json:"platform"`
	Arch        string    `json:"arch"`
	CPUPercent  float64   `json:"cpuPercent"`
	MemPercent  float64   `json:"memPercent"`
	DiskPercent float64   `json:"diskPercent"`
	Load1       float64   `json:"load1"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

func collectLinuxProc() (load1, memPct float64) {
	if raw, err := os.ReadFile("/proc/loadavg"); err == nil {
		fields := strings.Fields(string(raw))
		if len(fields) > 0 {
			load1, _ = strconv.ParseFloat(fields[0], 64)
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
	return load1, memPct
}

func main() {
	endpoint := flag.String("endpoint", "http://127.0.0.1:18131/api/agent/ingest", "server-probe ingest URL")
	hostID := flag.String("id", "", "unique host ID (defaults to hostname)")
	interval := flag.Duration("interval", 5*time.Second, "push interval")
	maxBuffer := flag.Int("max-buffer", 120, "offline ring-buffer capacity")
	flag.Parse()

	hostname, _ := os.Hostname()
	id := *hostID
	if id == "" {
		id = hostname
	}

	client := &http.Client{Timeout: 5 * time.Second}
	ticker := time.NewTicker(*interval)
	defer ticker.Stop()

	var ring []AgentPayload
	log.Printf("[lwt-probe-agent] started id=%s os=%s/%s -> %s (ring=%d)", id, runtime.GOOS, runtime.GOARCH, *endpoint, *maxBuffer)

	for range ticker.C {
		load1, memPct := 0.0, 0.0
		if runtime.GOOS == "linux" {
			load1, memPct = collectLinuxProc()
		}
		sample := AgentPayload{
			HostID:     id,
			Name:       hostname,
			Platform:   runtime.GOOS,
			Arch:       runtime.GOARCH,
			MemPercent: memPct,
			Load1:      load1,
			UpdatedAt:  time.Now(),
		}

		ring = append(ring, sample)
		if len(ring) > *maxBuffer {
			ring = ring[len(ring)-*maxBuffer:]
		}

		payload, _ := json.Marshal(ring)
		resp, err := client.Post(*endpoint, "application/json", bytes.NewReader(payload))
		if err != nil {
			log.Printf("[lwt-probe-agent] push failed (buffered=%d): %v", len(ring), err)
			continue
		}
		_ = resp.Body.Close()
		if resp.StatusCode < 300 {
			ring = ring[:0]
		}
	}
}
