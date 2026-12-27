package proxy

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"linuxwebtool.local/ai-gateway/internal/protocol"
)

func TestAcquireWithWaitSmoothesShortBurst(t *testing.T) {
	p := &Proxy{}
	if !p.acquire(1) {
		t.Fatalf("first acquire should succeed")
	}
	go func() {
		time.Sleep(120 * time.Millisecond)
		p.release()
	}()
	start := time.Now()
	if !p.acquireWithWait(context.Background(), 1, 1*time.Second) {
		t.Fatalf("expected queued acquire to succeed after holder released")
	}
	p.release()
	if elapsed := time.Since(start); elapsed < 100*time.Millisecond {
		t.Fatalf("expected waiter to block until release, elapsed=%v", elapsed)
	}
}

func TestWriteErrorSetsGatewayDiagnosticHeaders(t *testing.T) {
	p := &Proxy{}
	rec := httptest.NewRecorder()
	ls := newLogState(protocol.ProtoOpenAIChat)
	p.writeError(rec, ls, protocol.NewError(http.StatusTooManyRequests, "rate_limited", "slow down"))
	if got := rec.Header().Get("X-Gateway-Retryable"); got != "true" {
		t.Fatalf("X-Gateway-Retryable = %q, want true", got)
	}
	if got := rec.Header().Get("X-Gateway-Error-Category"); got != "rate_limited" {
		t.Fatalf("X-Gateway-Error-Category = %q, want rate_limited", got)
	}

	rec2 := httptest.NewRecorder()
	ls2 := newLogState(protocol.ProtoOpenAIChat)
	p.writeError(rec2, ls2, protocol.NewError(http.StatusBadRequest, "invalid_request", "bad json"))
	if got := rec2.Header().Get("X-Gateway-Retryable"); got != "false" {
		t.Fatalf("X-Gateway-Retryable = %q, want false", got)
	}
}
