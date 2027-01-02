package engine

import (
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strings"

	"lwt/lxc-manager/internal/incus"
)

// BackendID identifies a virtualization engine backend.
type BackendID string

const (
	BackendIncus     BackendID = "incus"
	BackendDockerVM  BackendID = "docker-vm"
	BackendDockerSbx BackendID = "docker-sbx"
	BackendMock      BackendID = "mock"
)

// IsolationKind describes the isolation boundary of an instance.
type IsolationKind string

const (
	IsolationContainer IsolationKind = "container"
	IsolationVM        IsolationKind = "vm"
	IsolationMicroVM   IsolationKind = "microvm"
)

// Status represents the health/readiness of a backend.
type Status string

const (
	StatusReady           Status = "Ready"
	StatusRequiresSetup   Status = "RequiresSetup"
	StatusNeedsPermission Status = "NeedsPermission"
	StatusUnavailable     Status = "Unavailable"
)

// EngineCapabilities advertises backend features for UI & API adaptation.
type EngineCapabilities struct {
	SupportsVM                  bool `json:"supportsVm"`
	SupportsVNC                 bool `json:"supportsVnc"`
	SupportsWebSocketTerminal   bool `json:"supportsWebSocketTerminal"`
	SupportsExec                bool `json:"supportsExec"`
	SupportsHotSnapshot         bool `json:"supportsHotSnapshot"`
	SupportsHardwareHotTune     bool `json:"supportsHardwareHotTune"`
	SupportsStorageProjectQuota bool `json:"supportsStorageProjectQuota"`
	SupportsNativePortForward   bool `json:"supportsNativePortForward"`
	SupportsExportImport        bool `json:"supportsExportImport"`
}

// Capability is the backend-agnostic probe result.
type Capability struct {
	Backend    BackendID          `json:"backend"`
	Status     Status             `json:"status"`
	Version    string             `json:"version,omitempty"`
	Reason     string             `json:"reason,omitempty"`
	Features   EngineCapabilities `json:"features"`
	Extensions map[string]bool    `json:"extensions,omitempty"`
}

// BackendSummary is returned by GET /api/backends.
type BackendSummary struct {
	ID       BackendID          `json:"id"`
	Name     string             `json:"name"`
	Status   Status             `json:"status"`
	Version  string             `json:"version,omitempty"`
	Reason   string             `json:"reason,omitempty"`
	Features EngineCapabilities `json:"features"`
	Priority int                `json:"priority"`
	Active   bool               `json:"active"`
}

// BackendsResponse is the payload for GET /api/backends.
type BackendsResponse struct {
	ActiveBackend BackendID        `json:"activeBackend"`
	Locked        bool             `json:"locked"`
	Backends      []BackendSummary `json:"backends"`
}

// Spec is the engine-agnostic instance creation specification.
type Spec struct {
	Backend     BackendID         `json:"backend,omitempty"`
	Isolation   IsolationKind     `json:"isolation,omitempty"`
	Name        string            `json:"name"`
	ImageRef    string            `json:"imageRef,omitempty"`
	OSFlavor    string            `json:"osFlavor,omitempty"`
	ISOURL      string            `json:"isoUrl,omitempty"`
	CPU         int               `json:"cpu"`
	MemoryMiB   int               `json:"memoryMiB"`
	DiskGiB     int               `json:"diskGiB"`
	StoragePool string            `json:"storagePool,omitempty"`
	Network     string            `json:"network,omitempty"`
	ExtraEnv    map[string]string `json:"extraEnv,omitempty"`
}

var instanceNamePattern = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9-]{0,62}$`)

// ValidateName checks if an instance name is safe across Incus and Docker.
func ValidateName(name string) error {
	if !instanceNamePattern.MatchString(name) {
		return fmt.Errorf("invalid instance name %q: must start with letter and contain only [a-zA-Z0-9-], max 63 chars", name)
	}
	return nil
}

// ValidateISOURL enforces HTTPS-only and rejects loopback/private/link-local SSRF targets.
func ValidateISOURL(raw string) error {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("invalid isoUrl: %w", err)
	}
	if u.Scheme != "https" {
		return fmt.Errorf("isoUrl must use https scheme, got %q", u.Scheme)
	}
	host := strings.ToLower(u.Hostname())
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return fmt.Errorf("isoUrl host %q is forbidden", host)
	}
	if ip := net.ParseIP(host); ip != nil {
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() {
			return fmt.Errorf("isoUrl private/loopback IP %q is forbidden", host)
		}
	}
	return nil
}

// FromIncusStatus maps incus.Status to engine.Status.
func FromIncusStatus(s incus.Status) Status {
	switch s {
	case incus.Ready:
		return StatusReady
	case incus.RequiresSetup:
		return StatusRequiresSetup
	default:
		return StatusUnavailable
	}
}

// ToIncusStatus maps engine.Status to incus.Status for backward-compatible callers.
func ToIncusStatus(s Status) incus.Status {
	switch s {
	case StatusReady:
		return incus.Ready
	case StatusRequiresSetup, StatusNeedsPermission:
		return incus.RequiresSetup
	default:
		return incus.Unknown
	}
}
