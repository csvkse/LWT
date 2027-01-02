package binding

import (
	"errors"
	"fmt"
	"math"
	"math/rand/v2"
	"sync"
	"time"

	"lwt/shared/lwtkit/obsidianbind"
)

// Event represents a domain event driving BindingFSM state transitions.
type Event string

const (
	EventBindRequest     Event = "BIND_REQUEST"
	EventValidateOK      Event = "VALIDATE_OK"
	EventValidateFail    Event = "VALIDATE_FAIL"
	EventInitOK          Event = "INIT_OK"
	EventInitOKWithSync  Event = "INIT_OK_WITH_SYNC"
	EventInitFail        Event = "INIT_FAIL"
	EventSyncTrigger     Event = "SYNC_TRIGGER"
	EventDriftDetected   Event = "DRIFT_DETECTED"
	EventSyncOK          Event = "SYNC_OK"
	EventConflictFound   Event = "CONFLICT_FOUND"
	EventMassDeleteGuard Event = "MASS_DELETE_GUARD"
	EventIOOrRPCFail     Event = "IO_OR_RPC_FAIL"
	EventResolveConflict Event = "RESOLVE_CONFLICT"
	EventRetry           Event = "RETRY"
	EventAutoHeal        Event = "AUTO_HEAL"
	EventUnbindRequest   Event = "UNBIND_REQUEST"
	EventCleanupOK       Event = "CLEANUP_OK"
	EventCleanupFail     Event = "CLEANUP_FAIL"
	EventCrashRecover    Event = "CRASH_RECOVER"
)

// ErrIllegalTransition is returned when a BindingFSM transition violates the state table.
var ErrIllegalTransition = errors.New("illegal binding state transition")

// TransitionError describes a rejected state transition.
type TransitionError struct {
	From   obsidianbind.BindingState
	To     obsidianbind.BindingState
	Event  Event
	Reason string
}

func (e *TransitionError) Error() string {
	if e.Event != "" {
		return fmt.Sprintf("%s: %s -> %s (event=%s)", ErrIllegalTransition.Error(), e.From, e.To, e.Event)
	}
	return fmt.Sprintf("%s: %s -> %s", ErrIllegalTransition.Error(), e.From, e.To)
}

func (e *TransitionError) Unwrap() error {
	return ErrIllegalTransition
}

// TransitionRecord records a single executed transition for diagnostics and auditing.
type TransitionRecord struct {
	From   obsidianbind.BindingState `json:"from"`
	To     obsidianbind.BindingState `json:"to"`
	Event  Event                     `json:"event,omitempty"`
	Reason string                    `json:"reason,omitempty"`
	At     time.Time                 `json:"at"`
}

// FSMConfig tunes retry and exponential backoff parameters for BindingFSM.
type FSMConfig struct {
	FailThreshold int
	BaseBackoff   time.Duration
	MaxBackoff    time.Duration
	Now           func() time.Time
}

// DefaultFSMConfig returns the default BindingFSM retry/backoff configuration.
func DefaultFSMConfig() FSMConfig {
	return FSMConfig{
		FailThreshold: 3,
		BaseBackoff:   15 * time.Second,
		MaxBackoff:    5 * time.Minute,
		Now:           time.Now,
	}
}

// allowedTransitionTable strictly defines all permitted state transitions:
// UNBOUND -> VALIDATING -> BINDING -> BOUND -> SYNCING -> DRIFTED / CONFLICT / ERROR -> UNBINDING -> UNBOUND
var allowedTransitionTable = map[obsidianbind.BindingState][]obsidianbind.BindingState{
	obsidianbind.StateUnbound: {
		obsidianbind.StateValidating,
	},
	obsidianbind.StateValidating: {
		obsidianbind.StateBinding,
		obsidianbind.StateError,
		obsidianbind.StateDrifted, // crash recovery
	},
	obsidianbind.StateBinding: {
		obsidianbind.StateSyncing,
		obsidianbind.StateBound,
		obsidianbind.StateError,
		obsidianbind.StateDrifted, // crash recovery
	},
	obsidianbind.StateBound: {
		obsidianbind.StateSyncing,
		obsidianbind.StateDrifted,
		obsidianbind.StateUnbinding,
	},
	obsidianbind.StateSyncing: {
		obsidianbind.StateBound,
		obsidianbind.StateConflict,
		obsidianbind.StateError,
		obsidianbind.StateDrifted, // crash recovery
	},
	obsidianbind.StateDrifted: {
		obsidianbind.StateSyncing,
		obsidianbind.StateUnbinding,
	},
	obsidianbind.StateConflict: {
		obsidianbind.StateSyncing,
		obsidianbind.StateUnbinding,
	},
	obsidianbind.StateError: {
		obsidianbind.StateValidating,
		obsidianbind.StateUnbinding,
	},
	obsidianbind.StateUnbinding: {
		obsidianbind.StateUnbound,
		obsidianbind.StateError,
		obsidianbind.StateDrifted, // crash recovery
	},
}

// AllowedTransitions returns a copy of all target states reachable from from.
func AllowedTransitions(from obsidianbind.BindingState) []obsidianbind.BindingState {
	list := allowedTransitionTable[from]
	out := make([]obsidianbind.BindingState, len(list))
	copy(out, list)
	return out
}

// CanTransition reports whether transitioning from -> to is permitted by the BindingFSM table.
func CanTransition(from, to obsidianbind.BindingState) bool {
	if !from.Valid() || !to.Valid() {
		return false
	}
	for _, candidate := range allowedTransitionTable[from] {
		if candidate == to {
			return true
		}
	}
	return false
}

// BindingFSM is a thread-safe finite state machine managing a single binding's lifecycle.
type BindingFSM struct {
	mu                  sync.RWMutex
	cfg                 FSMConfig
	state               obsidianbind.BindingState
	consecutiveFailures int
	backoffStep         int
	nextRetryAt         time.Time
	updatedAt           time.Time
	history             []TransitionRecord
}

// NewFSM initializes a BindingFSM at the given state (defaults to UNBOUND if empty).
func NewFSM(initial obsidianbind.BindingState, cfg ...FSMConfig) *BindingFSM {
	c := DefaultFSMConfig()
	if len(cfg) > 0 {
		if cfg[0].FailThreshold > 0 {
			c.FailThreshold = cfg[0].FailThreshold
		}
		if cfg[0].BaseBackoff > 0 {
			c.BaseBackoff = cfg[0].BaseBackoff
		}
		if cfg[0].MaxBackoff > 0 {
			c.MaxBackoff = cfg[0].MaxBackoff
		}
		if cfg[0].Now != nil {
			c.Now = cfg[0].Now
		}
	}
	if !initial.Valid() {
		initial = obsidianbind.StateUnbound
	}
	return &BindingFSM{
		cfg:       c,
		state:     initial,
		updatedAt: c.Now().UTC(),
	}
}

// State returns the current binding state.
func (f *BindingFSM) State() obsidianbind.BindingState {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.state
}

// CanTransition reports whether the FSM can transition from its current state to next.
func (f *BindingFSM) CanTransition(next obsidianbind.BindingState) bool {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return CanTransition(f.state, next)
}

// Transition validates and performs a direct state transition.
// Illegal transitions are rejected with ErrIllegalTransition without mutating state.
func (f *BindingFSM) Transition(next obsidianbind.BindingState, reason string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.transitionLocked(next, "", reason)
}

// Trigger resolves the target state for (currentState, event) and performs the transition.
func (f *BindingFSM) Trigger(event Event, reason string) (obsidianbind.BindingState, error) {
	f.mu.Lock()
	defer f.mu.Unlock()

	target, ok := resolveEventTarget(f.state, event)
	if !ok {
		return f.state, &TransitionError{
			From:   f.state,
			To:     "",
			Event:  event,
			Reason: reason,
		}
	}
	if err := f.transitionLocked(target, event, reason); err != nil {
		return f.state, err
	}
	return f.state, nil
}

// RecoverCrash downgrades any transient in-flight state (VALIDATING/BINDING/SYNCING/UNBINDING)
// to DRIFTED on process startup. Non-transient states are left untouched.
func (f *BindingFSM) RecoverCrash(reason string) (obsidianbind.BindingState, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()

	if !f.state.IsTransient() {
		return f.state, false
	}
	if reason == "" {
		reason = "process_restart_crash_recovery"
	}
	_ = f.transitionLocked(obsidianbind.StateDrifted, EventCrashRecover, reason)
	return f.state, true
}

// RecordSuccess resets consecutive failure counters and retry backoff.
func (f *BindingFSM) RecordSuccess() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.consecutiveFailures = 0
	f.backoffStep = 0
	f.nextRetryAt = time.Time{}
}

// RecordFailure increments failure counters and computes the next jittered exponential backoff timestamp.
func (f *BindingFSM) RecordFailure(now time.Time) (int, time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if now.IsZero() {
		now = f.cfg.Now()
	}
	f.consecutiveFailures++
	f.backoffStep++
	f.nextRetryAt = now.UTC().Add(f.computeBackoffWithJitterLocked())
	return f.consecutiveFailures, f.nextRetryAt
}

// ConsecutiveFailures returns the number of consecutive failures recorded.
func (f *BindingFSM) ConsecutiveFailures() int {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.consecutiveFailures
}

// NextRetryAt returns the scheduled retry timestamp after failure backoff.
func (f *BindingFSM) NextRetryAt() time.Time {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.nextRetryAt
}

// CanRetry reports whether the backoff cooldown has elapsed.
func (f *BindingFSM) CanRetry(now time.Time) bool {
	f.mu.RLock()
	defer f.mu.RUnlock()
	if f.nextRetryAt.IsZero() {
		return true
	}
	if now.IsZero() {
		now = f.cfg.Now()
	}
	return !now.Before(f.nextRetryAt)
}

// History returns a copy of the transition audit trail.
func (f *BindingFSM) History() []TransitionRecord {
	f.mu.RLock()
	defer f.mu.RUnlock()
	out := make([]TransitionRecord, len(f.history))
	copy(out, f.history)
	return out
}

func (f *BindingFSM) transitionLocked(next obsidianbind.BindingState, event Event, reason string) error {
	if !CanTransition(f.state, next) {
		return &TransitionError{
			From:   f.state,
			To:     next,
			Event:  event,
			Reason: reason,
		}
	}
	now := f.cfg.Now().UTC()
	rec := TransitionRecord{
		From:   f.state,
		To:     next,
		Event:  event,
		Reason: reason,
		At:     now,
	}
	f.state = next
	f.updatedAt = now
	if len(f.history) >= 64 {
		f.history = append(f.history[1:], rec)
	} else {
		f.history = append(f.history, rec)
	}
	return nil
}

func (f *BindingFSM) computeBackoffWithJitterLocked() time.Duration {
	exp := math.Pow(2, float64(f.backoffStep-1))
	delay := time.Duration(float64(f.cfg.BaseBackoff) * exp)
	if delay > f.cfg.MaxBackoff {
		delay = f.cfg.MaxBackoff
	}
	// Uniform jitter in [0.75, 1.25] to prevent thundering herd
	jitter := 0.75 + rand.Float64()*0.5
	return time.Duration(float64(delay) * jitter)
}

func resolveEventTarget(from obsidianbind.BindingState, event Event) (obsidianbind.BindingState, bool) {
	switch from {
	case obsidianbind.StateUnbound:
		if event == EventBindRequest {
			return obsidianbind.StateValidating, true
		}
	case obsidianbind.StateValidating:
		switch event {
		case EventValidateOK:
			return obsidianbind.StateBinding, true
		case EventValidateFail:
			return obsidianbind.StateError, true
		case EventCrashRecover:
			return obsidianbind.StateDrifted, true
		}
	case obsidianbind.StateBinding:
		switch event {
		case EventInitOK:
			return obsidianbind.StateBound, true
		case EventInitOKWithSync:
			return obsidianbind.StateSyncing, true
		case EventInitFail:
			return obsidianbind.StateError, true
		case EventCrashRecover:
			return obsidianbind.StateDrifted, true
		}
	case obsidianbind.StateBound:
		switch event {
		case EventSyncTrigger:
			return obsidianbind.StateSyncing, true
		case EventDriftDetected:
			return obsidianbind.StateDrifted, true
		case EventUnbindRequest:
			return obsidianbind.StateUnbinding, true
		}
	case obsidianbind.StateSyncing:
		switch event {
		case EventSyncOK:
			return obsidianbind.StateBound, true
		case EventConflictFound, EventMassDeleteGuard:
			return obsidianbind.StateConflict, true
		case EventIOOrRPCFail:
			return obsidianbind.StateError, true
		case EventCrashRecover:
			return obsidianbind.StateDrifted, true
		}
	case obsidianbind.StateDrifted:
		switch event {
		case EventSyncTrigger:
			return obsidianbind.StateSyncing, true
		case EventUnbindRequest:
			return obsidianbind.StateUnbinding, true
		}
	case obsidianbind.StateConflict:
		switch event {
		case EventResolveConflict:
			return obsidianbind.StateSyncing, true
		case EventUnbindRequest:
			return obsidianbind.StateUnbinding, true
		}
	case obsidianbind.StateError:
		switch event {
		case EventRetry, EventAutoHeal:
			return obsidianbind.StateValidating, true
		case EventUnbindRequest:
			return obsidianbind.StateUnbinding, true
		}
	case obsidianbind.StateUnbinding:
		switch event {
		case EventCleanupOK:
			return obsidianbind.StateUnbound, true
		case EventCleanupFail:
			return obsidianbind.StateError, true
		case EventCrashRecover:
			return obsidianbind.StateDrifted, true
		}
	}
	return "", false
}
