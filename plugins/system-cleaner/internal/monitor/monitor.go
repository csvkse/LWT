package monitor

import (
	"context"
	"fmt"
	"sync"
	"time"

	"linuxwebtool.local/system-cleaner/internal/capabilities"
	"linuxwebtool.local/system-cleaner/internal/model"
	"linuxwebtool.local/system-cleaner/internal/notify"
	"linuxwebtool.local/system-cleaner/internal/store"
)

// Monitor runs optional low-frequency read-only disk watermark checks with hysteresis and cooldown.
// It NEVER performs automatic deletion.
type Monitor struct {
	mu       sync.Mutex
	detector *capabilities.Detector
	store    *store.Store
	notifier *notify.Client
	cfg      model.MonitorConfig
	status   model.MonitorStatus
	cancel   context.CancelFunc
	stopCh   chan struct{}
}

// DefaultConfig keeps background monitoring OFF by default.
func DefaultConfig() model.MonitorConfig {
	return model.MonitorConfig{
		Enabled:       false,
		IntervalSec:   600,
		HighWatermark: 85,
		LowWatermark:  75,
		CooldownSec:   3600,
		NotifyOnHigh:  true,
	}
}

// New constructs a Monitor.
func New(det *capabilities.Detector, st *store.Store, nt *notify.Client) *Monitor {
	cfg := DefaultConfig()
	if saved, ok := st.LoadMonitorConfig(); ok {
		cfg = saved
	}
	cfg = normalize(cfg)
	return &Monitor{
		detector: det,
		store:    st,
		notifier: nt,
		cfg:      cfg,
		status:   model.MonitorStatus{Config: cfg},
	}
}

func normalize(cfg model.MonitorConfig) model.MonitorConfig {
	if cfg.IntervalSec < 60 {
		cfg.IntervalSec = 600
	}
	if cfg.IntervalSec > 86400 {
		cfg.IntervalSec = 86400
	}
	if cfg.HighWatermark < 50 || cfg.HighWatermark > 99 {
		cfg.HighWatermark = 85
	}
	if cfg.LowWatermark < 10 || cfg.LowWatermark >= cfg.HighWatermark {
		cfg.LowWatermark = max(10, cfg.HighWatermark-10)
	}
	if cfg.CooldownSec < 60 {
		cfg.CooldownSec = 3600
	}
	return cfg
}

// Start launches the loop when enabled.
func (m *Monitor) Start() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.restartLocked()
}

// Stop halts any active loop.
func (m *Monitor) Stop() {
	m.mu.Lock()
	cancel := m.cancel
	stopCh := m.stopCh
	m.cancel = nil
	m.stopCh = nil
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if stopCh != nil {
		<-stopCh
	}
}

// Status returns a copy of current monitor status.
func (m *Monitor) Status() model.MonitorStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.status
}

// Update persists and applies a new MonitorConfig.
func (m *Monitor) Update(cfg model.MonitorConfig) (model.MonitorStatus, error) {
	cfg = normalize(cfg)
	if err := m.store.SaveMonitorConfig(cfg); err != nil {
		return model.MonitorStatus{}, err
	}
	m.mu.Lock()
	m.cfg = cfg
	m.status.Config = cfg
	m.restartLocked()
	st := m.status
	m.mu.Unlock()
	return st, nil
}

// RunCheckOnce performs a single read-only watermark check.
func (m *Monitor) RunCheckOnce(ctx context.Context) model.MonitorStatus {
	caps := m.detector.Detect(true)
	now := time.Now()
	pct := 0
	var avail uint64
	if caps.RootMount != nil {
		pct = caps.RootMount.UsePercent
		avail = caps.RootMount.AvailBytes
	}

	m.mu.Lock()
	m.status.LastRunAt = &now
	m.status.LastDiskPct = pct
	shouldAlert := false
	if pct >= m.cfg.HighWatermark {
		if !m.status.AlertActive || m.status.LastAlertAt == nil || now.Sub(*m.status.LastAlertAt) >= time.Duration(m.cfg.CooldownSec)*time.Second {
			shouldAlert = m.cfg.NotifyOnHigh
			m.status.AlertActive = true
		}
	} else if pct <= m.cfg.LowWatermark {
		m.status.AlertActive = false
	}
	m.mu.Unlock()

	if shouldAlert && m.notifier != nil && m.notifier.Configured() {
		msg := fmt.Sprintf("根盘使用率达到 %d%%（剩余 %.1f GB）。请打开 system-cleaner 扫描并按需清理；巡检不会自动删除任何文件。", pct, float64(avail)/(1<<30))
		if err := m.notifier.Send(ctx, "磁盘空间水位线告警", msg, "warning", "system-cleaner-disk-high", []string{"disk", "system-cleaner"}); err == nil {
			m.mu.Lock()
			t := time.Now()
			m.status.LastAlertAt = &t
			m.status.LastAlertMsg = msg
			m.mu.Unlock()
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	return m.status
}

func (m *Monitor) restartLocked() {
	if m.cancel != nil {
		m.cancel()
		m.cancel = nil
	}
	if !m.cfg.Enabled {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	stopCh := make(chan struct{})
	m.cancel = cancel
	m.stopCh = stopCh
	interval := time.Duration(m.cfg.IntervalSec) * time.Second
	go func() {
		defer close(stopCh)
		m.RunCheckOnce(ctx)
		tk := time.NewTicker(interval)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				m.RunCheckOnce(ctx)
			}
		}
	}()
}
