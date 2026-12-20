package scheduler

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
	"linuxwebtool.local/net-doctor/internal/notify"
	"linuxwebtool.local/net-doctor/internal/probe"
)

// Monitor runs optional low-frequency diagnostic checks with alert cooldown deduplication.
type Monitor struct {
	mu         sync.Mutex
	configPath string
	engine     *probe.Engine
	notifier   *notify.Client
	cfg        model.MonitorConfig
	status     model.MonitorStatus
	lastAlert  map[string]time.Time
	cancel     context.CancelFunc
	stopCh     chan struct{}
}

// DefaultConfig keeps background monitoring OFF by default.
func DefaultConfig() model.MonitorConfig {
	return model.MonitorConfig{
		Enabled:           false,
		IntervalSec:       300,
		CooldownSec:       900,
		IncludePrivileged: false,
		NotifyOnIssue:     true,
	}
}

// New creates a Monitor backed by stateDir/monitor.json.
func New(stateDir string, eng *probe.Engine, nt *notify.Client) *Monitor {
	cfg := DefaultConfig()
	p := filepath.Join(stateDir, "monitor.json")
	if data, err := os.ReadFile(p); err == nil {
		_ = json.Unmarshal(data, &cfg)
	}
	cfg = normalizeConfig(cfg)
	m := &Monitor{
		configPath: p,
		engine:     eng,
		notifier:   nt,
		cfg:        cfg,
		status:     model.MonitorStatus{Config: cfg},
		lastAlert:  make(map[string]time.Time),
	}
	return m
}

func normalizeConfig(cfg model.MonitorConfig) model.MonitorConfig {
	if cfg.IntervalSec < 60 {
		cfg.IntervalSec = 300
	}
	if cfg.IntervalSec > 86400 {
		cfg.IntervalSec = 86400
	}
	if cfg.CooldownSec < 60 {
		cfg.CooldownSec = 900
	}
	return cfg
}

// Start launches the background loop if enabled.
func (m *Monitor) Start() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.restartLocked()
}

// Stop halts any running background loop.
func (m *Monitor) Stop() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cancel != nil {
		m.cancel()
		m.cancel = nil
	}
	m.status.Running = false
}

// UpdateConfig persists and applies new monitor settings.
func (m *Monitor) UpdateConfig(cfg model.MonitorConfig) (model.MonitorStatus, error) {
	cfg = normalizeConfig(cfg)
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return model.MonitorStatus{}, err
	}
	tmp := m.configPath + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return model.MonitorStatus{}, err
	}
	if err := os.Rename(tmp, m.configPath); err != nil {
		return model.MonitorStatus{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.cfg = cfg
	m.status.Config = cfg
	m.restartLocked()
	return m.copyStatusLocked(), nil
}

// Status returns a snapshot of the monitor config and last run state.
func (m *Monitor) Status() model.MonitorStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.copyStatusLocked()
}

// RunOnce executes one inspection immediately and sends deduplicated alerts when enabled.
func (m *Monitor) RunOnce(ctx context.Context) model.DiagnoseReport {
	m.mu.Lock()
	cfg := m.cfg
	m.mu.Unlock()

	rep := m.engine.Run(ctx, model.DiagnoseRequest{
		IncludeLAN:     true,
		IncludeDNS:     true,
		IncludeMLKEM:   true,
		IncludeSysNet:  true,
		PrivilegedMode: cfg.IncludePrivileged,
		PrivilegedOptions: model.PrivilegedOptions{
			IncludeICMP:   cfg.IncludePrivileged,
			IncludePMTU:   cfg.IncludePrivileged,
			IncludeStorm:  cfg.IncludePrivileged,
			IncludeSysNet: cfg.IncludePrivileged,
			IncludeDocker: cfg.IncludePrivileged,
			TimeoutSec:    3,
		},
		Samples:    2,
		TimeoutSec: 8,
	})

	now := time.Now()
	m.mu.Lock()
	m.status.LastRunAt = &now
	m.status.LastLevel = rep.OverallLevel
	m.status.LastSummary = rep.Summary
	m.status.TotalRuns++
	m.status.LastError = ""
	shouldSend := cfg.NotifyOnIssue && rep.OverallLevel != "ok" && m.shouldAlertLocked(rep.OverallLevel, rep.Findings, now, time.Duration(cfg.CooldownSec)*time.Second)
	m.mu.Unlock()

	if shouldSend && m.notifier != nil && m.notifier.Configured() {
		err := m.notifier.Send(
			ctx,
			fmt.Sprintf("[net-doctor] 巡检发现异常 (%s)", rep.OverallLevel),
			rep.Summary,
			rep.OverallLevel,
			alertKey(rep.OverallLevel, rep.Findings),
			[]string{"net-doctor", "monitor"},
		)
		m.mu.Lock()
		if err != nil {
			m.status.LastError = err.Error()
		} else {
			t := time.Now()
			m.status.LastAlertAt = &t
		}
		m.mu.Unlock()
	}
	return rep
}

func (m *Monitor) shouldAlertLocked(level string, findings []model.LanFinding, now time.Time, cooldown time.Duration) bool {
	key := alertKey(level, findings)
	if prev, ok := m.lastAlert[key]; ok && now.Sub(prev) < cooldown {
		m.status.Suppressed++
		return false
	}
	m.lastAlert[key] = now
	return true
}

func alertKey(level string, findings []model.LanFinding) string {
	var top string
	for _, f := range findings {
		if f.Severity == "critical" {
			top = f.Code
			break
		}
		if top == "" && f.Severity == "warn" {
			top = f.Code
		}
	}
	if top == "" {
		top = "general"
	}
	return "net-doctor:" + level + ":" + top
}

func (m *Monitor) restartLocked() {
	if m.cancel != nil {
		m.cancel()
		m.cancel = nil
	}
	m.status.Running = false
	if !m.cfg.Enabled {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	m.status.Running = true
	interval := time.Duration(m.cfg.IntervalSec) * time.Second
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				rctx, rcancel := context.WithTimeout(ctx, 45*time.Second)
				_ = m.RunOnce(rctx)
				rcancel()
			}
		}
	}()
}

func (m *Monitor) copyStatusLocked() model.MonitorStatus {
	return m.status
}
