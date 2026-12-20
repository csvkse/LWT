package transport

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"linuxwebtool.local/remote-build/internal/model"
	"linuxwebtool.local/remote-build/internal/wrapper"
)

// sshCLITransport uses system openssh-client (zero extra deps, honors ~/.ssh/config & ProxyJump).
type sshCLITransport struct {
	host model.HostConfig
}

func newSSHCLITransport(host model.HostConfig) Transport {
	return &sshCLITransport{host: host}
}

func (t *sshCLITransport) Name() string            { return model.BackendSSHCLI }
func (t *sshCLITransport) HostFingerprint() string { return t.host.HostKeyFingerprint }

func (t *sshCLITransport) baseArgs() []string {
	port := t.host.Port
	if port <= 0 || port > 65535 {
		port = 22
	}
	args := []string{
		"-o", "BatchMode=yes",
		"-o", "ConnectTimeout=10",
		"-o", "ServerAliveInterval=15",
		"-o", "ServerAliveCountMax=4",
		"-o", "StrictHostKeyChecking=accept-new",
		"-p", strconv.Itoa(port),
	}
	// Enable OpenSSH ControlMaster multiplexing so 2s build log polling reuses one socket.
	if ctrlDir := filepath.Join(os.TempDir(), "lwt-rb-ssh"); os.MkdirAll(ctrlDir, 0o700) == nil {
		args = append(args,
			"-o", "ControlMaster=auto",
			"-o", "ControlPersist=60s",
			"-o", "ControlPath="+filepath.Join(ctrlDir, "%C"),
		)
	}
	if t.host.KeyPath != "" {
		args = append(args, "-i", t.host.KeyPath)
	}
	for _, opt := range t.host.SshOptions {
		o := strings.TrimSpace(opt)
		if o != "" {
			args = append(args, "-o", o)
		}
	}
	target := t.host.Host
	if t.host.User != "" {
		target = t.host.User + "@" + target
	}
	args = append(args, target)
	return args
}

func (t *sshCLITransport) Exec(ctx context.Context, script string) (ExecResult, error) {
	if strings.TrimSpace(t.host.Host) == "" {
		return ExecResult{}, fmt.Errorf("主机地址为空")
	}
	args := append(t.baseArgs(), "sh -s")
	cmd := exec.CommandContext(ctx, "ssh", args...)
	cmd.Stdin = strings.NewReader(script)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	rc := 0
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			rc = ee.ExitCode()
			err = nil
		}
	}
	return ExecResult{ExitCode: rc, Stdout: stdout.String(), Stderr: stderr.String()}, err
}

func (t *sshCLITransport) UploadTarGzip(ctx context.Context, remoteDestDir string, tarGzReader io.Reader) error {
	if strings.TrimSpace(t.host.Host) == "" {
		return fmt.Errorf("主机地址为空")
	}
	remoteCmd := fmt.Sprintf("mkdir -p %s && tar -xzf - -C %s", wrapper.ShellQuote(remoteDestDir), wrapper.ShellQuote(remoteDestDir))
	args := append(t.baseArgs(), remoteCmd)
	cmd := exec.CommandContext(ctx, "ssh", args...)
	cmd.Stdin = tarGzReader
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("ssh tar 上传失败: %v (%s)", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

func (t *sshCLITransport) DownloadFile(ctx context.Context, remoteFilePath string, w io.Writer) error {
	if strings.TrimSpace(t.host.Host) == "" {
		return fmt.Errorf("主机地址为空")
	}
	remoteCmd := fmt.Sprintf("cat %s", wrapper.ShellQuote(remoteFilePath))
	args := append(t.baseArgs(), remoteCmd)
	cmd := exec.CommandContext(ctx, "ssh", args...)
	cmd.Stdout = w
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("ssh 下载产物失败: %v (%s)", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}
