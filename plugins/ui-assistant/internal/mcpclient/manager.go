package mcpclient

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"linuxwebtool.local/ui-assistant/internal/integration"
	"linuxwebtool.local/ui-assistant/internal/mcpconfig"
	"linuxwebtool.local/ui-assistant/internal/policy"
)

const (
	StatusReady                = "ready"
	StatusError                = "error"
	StatusUnsupportedTransport = "unsupported_transport"

	defaultToolTimeout    = 30 * time.Second
	defaultConnectTimeout = 10 * time.Second
)

// ManagerOptions configures the MCP server connection manager.
type ManagerOptions struct {
	AllowLoopback  func() bool
	ToolTimeout    func() time.Duration
	ConnectTimeout time.Duration
}

// LocalTool is a discovered server-side MCP tool ready for agent registration.
type LocalTool struct {
	// Name is the dynamic base name (<serverID>__<toolName>), without mcp__ prefix.
	Name string
	// WireName is the model-facing alias (mcp__<serverID>__<toolName>).
	WireName    string
	ServerID    string
	ToolName    string
	Title       string
	Description string
	InputSchema map[string]any
}

type serverEntry struct {
	spec   mcpconfig.Spec
	client Client
	status integration.RuntimeStatus
	tools  []Tool
}

// Manager owns lazily-created server MCP clients, implements integration.Hook
// and provides local tool discovery/execution for the agent engine.
type Manager struct {
	opMu           sync.Mutex
	mu             sync.Mutex
	allowLoopback  func() bool
	toolTimeout    func() time.Duration
	connectTimeout time.Duration
	servers        map[string]*serverEntry
}

// NewManager builds a manager with safe defaults. AllowLoopback defaults to
// true to support local MCP servers; callers should pass config-derived funcs.
func NewManager(opts ManagerOptions) *Manager {
	if opts.AllowLoopback == nil {
		opts.AllowLoopback = func() bool { return true }
	}
	if opts.ToolTimeout == nil {
		opts.ToolTimeout = func() time.Duration { return defaultToolTimeout }
	}
	if opts.ConnectTimeout <= 0 {
		opts.ConnectTimeout = defaultConnectTimeout
	}
	return &Manager{
		allowLoopback:  opts.AllowLoopback,
		toolTimeout:    opts.ToolTimeout,
		connectTimeout: opts.ConnectTimeout,
		servers:        make(map[string]*serverEntry),
	}
}

func (m *Manager) timeout() time.Duration {
	d := m.toolTimeout()
	if d <= 0 {
		return defaultToolTimeout
	}
	return d
}

func (m *Manager) detach() map[string]*serverEntry {
	m.mu.Lock()
	defer m.mu.Unlock()
	old := m.servers
	m.servers = make(map[string]*serverEntry)
	return old
}

func closeEntries(entries map[string]*serverEntry) error {
	var firstErr error
	for _, entry := range entries {
		if entry == nil || entry.client == nil {
			continue
		}
		if err := entry.client.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func classifyConnectError(err error) string {
	switch {
	case errors.Is(err, ErrUnsupportedTransport):
		return "UNSUPPORTED_TRANSPORT"
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
		return "MCP_TIMEOUT"
	}
	msg := strings.ToLower(err.Error())
	switch {
	case strings.Contains(msg, "initialize"):
		return "MCP_INIT_FAILED"
	case strings.Contains(msg, "tools/list"):
		return "MCP_LIST_TOOLS_FAILED"
	default:
		return "MCP_CONNECT_FAILED"
	}
}

func (m *Manager) buildEntries(ctx context.Context, specs []mcpconfig.Spec) map[string]*serverEntry {
	entries := make(map[string]*serverEntry, len(specs))
	allowLoopback := m.allowLoopback()
	for _, spec := range specs {
		entry := &serverEntry{spec: spec}
		transport := strings.ToLower(strings.TrimSpace(spec.Transport))
		if transport == "sse" {
			entry.status = integration.RuntimeStatus{Status: StatusUnsupportedTransport, ErrorCode: "UNSUPPORTED_TRANSPORT"}
			entries[spec.ID] = entry
			continue
		}
		cfg := Config{
			ID:            spec.ID,
			Transport:     transport,
			Command:       spec.Command,
			Args:          append([]string(nil), spec.Args...),
			URL:           spec.URL,
			Env:           cloneStringMap(spec.Env),
			Headers:       cloneStringMap(spec.Headers),
			AllowLoopback: allowLoopback,
		}
		client, err := NewClient(cfg)
		if err != nil {
			code := classifyConnectError(err)
			status := StatusError
			if errors.Is(err, ErrUnsupportedTransport) {
				status = StatusUnsupportedTransport
			}
			entry.status = integration.RuntimeStatus{Status: status, ErrorCode: code}
			entries[spec.ID] = entry
			continue
		}
		callCtx, cancel := context.WithTimeout(ctx, m.connectTimeout)
		tools, lerr := client.ListTools(callCtx)
		cancel()
		if lerr != nil {
			_ = client.Close()
			entry.status = integration.RuntimeStatus{Status: StatusError, ErrorCode: classifyConnectError(lerr)}
			entries[spec.ID] = entry
			continue
		}
		entry.client = client
		entry.tools = tools
		entry.status = integration.RuntimeStatus{Status: StatusReady, ToolCount: len(tools)}
		entries[spec.ID] = entry
	}
	return entries
}

func (m *Manager) load(ctx context.Context, specs []mcpconfig.Spec) map[string]integration.RuntimeStatus {
	if ctx == nil {
		ctx = context.Background()
	}
	m.opMu.Lock()
	defer m.opMu.Unlock()
	old := m.detach()
	_ = closeEntries(old)
	entries := m.buildEntries(ctx, specs)
	m.mu.Lock()
	m.servers = entries
	m.mu.Unlock()
	out := make(map[string]integration.RuntimeStatus, len(specs))
	for _, spec := range specs {
		if entry, ok := entries[spec.ID]; ok && entry != nil {
			out[spec.ID] = entry.status
		}
	}
	return out
}

// Apply reconciles connections with the persisted server snapshot.
func (m *Manager) Apply(ctx context.Context, servers []mcpconfig.Spec) map[string]integration.RuntimeStatus {
	return m.load(ctx, servers)
}

// Refresh force-reconnects every server and re-runs tools/list.
func (m *Manager) Refresh(ctx context.Context, servers []mcpconfig.Spec) map[string]integration.RuntimeStatus {
	return m.load(ctx, servers)
}

// Clear disconnects and removes all server clients.
func (m *Manager) Clear(ctx context.Context) error {
	_ = ctx
	m.opMu.Lock()
	defer m.opMu.Unlock()
	old := m.detach()
	return closeEntries(old)
}

// Status returns the current runtime status per server.
func (m *Manager) Status() map[string]integration.RuntimeStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]integration.RuntimeStatus, len(m.servers))
	for id, entry := range m.servers {
		if entry == nil {
			continue
		}
		out[id] = entry.status
	}
	return out
}

// Close disconnects all clients (used during plugin shutdown).
func (m *Manager) Close() error {
	return m.Clear(context.Background())
}

// LocalTools flattens discovered tools from ready servers into deterministic
// model-facing local tool descriptors. Invalid or conflicting aliases are skipped.
func (m *Manager) LocalTools() []LocalTool {
	type snapshot struct {
		id    string
		tools []Tool
	}
	m.mu.Lock()
	list := make([]snapshot, 0, len(m.servers))
	for id, entry := range m.servers {
		if entry == nil || entry.status.Status != StatusReady || entry.client == nil {
			continue
		}
		tools := append([]Tool(nil), entry.tools...)
		list = append(list, snapshot{id: id, tools: tools})
	}
	m.mu.Unlock()
	sort.Slice(list, func(i, j int) bool { return list[i].id < list[j].id })
	seen := make(map[string]bool)
	out := make([]LocalTool, 0)
	for _, snap := range list {
		tools := append([]Tool(nil), snap.tools...)
		sort.Slice(tools, func(i, j int) bool { return tools[i].Name < tools[j].Name })
		for _, tool := range tools {
			base, wire, ok := AliasFor(snap.id, tool.Name)
			if !ok || seen[base] {
				continue
			}
			seen[base] = true
			out = append(out, LocalTool{
				Name:        base,
				WireName:    wire,
				ServerID:    snap.id,
				ToolName:    tool.Name,
				Title:       tool.Title,
				Description: tool.Description,
				InputSchema: SanitizeSchema(tool.InputSchema),
			})
		}
	}
	return out
}

// CallTool executes a tool on a connected server with the configured timeout.
func (m *Manager) CallTool(ctx context.Context, serverID, toolName string, args map[string]any) (Result, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	m.mu.Lock()
	entry := m.servers[serverID]
	var client Client
	if entry != nil && entry.status.Status == StatusReady {
		client = entry.client
	}
	m.mu.Unlock()
	if client == nil {
		return Result{}, &Error{Code: "MCP_SERVER_UNAVAILABLE", Message: "MCP server is not connected"}
	}
	if args == nil {
		args = map[string]any{}
	}
	callCtx, cancel := context.WithTimeout(ctx, m.timeout())
	defer cancel()
	res, err := client.CallTool(callCtx, toolName, args)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(callCtx.Err(), context.DeadlineExceeded) {
			return Result{}, fmt.Errorf("%w: MCP tool call timed out", context.DeadlineExceeded)
		}
		if ctx.Err() != nil {
			return Result{}, ctx.Err()
		}
		var me *Error
		if errors.As(err, &me) {
			return Result{}, &Error{Code: me.Code, Message: policy.RedactString(me.Message)}
		}
		return Result{}, &Error{Code: "MCP_TOOL_ERROR", Message: policy.RedactString(err.Error())}
	}
	return res, nil
}

// AliasFor builds the sanitized dynamic base name and mcp__ wire alias.
func AliasFor(serverID, toolName string) (base, wire string, ok bool) {
	server := sanitizeAliasSegment(serverID)
	tool := sanitizeAliasSegment(toolName)
	if server == "" || tool == "" {
		return "", "", false
	}
	base = server + "__" + tool
	wire = policy.DynamicMCPPrefix + base
	if len(base) > 64 || utf8.RuneCountInString(base) > 60 {
		return "", "", false
	}
	if len(wire) > 64 || utf8.RuneCountInString(wire) > 60 {
		return "", "", false
	}
	return base, wire, true
}

func sanitizeAliasSegment(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	return b.String()
}

func cloneStringMap(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}
