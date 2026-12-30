package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"log"
	"math"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"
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

type cpuSample struct {
	total uint64
	idle  uint64
	valid bool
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

func collectLinuxProc(prevCPU *cpuSample) (load1, cpuPct, memPct, diskPct float64) {
	if raw, err := os.ReadFile("/proc/loadavg"); err == nil {
		fields := strings.Fields(string(raw))
		if len(fields) > 0 {
			load1, _ = strconv.ParseFloat(fields[0], 64)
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

	if prevCPU != nil {
		if !prevCPU.valid {
			first := readProcStatCPU()
			if first.valid {
				time.Sleep(150 * time.Millisecond)
				curr := readProcStatCPU()
				if pct, ok := calcCPUPercent(first, curr); ok {
					cpuPct = pct
				}
				if curr.valid {
					*prevCPU = curr
				} else {
					*prevCPU = first
				}
			}
		} else {
			curr := readProcStatCPU()
			if pct, ok := calcCPUPercent(*prevCPU, curr); ok {
				cpuPct = pct
			}
			if curr.valid {
				*prevCPU = curr
			}
		}
	}

	diskPct = readDiskPercent("/")
	return load1, cpuPct, memPct, diskPct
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
	var prevCPU cpuSample
	platform := normalizePlatform(runtime.GOOS)
	arch := normalizeArch(runtime.GOARCH)
	log.Printf("[lwt-probe-agent] started id=%s os=%s/%s -> %s (ring=%d)", id, platform, arch, *endpoint, *maxBuffer)

	for range ticker.C {
		load1, cpuPct, memPct, diskPct := 0.0, 0.0, 0.0, 0.0
		if platform == "linux" {
			load1, cpuPct, memPct, diskPct = collectLinuxProc(&prevCPU)
		}
		sample := AgentPayload{
			HostID:      id,
			Name:        hostname,
			Platform:    platform,
			Arch:        arch,
			CPUPercent:  cpuPct,
			MemPercent:  memPct,
			DiskPercent: diskPct,
			Load1:       load1,
			UpdatedAt:   time.Now(),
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
