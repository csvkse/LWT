package search

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/provider"
)

type simulated struct {
	provider.Provider
	cfg domain.SourceConfig
	run func(context.Context, string, string) (domain.SearchPage, error)
}

func (p simulated) Info() domain.ProviderInfo {
	return domain.ProviderInfo{ID: p.cfg.ID, Enabled: true, Limits: p.cfg.Limits}
}
func (p simulated) Search(ctx context.Context, _ domain.SearchQuery, _ string) (domain.SearchPage, error) {
	return p.run(ctx, p.cfg.ID, p.cfg.BaseURL)
}

func TestSelectedSourcesAndIsolation(t *testing.T) {
	reg := provider.NewRegistry(nil, provider.RuntimeContext{})
	var mu sync.Mutex
	running, peak, calls := 0, 0, 0
	hosts := map[string]int{}
	run := func(ctx context.Context, id, host string) (domain.SearchPage, error) {
		mu.Lock()
		running++
		calls++
		hosts[host]++
		peak = max(peak, running)
		if hosts[host] > 2 || running > 8 {
			t.Errorf("limits exceeded %s %d", host, running)
		}
		mu.Unlock()
		defer func() { mu.Lock(); running--; hosts[host]--; mu.Unlock() }()
		if id == "src-0" {
			<-ctx.Done()
			return domain.SearchPage{}, ctx.Err()
		}
		if id == "src-1" {
			return domain.SearchPage{}, domain.ErrUpstream("HTTP_429", "429", true, nil)
		}
		time.Sleep(20 * time.Millisecond)
		return domain.SearchPage{Items: []domain.Resource{{ID: id}}}, nil
	}
	reg.RegisterAdapter("rest-json", func(c domain.SourceConfig, _ provider.RuntimeContext) (provider.Provider, error) {
		return simulated{cfg: c, run: run}, nil
	})
	q := domain.SearchQuery{}
	for i := 0; i < 300; i++ {
		id := fmt.Sprintf("src-%d", i)
		host := fmt.Sprintf("origin%d.example.org", i%4)
		cfg := domain.SourceConfig{SchemaVersion: 1, ID: id, Name: id, Enabled: true, Adapter: "rest-json", ResourceTypes: []string{"document"}, BaseURL: "https://" + host, AllowedHosts: []string{host}, Limits: domain.ProviderLimits{TimeoutSec: 1}}
		if _, err := reg.UpsertConfig(context.Background(), cfg, false, false); err != nil {
			t.Fatal(err)
		}
		if i < 12 {
			q.SourceIDs = append(q.SourceIDs, id)
		}
	}
	svc := NewService(reg, nil, provider.RuntimeContext{})
	snap, err := svc.StartSearch(context.Background(), q)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for snap.Status == "running" && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
		snap, err = svc.GetSession(snap.ID)
		if err != nil {
			t.Fatal(err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if calls != 12 || len(snap.Sources) != 12 || peak < 2 || snap.Sources["src-0"].Status != "timeout" || !snap.Sources["src-1"].Retryable {
		t.Fatalf("calls=%d peak=%d %+v", calls, peak, snap.Sources)
	}
	for i := 2; i < 12; i++ {
		if snap.Sources[fmt.Sprintf("src-%d", i)].Status != "ok" {
			t.Fatal(i)
		}
	}
}
