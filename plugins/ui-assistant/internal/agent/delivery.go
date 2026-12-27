package agent

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"os"
	"time"

	"linuxwebtool.local/ui-assistant/internal/policy"
	"linuxwebtool.local/ui-assistant/internal/session"
)

// All fields are guarded by runState.mu. Only terminal metadata survives a turn.
type deliveryState struct {
	receipts        []receipt
	failures        int
	paused, probing bool
}
type receipt struct {
	id, client, state string
	digest            [32]byte
	expires           time.Time
}

func (d *deliveryState) lookup(id, client string) *receipt {
	now := time.Now()
	for len(d.receipts) > 0 && !now.Before(d.receipts[0].expires) {
		d.receipts = d.receipts[1:]
	}
	for i := range d.receipts {
		r := &d.receipts[i]
		if r.id == id && r.client == client {
			return r
		}
	}
	return nil
}
func (d *deliveryState) finish(p *pendingTool, state string, digest [32]byte) {
	if p.id == "" {
		return
	}
	if len(d.receipts) >= 256 {
		d.receipts = d.receipts[1:]
	}
	d.receipts = append(d.receipts, receipt{p.id, p.client, state, digest, time.Now().Add(10 * time.Minute)})
}
func (r *runState) acceptResult(sess *session.Session, client string, res ToolResult) error {
	if err := checkLease(sess, client); err != nil {
		return err
	}
	raw, err := json.Marshal(res)
	if err != nil {
		return coded(policy.CodeInvalidRequest, "invalid result")
	}
	digest := sha256.Sum256(raw)
	if res.DeliveryID != "" {
		if prev := r.delivery.lookup(res.DeliveryID, client); prev != nil {
			if prev.state == "ACCEPTED" && prev.digest == digest {
				return nil
			}
			return coded(policy.CodeUnknownToolCall, "conflicting or expired receipt")
		}
	}
	p := r.pending[res.CallID]
	if p == nil || p.client != client || p.id != res.DeliveryID {
		return coded(policy.CodeUnknownToolCall, "unknown or completed call")
	}
	select {
	case p.ch <- res:
		delete(r.pending, res.CallID)
		r.delivery.finish(p, "ACCEPTED", digest)
		return nil
	default:
		return coded(policy.CodeUnknownToolCall, "duplicate result")
	}
}

func (e *Engine) Receipt(sess *session.Session, client, id string, received bool) string {
	r := e.getRunIfAny(sess.ID)
	if id == "" || r == nil {
		return "UNKNOWN"
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if sess.ValidateLease(client) != nil {
		return "UNKNOWN"
	}
	if prev := r.delivery.lookup(id, client); prev != nil {
		return prev.state
	}
	for _, p := range r.pending {
		if p.id == id && p.client == client {
			if received {
				p.received = true
			}
			if p.received {
				return "RECEIVED"
			}
			return "QUEUED"
		}
	}
	return "UNKNOWN"
}
func (r *runState) browserPaused() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.delivery.paused
}

func (e *Engine) waitBrowser(ctx context.Context, sess *session.Session, client string, r *runState, payload map[string]any, budget time.Duration, risk policy.Risk, probe bool) (ToolResult, string) {
	start := time.Now()
	call := payload["callId"].(string)
	id := randomID("d_")
	p := &pendingTool{ch: make(chan ToolResult, 1), id: id, client: client}
	r.mu.Lock()
	if ctx.Err() != nil {
		r.mu.Unlock()
		return ToolResult{}, "cancelled"
	}
	payload["turnId"] = r.messageID
	payload["deliveryId"] = id
	payload["controller"] = client
	payload["expiresAtMs"] = start.Add(budget).UnixMilli()
	r.pending[call] = p
	status := sess.Dispatch(client, payload)
	if _, modern := payload["deliveryId"]; !modern {
		p.id = ""
	}
	if status != "queued" {
		delete(r.pending, call)
	}
	r.mu.Unlock()

	var res ToolResult
	if status == "queued" {
		timer := time.NewTimer(time.Until(start.Add(budget)))
		defer timer.Stop()
		select {
		case res = <-p.ch:
			status = ""
		case <-timer.C:
			status = "timeout"
		case <-ctx.Done():
			status = "cancelled"
		}
	}
	r.mu.Lock()
	if status != "" {
		// SubmitToolResult and expiry serialize here. An already committed result wins.
		select {
		case res = <-p.ch:
			status = ""
		default:
			delete(r.pending, call)
			terminal := "UNDELIVERED"
			if status == "timeout" {
				terminal = "EXPIRED"
			} else if status == "cancelled" {
				terminal = "CANCELLED"
			}
			r.delivery.finish(p, terminal, [32]byte{})
		}
	}
	if probe {
		r.delivery.probing = false
		if status == "" && res.OK {
			r.delivery.paused = false
			r.delivery.failures = 0
		}
	} else if status == "" {
		r.delivery.failures = 0
	} else if status != "cancelled" && os.Getenv("LWT_ASSISTANT_DISABLE_BREAKER") != "1" {
		r.delivery.failures++
		if r.delivery.failures >= 2 || (risk != policy.RiskR0 && status == "timeout") {
			r.delivery.paused = true
		}
	}
	stage := status
	if stage == "" {
		stage = "accepted"
	} else if stage == "timeout" && p.received {
		stage = "received_timeout"
	}
	r.mu.Unlock()
	e.audit(sess, client, "browser_delivery", risk, "", "", "delivery", time.Since(start).Milliseconds(), "", "", id+" "+stage)
	return res, status
}

// A new SSE connection may probe a paused idle browser once. Never replay old commands.
func (e *Engine) ProbeBrowser(ctx context.Context, sess *session.Session, client string) {
	r := e.getRunIfAny(sess.ID)
	if r == nil {
		return
	}
	r.mu.Lock()
	if r.active || !r.delivery.paused || r.delivery.probing {
		r.mu.Unlock()
		return
	}
	r.delivery.probing = true
	if r.pending == nil {
		r.pending = make(map[string]*pendingTool)
	}
	r.mu.Unlock()
	_, _ = e.waitBrowser(ctx, sess, client, r, map[string]any{"callId": randomID("probe_"), "name": "ui.get_route", "arguments": map[string]any{}, "risk": "R0", "deadlineMs": 5000, "probe": true}, 5*time.Second, policy.RiskR0, true)
	r.mu.Lock()
	r.delivery.probing = false
	r.mu.Unlock()
}
