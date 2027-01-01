package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/provider/sources"
	"linuxwebtool.local/resource-hub/internal/security"
	"linuxwebtool.local/resource-hub/internal/storage"
)

// Provider is the unified contract implemented by all resource source adapters.
type Provider interface {
	Info() domain.ProviderInfo
	Search(ctx context.Context, query domain.SearchQuery, cursor string) (domain.SearchPage, error)
	Detail(ctx context.Context, externalID string) (domain.Resource, error)
	Resolve(ctx context.Context, externalID string, formatID string) (domain.DownloadPlan, error)
	HealthCheck(ctx context.Context) domain.HealthStatus
}

// Syncer is optionally implemented by providers with local catalog indexes.
type Syncer interface {
	Sync(ctx context.Context) (domain.SyncResult, error)
}

// RuntimeContext supplies shared directories and HTTP client construction to adapters.
type RuntimeContext struct {
	fields                []domain.TypeField
	Layout                storage.Layout
	AllowHTTPForTest      bool
	AllowPrivateIPForTest bool
	HTTPClientOverride    *http.Client
}

// NewHTTPClient creates a SafeHTTPClient bound to the provider's allowed hosts and limits.
func (rc RuntimeContext) NewHTTPClient(cfg domain.SourceConfig) *http.Client {
	if rc.HTTPClientOverride != nil {
		return rc.HTTPClientOverride
	}
	limits := cfg.Limits.WithDefaults()
	return security.NewSafeHTTPClient(security.NetworkPolicy{
		AllowedHosts:          cfg.AllowedHosts,
		Timeout:               time.Duration(limits.TimeoutSec) * time.Second,
		AllowHTTPForTest:      rc.AllowHTTPForTest,
		AllowPrivateIPForTest: rc.AllowPrivateIPForTest,
	})
}

// AdapterFactory instantiates a Provider from a validated SourceConfig.
type AdapterFactory func(cfg domain.SourceConfig, rc RuntimeContext) (Provider, error)

// Registry manages adapter factories, built-in and custom source configs,
// and live Provider instances with atomic config updates.
type Registry struct {
	generation uint64
	mu         sync.RWMutex
	store      *storage.Store
	rc         RuntimeContext
	factories  map[string]AdapterFactory
	configs    map[string]domain.SourceConfig
	providers  map[string]Provider
}

// NewRegistry creates a Registry with all built-in Go adapters registered.
func NewRegistry(store *storage.Store, rc RuntimeContext) *Registry {
	if rc.Layout.Root == "" && store != nil {
		rc.Layout = store.Layout()
	}
	r := &Registry{
		store:     store,
		rc:        rc,
		factories: make(map[string]AdapterFactory),
		configs:   make(map[string]domain.SourceConfig),
		providers: make(map[string]Provider),
	}
	r.RegisterAdapter("arxiv", newReference)
	r.RegisterAdapter("rfc-editor", newReference)
	r.RegisterAdapter("git-tree", NewGitTreeProvider)
	r.RegisterAdapter("rest-json", NewRestJSONProvider)
	r.RegisterAdapter("json-dataset", NewJSONDatasetProvider)
	r.RegisterAdapter("local-dir", NewLocalDirProvider)
	r.RegisterAdapter("html-css", NewHTMLCSSProvider)
	r.RegisterAdapter("mediawiki", NewMediaWikiProvider)
	r.RegisterAdapter("opds", NewOPDSProvider)
	r.RegisterAdapter("out-of-process", NewOutOfProcessProvider)
	return r
}

func (r *Registry) RegisterAdapter(name string, fn AdapterFactory) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.factories[name] = fn
}

// LoadAll loads embedded built-in configs first, then overlays custom/override configs
// from stateDir/sources/*.json.
func (r *Registry) LoadAll() error {
	entries, err := fs.ReadDir(sources.BuiltinConfigs, ".")
	if err != nil {
		return fmt.Errorf("read builtin sources: %w", err)
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		raw, err := fs.ReadFile(sources.BuiltinConfigs, e.Name())
		if err != nil {
			return err
		}
		var cfg domain.SourceConfig
		if err := json.Unmarshal(raw, &cfg); err != nil {
			return fmt.Errorf("parse builtin source %s: %w", e.Name(), err)
		}
		cfg.Builtin = true
		if err := r.mountConfig(cfg, false); err != nil {
			return fmt.Errorf("mount builtin source %s: %w", cfg.ID, err)
		}
	}

	// Overlay custom configs persisted in stateDir/sources/*.json.
	if r.rc.Layout.Sources != "" {
		diskEntries, err := os.ReadDir(r.rc.Layout.Sources)
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		for _, e := range diskEntries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
				continue
			}
			raw, err := os.ReadFile(filepath.Join(r.rc.Layout.Sources, e.Name()))
			if err != nil {
				continue
			}
			var cfg domain.SourceConfig
			if err := json.Unmarshal(raw, &cfg); err != nil {
				continue
			}
			_ = r.mountConfig(cfg, false)
		}
	}
	return nil
}

func (r *Registry) mountConfig(cfg domain.SourceConfig, persist bool) error {
	if err := ValidateSourceConfig(cfg, r.rc.AllowHTTPForTest); err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	factory, ok := r.factories[cfg.Adapter]
	if !ok {
		return domain.ErrBadRequest("UNSUPPORTED_ADAPTER", fmt.Sprintf("未注册适配器 %q", cfg.Adapter))
	}
	rc, err := r.configuredContext(cfg)
	if err != nil {
		return err
	}
	p, err := factory(cfg, rc)
	if err != nil {
		return err
	}
	if persist && r.rc.Layout.Sources != "" {
		if err := r.persistConfigLocked(cfg); err != nil {
			return err
		}
	}
	r.configs[cfg.ID] = cfg
	r.providers[cfg.ID] = p
	return nil
}

func (r *Registry) persistConfigLocked(cfg domain.SourceConfig) error {
	if old, exists := r.configs[cfg.ID]; exists {
		if err := r.writeConfig(old, ".previous"); err != nil {
			return err
		}
	}
	return r.writeConfig(cfg, ".json")
}
func (r *Registry) Rollback(ctx context.Context, id string) (domain.ProviderInfo, error) {
	if !validSourceIDRe.MatchString(id) || r.rc.Layout.Sources == "" {
		return domain.ProviderInfo{}, domain.ErrBadRequest("INVALID_SOURCE_ID", "无效来源")
	}
	if _, ok := r.GetConfig(id); !ok {
		return domain.ProviderInfo{}, domain.ErrNotFound("SOURCE_NOT_FOUND", "来源不存在")
	}
	data, err := os.ReadFile(filepath.Join(r.rc.Layout.Sources, id+".previous"))
	if err != nil {
		return domain.ProviderInfo{}, domain.ErrNotFound("NO_PREVIOUS_CONFIG", "没有可回滚的配置")
	}
	var cfg domain.SourceConfig
	if json.Unmarshal(data, &cfg) != nil || cfg.ID != id {
		return domain.ProviderInfo{}, domain.ErrBadRequest("INVALID_SNAPSHOT", "配置快照无效")
	}
	return r.UpsertConfig(ctx, cfg, true, false)
}
func (r *Registry) writeConfig(cfg domain.SourceConfig, suffix string) error {
	target, err := security.SafeJoin(r.rc.Layout.Sources, cfg.ID+suffix)
	if err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, target)
}

// UpsertConfig validates, builds, optionally tests, and atomically replaces a source config.
// Invalid configs never overwrite an existing valid provider.
func (r *Registry) UpsertConfig(ctx context.Context, cfg domain.SourceConfig, allowOverwrite bool, runHealthCheck bool) (domain.ProviderInfo, error) {
	if err := ValidateSourceConfig(cfg, r.rc.AllowHTTPForTest); err != nil {
		return domain.ProviderInfo{}, err
	}
	r.mu.RLock()
	existing, exists := r.configs[cfg.ID]
	factory, hasFactory := r.factories[cfg.Adapter]
	r.mu.RUnlock()

	if exists && !allowOverwrite {
		return domain.ProviderInfo{}, domain.ErrConflict("SOURCE_ALREADY_EXISTS", fmt.Sprintf("来源 %q 已存在", cfg.ID))
	}
	if !hasFactory {
		return domain.ProviderInfo{}, domain.ErrBadRequest("UNSUPPORTED_ADAPTER", fmt.Sprintf("未注册适配器 %q", cfg.Adapter))
	}
	if exists && existing.Builtin {
		cfg.Builtin = true
	}

	rc, err := r.configuredContext(cfg)
	if err != nil {
		return domain.ProviderInfo{}, err
	}
	candidate, err := factory(cfg, rc)
	if err != nil {
		return domain.ProviderInfo{}, err
	}

	if runHealthCheck {
		hc := candidate.HealthCheck(ctx)
		if !hc.Healthy {
			return domain.ProviderInfo{}, domain.ErrUpstream("SOURCE_TEST_FAILED",
				fmt.Sprintf("来源连通性测试未通过: %s", hc.Message), true, nil)
		}
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.configs[cfg.ID]; ok && !allowOverwrite {
		return domain.ProviderInfo{}, domain.ErrConflict("SOURCE_ALREADY_EXISTS", "该来源已存在")
	}
	if r.rc.Layout.Sources != "" {
		if err := r.persistConfigLocked(cfg); err != nil {
			return domain.ProviderInfo{}, err
		}
	}
	r.configs[cfg.ID] = cfg
	r.providers[cfg.ID] = candidate
	r.generation++
	return r.enrichInfoLocked(candidate.Info()), nil
}

// DeleteConfig removes a custom provider config. Built-in providers cannot be deleted (only disabled).
// Historical downloaded files are never deleted.
func (r *Registry) DeleteConfig(id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	cfg, ok := r.configs[id]
	if !ok {
		return domain.ErrNotFound("SOURCE_NOT_FOUND", fmt.Sprintf("来源 %q 不存在", id))
	}
	if cfg.Builtin {
		return domain.ErrConflict("BUILTIN_SOURCE_PROTECTED", "内置来源不可删除，请改为禁用")
	}
	if r.rc.Layout.Sources != "" {
		if target, err := security.SafeJoin(r.rc.Layout.Sources, id+".json"); err == nil {
			_ = os.Remove(target)
			_ = os.Remove(filepath.Join(r.rc.Layout.Sources, id+".previous"))
		}
	}
	delete(r.configs, id)
	delete(r.providers, id)
	r.generation++
	return nil
}

func (r *Registry) Generation() uint64 { r.mu.RLock(); defer r.mu.RUnlock(); return r.generation }

func (r *Registry) Get(id string) (Provider, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	p, ok := r.providers[id]
	return p, ok
}

func (r *Registry) GetConfig(id string) (domain.SourceConfig, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	c, ok := r.configs[id]
	return c, ok
}

func (r *Registry) ListInfo() []domain.ProviderInfo {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]domain.ProviderInfo, 0, len(r.providers))
	for _, p := range r.providers {
		out = append(out, r.enrichInfoLocked(p.Info()))
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].ID < out[j].ID
	})
	return out
}

func (r *Registry) ListEnabled() []Provider {
	r.mu.RLock()
	defer r.mu.RUnlock()
	var ids []string
	for id, cfg := range r.configs {
		if cfg.Enabled {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	out := make([]Provider, 0, len(ids))
	for _, id := range ids {
		out = append(out, r.providers[id])
	}
	return out
}

func (r *Registry) ExportConfigs() []domain.SourceConfig {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]domain.SourceConfig, 0, len(r.configs))
	for _, cfg := range r.configs {
		out = append(out, StripCredentialsForExport(cfg))
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].ID < out[j].ID
	})
	return out
}

func (r *Registry) enrichInfoLocked(info domain.ProviderInfo) domain.ProviderInfo {
	if r.store == nil {
		return info
	}
	if sm, ok := r.store.GetSyncMeta(info.ID); ok {
		t := sm.SyncedAt
		info.LastSyncAt = &t
	}
	if hm, ok := r.store.GetHealthMeta(info.ID); ok {
		info.LastHealth = hm
	}
	return info
}
