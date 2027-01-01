package search

import (
	"context"
	"linuxwebtool.local/resource-hub/internal/domain"
	"net/url"
	"strings"
)

// Acquire the host slot first so one slow origin cannot occupy all global slots.
func (s *Service) acquire(ctx context.Context, id string) (func(), error) {
	cfg, _ := s.registry.GetConfig(id)
	host := id
	if u, err := url.Parse(cfg.BaseURL); err == nil && u.Hostname() != "" {
		host = strings.ToLower(u.Hostname())
	}
	s.mu.Lock()
	slots := s.hosts[host]
	if slots == nil {
		slots = make(chan struct{}, 2)
		s.hosts[host] = slots
	}
	s.mu.Unlock()
	select {
	case slots <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	select {
	case s.global <- struct{}{}:
		return func() { <-s.global; <-slots }, nil
	case <-ctx.Done():
		<-slots
		return nil, ctx.Err()
	}
}

func matches(item domain.Resource, q domain.SearchQuery) bool {
	for k, v := range q.Filters {
		if !strings.EqualFold(strings.TrimSpace(item.Metadata[k]), strings.TrimSpace(v)) {
			return false
		}
	}
	return true
}
