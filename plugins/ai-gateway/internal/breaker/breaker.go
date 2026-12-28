package breaker

import (
	"math/rand/v2"
	"sync"
	"time"
)

type State string

const (
	StateClosed   State = "closed"
	StateOpen     State = "open"
	StateHalfOpen State = "half_open"
	StateDisabled State = "disabled"
)

type Outcome int

const (
	OutcomeSuccess Outcome = iota
	OutcomeRetryable
	OutcomeAuthFailure
	OutcomeNonRetryable
	OutcomeAbort
)

// Event describes a state transition for tests and diagnostics.
type Event struct {
	ChannelID string
	From      State
	To        State
	Reason    string
	At        time.Time
}

type channelState struct {
	state            State
	failures         int
	authFailures     int
	consecutiveOpens int
	openedUntil      time.Time
	probeInFlight    bool
	lastError        string
}

const maxExponentialCooldown = 5 * time.Minute

func (b *Breaker) nextCooldownLocked(st *channelState, retryAfter time.Duration) time.Duration {
	if retryAfter > 0 {
		return retryAfter
	}
	shift := st.consecutiveOpens
	if shift > 4 {
		shift = 4
	}
	d := b.cooldown << uint(shift)
	if d > maxExponentialCooldown {
		d = maxExponentialCooldown
	}
	if b.jitter != nil {
		return b.jitter(d)
	}
	return d
}

// DefaultFullJitter scales cooldown into [0.5*d, 1.0*d] to prevent half-open thundering herds.
func DefaultFullJitter(d time.Duration) time.Duration {
	if d <= 0 {
		return d
	}
	half := d / 2
	if half <= 0 {
		return d
	}
	return half + time.Duration(rand.Int64N(int64(d-half)+1))
}

// Breaker is an in-memory circuit breaker per upstream channel.
type Breaker struct {
	mu        sync.Mutex
	threshold int
	cooldown  time.Duration
	now       func() time.Time
	jitter    func(time.Duration) time.Duration
	states    map[string]*channelState
	events    []Event
}

func New(threshold int, cooldown time.Duration) *Breaker {
	if threshold < 1 {
		threshold = 3
	}
	if cooldown <= 0 {
		cooldown = 30 * time.Second
	}
	return &Breaker{
		threshold: threshold,
		cooldown:  cooldown,
		now:       time.Now,
		states:    make(map[string]*channelState),
	}
}

func (b *Breaker) SetNow(fn func() time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if fn != nil {
		b.now = fn
	}
}

// SetJitter configures an optional cooldown jitter function (e.g. DefaultFullJitter).
func (b *Breaker) SetJitter(fn func(time.Duration) time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.jitter = fn
}

func (b *Breaker) get(id string) *channelState {
	st, ok := b.states[id]
	if !ok {
		st = &channelState{state: StateClosed}
		b.states[id] = st
	}
	return st
}

func (b *Breaker) transitionLocked(id string, st *channelState, to State, reason string) {
	if st.state == to {
		return
	}
	ev := Event{ChannelID: id, From: st.state, To: to, Reason: reason, At: b.now()}
	st.state = to
	b.events = append(b.events, ev)
	if len(b.events) > 1000 {
		b.events = b.events[len(b.events)-1000:]
	}
}

// Allow reports whether a request may use the channel, and whether it is the
// single half-open probe. Disabled channels are filtered before calling.
func (b *Breaker) Allow(id string) (allowed bool, probe bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	st := b.get(id)
	switch st.state {
	case StateClosed:
		return true, false
	case StateOpen:
		if !b.now().Before(st.openedUntil) {
			b.transitionLocked(id, st, StateHalfOpen, "cooldown_elapsed")
			st.probeInFlight = true
			return true, true
		}
		return false, false
	case StateHalfOpen:
		if st.probeInFlight {
			return false, false
		}
		st.probeInFlight = true
		return true, true
	default:
		return false, false
	}
}

// Record applies an outcome to the channel state machine.
func (b *Breaker) Record(id string, outcome Outcome, reason string, retryAfter time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	st := b.get(id)
	if outcome == OutcomeAbort {
		if st.state == StateHalfOpen {
			st.probeInFlight = false
		}
		return
	}
	switch outcome {
	case OutcomeSuccess:
		st.failures = 0
		st.authFailures = 0
		st.consecutiveOpens = 0
		st.probeInFlight = false
		st.lastError = ""
		if st.state != StateClosed {
			b.transitionLocked(id, st, StateClosed, "success")
		}
	case OutcomeNonRetryable:
		// A valid client error proves the channel is reachable; only release the probe.
		st.probeInFlight = false
		if st.state == StateHalfOpen {
			b.transitionLocked(id, st, StateClosed, "probe_client_error")
		}
	case OutcomeRetryable, OutcomeAuthFailure:
		st.lastError = reason
		if st.state == StateHalfOpen {
			st.probeInFlight = false
			st.consecutiveOpens++
			st.openedUntil = b.now().Add(b.nextCooldownLocked(st, retryAfter))
			b.transitionLocked(id, st, StateOpen, reason)
			return
		}
		if outcome == OutcomeAuthFailure {
			st.authFailures++
			if st.authFailures >= b.threshold {
				st.openedUntil = b.now().Add(b.cooldown)
				b.transitionLocked(id, st, StateOpen, "auth_failed")
				return
			}
		}
		st.failures++
		if st.failures >= b.threshold {
			until := b.now().Add(b.cooldown)
			if retryAfter > 0 {
				until = b.now().Add(retryAfter)
			}
			st.openedUntil = until
			b.transitionLocked(id, st, StateOpen, reason)
		}
	}
}

// SetDisabled reflects administrator intent. Disabling resets state; enabling
// starts closed with cleared counters.
func (b *Breaker) SetDisabled(id string, disabled bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	st := b.get(id)
	if disabled {
		st.failures = 0
		st.authFailures = 0
		st.probeInFlight = false
		b.transitionLocked(id, st, StateDisabled, "admin_disabled")
		return
	}
	if st.state == StateDisabled {
		st.failures = 0
		st.authFailures = 0
		st.probeInFlight = false
		b.transitionLocked(id, st, StateClosed, "admin_enabled")
	}
}

// Reset forgets a channel (e.g., after deletion).
func (b *Breaker) Reset(id string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.states, id)
}

// State returns the current breaker state and last error code.
func (b *Breaker) State(id string) (State, string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	st, ok := b.states[id]
	if !ok {
		return StateClosed, ""
	}
	if st.state == StateOpen && !b.now().Before(st.openedUntil) {
		return StateHalfOpen, st.lastError
	}
	return st.state, st.lastError
}

// Events returns a copy of recorded transitions.
func (b *Breaker) Events() []Event {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]Event, len(b.events))
	copy(out, b.events)
	return out
}
