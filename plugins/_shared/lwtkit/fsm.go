package lwtkit

import (
	"math"
	"math/rand/v2"
	"sync"
	"time"
)

// HealthState represents the unified anti-jitter & circuit-breaker state machine.
type HealthState string

const (
	StateInitializing HealthState = "Initializing"
	StateHealthy      HealthState = "Healthy"
	StateSuspect      HealthState = "Suspect"
	StateDegraded     HealthState = "Degraded"
	StateUnhealthy    HealthState = "Unhealthy"
	StateRecovering   HealthState = "Recovering"
	StateCircuitOpen  HealthState = "CircuitOpen"
	StateHalfOpen     HealthState = "HalfOpen"
	StateMaintenance  HealthState = "Maintenance"
	StateOrphaned     HealthState = "Orphaned"
)

// FSMConfig controls N-of-M confirmation, hysteresis, and circuit-breaker backoff.
type FSMConfig struct {
	FailThreshold     int           // Consecutive failures to confirm Unhealthy (default 3)
	RecoverThreshold  int           // Consecutive successes to confirm Healthy (default 2)
	CircuitThreshold  int           // Consecutive failures to open circuit (default 10)
	DegradeHighMark   float64       // Hysteresis high watermark (e.g., 85.0)
	DegradeLowMark    float64       // Hysteresis low watermark (e.g., 75.0)
	BaseBackoff       time.Duration // Initial backoff when CircuitOpen (default 15s)
	MaxBackoff        time.Duration // Max backoff cap (default 5m)
	AlertCooldown     time.Duration // Minimum interval between duplicate alerts (default 5m)
}

func DefaultFSMConfig() FSMConfig {
	return FSMConfig{
		FailThreshold:    3,
		RecoverThreshold: 2,
		CircuitThreshold: 10,
		DegradeHighMark:  85.0,
		DegradeLowMark:   75.0,
		BaseBackoff:      15 * time.Second,
		MaxBackoff:       5 * time.Minute,
		AlertCooldown:    5 * time.Minute,
	}
}

// SampleResult is the normalized output from any ProbeStrategy or CollectorAdapter.
type SampleResult struct {
	Success    bool
	MetricVal  float64 // Optional continuous metric (e.g., CPU % or Latency ms) for hysteresis
	LatencyMs  int64
	Message    string
	ObservedAt time.Time
}

// StateTransition describes a confirmed or internal transition produced by Evaluate.
type StateTransition struct {
	From        HealthState
	To          HealthState
	Changed     bool
	ShouldAlert bool
	Reason      string
	Timestamp   time.Time
}

// TargetStateMachine implements anti-flapping N-of-M confirmation, hysteresis,
// circuit breaker, and jittered exponential backoff.
type TargetStateMachine struct {
	mu            sync.Mutex
	cfg           FSMConfig
	state         HealthState
	failCount     int
	okCount       int
	backoffStep   int
	nextRetryAt   time.Time
	lastAlertAt   time.Time
	lastMessage   string
	lastLatencyMs int64
	updatedAt     time.Time
}

func NewTargetStateMachine(cfg FSMConfig) *TargetStateMachine {
	if cfg.FailThreshold <= 0 {
		cfg.FailThreshold = 3
	}
	if cfg.RecoverThreshold <= 0 {
		cfg.RecoverThreshold = 2
	}
	if cfg.CircuitThreshold <= cfg.FailThreshold {
		cfg.CircuitThreshold = cfg.FailThreshold * 3
	}
	if cfg.BaseBackoff <= 0 {
		cfg.BaseBackoff = 15 * time.Second
	}
	if cfg.MaxBackoff <= cfg.BaseBackoff {
		cfg.MaxBackoff = 5 * time.Minute
	}
	return &TargetStateMachine{
		cfg:       cfg,
		state:     StateInitializing,
		updatedAt: time.Now(),
	}
}

func (m *TargetStateMachine) State() HealthState {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.state
}

func (m *TargetStateMachine) Snapshot() (HealthState, int, int, time.Time, string, int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.state, m.failCount, m.okCount, m.nextRetryAt, m.lastMessage, m.lastLatencyMs
}

// ShouldSkipProbe returns true if the target is in Maintenance, Orphaned, or CircuitOpen cooldown.
func (m *TargetStateMachine) ShouldSkipProbe(now time.Time) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.state == StateMaintenance || m.state == StateOrphaned {
		return true
	}
	if m.state == StateCircuitOpen {
		if now.Before(m.nextRetryAt) {
			return true
		}
		m.state = StateHalfOpen
	}
	return false
}

func (m *TargetStateMachine) SetMaintenance(enabled bool) StateTransition {
	m.mu.Lock()
	defer m.mu.Unlock()
	from := m.state
	now := time.Now()
	if enabled {
		m.state = StateMaintenance
	} else if m.state == StateMaintenance {
		m.state = StateInitializing
		m.failCount = 0
		m.okCount = 0
	}
	m.updatedAt = now
	return StateTransition{From: from, To: m.state, Changed: from != m.state, Timestamp: now}
}

func (m *TargetStateMachine) MarkOrphaned(reason string) StateTransition {
	m.mu.Lock()
	defer m.mu.Unlock()
	from := m.state
	now := time.Now()
	m.state = StateOrphaned
	m.lastMessage = reason
	m.updatedAt = now
	return StateTransition{From: from, To: StateOrphaned, Changed: from != StateOrphaned, Reason: reason, Timestamp: now}
}

// Evaluate processes a new probe sample and applies N-of-M, hysteresis, and circuit-breaker rules.
func (m *TargetStateMachine) Evaluate(sample SampleResult) StateTransition {
	m.mu.Lock()
	defer m.mu.Unlock()

	now := sample.ObservedAt
	if now.IsZero() {
		now = time.Now()
	}
	from := m.state
	m.lastMessage = sample.Message
	m.lastLatencyMs = sample.LatencyMs
	m.updatedAt = now

	if m.state == StateMaintenance || m.state == StateOrphaned {
		return StateTransition{From: from, To: m.state, Changed: false, Timestamp: now}
	}

	if sample.Success {
		m.failCount = 0
		m.backoffStep = 0
		m.okCount++

		switch m.state {
		case StateInitializing:
			if m.cfg.DegradeHighMark > 0 && sample.MetricVal >= m.cfg.DegradeHighMark {
				m.state = StateDegraded
			} else {
				m.state = StateHealthy
			}
		case StateSuspect:
			m.state = StateHealthy
		case StateHealthy:
			if m.cfg.DegradeHighMark > 0 && sample.MetricVal >= m.cfg.DegradeHighMark {
				m.state = StateDegraded
			}
		case StateDegraded:
			// Hysteresis: must drop below DegradeLowMark to recover
			if m.cfg.DegradeLowMark <= 0 || sample.MetricVal <= m.cfg.DegradeLowMark {
				m.state = StateHealthy
			}
		case StateUnhealthy, StateHalfOpen:
			m.state = StateRecovering
			if m.okCount >= m.cfg.RecoverThreshold {
				m.state = StateHealthy
			}
		case StateRecovering:
			if m.okCount >= m.cfg.RecoverThreshold {
				m.state = StateHealthy
			}
		}

		changed := from != m.state
		shouldAlert := changed && m.state == StateHealthy && (from == StateUnhealthy || from == StateRecovering || from == StateCircuitOpen)
		return StateTransition{From: from, To: m.state, Changed: changed, ShouldAlert: shouldAlert, Reason: sample.Message, Timestamp: now}
	}

	// Failure path
	m.okCount = 0
	m.failCount++

	switch m.state {
	case StateInitializing, StateHealthy, StateDegraded:
		if m.cfg.FailThreshold <= 1 {
			m.state = StateUnhealthy
		} else {
			m.state = StateSuspect
		}
	case StateSuspect:
		if m.failCount >= m.cfg.FailThreshold {
			m.state = StateUnhealthy
		}
	case StateRecovering:
		m.state = StateUnhealthy
	case StateUnhealthy:
		if m.failCount >= m.cfg.CircuitThreshold {
			m.state = StateCircuitOpen
			m.backoffStep++
			m.nextRetryAt = now.Add(m.computeBackoffWithJitter())
		}
	case StateHalfOpen:
		m.state = StateCircuitOpen
		m.backoffStep++
		m.nextRetryAt = now.Add(m.computeBackoffWithJitter())
	}

	changed := from != m.state
	shouldAlert := false
	if changed && m.state == StateUnhealthy {
		if m.lastAlertAt.IsZero() || now.Sub(m.lastAlertAt) >= m.cfg.AlertCooldown {
			shouldAlert = true
			m.lastAlertAt = now
		}
	}

	return StateTransition{
		From:        from,
		To:          m.state,
		Changed:     changed,
		ShouldAlert: shouldAlert,
		Reason:      sample.Message,
		Timestamp:   now,
	}
}

func (m *TargetStateMachine) computeBackoffWithJitter() time.Duration {
	exp := math.Pow(2, float64(m.backoffStep-1))
	delay := time.Duration(float64(m.cfg.BaseBackoff) * exp)
	if delay > m.cfg.MaxBackoff {
		delay = m.cfg.MaxBackoff
	}
	// Uniform jitter in [0.75, 1.25] to prevent thundering herd
	jitter := 0.75 + rand.Float64()*0.5
	return time.Duration(float64(delay) * jitter)
}
