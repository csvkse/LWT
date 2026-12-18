package mcpclient

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/ui-assistant/internal/policy"
)

const (
	stdioCloseWait      = 2 * time.Second
	stdioBufferSize     = 64 << 10
	stdioIncomingBuffer = 8
)

type incomingMsg struct {
	line []byte
	err  error
}

type limitedBuffer struct {
	mu    sync.Mutex
	buf   bytes.Buffer
	limit int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if remain := b.limit - b.buf.Len(); remain > 0 {
		if len(p) > remain {
			b.buf.Write(p[:remain])
		} else {
			b.buf.Write(p)
		}
	}
	return len(p), nil
}

func (b *limitedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type stdioClient struct {
	cfg      Config
	mu       sync.Mutex
	cmd      *exec.Cmd
	stdin    io.WriteCloser
	incoming chan incomingMsg
	waitCh   chan error
	stderr   *limitedBuffer
	done     chan struct{}
	closed   bool
	nextID   int64
	initDone bool
}

func newStdioClient(cfg Config) (*stdioClient, error) {
	if strings.TrimSpace(cfg.Command) == "" {
		return nil, &Error{Code: "MCP_INVALID_CONFIG", Message: "stdio command is required"}
	}
	if strings.ContainsRune(cfg.Command, 0) {
		return nil, &Error{Code: "MCP_INVALID_CONFIG", Message: "stdio command contains NUL"}
	}
	for _, a := range cfg.Args {
		if strings.ContainsRune(a, 0) {
			return nil, &Error{Code: "MCP_INVALID_CONFIG", Message: "stdio argument contains NUL"}
		}
	}
	cmd := exec.Command(cfg.Command, cfg.Args...)
	cmd.Env = buildMinimalEnv(cfg.Env)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("MCP stdio stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("MCP stdio stdout pipe: %w", err)
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("MCP stdio stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("MCP stdio start: %w", err)
	}
	c := &stdioClient{
		cfg:      cfg,
		cmd:      cmd,
		stdin:    stdin,
		incoming: make(chan incomingMsg, stdioIncomingBuffer),
		waitCh:   make(chan error, 1),
		stderr:   &limitedBuffer{limit: MaxStderrBytes},
		done:     make(chan struct{}),
	}
	go func() {
		c.waitCh <- cmd.Wait()
	}()
	go func() {
		_, _ = io.Copy(c.stderr, stderrPipe)
	}()
	go func() {
		br := bufio.NewReaderSize(stdout, stdioBufferSize)
		for {
			line, err := readBoundedLine(br, MaxResponseBytes)
			if len(bytes.TrimSpace(line)) > 0 {
				select {
				case c.incoming <- incomingMsg{line: line}:
				case <-c.done:
					return
				}
			}
			if err != nil {
				select {
				case c.incoming <- incomingMsg{err: err}:
				case <-c.done:
				}
				return
			}
		}
	}()
	return c, nil
}

func readBoundedLine(br *bufio.Reader, max int) ([]byte, error) {
	var out []byte
	for {
		frag, err := br.ReadSlice('\n')
		if len(out)+len(frag) > max {
			return nil, fmt.Errorf("MCP stdio response exceeds %d bytes", max)
		}
		out = append(out, frag...)
		if err == nil {
			return out, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if len(out) > 0 && errors.Is(err, io.EOF) {
			return out, nil
		}
		return out, err
	}
}

func buildMinimalEnv(extra map[string]string) []string {
	// Minimal whitelist plus cross-platform basics required to launch binaries.
	whitelist := []string{
		"PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TMP", "TEMP",
		"USERPROFILE", "SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC",
	}
	values := make(map[string]string, len(whitelist)+len(extra))
	for _, key := range whitelist {
		if v, ok := os.LookupEnv(key); ok && v != "" && !strings.ContainsRune(v, 0) {
			values[key] = v
		}
	}
	for key, value := range extra {
		if !validEnvKey(key) || strings.ContainsRune(value, 0) || strings.ContainsAny(key, "=") {
			continue
		}
		values[key] = value
	}
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, key := range keys {
		out = append(out, key+"="+values[key])
	}
	return out
}

func validEnvKey(key string) bool {
	if key == "" || !((key[0] >= 'A' && key[0] <= 'Z') || (key[0] >= 'a' && key[0] <= 'z') || key[0] == '_') {
		return false
	}
	for i := 1; i < len(key); i++ {
		ch := key[i]
		if (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '_' {
			continue
		}
		return false
	}
	return true
}

func (c *stdioClient) exitDetail() string {
	detail := policy.RedactString(strings.TrimSpace(c.stderr.String()))
	if detail != "" {
		detail, _ = policy.TruncateString(detail, 512)
		return "process exited: " + detail
	}
	return "process exited"
}

func (c *stdioClient) notifyLocked(ctx context.Context, method string, params any) error {
	_ = ctx
	payload := map[string]any{"jsonrpc": "2.0", "method": method}
	if params != nil {
		payload["params"] = params
	}
	line, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if _, err := c.stdin.Write(append(line, '\n')); err != nil {
		return fmt.Errorf("MCP stdio write notification: %w", err)
	}
	return nil
}

func (c *stdioClient) rpcLocked(ctx context.Context, method string, params any) (json.RawMessage, error) {
	if c.closed {
		return nil, &Error{Code: "MCP_CLOSED", Message: "MCP stdio client is closed"}
	}
	c.nextID++
	id := c.nextID
	req := rpcRequest{JSONRPC: "2.0", ID: &id, Method: method, Params: params}
	line, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	if _, err := c.stdin.Write(append(line, '\n')); err != nil {
		return nil, fmt.Errorf("MCP stdio write request: %w (%s)", err, c.exitDetail())
	}
	for {
		select {
		case msg := <-c.incoming:
			if msg.err != nil {
				if errors.Is(msg.err, io.EOF) {
					return nil, fmt.Errorf("MCP stdio %s: %s", method, c.exitDetail())
				}
				return nil, fmt.Errorf("MCP stdio read response: %w", msg.err)
			}
			result, matched, merr := matchRPCResponse(msg.line, id)
			if merr != nil {
				return nil, merr
			}
			if matched {
				return result, nil
			}
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (c *stdioClient) ensureInitLocked(ctx context.Context) error {
	if c.initDone {
		return nil
	}
	if _, err := c.rpcLocked(ctx, "initialize", initParams()); err != nil {
		return fmt.Errorf("initialize: %w", err)
	}
	if err := c.notifyLocked(ctx, "notifications/initialized", nil); err != nil {
		return fmt.Errorf("initialize: %w", err)
	}
	c.initDone = true
	return nil
}

func (c *stdioClient) ListTools(ctx context.Context) ([]Tool, error) {
	ctx = contextOrBackground(ctx)
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.ensureInitLocked(ctx); err != nil {
		return nil, err
	}
	var all []Tool
	cursor := ""
	for page := 0; page < maxListPages; page++ {
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		raw, err := c.rpcLocked(ctx, "tools/list", params)
		if err != nil {
			return nil, fmt.Errorf("tools/list: %w", err)
		}
		tools, next, err := parseToolsResult(raw)
		if err != nil {
			return nil, fmt.Errorf("tools/list: %w", err)
		}
		all = append(all, tools...)
		if len(all) > maxToolsListed {
			return all[:maxToolsListed], nil
		}
		if next == "" || next == cursor {
			break
		}
		cursor = next
	}
	return all, nil
}

func (c *stdioClient) CallTool(ctx context.Context, name string, args map[string]any) (Result, error) {
	ctx = contextOrBackground(ctx)
	if strings.TrimSpace(name) == "" {
		return Result{}, &Error{Code: "MCP_INVALID_CONFIG", Message: "tool name is required"}
	}
	if args == nil {
		args = map[string]any{}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.ensureInitLocked(ctx); err != nil {
		return Result{}, err
	}
	raw, err := c.rpcLocked(ctx, "tools/call", map[string]any{"name": name, "arguments": args})
	if err != nil {
		return Result{}, fmt.Errorf("tools/call: %w", err)
	}
	res, err := parseCallResult(raw)
	if err != nil {
		return Result{}, fmt.Errorf("tools/call: %w", err)
	}
	return res, nil
}

func (c *stdioClient) Close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	stdin := c.stdin
	cmd := c.cmd
	waitCh := c.waitCh
	done := c.done
	c.mu.Unlock()

	close(done)
	if stdin != nil {
		_ = stdin.Close()
	}
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	select {
	case <-waitCh:
		return nil
	case <-time.After(stdioCloseWait):
		_ = cmd.Process.Kill()
		select {
		case <-waitCh:
		case <-time.After(stdioCloseWait):
		}
		return nil
	}
}
