package rag

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestClientHealthAndSearch(t *testing.T) {
	var calls int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		if r.Header.Get("X-LWT-Internal-Secret") != "sec-123" || r.Header.Get("X-LWT-Caller-Plugin") != "story-studio" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		var env brokerInvokeReq
		if err := json.NewDecoder(r.Body).Decode(&env); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if env.PluginId != targetPluginID {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		wrap := func(inner interface{}) {
			b, _ := json.Marshal(inner)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"success":    true,
				"statusCode": 200,
				"output":     string(b),
			})
		}
		switch env.ActionOrPath {
		case "/health":
			wrap(map[string]interface{}{"ok": true, "state": "HEALTHY", "ready": true, "version": "1.0.0"})
		case "/rag/sources":
			wrap(map[string]interface{}{
				"ok":      true,
				"sources": []Source{{ID: "kb1", Name: "考据库", Enabled: true}},
			})
		case "/rag/search":
			if env.Payload == "" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			wrap(SearchResponse{
				OK:     true,
				Engine: "hybrid",
				Hits:   []Hit{{ID: "1", KBID: "kb1", Title: "唐代长安", SourceKey: "tang.md", Content: "坊市制度严明", Score: 0.88}},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cli := NewClient(srv.URL, "sec-123", "story-studio")
	st := cli.Health(context.Background())
	if !st.Available || st.State != "HEALTHY" {
		t.Fatalf("expected HEALTHY, got %+v", st)
	}
	sources, err := cli.Sources(context.Background())
	if err != nil || len(sources) != 1 || sources[0].ID != "kb1" {
		t.Fatalf("unexpected sources: %+v, err=%v", sources, err)
	}

	req := SearchRequest{Query: "长安坊市", KBIDs: []string{"kb1"}, TopK: 3}
	res1 := cli.Search(context.Background(), req, 2*time.Second)
	if !res1.OK || len(res1.Hits) != 1 || res1.Hits[0].Title != "唐代长安" {
		t.Fatalf("unexpected search res1: %+v", res1)
	}
	before := atomic.LoadInt32(&calls)
	// Second identical search should hit LRU cache
	res2 := cli.Search(context.Background(), req, 2*time.Second)
	if !res2.OK || atomic.LoadInt32(&calls) != before {
		t.Fatalf("expected cache hit, calls before=%d after=%d", before, atomic.LoadInt32(&calls))
	}
}

func TestClientNegativeCacheAndCircuitBreaker(t *testing.T) {
	var code atomic.Int32
	code.Store(http.StatusForbidden)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(int(code.Load()))
	}))
	defer srv.Close()

	cli := NewClient(srv.URL, "sec", "story-studio")
	st := cli.Health(context.Background())
	if st.State != "FORBIDDEN" {
		t.Fatalf("expected FORBIDDEN, got %+v", st)
	}
	// Reset and test 3 consecutive 503 -> CIRCUIT_OPEN
	cli.ResetCircuit()
	code.Store(http.StatusServiceUnavailable)
	for i := 0; i < 3; i++ {
		res := cli.Search(context.Background(), SearchRequest{Query: "q" + string(rune('0'+i))}, time.Second)
		if res.OK {
			t.Fatalf("expected failure on attempt %d", i)
		}
	}
	resOpen := cli.Search(context.Background(), SearchRequest{Query: "q_open"}, time.Second)
	if resOpen.Skipped != "circuit_open" {
		t.Fatalf("expected circuit_open, got %+v", resOpen)
	}
}

func TestClientTimeoutAndOversizeTruncation(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(120 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(strings.Repeat("x", 200*1024)))
	}))
	defer srv.Close()

	cli := NewClient(srv.URL, "sec", "story-studio")
	res := cli.Search(context.Background(), SearchRequest{Query: "slow"}, 30*time.Millisecond)
	if res.OK || res.Skipped != "timeout" {
		t.Fatalf("expected timeout skip, got %+v", res)
	}
}

func TestDedupeAndRankHits(t *testing.T) {
	hits := []Hit{
		{KBID: "k1", Title: "玄铁重剑", SourceKey: "a.md", Content: "玄铁重剑重八八六十四斤，大巧不工", Score: 0.9},
		{KBID: "k2", Title: "风物志", SourceKey: "b.md", Content: "长安西市胡商云集，丝绸香料琳琅满目", Score: 0.7},
		{KBID: "k2", Title: "风物志2", SourceKey: "b.md", Content: "东市多达官显贵宅邸，规制森严", Score: 0.65},
		{KBID: "k2", Title: "风物志3", SourceKey: "b.md", Content: "朱雀大街宽百步，贯通南北", Score: 0.6},
	}
	out := DedupeAndRankHits(hits, []string{"玄铁重剑 玄铁重剑重八八六十四斤，大巧不工"}, map[string]string{"k2": "lore"}, 5)
	if len(out) != 2 {
		t.Fatalf("expected 2 hits after dedupe & per-source cap(2), got %d: %+v", len(out), out)
	}
	if out[0].Title != "风物志" {
		t.Fatalf("unexpected top hit: %+v", out[0])
	}
}
