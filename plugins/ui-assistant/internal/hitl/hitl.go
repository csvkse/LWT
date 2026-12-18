package hitl

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sync"
	"time"

	"linuxwebtool.local/ui-assistant/internal/policy"
)

// Status is the approval FSM state.
type Status string

const (
	StatusPending      Status = "pending"
	StatusApproved     Status = "approved"
	StatusDenied       Status = "denied"
	StatusExpired      Status = "expired"
	StatusDisconnected Status = "disconnected"
	StatusConsumed     Status = "consumed"
)

var (
	ErrNotFound              = errors.New("approval not found")
	ErrMismatch              = errors.New("approval callId or argsHash mismatch")
	ErrExpired               = errors.New("approval expired")
	ErrConsumed              = errors.New("approval already consumed")
	ErrDecided               = errors.New("approval already decided")
	ErrDenied                = errors.New("approval denied")
	ErrNotApproved           = errors.New("approval has not been approved")
	ErrStrongConfirmRequired = errors.New("strong confirmation required")
)

// Decision is a human approve/deny submission.
type Decision struct {
	CallID        string `json:"callId"`
	ArgsHash      string `json:"argsHash"`
	Approved      bool   `json:"approved"`
	StrongConfirm bool   `json:"strongConfirm"`
	Reason        string `json:"reason"`
}

// Result is returned to the approval HTTP endpoint and SSE.
type Result struct {
	ApprovalID string `json:"approvalId"`
	Status     Status `json:"status"`
	Approved   bool   `json:"approved"`
}

// Approval is one single-use pending human confirmation.
type Approval struct {
	ID            string
	SessionID     string
	CallID        string
	Tool          string
	Risk          policy.Risk
	ArgsHash      string
	ArgsSummary   string
	Impact        string
	StrongConfirm bool
	ExpiresAt     time.Time
	Status        Status
	Reason        string
	timer         *time.Timer
	waiters       []chan Outcome
}

// Outcome is delivered to the waiting agent goroutine.
type Outcome struct {
	Approved bool
	Status   Status
	Reason   string
}

// Manager tracks approvals with expiry timers.
type Manager struct {
	mu    sync.Mutex
	items map[string]*Approval
}

// NewManager creates an approval manager.
func NewManager() *Manager {
	return &Manager{items: make(map[string]*Approval)}
}

func newID() string {
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		return "ap_fallback"
	}
	return "ap_" + hex.EncodeToString(b)
}

// Create registers a pending approval and arms its timeout timer.
func (m *Manager) Create(sessionID, callID, tool string, risk policy.Risk, argsHash, argsSummary, impact string, strongConfirm bool, timeout time.Duration) *Approval {
	if timeout <= 0 {
		timeout = 120 * time.Second
	}
	a := &Approval{
		ID:            newID(),
		SessionID:     sessionID,
		CallID:        callID,
		Tool:          tool,
		Risk:          risk,
		ArgsHash:      argsHash,
		ArgsSummary:   argsSummary,
		Impact:        impact,
		StrongConfirm: strongConfirm,
		ExpiresAt:     time.Now().UTC().Add(timeout),
		Status:        StatusPending,
	}
	m.mu.Lock()
	m.items[a.ID] = a
	a.timer = time.AfterFunc(timeout, func() {
		m.resolve(a.ID, StatusExpired, "approval_timeout", false)
	})
	m.mu.Unlock()
	return a
}

// Get returns a snapshot of the approval metadata.
func (m *Manager) Get(id string) (Approval, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	a, ok := m.items[id]
	if !ok {
		return Approval{}, false
	}
	cp := *a
	cp.timer = nil
	cp.waiters = nil
	return cp, true
}

// Submit consumes a user's approve/deny click exactly once.
func (m *Manager) Submit(sessionID, approvalID string, d Decision) (Result, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	a, ok := m.items[approvalID]
	if !ok || a.SessionID != sessionID {
		return Result{}, ErrNotFound
	}
	switch a.Status {
	case StatusPending:
	case StatusConsumed:
		return Result{ApprovalID: a.ID, Status: a.Status}, ErrConsumed
	case StatusExpired, StatusDisconnected:
		return Result{ApprovalID: a.ID, Status: a.Status}, ErrExpired
	case StatusApproved, StatusDenied:
		return Result{ApprovalID: a.ID, Status: a.Status}, ErrDecided
	default:
		return Result{ApprovalID: a.ID, Status: a.Status}, ErrDecided
	}
	if d.CallID != a.CallID || d.ArgsHash != a.ArgsHash {
		return Result{ApprovalID: a.ID, Status: a.Status}, ErrMismatch
	}
	if d.Approved && a.StrongConfirm && !d.StrongConfirm {
		return Result{ApprovalID: a.ID, Status: a.Status}, ErrStrongConfirmRequired
	}
	status := StatusDenied
	if d.Approved {
		status = StatusApproved
	}
	a.Status = status
	a.Reason = d.Reason
	if a.timer != nil {
		a.timer.Stop()
	}
	m.notifyLocked(a, Outcome{Approved: d.Approved, Status: status, Reason: d.Reason})
	return Result{ApprovalID: a.ID, Status: status, Approved: d.Approved}, nil
}

// Consume transitions APPROVED -> CONSUMED exactly once, re-checking bindings.
func (m *Manager) Consume(sessionID, approvalID, callID, argsHash string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	a, ok := m.items[approvalID]
	if !ok || a.SessionID != sessionID {
		return ErrNotFound
	}
	if callID != a.CallID || argsHash != a.ArgsHash {
		return ErrMismatch
	}
	switch a.Status {
	case StatusApproved:
		a.Status = StatusConsumed
		return nil
	case StatusConsumed:
		return ErrConsumed
	case StatusExpired, StatusDisconnected:
		return ErrExpired
	case StatusDenied:
		return ErrDenied
	default:
		return ErrNotApproved
	}
}

// Await blocks until a decision, timeout or cancellation.
func (m *Manager) Await(ctx context.Context, sessionID, approvalID string) Outcome {
	m.mu.Lock()
	a, ok := m.items[approvalID]
	if !ok || a.SessionID != sessionID {
		m.mu.Unlock()
		return Outcome{Status: StatusExpired, Reason: "not_found"}
	}
	if a.Status != StatusPending {
		out := outcomeFrom(a)
		m.mu.Unlock()
		return out
	}
	ch := make(chan Outcome, 1)
	a.waiters = append(a.waiters, ch)
	m.mu.Unlock()

	select {
	case out := <-ch:
		return out
	case <-ctx.Done():
		select {
		case out := <-ch:
			return out
		default:
		}
		return m.finishIfPending(approvalID, StatusExpired, "cancelled")
	}
}

// DenyPending auto-denies all pending approvals for a session.
func (m *Manager) DenyPending(sessionID string, status Status, reason string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, a := range m.items {
		if a.SessionID == sessionID && a.Status == StatusPending {
			m.finishLocked(a, status, reason)
		}
	}
}

func (m *Manager) resolve(id string, status Status, reason string, approved bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	a, ok := m.items[id]
	if !ok || a.Status != StatusPending {
		return
	}
	a.Status = status
	a.Reason = reason
	m.notifyLocked(a, Outcome{Approved: approved, Status: status, Reason: reason})
}

func (m *Manager) finishIfPending(id string, status Status, reason string) Outcome {
	m.mu.Lock()
	defer m.mu.Unlock()
	a, ok := m.items[id]
	if !ok {
		return Outcome{Status: status, Reason: reason}
	}
	if a.Status == StatusPending {
		m.finishLocked(a, status, reason)
	}
	return outcomeFrom(a)
}

func (m *Manager) finishLocked(a *Approval, status Status, reason string) {
	a.Status = status
	a.Reason = reason
	if a.timer != nil {
		a.timer.Stop()
	}
	m.notifyLocked(a, outcomeFrom(a))
}

func outcomeFrom(a *Approval) Outcome {
	return Outcome{Approved: a.Status == StatusApproved || a.Status == StatusConsumed, Status: a.Status, Reason: a.Reason}
}

func (m *Manager) notifyLocked(a *Approval, out Outcome) {
	for _, ch := range a.waiters {
		select {
		case ch <- out:
		default:
		}
	}
	a.waiters = nil
}
