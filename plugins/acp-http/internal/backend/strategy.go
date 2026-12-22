package backend

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"

	"linuxwebtool.local/acp-http/internal/model"
)

// PromptRequest is the normalized execution request handed to a backend strategy.
type PromptRequest struct {
	Cwd       string
	Prompt    string
	Mode      string // "plan" | "workspace-write"
	SessionID string
	Agent     model.AgentConfig
	Env       []string
}

// EventSink receives streaming output from a backend execution.
type EventSink interface {
	OnChunk(text string) error
}

// PromptResult captures the terminal metadata of a backend execution.
type PromptResult struct {
	SessionID string
	Model     string
	Usage     map[string]any
	Stop      string
	Text      string
}

// Adapter is the Strategy interface implemented by each execution backend.
type Adapter interface {
	Name() string
	SupportsEphemeralEnv() bool
	ReadOnlySupport(cfg model.AgentConfig) (enforced bool, rationale string)
	Execute(ctx context.Context, req PromptRequest, sink EventSink) (PromptResult, error)
}

// Registry maps backend names to concrete Adapter strategies.
type Registry struct {
	adapters map[string]Adapter
}

func NewRegistry(adapters ...Adapter) *Registry {
	m := make(map[string]Adapter, len(adapters))
	for _, a := range adapters {
		m[a.Name()] = a
	}
	return &Registry{adapters: m}
}

func DefaultRegistry() *Registry {
	return NewRegistry(NewCliDirectAdapter(), NewStdioAcpAdapter())
}

func (r *Registry) Resolve(backendName string) (Adapter, bool) {
	a, ok := r.adapters[backendName]
	return a, ok
}

// ResolveBinary locates an agent binary via PATH or standard container locations.
func ResolveBinary(binary string) string {
	if binary == "" {
		return ""
	}
	if filepath.IsAbs(binary) {
		if info, err := os.Stat(binary); err == nil && !info.IsDir() {
			return binary
		}
		return ""
	}
	if p, err := exec.LookPath(binary); err == nil {
		return p
	}
	for _, dir := range []string{
		"/usr/local/sbin",
		"/usr/local/bin",
		"/root/.local/bin",
		"/root/.local/share/mise/shims",
	} {
		cand := filepath.Join(dir, binary)
		if info, err := os.Stat(cand); err == nil && !info.IsDir() {
			return cand
		}
	}
	return ""
}
