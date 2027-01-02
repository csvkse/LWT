package driver

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"sort"
	"strings"
	"sync"
	"time"

	"lwt/lxc-manager/internal/engine"
	"lwt/lxc-manager/internal/incus"
)

var (
	// ErrOwnershipMismatch is returned when an operation targets a resource not owned by this plugin.
	ErrOwnershipMismatch = errors.New("ownership mismatch: resource is not managed by lwt lxc-manager")
	// ErrBackendUnavailable is returned when the requested or locked backend is not available.
	ErrBackendUnavailable = errors.New("requested virtualization backend is unavailable")
	// ErrBackendLocked is returned when attempting to switch away from an env-locked backend.
	ErrBackendLocked = errors.New("backend selection is locked by LXC_BACKEND environment variable")
)

// VNCProvider is an optional interface implemented by drivers that expose a noVNC HTTP/WS endpoint.
type VNCProvider interface {
	VNCTarget(ctx context.Context, name string) (string, error)
}

// BackendEntry holds a registered virtualization backend driver and its metadata.
type BackendEntry struct {
	ID       engine.BackendID
	Driver   ILxcEngineDriver
	Priority int
	Enabled  bool
	LastCap  engine.Capability
}

// BackendRouter routes requests across multiple virtualization backends (Incus, Docker-VM, Mock).
type BackendRouter struct {
	mu           sync.RWMutex
	entries      map[engine.BackendID]*BackendEntry
	order        []engine.BackendID
	activeID     engine.BackendID
	locked       bool
	allowMock    bool
	owners       map[string]engine.BackendID // instanceName -> owner backend
	stopObserver chan struct{}
}

// RouterConfig configures a BackendRouter.
type RouterConfig struct {
	LockedBackend engine.BackendID   // non-empty locks active backend (no silent fallback)
	Order         []engine.BackendID // priority order for auto-selection
	AllowMock     bool               // whether mock fallback is permitted
}

// NewBackendRouter creates a new multi-backend router.
func NewBackendRouter(cfg RouterConfig) *BackendRouter {
	return &BackendRouter{
		entries:      make(map[engine.BackendID]*BackendEntry),
		order:        cfg.Order,
		activeID:     cfg.LockedBackend,
		locked:       cfg.LockedBackend != "",
		allowMock:    cfg.AllowMock,
		owners:       make(map[string]engine.BackendID),
		stopObserver: make(chan struct{}),
	}
}

// Register adds a backend driver to the router.
func (r *BackendRouter) Register(id engine.BackendID, drv ILxcEngineDriver, priority int) {
	if drv == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.entries[id] = &BackendEntry{
		ID:       id,
		Driver:   drv,
		Priority: priority,
		Enabled:  true,
		LastCap: engine.Capability{
			Backend: id,
			Status:  engine.StatusUnavailable,
		},
	}
}

// ProbeAll probes every registered backend and updates activeID if not locked.
func (r *BackendRouter) ProbeAll(ctx context.Context) {
	r.mu.RLock()
	entries := make([]*BackendEntry, 0, len(r.entries))
	for _, e := range r.entries {
		if e.Enabled {
			entries = append(entries, e)
		}
	}
	r.mu.RUnlock()

	results := make(map[engine.BackendID]engine.Capability, len(entries))
	for _, e := range entries {
		pctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		cap := e.Driver.Probe(pctx)
		feats := e.Driver.Capabilities(pctx)
		cancel()
		results[e.ID] = engine.Capability{
			Backend:  e.ID,
			Status:   engine.FromIncusStatus(cap.Status),
			Version:  cap.Version,
			Reason:   cap.Reason,
			Features: toEngineCapabilities(feats),
		}
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	for id, cap := range results {
		if e, ok := r.entries[id]; ok {
			e.LastCap = cap
		}
	}

	if r.locked {
		return
	}

	// Pick highest-priority Ready backend (never silently fall back to mock unless allowMock)
	ordered := r.sortedIDsLocked()
	for _, id := range ordered {
		if id == engine.BackendMock && !r.allowMock {
			continue
		}
		if e, ok := r.entries[id]; ok && e.LastCap.Status == engine.StatusReady {
			if r.activeID != id {
				log.Printf("[LXC] BackendRouter: active backend switched %q -> %q (version=%s)", r.activeID, id, e.LastCap.Version)
				r.activeID = id
			}
			return
		}
	}

	// If no Ready backend, keep current if valid; otherwise pick first non-mock or mock if allowed
	if r.activeID != "" {
		if _, ok := r.entries[r.activeID]; ok {
			return
		}
	}
	for _, id := range ordered {
		if id == engine.BackendMock && !r.allowMock {
			continue
		}
		r.activeID = id
		return
	}
	if r.allowMock {
		if _, ok := r.entries[engine.BackendMock]; ok {
			r.activeID = engine.BackendMock
		}
	}
}

// StartObserver periodically probes all registered backends.
func (r *BackendRouter) StartObserver(interval time.Duration) {
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-r.stopObserver:
				return
			case <-ticker.C:
				r.ProbeAll(context.Background())
			}
		}
	}()
}

// StopObserver stops the background probe loop.
func (r *BackendRouter) StopObserver() {
	select {
	case <-r.stopObserver:
	default:
		close(r.stopObserver)
	}
}

// ListBackends returns the status summary of all registered backends.
func (r *BackendRouter) ListBackends() engine.BackendsResponse {
	r.mu.RLock()
	defer r.mu.RUnlock()
	ordered := r.sortedIDsLocked()
	list := make([]engine.BackendSummary, 0, len(ordered))
	for _, id := range ordered {
		e := r.entries[id]
		if e == nil || !e.Enabled {
			continue
		}
		list = append(list, engine.BackendSummary{
			ID:       e.ID,
			Name:     e.Driver.Name(),
			Status:   e.LastCap.Status,
			Version:  e.LastCap.Version,
			Reason:   e.LastCap.Reason,
			Features: e.LastCap.Features,
			Priority: e.Priority,
			Active:   e.ID == r.activeID,
		})
	}
	return engine.BackendsResponse{
		ActiveBackend: r.activeID,
		Locked:        r.locked,
		Backends:      list,
	}
}

// SelectBackend switches the active backend if not locked.
func (r *BackendRouter) SelectBackend(id engine.BackendID) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.locked {
		return ErrBackendLocked
	}
	if _, ok := r.entries[id]; !ok {
		return fmt.Errorf("%w: unknown backend %q", ErrBackendUnavailable, id)
	}
	if id == engine.BackendMock && !r.allowMock {
		return fmt.Errorf("%w: mock backend disabled", ErrBackendUnavailable)
	}
	r.activeID = id
	return nil
}

// ActiveBackend returns the currently active backend ID.
func (r *BackendRouter) ActiveBackend() engine.BackendID {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.activeID
}

// DriverFor returns the driver for a specific backend ID.
func (r *BackendRouter) DriverFor(id engine.BackendID) (ILxcEngineDriver, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if e, ok := r.entries[id]; ok && e.Enabled {
		return e.Driver, true
	}
	return nil, false
}

// RegisterInstanceOwner records which backend owns a given instance name.
func (r *BackendRouter) RegisterInstanceOwner(name string, id engine.BackendID) {
	if name == "" || id == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.owners[name] = id
}

// VNCTarget resolves the noVNC backend URL for a VM instance.
func (r *BackendRouter) VNCTarget(ctx context.Context, name string) (string, error) {
	drv, err := r.driverForInstance(name)
	if err != nil {
		return "", err
	}
	vp, ok := drv.(VNCProvider)
	if !ok {
		return "", fmt.Errorf("backend %s does not support noVNC", drv.Name())
	}
	return vp.VNCTarget(ctx, name)
}

func (r *BackendRouter) sortedIDsLocked() []engine.BackendID {
	ids := make([]engine.BackendID, 0, len(r.entries))
	for id := range r.entries {
		ids = append(ids, id)
	}
	orderIndex := make(map[engine.BackendID]int, len(r.order))
	for i, id := range r.order {
		orderIndex[id] = i
	}
	sort.Slice(ids, func(i, j int) bool {
		oi, hasI := orderIndex[ids[i]]
		oj, hasJ := orderIndex[ids[j]]
		if hasI && hasJ && oi != oj {
			return oi < oj
		}
		if hasI != hasJ {
			return hasI
		}
		return r.entries[ids[i]].Priority < r.entries[ids[j]].Priority
	})
	return ids
}

func (r *BackendRouter) activeDriver() (ILxcEngineDriver, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if e, ok := r.entries[r.activeID]; ok && e.Enabled {
		return e.Driver, nil
	}
	return nil, ErrBackendUnavailable
}

func (r *BackendRouter) driverForInstance(name string) (ILxcEngineDriver, error) {
	r.mu.RLock()
	ownerID, hasOwner := r.owners[name]
	if hasOwner {
		if e, ok := r.entries[ownerID]; ok && e.Enabled {
			r.mu.RUnlock()
			return e.Driver, nil
		}
	}
	e, ok := r.entries[r.activeID]
	r.mu.RUnlock()
	if ok && e.Enabled {
		return e.Driver, nil
	}
	return nil, ErrBackendUnavailable
}

func toEngineCapabilities(c EngineCapabilities) engine.EngineCapabilities {
	return engine.EngineCapabilities{
		SupportsVM:                  c.SupportsVM,
		SupportsVNC:                 c.SupportsVNC,
		SupportsWebSocketTerminal:   c.SupportsWebSocketTerminal,
		SupportsExec:                c.SupportsExec,
		SupportsHotSnapshot:         c.SupportsHotSnapshot,
		SupportsHardwareHotTune:     c.SupportsHardwareHotTune,
		SupportsStorageProjectQuota: c.SupportsStorageProjectQuota,
		SupportsNativePortForward:   c.SupportsNativePortForward,
		SupportsExportImport:        c.SupportsExportImport,
	}
}

// --- ILxcEngineDriver implementation delegating to active/owner driver ---

func (r *BackendRouter) Name() string {
	drv, err := r.activeDriver()
	if err != nil {
		return "Unavailable"
	}
	return drv.Name()
}

func (r *BackendRouter) Capabilities(ctx context.Context) EngineCapabilities {
	drv, err := r.activeDriver()
	if err != nil {
		return EngineCapabilities{}
	}
	return drv.Capabilities(ctx)
}

func (r *BackendRouter) Probe(ctx context.Context) incus.Capability {
	drv, err := r.activeDriver()
	if err != nil {
		return incus.Capability{Status: incus.Unknown, Reason: err.Error()}
	}
	return drv.Probe(ctx)
}

func (r *BackendRouter) Discover(ctx context.Context) (incus.Discovery, error) {
	drv, err := r.activeDriver()
	if err != nil {
		return incus.Discovery{}, err
	}
	disc, err := drv.Discover(ctx)
	if err != nil {
		return disc, err
	}
	active := r.ActiveBackend()
	for _, inst := range disc.Instances {
		r.RegisterInstanceOwner(inst.Name, active)
	}
	return disc, nil
}

func (r *BackendRouter) SampleResources(ctx context.Context, pool string) (incus.ResourceSample, error) {
	drv, err := r.activeDriver()
	if err != nil {
		return incus.ResourceSample{}, err
	}
	return drv.SampleResources(ctx, pool)
}

func (r *BackendRouter) CreateOwned(ctx context.Context, s incus.InstanceSpec, jobID string) (string, error) {
	drv, err := r.activeDriver()
	if err != nil {
		return "", err
	}
	op, err := drv.CreateOwned(ctx, s, jobID)
	if err == nil {
		r.RegisterInstanceOwner(s.Name, r.ActiveBackend())
	}
	return op, err
}

func (r *BackendRouter) ChangeState(ctx context.Context, name, action string) (string, error) {
	drv, err := r.driverForInstance(name)
	if err != nil {
		return "", err
	}
	return drv.ChangeState(ctx, name, action)
}

func (r *BackendRouter) InstanceState(ctx context.Context, name string) (string, error) {
	drv, err := r.driverForInstance(name)
	if err != nil {
		return "", err
	}
	return drv.InstanceState(ctx, name)
}

func (r *BackendRouter) VerifyCreated(ctx context.Context, name, jobID string, s incus.InstanceSpec) (bool, error) {
	drv, err := r.driverForInstance(name)
	if err != nil {
		return false, err
	}
	return drv.VerifyCreated(ctx, name, jobID, s)
}

func (r *BackendRouter) IsRunning(ctx context.Context, name string) (bool, error) {
	drv, err := r.driverForInstance(name)
	if err != nil {
		return false, err
	}
	return drv.IsRunning(ctx, name)
}

func (r *BackendRouter) Operation(ctx context.Context, op string) (string, error) {
	drv, err := r.activeDriver()
	if err != nil {
		return "", err
	}
	return drv.Operation(ctx, op)
}

func (r *BackendRouter) GetHostInterfaces(ctx context.Context) ([]HostNicInfo, error) {
	drv, err := r.activeDriver()
	if err != nil {
		return nil, err
	}
	return drv.GetHostInterfaces(ctx)
}

func (r *BackendRouter) UpdateHardwareLimits(ctx context.Context, name string, spec HardwareLimitsSpec) error {
	drv, err := r.driverForInstance(name)
	if err != nil {
		return err
	}
	return drv.UpdateHardwareLimits(ctx, name, spec)
}

func (r *BackendRouter) DeleteInstance(ctx context.Context, name string, force bool) error {
	drv, err := r.driverForInstance(name)
	if err != nil {
		return err
	}
	return drv.DeleteInstance(ctx, name, force)
}

func (r *BackendRouter) Exec(ctx context.Context, name string, cmd []string) (string, string, int, error) {
	drv, err := r.driverForInstance(name)
	if err != nil {
		return "", "", -1, err
	}
	return drv.Exec(ctx, name, cmd)
}

func (r *BackendRouter) ExportInstance(ctx context.Context, name string, w io.Writer, opts ExportOptions) error {
	drv, err := r.driverForInstance(name)
	if err != nil {
		return err
	}
	return drv.ExportInstance(ctx, name, w, opts)
}

func (r *BackendRouter) ImportInstance(ctx context.Context, req ImportRequest, rdr io.Reader) (*incus.InstanceInfo, error) {
	drv, err := r.activeDriver()
	if err != nil {
		return nil, err
	}
	info, err := drv.ImportInstance(ctx, req, rdr)
	if err == nil && info != nil {
		r.RegisterInstanceOwner(info.Name, r.ActiveBackend())
	}
	return info, err
}

func (r *BackendRouter) GetStoragePools(ctx context.Context) ([]StoragePoolInfo, error) {
	drv, err := r.activeDriver()
	if err != nil {
		return nil, err
	}
	return drv.GetStoragePools(ctx)
}

// ParseBackendOrder parses a comma-separated list of backend IDs.
func ParseBackendOrder(raw string) []engine.BackendID {
	if strings.TrimSpace(raw) == "" {
		return []engine.BackendID{engine.BackendIncus, engine.BackendDockerVM, engine.BackendDockerSbx}
	}
	parts := strings.Split(raw, ",")
	out := make([]engine.BackendID, 0, len(parts))
	for _, p := range parts {
		id := engine.BackendID(strings.TrimSpace(p))
		if id != "" {
			out = append(out, id)
		}
	}
	return out
}
