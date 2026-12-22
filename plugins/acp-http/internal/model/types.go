package model

import "time"

// AgentConfig declares a runnable agent target exposed by acp-http.
type AgentConfig struct {
	ID                      string   `json:"id"`
	Backend                 string   `json:"backend"` // "cli-direct" | "stdio-acp"
	Kind                    string   `json:"kind"`    // "claude" | "codex" | "agy" | "opencode" | "acpx" | "custom"
	Binary                  string   `json:"binary"`  // optional explicit binary path or name
	Model                   string   `json:"model,omitempty"`
	Args                    []string `json:"args,omitempty"`
	ReadOnlyArgs            []string `json:"readOnlyArgs,omitempty"`
	WriteArgs               []string `json:"writeArgs,omitempty"`
	AllowUnenforcedReadOnly bool     `json:"allowUnenforcedReadOnly,omitempty"`
	Enabled                 bool     `json:"enabled"`
}

// Config stores non-secret acp-http settings.
type Config struct {
	DefaultAgent           string        `json:"defaultAgent"`
	AllowedRoots           []string      `json:"allowedRoots"`
	RequestTimeoutSeconds  int           `json:"requestTimeoutSeconds"`
	MaxResponseBytes       int           `json:"maxResponseBytes"`
	PublicEndpointUrl      string        `json:"publicEndpointUrl"`
	AuthEnvName            string        `json:"authEnvName"`
	DefaultRemoteCwd       string        `json:"defaultRemoteCwd"`
	EphemeralConfigEnabled bool          `json:"ephemeralConfigEnabled,omitempty"`
	MaxConcurrentEphemeral int           `json:"maxConcurrentEphemeral,omitempty"`
	AgentsHubStateDir      string        `json:"agentsHubStateDir,omitempty"`
	Agents                 []AgentConfig `json:"agents"`
}

func DefaultConfig() Config {
	return Config{
		DefaultAgent:          "claude",
		AllowedRoots:          []string{"/data/lwt/works"},
		RequestTimeoutSeconds: 300,
		MaxResponseBytes:      8 * 1024 * 1024,
		PublicEndpointUrl:     "http://127.0.0.1:18104/acp",
		AuthEnvName:           "LWT_ACP_TOKEN",
		DefaultRemoteCwd:      "/data/lwt/works",
		Agents: []AgentConfig{
			{ID: "claude", Backend: "cli-direct", Kind: "claude", Binary: "claude", Enabled: true},
			{ID: "codex", Backend: "cli-direct", Kind: "codex", Binary: "codex", Enabled: true},
			{ID: "agy", Backend: "cli-direct", Kind: "agy", Binary: "agy", Enabled: true},
			{ID: "opencode-acp", Backend: "stdio-acp", Kind: "opencode", Binary: "opencode", Args: []string{"acp"}, Enabled: false},
			{ID: "acpx-opencode", Backend: "stdio-acp", Kind: "acpx", Binary: "acpx", Args: []string{"--format", "json", "opencode"}, Enabled: false},
		},
	}
}

// Secrets is stored separately at 0600 permissions and never logged or echoed in full.
type Secrets struct {
	BearerToken string    `json:"bearerToken"`
	RotatedAt   time.Time `json:"rotatedAt"`
}

// AgentProbe summarizes an agent's availability and read-only enforcement guarantee.
type AgentProbe struct {
	ID                string `json:"id"`
	Backend           string `json:"backend"`
	Kind              string `json:"kind"`
	Binary            string `json:"binary"`
	ResolvedPath      string `json:"resolvedPath,omitempty"`
	Found             bool   `json:"found"`
	Enabled           bool   `json:"enabled"`
	ReadOnlyEnforced  bool   `json:"readOnlyEnforced"`
	ReadOnlyRationale string `json:"readOnlyRationale"`
}

// AuditEvent captures RPC & config operations with secrets redacted.
type AuditEvent struct {
	At                time.Time `json:"at"`
	Action            string    `json:"action"`
	Agent             string    `json:"agent,omitempty"`
	Mode              string    `json:"mode,omitempty"`
	DurationMs        int64     `json:"durationMs,omitempty"`
	Success           bool      `json:"success"`
	Detail            string    `json:"detail"`
	EnvKeys           []string  `json:"envKeys,omitempty"`
	CredentialMode    string    `json:"credentialMode,omitempty"`
	RemoteProfile     string    `json:"remoteProfile,omitempty"`
	EphemeralIsolated bool      `json:"ephemeralIsolated,omitempty"`
}

// ExportBundle provides ready-to-paste config snippets for agent-orchestration acp-http.
type ExportBundle struct {
	DirectProfile  map[string]any `json:"directProfile"`
	IngressProfile map[string]any `json:"ingressProfile"`
	TunnelCommand  string         `json:"tunnelCommand"`
	EnvHint        string         `json:"envHint"`
}
