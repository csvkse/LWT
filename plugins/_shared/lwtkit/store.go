package lwtkit

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// AtomicSaveJSON writes v to path atomically via temp file + rename.
func AtomicSaveJSON(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// LoadJSON loads JSON from path into v; returns nil if file does not exist.
func LoadJSON(path string, v any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	return json.Unmarshal(data, v)
}

// MetricPoint is a single time-series sample for multi-tier rollup.
type MetricPoint struct {
	Timestamp time.Time `json:"ts"`
	Value1    float64   `json:"v1"` // e.g., CPU % or Latency ms
	Value2    float64   `json:"v2"` // e.g., Mem %
	Value3    float64   `json:"v3"` // e.g., Disk %
}

// MetricRing stores bounded time-series points per target with automatic downsampling.
type MetricRing struct {
	mu      sync.RWMutex
	maxPts  int
	buckets map[string][]MetricPoint
}

func NewMetricRing(maxPts int) *MetricRing {
	if maxPts <= 0 {
		maxPts = 120
	}
	return &MetricRing{
		maxPts:  maxPts,
		buckets: make(map[string][]MetricPoint),
	}
}

func (r *MetricRing) Append(key string, pt MetricPoint) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if pt.Timestamp.IsZero() {
		pt.Timestamp = time.Now()
	}
	arr := append(r.buckets[key], pt)
	if len(arr) > r.maxPts {
		arr = arr[len(arr)-r.maxPts:]
	}
	r.buckets[key] = arr
}

func (r *MetricRing) Query(key string) []MetricPoint {
	r.mu.RLock()
	defer r.mu.RUnlock()
	src := r.buckets[key]
	out := make([]MetricPoint, len(src))
	copy(out, src)
	return out
}
