package transport

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"

	"linuxwebtool.local/remote-build/internal/model"
	"linuxwebtool.local/remote-build/internal/store"
	"linuxwebtool.local/remote-build/internal/wrapper"
)

type pooledSSHClient struct {
	mu          sync.Mutex
	client      *ssh.Client
	fingerprint string
	lastUsed    time.Time
}

var (
	sshPoolMu sync.Mutex
	sshPool   = make(map[string]*pooledSSHClient)
)

// sshNativeTransport uses pure-Go golang.org/x/crypto/ssh supporting password, key, passphrase,
// explicit SHA256 host-key fingerprint pinning, and per-host connection pooling (avoids triggering
// sshd MaxStartups rate limits during 2s build log polling).
type sshNativeTransport struct {
	host  model.HostConfig
	store *store.Store

	mu          sync.Mutex
	fingerprint string
}

func newSSHNativeTransport(host model.HostConfig, st *store.Store) Transport {
	return &sshNativeTransport{host: host, store: st, fingerprint: host.HostKeyFingerprint}
}

func (t *sshNativeTransport) Name() string { return model.BackendSSHNative }
func (t *sshNativeTransport) HostFingerprint() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.fingerprint
}

func (t *sshNativeTransport) poolKey() string {
	return fmt.Sprintf("%s|%s|%d|%s|%s|%s",
		t.host.ID, t.host.Host, t.host.Port, t.host.User, t.host.AuthType, t.host.HostKeyFingerprint)
}

func (t *sshNativeTransport) resolveSecret() (string, error) {
	if t.host.CredentialEnvKey != "" {
		if v := os.Getenv(t.host.CredentialEnvKey); v != "" {
			return v, nil
		}
	}
	if t.host.EncryptedSecret != "" && t.store != nil {
		return t.store.DecryptSecret(t.host.EncryptedSecret)
	}
	return "", nil
}

func (t *sshNativeTransport) buildConfig() (*ssh.ClientConfig, string, error) {
	user := t.host.User
	if user == "" {
		user = "root"
	}
	port := t.host.Port
	if port <= 0 || port > 65535 {
		port = 22
	}
	addr := net.JoinHostPort(t.host.Host, fmt.Sprintf("%d", port))

	secret, err := t.resolveSecret()
	if err != nil {
		return nil, "", fmt.Errorf("解密主机凭据失败: %w", err)
	}

	var methods []ssh.AuthMethod
	switch t.host.AuthType {
	case model.AuthPassword:
		if secret == "" {
			return nil, "", fmt.Errorf("密码认证模式未提供密码（可通过 secret 字段或 credentialEnvKey 注入）")
		}
		methods = append(methods, ssh.Password(secret))
	default:
		var keyBytes []byte
		if t.host.KeyPath != "" {
			keyBytes, err = os.ReadFile(t.host.KeyPath)
			if err != nil {
				return nil, "", fmt.Errorf("读取私钥文件失败: %w", err)
			}
		} else if strings.Contains(secret, "PRIVATE KEY") {
			keyBytes = []byte(secret)
			secret = ""
		}
		if len(keyBytes) > 0 {
			var signer ssh.Signer
			if secret != "" {
				signer, err = ssh.ParsePrivateKeyWithPassphrase(keyBytes, []byte(secret))
			} else {
				signer, err = ssh.ParsePrivateKey(keyBytes)
			}
			if err != nil {
				return nil, "", fmt.Errorf("解析 SSH 私钥失败: %w", err)
			}
			methods = append(methods, ssh.PublicKeys(signer))
		} else if secret != "" {
			methods = append(methods, ssh.Password(secret))
		}
	}

	if len(methods) == 0 {
		return nil, "", fmt.Errorf("未配置有效的 SSH 认证方式（keyPath / credentialEnvKey / secret）")
	}

	pinned := strings.TrimSpace(t.host.HostKeyFingerprint)
	hostKeyCB := func(hostname string, remote net.Addr, key ssh.PublicKey) error {
		fp := ssh.FingerprintSHA256(key)
		t.mu.Lock()
		t.fingerprint = fp
		t.mu.Unlock()
		if pinned != "" && !strings.EqualFold(pinned, fp) {
			return fmt.Errorf("SSH 主机指纹不匹配（疑似 MITM 攻击）: 期望 %s, 实际 %s", pinned, fp)
		}
		return nil
	}

	return &ssh.ClientConfig{
		User:            user,
		Auth:            methods,
		HostKeyCallback: hostKeyCB,
		Timeout:         12 * time.Second,
	}, addr, nil
}

func (t *sshNativeTransport) getClient(ctx context.Context) (*ssh.Client, *pooledSSHClient, error) {
	key := t.poolKey()
	sshPoolMu.Lock()
	entry := sshPool[key]
	if entry == nil {
		entry = &pooledSSHClient{}
		sshPool[key] = entry
	}
	sshPoolMu.Unlock()

	entry.mu.Lock()
	defer entry.mu.Unlock()

	if entry.client != nil {
		// Lightweight keepalive check if idle for >20s.
		if time.Since(entry.lastUsed) <= 20*time.Second {
			entry.lastUsed = time.Now()
			t.mu.Lock()
			t.fingerprint = entry.fingerprint
			t.mu.Unlock()
			return entry.client, entry, nil
		}
		if _, _, err := entry.client.SendRequest("keepalive@openssh.com", true, nil); err == nil {
			entry.lastUsed = time.Now()
			t.mu.Lock()
			t.fingerprint = entry.fingerprint
			t.mu.Unlock()
			return entry.client, entry, nil
		}
		_ = entry.client.Close()
		entry.client = nil
	}

	cfg, addr, err := t.buildConfig()
	if err != nil {
		return nil, entry, err
	}
	d := net.Dialer{Timeout: cfg.Timeout}
	conn, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, entry, err
	}
	c, chans, reqs, err := ssh.NewClientConn(conn, addr, cfg)
	if err != nil {
		_ = conn.Close()
		return nil, entry, err
	}
	client := ssh.NewClient(c, chans, reqs)
	entry.client = client
	entry.fingerprint = t.HostFingerprint()
	entry.lastUsed = time.Now()
	return client, entry, nil
}

func (t *sshNativeTransport) invalidate(entry *pooledSSHClient, failed *ssh.Client) {
	if entry == nil {
		return
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.client == failed && failed != nil {
		_ = failed.Close()
		entry.client = nil
	}
}

func (t *sshNativeTransport) openSession(ctx context.Context) (*ssh.Session, *ssh.Client, *pooledSSHClient, error) {
	for attempt := 0; attempt < 2; attempt++ {
		client, entry, err := t.getClient(ctx)
		if err != nil {
			return nil, nil, entry, err
		}
		sess, err := client.NewSession()
		if err == nil {
			return sess, client, entry, nil
		}
		// Stale pooled connection: evict and retry once with a fresh handshake.
		t.invalidate(entry, client)
	}
	return nil, nil, nil, fmt.Errorf("无法创建 SSH 会话（重连后仍失败）")
}

func (t *sshNativeTransport) Exec(ctx context.Context, script string) (ExecResult, error) {
	sess, client, entry, err := t.openSession(ctx)
	if err != nil {
		return ExecResult{}, err
	}
	defer sess.Close()

	sess.Stdin = strings.NewReader(script)
	var stdout, stderr bytes.Buffer
	sess.Stdout = &stdout
	sess.Stderr = &stderr

	done := make(chan error, 1)
	go func() {
		done <- sess.Run("sh -s")
	}()
	select {
	case <-ctx.Done():
		_ = sess.Signal(ssh.SIGTERM)
		_ = sess.Close()
		return ExecResult{ExitCode: 130, Stdout: stdout.String(), Stderr: stderr.String()}, ctx.Err()
	case err := <-done:
		rc := 0
		if err != nil {
			if ee, ok := err.(*ssh.ExitError); ok {
				rc = ee.ExitStatus()
				err = nil
			} else {
				t.invalidate(entry, client)
			}
		}
		return ExecResult{ExitCode: rc, Stdout: stdout.String(), Stderr: stderr.String()}, err
	}
}

func (t *sshNativeTransport) UploadTarGzip(ctx context.Context, remoteDestDir string, tarGzReader io.Reader) error {
	sess, client, entry, err := t.openSession(ctx)
	if err != nil {
		return err
	}
	defer sess.Close()

	sess.Stdin = tarGzReader
	var stderr bytes.Buffer
	sess.Stderr = &stderr
	cmd := fmt.Sprintf("mkdir -p %s && tar -xzf - -C %s", wrapper.ShellQuote(remoteDestDir), wrapper.ShellQuote(remoteDestDir))
	if err := sess.Run(cmd); err != nil {
		if _, ok := err.(*ssh.ExitError); !ok {
			t.invalidate(entry, client)
		}
		return fmt.Errorf("ssh_native tar 上传失败: %v (%s)", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

func (t *sshNativeTransport) DownloadFile(ctx context.Context, remoteFilePath string, w io.Writer) error {
	sess, client, entry, err := t.openSession(ctx)
	if err != nil {
		return err
	}
	defer sess.Close()

	sess.Stdout = w
	var stderr bytes.Buffer
	sess.Stderr = &stderr
	if err := sess.Run("cat " + wrapper.ShellQuote(remoteFilePath)); err != nil {
		if _, ok := err.(*ssh.ExitError); !ok {
			t.invalidate(entry, client)
		}
		return fmt.Errorf("ssh_native 下载产物失败: %v (%s)", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

// DialTCP opens a direct TCP tunnel over the pooled SSH connection (used for loopback-only remote debugging).
func (t *sshNativeTransport) DialTCP(ctx context.Context, addr string) (net.Conn, error) {
	client, entry, err := t.getClient(ctx)
	if err != nil {
		return nil, err
	}
	conn, err := client.Dial("tcp", addr)
	if err != nil {
		t.invalidate(entry, client)
		return nil, err
	}
	return conn, nil
}
