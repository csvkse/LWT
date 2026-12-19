package model

import "time"

// Config holds persistent sshd settings managed by the container-ssh plugin.
type Config struct {
	ListenAddress      string `json:"listenAddress"`
	Port               int    `json:"port"`
	LoginUser          string `json:"loginUser"`
	AllowRootLogin     string `json:"allowRootLogin"` // "prohibit-password" | "no"
	AllowPasswordAuth  bool   `json:"allowPasswordAuth"`
	AllowTcpForwarding bool   `json:"allowTcpForwarding"`
	EnableSftp         bool   `json:"enableSftp"`
	StrictModes        bool   `json:"strictModes"`
	EnableSetEnvPath   bool   `json:"enableSetEnvPath"`
	ExtraPath          string `json:"extraPath"`
	AutoStartSshd      bool   `json:"autoStartSshd"`
	PublicHost         string `json:"publicHost"`
	DefaultRemoteCwd   string `json:"defaultRemoteCwd"`
	DefaultRemoteAgent string `json:"defaultRemoteAgent"` // "claude" | "codex" | "agy" | "custom"
	AcpTunnelPort      int    `json:"acpTunnelPort"`
}

func DefaultConfig() Config {
	return Config{
		ListenAddress:      "0.0.0.0",
		Port:               2222,
		LoginUser:          "root",
		AllowRootLogin:     "prohibit-password",
		AllowPasswordAuth:  false,
		AllowTcpForwarding: true,
		EnableSftp:         true,
		StrictModes:        false,
		EnableSetEnvPath:   true,
		ExtraPath:          "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/root/.local/share/mise/shims",
		AutoStartSshd:      false,
		PublicHost:         "127.0.0.1",
		DefaultRemoteCwd:   "/data/lwt/works",
		DefaultRemoteAgent: "claude",
		AcpTunnelPort:      18104,
	}
}

// AuthorizedKey stores a validated OpenSSH public key entry.
type AuthorizedKey struct {
	ID          string    `json:"id"`
	Label       string    `json:"label"`
	KeyType     string    `json:"keyType"`
	Fingerprint string    `json:"fingerprint"`
	PublicKey   string    `json:"publicKey"`
	AddedAt     time.Time `json:"addedAt"`
}

// HostKeyInfo summarizes a persisted SSH server host key.
type HostKeyInfo struct {
	Algorithm   string `json:"algorithm"`
	Path        string `json:"path"`
	PublicKey   string `json:"publicKey"`
	Fingerprint string `json:"fingerprint"`
}

// InstallJob describes an asynchronous openssh-server installation job.
type InstallJob struct {
	ID         string     `json:"id"`
	State      string     `json:"state"` // "idle" | "running" | "succeeded" | "failed"
	Manager    string     `json:"manager"`
	Command    string     `json:"command,omitempty"`
	StartedAt  *time.Time `json:"startedAt,omitempty"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
	Error      string     `json:"error,omitempty"`
	LogTail    []string   `json:"logTail,omitempty"`
}

// RuntimeStatus summarizes sshd installation and running state.
type RuntimeStatus struct {
	SshdInstalled  bool          `json:"sshdInstalled"`
	SshdPath       string        `json:"sshdPath,omitempty"`
	KeygenPath     string        `json:"keygenPath,omitempty"`
	TimeoutPath    string        `json:"timeoutPath,omitempty"`
	PackageManager string        `json:"packageManager"`
	Running        bool          `json:"running"`
	PID            int           `json:"pid,omitempty"`
	LastError      string        `json:"lastError,omitempty"`
	ConfigPath     string        `json:"configPath"`
	AuthKeysPath   string        `json:"authKeysPath"`
	HostKeys       []HostKeyInfo `json:"hostKeys"`
	DetectedAgents []AgentProbe  `json:"detectedAgents"`
	InstallJob     InstallJob    `json:"installJob"`
}

// AgentProbe reports whether a CLI coding agent is reachable for ssh-cli.
type AgentProbe struct {
	Name   string `json:"name"`
	Path   string `json:"path,omitempty"`
	Found  bool   `json:"found"`
	Source string `json:"source,omitempty"`
}

// AuditEvent captures management operations (never contains secrets).
type AuditEvent struct {
	At      time.Time `json:"at"`
	Action  string    `json:"action"`
	Detail  string    `json:"detail"`
	Success bool      `json:"success"`
}

// ExportBundle provides ready-to-use snippets for agent-orchestration ssh-cli.
type ExportBundle struct {
	KnownHostsLines  []string       `json:"knownHostsLines"`
	SshConfigSnippet string         `json:"sshConfigSnippet"`
	SshCliProfile    map[string]any `json:"sshCliProfile"`
	TunnelCommand    string         `json:"tunnelCommand"`
	TestCommand      string         `json:"testCommand"`
}
