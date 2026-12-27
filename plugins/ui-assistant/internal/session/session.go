package session

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/ui-assistant/internal/policy"
)

// State is the session FSM state.
type State string

const (
	StateIdle             State = "IDLE"
	StatePlanning         State = "PLANNING"
	StateAwaitingApproval State = "AWAITING_APPROVAL"
	StateExecutingTool    State = "EXECUTING_TOOL"
	StateStreaming        State = "STREAMING"
	StateCompleted        State = "COMPLETED"
	StateError            State = "ERROR"
	StateCancelled        State = "CANCELLED"
)

var (
	ErrInvalidTransition = errors.New("invalid session state transition")
	ErrClientIDRequired  = errors.New("clientId is required")
	ErrSessionLocked     = errors.New("session is controlled by another tab")
	ErrSessionClosed     = errors.New("session is closed")
	ErrInvalidMode       = errors.New("invalid mode")
)

var transitions = map[State]map[State]bool{
	StateIdle: {
		StatePlanning:  true,
		StateCancelled: true,
	},
	StatePlanning: {
		StatePlanning:         true,
		StateStreaming:        true,
		StateAwaitingApproval: true,
		StateExecutingTool:    true,
		StateCompleted:        true,
		StateError:            true,
		StateCancelled:        true,
	},
	StateAwaitingApproval: {
		StateAwaitingApproval: true,
		StateExecutingTool:    true,
		StatePlanning:         true,
		StateStreaming:        true,
		StateError:            true,
		StateCancelled:        true,
	},
	StateExecutingTool: {
		StateExecutingTool:    true,
		StateAwaitingApproval: true,
		StatePlanning:         true,
		StateStreaming:        true,
		StateError:            true,
		StateCancelled:        true,
	},
	StateStreaming: {
		StateStreaming:        true,
		StatePlanning:         true,
		StateAwaitingApproval: true,
		StateExecutingTool:    true,
		StateCompleted:        true,
		StateError:            true,
		StateCancelled:        true,
	},
	StateCompleted: {
		StatePlanning:  true,
		StateCancelled: true,
	},
	StateError: {
		StatePlanning:  true,
		StateCancelled: true,
	},
	StateCancelled: {},
}

// CanTransition reports whether from -> to is allowed by the FSM table.
func CanTransition(from, to State) bool {
	m, ok := transitions[from]
	if !ok {
		return false
	}
	return m[to]
}

// Snapshot is the public JSON view of a session.
type Snapshot struct {
	SessionID          string      `json:"sessionId"`
	State              State       `json:"state"`
	Mode               policy.Mode `json:"mode"`
	ControllerClientID string      `json:"controllerClientId"`
	Title              string      `json:"title,omitempty"`
	CreatedAt          string      `json:"createdAt"`
	ExpiresAt          string      `json:"expiresAt"`
}

// Event is broadcast to SSE subscribers.
type Event struct {
	Type    string
	Payload map[string]any
}

// Subscriber is one SSE connection.
type Subscriber struct {
	sequence uint64
	modern   bool
	Events   chan Event
	Done     chan struct{}
	once     sync.Once
}

func (s *Subscriber) close() { s.once.Do(func() { close(s.Done) }) }

// Session is one UI assistant conversation bound to a single controller tab.
type Session struct {
	mu                 sync.RWMutex
	ID                 string
	Title              string
	Actor              string
	State              State
	Mode               policy.Mode
	ControllerClientID string
	CreatedAt          time.Time
	ExpiresAt          time.Time
	sequence           uint64
	subs               map[*Subscriber]struct{}
}

func newSessionID() string {
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		return "s_fallback"
	}
	return "s_" + hex.EncodeToString(b)
}

// New creates a session in IDLE.
func New(clientID string, mode policy.Mode, title, actor string) (*Session, error) {
	clientID = strings.TrimSpace(clientID)
	if clientID == "" || len(clientID) > 128 {
		return nil, ErrClientIDRequired
	}
	if !policy.ValidMode(mode) {
		return nil, ErrInvalidMode
	}
	now := time.Now().UTC()
	return &Session{
		ID:                 newSessionID(),
		Title:              title,
		Actor:              actor,
		State:              StateIdle,
		Mode:               mode,
		ControllerClientID: clientID,
		CreatedAt:          now,
		ExpiresAt:          now.Add(2 * time.Hour),
		subs:               make(map[*Subscriber]struct{}),
	}, nil
}

// Snapshot returns a locked copy of session metadata.
func (s *Session) Snapshot() Snapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return Snapshot{
		SessionID:          s.ID,
		State:              s.State,
		Mode:               s.Mode,
		ControllerClientID: s.ControllerClientID,
		Title:              s.Title,
		CreatedAt:          s.CreatedAt.Format(time.RFC3339Nano),
		ExpiresAt:          s.ExpiresAt.Format(time.RFC3339Nano),
	}
}

// GetMode returns the current mode.
func (s *Session) GetMode() policy.Mode {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.Mode
}

// GetState returns the current state.
func (s *Session) GetState() State {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.State
}

// SetTitle updates the session display title.
func (s *Session) SetTitle(title string) {
	s.mu.Lock()
	s.Title = title
	s.mu.Unlock()
}

// TouchTTL extends the idle expiry deadline from now.
func (s *Session) TouchTTL(ttl time.Duration) {
	if ttl <= 0 {
		return
	}
	s.mu.Lock()
	s.ExpiresAt = time.Now().UTC().Add(ttl)
	s.mu.Unlock()
}

// SetExpiry sets the idle expiry deadline explicitly.
func (s *Session) SetExpiry(at time.Time) {
	s.mu.Lock()
	s.ExpiresAt = at
	s.mu.Unlock()
}

// IsExpired reports whether the idle deadline has passed.
func (s *Session) IsExpired(now time.Time) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return !s.ExpiresAt.IsZero() && s.ExpiresAt.Before(now)
}

// Reapable reports whether an expired session is idle and has no SSE subscribers.
func (s *Session) Reapable(now time.Time) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.ExpiresAt.IsZero() || !s.ExpiresAt.Before(now) {
		return false
	}
	if len(s.subs) > 0 {
		return false
	}
	switch s.State {
	case StatePlanning, StateStreaming, StateAwaitingApproval, StateExecutingTool:
		return false
	}
	return true
}

// ValidateLease checks the single-controller tab lease.
func (s *Session) ValidateLease(clientID string) error {
	clientID = strings.TrimSpace(clientID)
	if clientID == "" {
		return ErrClientIDRequired
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if clientID != s.ControllerClientID {
		return ErrSessionLocked
	}
	return nil
}

// SetMode changes mode unless closed; caller audits.
func (s *Session) SetMode(mode policy.Mode) error {
	if !policy.ValidMode(mode) {
		return ErrInvalidMode
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.State == StateCancelled {
		return ErrSessionClosed
	}
	s.Mode = mode
	return nil
}

// Transition applies the FSM table and emits a state event.
func (s *Session) Transition(to State) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.State == to {
		if !CanTransition(s.State, to) {
			return ErrInvalidTransition
		}
		return nil
	}
	if !CanTransition(s.State, to) {
		return ErrInvalidTransition
	}
	s.State = to
	s.broadcastLocked("state", map[string]any{"state": string(to)})
	return nil
}

// ForceState moves to a state bypassing the normal table (used for terminal cancellation).
func (s *Session) Cancel(reason string) {
	s.mu.Lock()
	if s.State == StateCancelled {
		s.mu.Unlock()
		return
	}
	s.State = StateCancelled
	s.broadcastLocked("cancelled", map[string]any{"reason": reason})
	for sub := range s.subs {
		delete(s.subs, sub)
		sub.close()
	}
	s.mu.Unlock()
}

// ForceState moves to a non-terminal state bypassing the FSM table (used when
// a turn is interrupted so the session returns to IDLE without closing).
func (s *Session) ForceState(to State, reason string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.State == StateCancelled {
		return false
	}
	if s.State == to {
		return false
	}
	s.State = to
	payload := map[string]any{"state": string(to)}
	if reason != "" {
		payload["reason"] = reason
	}
	s.broadcastLocked("state", payload)
	return true
}

// Takeover explicitly transfers the controller lease to newClientID.
func (s *Session) Takeover(newClientID string) error {
	newClientID = strings.TrimSpace(newClientID)
	if newClientID == "" || len(newClientID) > 128 {
		return ErrClientIDRequired
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.State == StateCancelled {
		return ErrSessionClosed
	}
	if newClientID == s.ControllerClientID {
		return nil
	}
	s.ControllerClientID = newClientID
	for sub := range s.subs {
		delete(s.subs, sub)
		sub.close()
	}
	return nil
}

// Broadcast fans out a non-blocking event to current subscribers.
func (s *Session) Broadcast(eventType string, payload map[string]any) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	s.broadcastLocked(eventType, payload)
}

func (s *Session) broadcastLocked(eventType string, payload map[string]any) {
	ev := Event{Type: eventType, Payload: payload}
	for sub := range s.subs {
		select {
		case sub.Events <- ev:
		default:
			// Slow SSE consumer: drop rather than block the runtime loop.
		}
	}
}

// Subscribe registers an SSE writer.
func (s *Session) Subscribe() (*Subscriber, error) {
	return s.SubscribeController(s.Snapshot().ControllerClientID, false)
}

func (s *Session) SubscribeController(client string, modern bool) (*Subscriber, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.State == StateCancelled {
		return nil, ErrSessionClosed
	}
	if client != s.ControllerClientID {
		return nil, ErrSessionLocked
	}
	s.sequence++
	sub := &Subscriber{sequence: s.sequence, modern: modern, Events: make(chan Event, 256), Done: make(chan struct{})}
	s.subs[sub] = struct{}{}
	return sub, nil
}

// Unsubscribe removes sub and returns the remaining subscriber count.
func (s *Session) Unsubscribe(sub *Subscriber) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.subs[sub]; ok {
		delete(s.subs, sub)
		sub.close()
	}
	return len(s.subs)
}

// ActiveSubscribers returns the current SSE subscriber count.
func (s *Session) ActiveSubscribers() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.subs)
}

// Manager tracks active sessions in memory.
type Manager struct {
	mu       sync.RWMutex
	sessions map[string]*Session
}

// NewManager creates a session manager.
func NewManager() *Manager {
	return &Manager{sessions: make(map[string]*Session)}
}

// Create makes a new session and registers it.
func (m *Manager) Create(clientID string, mode policy.Mode, title, actor string) (*Session, error) {
	if len(title) > 120 {
		title = title[:120]
	}
	s, err := New(clientID, mode, title, actor)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	m.sessions[s.ID] = s
	m.mu.Unlock()
	return s, nil
}

// Restore registers a session with an existing ID (used by resume from transcript).
func (m *Manager) Restore(id, clientID string, mode policy.Mode, title, actor string, createdAt time.Time) (*Session, error) {
	clientID = strings.TrimSpace(clientID)
	if clientID == "" || len(clientID) > 128 {
		return nil, ErrClientIDRequired
	}
	if !policy.ValidMode(mode) {
		return nil, ErrInvalidMode
	}
	if id == "" {
		id = newSessionID()
	}
	if len(title) > 120 {
		title = title[:120]
	}
	now := time.Now().UTC()
	if createdAt.IsZero() {
		createdAt = now
	}
	s := &Session{
		ID:                 id,
		Title:              title,
		Actor:              actor,
		State:              StateIdle,
		Mode:               mode,
		ControllerClientID: clientID,
		CreatedAt:          createdAt.UTC(),
		ExpiresAt:          now.Add(2 * time.Hour),
		subs:               make(map[*Subscriber]struct{}),
	}
	m.mu.Lock()
	if existing, ok := m.sessions[id]; ok {
		m.mu.Unlock()
		return existing, nil
	}
	m.sessions[id] = s
	m.mu.Unlock()
	return s, nil
}

// CleanupExpired removes expired idle sessions and returns their IDs.
func (m *Manager) CleanupExpired(now time.Time) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	var removed []string
	for id, s := range m.sessions {
		if s.Reapable(now) {
			delete(m.sessions, id)
			removed = append(removed, id)
		}
	}
	return removed
}

// Get returns a session by ID.
func (m *Manager) Get(id string) (*Session, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	s, ok := m.sessions[id]
	return s, ok
}

// Delete removes a session from the registry.
func (m *Manager) Delete(id string) {
	m.mu.Lock()
	delete(m.sessions, id)
	m.mu.Unlock()
}

// List returns snapshots of all live sessions.
func (m *Manager) List() []Snapshot {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]Snapshot, 0, len(m.sessions))
	for _, s := range m.sessions {
		out = append(out, s.Snapshot())
	}
	return out
}

// Count returns active session count.
func (m *Manager) Count() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.sessions)
}

// Dispatch targets only the latest controller stream. Never replay a command on an older stream.
func (s *Session) Dispatch(client string, payload map[string]any) string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if client != s.ControllerClientID || s.State == StateCancelled {
		return "revoked"
	}
	for sub := range s.subs {
		if sub.sequence != s.sequence {
			continue
		}
		if !sub.modern {
			delete(payload, "deliveryId")
		}
		select {
		case sub.Events <- Event{Type: "tool_request", Payload: payload}:
			return "queued"
		default:
			return "queue_full"
		}
	}
	return "no_controller"
}
