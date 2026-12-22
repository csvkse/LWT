package backend

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"strings"

	"linuxwebtool.local/acp-http/internal/model"
)

// StdioAcpAdapter bridges a stdio JSON-RPC 2.0 ACP subprocess (e.g. `opencode acp`, `acpx`).
// Read-only is intentionally reported as NOT enforced per empirical verification in agent-orchestration.
type StdioAcpAdapter struct{}

func NewStdioAcpAdapter() *StdioAcpAdapter { return &StdioAcpAdapter{} }

func (a *StdioAcpAdapter) Name() string { return "stdio-acp" }

func (a *StdioAcpAdapter) SupportsEphemeralEnv() bool { return false }

func (a *StdioAcpAdapter) ReadOnlySupport(cfg model.AgentConfig) (bool, string) {
	if cfg.AllowUnenforcedReadOnly {
		return true, "explicit allowUnenforcedReadOnly override enabled"
	}
	return false, "stdio-ACP bridge cannot guarantee read-only isolation (internal agent tools bypass ACP permissions)"
}

func (a *StdioAcpAdapter) Execute(ctx context.Context, req PromptRequest, sink EventSink) (PromptResult, error) {
	bin := ResolveBinary(req.Agent.Binary)
	if bin == "" {
		return PromptResult{}, fmt.Errorf("stdio-acp binary %q not found", req.Agent.Binary)
	}
	cmd := exec.CommandContext(ctx, bin, req.Agent.Args...)
	cmd.Dir = req.Cwd
	if len(req.Env) > 0 {
		cmd.Env = req.Env
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return PromptResult{}, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return PromptResult{}, err
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &stderrBuf

	if err := cmd.Start(); err != nil {
		return PromptResult{}, err
	}
	defer func() {
		_ = stdin.Close()
		_ = cmd.Wait()
	}()

	reader := bufio.NewReaderSize(stdout, 256*1024)
	send := func(msg map[string]any) error {
		b, err := json.Marshal(msg)
		if err != nil {
			return err
		}
		b = append(b, '\n')
		_, err = stdin.Write(b)
		return err
	}

	readNext := func() (map[string]any, error) {
		for {
			line, err := reader.ReadString('\n')
			if err != nil && len(line) == 0 {
				return nil, err
			}
			trimmed := strings.TrimSpace(line)
			if trimmed == "" || !strings.HasPrefix(trimmed, "{") {
				if err == io.EOF {
					return nil, io.EOF
				}
				continue
			}
			var obj map[string]any
			if jerr := json.Unmarshal([]byte(trimmed), &obj); jerr != nil {
				if err == io.EOF {
					return nil, io.EOF
				}
				continue
			}
			return obj, nil
		}
	}

	// 1. initialize
	if err := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion":    1,
			"clientCapabilities": map[string]any{},
			"clientInfo":         map[string]any{"name": "lwt-acp-http", "version": "1.0.0"},
		},
	}); err != nil {
		return PromptResult{}, err
	}
	if _, err := waitForID(readNext, 1, nil); err != nil {
		return PromptResult{}, fmt.Errorf("acp initialize failed: %w", err)
	}

	// 2. session/new (when no sessionId supplied)
	sessionID := req.SessionID
	if sessionID == "" {
		if err := send(map[string]any{
			"jsonrpc": "2.0",
			"id":      2,
			"method":  "session/new",
			"params":  map[string]any{"cwd": req.Cwd, "mcpServers": []any{}},
		}); err != nil {
			return PromptResult{}, err
		}
		resp, err := waitForID(readNext, 2, nil)
		if err != nil {
			return PromptResult{}, fmt.Errorf("acp session/new failed: %w", err)
		}
		if resMap, ok := resp["result"].(map[string]any); ok {
			if sid, ok := resMap["sessionId"].(string); ok {
				sessionID = sid
			}
		}
	}

	// 3. session/prompt
	if err := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": sessionID,
			"prompt":    []map[string]any{{"type": "text", "text": req.Prompt}},
		},
	}); err != nil {
		return PromptResult{}, err
	}

	var textBuf strings.Builder
	res := PromptResult{SessionID: sessionID, Stop: "end_turn"}
	resp, err := waitForID(readNext, 3, func(ev map[string]any) error {
		params, _ := ev["params"].(map[string]any)
		upd, _ := params["update"].(map[string]any)
		if upd == nil {
			return nil
		}
		if content, ok := upd["content"].(map[string]any); ok {
			if txt, ok := content["text"].(string); ok && txt != "" {
				textBuf.WriteString(txt)
				return sink.OnChunk(txt)
			}
		}
		if txt, ok := upd["text"].(string); ok && txt != "" {
			textBuf.WriteString(txt)
			return sink.OnChunk(txt)
		}
		return nil
	})
	if err != nil {
		detail := strings.TrimSpace(stderrBuf.String())
		if detail != "" {
			return res, fmt.Errorf("acp session/prompt failed: %w (%s)", err, detail)
		}
		return res, fmt.Errorf("acp session/prompt failed: %w", err)
	}
	if resMap, ok := resp["result"].(map[string]any); ok {
		if sr, ok := resMap["stopReason"].(string); ok && sr != "" {
			res.Stop = sr
		}
		if sid, ok := resMap["sessionId"].(string); ok && sid != "" {
			res.SessionID = sid
		}
		if mdl, ok := resMap["model"].(string); ok && mdl != "" {
			res.Model = mdl
		}
		if u, ok := resMap["usage"].(map[string]any); ok {
			res.Usage = u
		}
		if txt, ok := resMap["text"].(string); ok && txt != "" && textBuf.Len() == 0 {
			textBuf.WriteString(txt)
			_ = sink.OnChunk(txt)
		}
	}
	res.Text = strings.TrimSpace(textBuf.String())
	return res, nil
}

func waitForID(readNext func() (map[string]any, error), wantID int, onNotify func(map[string]any) error) (map[string]any, error) {
	for {
		msg, err := readNext()
		if err != nil {
			return nil, err
		}
		if rawID, hasID := msg["id"]; hasID {
			if intID, ok := asInt(rawID); ok && intID == wantID {
				if errObj, hasErr := msg["error"].(map[string]any); hasErr && errObj != nil {
					return nil, fmt.Errorf("rpc error: %v", errObj["message"])
				}
				return msg, nil
			}
		}
		if onNotify != nil {
			if err := onNotify(msg); err != nil {
				return nil, err
			}
		}
	}
}

func asInt(v any) (int, bool) {
	switch x := v.(type) {
	case float64:
		return int(x), true
	case int:
		return x, true
	case json.Number:
		i, err := x.Int64()
		return int(i), err == nil
	default:
		return 0, false
	}
}
