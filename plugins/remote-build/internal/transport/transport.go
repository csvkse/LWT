package transport

import (
	"context"
	"fmt"
	"io"
	"net"

	"linuxwebtool.local/remote-build/internal/model"
	"linuxwebtool.local/remote-build/internal/notify"
	"linuxwebtool.local/remote-build/internal/store"
)

// ExecResult captures command stdout, stderr, and exit code.
type ExecResult struct {
	ExitCode int
	Stdout   string
	Stderr   string
}

// Dialer is optionally implemented by transports that can open direct remote TCP tunnels (e.g. ssh_native).
type Dialer interface {
	DialTCP(ctx context.Context, addr string) (net.Conn, error)
}

// Transport abstracts remote command execution and streaming source upload across all 4 backends.
type Transport interface {
	Name() string
	Exec(ctx context.Context, script string) (ExecResult, error)
	UploadTarGzip(ctx context.Context, remoteDestDir string, tarGzReader io.Reader) error
	DownloadFile(ctx context.Context, remoteFilePath string, w io.Writer) error
	HostFingerprint() string
}

// Resolve selects and constructs the Transport for a host configuration.
func Resolve(host model.HostConfig, st *store.Store, nt *notify.Client) (Transport, error) {
	switch host.Backend {
	case "", model.BackendSSHCLI:
		return newSSHCLITransport(host), nil
	case model.BackendSSHNative:
		return newSSHNativeTransport(host, st), nil
	case model.BackendHostBroker:
		if nt == nil || !nt.Configured() {
			return nil, fmt.Errorf("host_broker 后端需要宿主互调环境（LWT_HOST_INTERNAL_URL / LWT_INTERNAL_SECRET）")
		}
		if host.RemoteHostID == "" {
			return nil, fmt.Errorf("host_broker 后端必须填写 remoteHostId")
		}
		return newHostBrokerTransport(host, nt), nil
	case model.BackendManagedNode:
		if nt == nil || !nt.Configured() {
			return nil, fmt.Errorf("managed_node 后端需要宿主互调环境（LWT_HOST_INTERNAL_URL / LWT_INTERNAL_SECRET）")
		}
		if host.ManagedNodeID == "" {
			return nil, fmt.Errorf("managed_node 后端必须填写 managedNodeId")
		}
		return newManagedNodeTransport(host, nt), nil
	default:
		return nil, fmt.Errorf("不支持的传输后端: %s", host.Backend)
	}
}
