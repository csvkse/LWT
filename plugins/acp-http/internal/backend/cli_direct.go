package backend

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"

	"linuxwebtool.local/acp-http/internal/model"
)

// CliDirectAdapter invokes local CLI agents directly without an intermediate shell.
type CliDirectAdapter struct{}

func NewCliDirectAdapter() *CliDirectAdapter { return &CliDirectAdapter{} }

func (a *CliDirectAdapter) Name() string { return "cli-direct" }

func (a *CliDirectAdapter) SupportsEphemeralEnv() bool { return true }

func (a *CliDirectAdapter) ReadOnlySupport(cfg model.AgentConfig) (bool, string) {
	switch strings.ToLower(cfg.Kind) {
	case "claude":
		return true, "claude --permission-mode plan"
	case "codex":
		return true, "codex exec -s read-only"
	case "agy":
		return true, "agy --mode plan"
	case "custom":
		if len(cfg.ReadOnlyArgs) > 0 {
			return true, "custom readOnlyArgs configured"
		}
		return false, "custom agent declares no readOnlyArgs"
	default:
		return false, fmt.Sprintf("kind %q has no proven read-only flag", cfg.Kind)
	}
}

func BuildCliArgs(cfg model.AgentConfig, req PromptRequest) ([]string, error) {
	write := req.Mode == "workspace-write"
	kind := strings.ToLower(cfg.Kind)
	var args []string
	switch kind {
	case "claude":
		args = append(args, "-p", "--output-format", "stream-json", "--verbose")
		if write {
			args = append(args, "--permission-mode", "bypassPermissions")
		} else {
			args = append(args, "--permission-mode", "plan")
		}
		if cfg.Model != "" {
			args = append(args, "--model", cfg.Model)
		}
		if req.SessionID != "" {
			args = append(args, "--resume", req.SessionID)
		}
	case "codex":
		sandbox := "read-only"
		if write {
			sandbox = "workspace-write"
		}
		args = append(args, "exec", "--json", "-s", sandbox)
		if cfg.Model != "" {
			args = append(args, "--model", cfg.Model)
		}
		if req.SessionID != "" {
			args = append(args, "resume", req.SessionID, "-")
		} else {
			args = append(args, "-")
		}
	case "agy":
		args = append(args, "--output-format", "json")
		if write {
			args = append(args, "--mode", "auto", "--dangerously-skip-permissions")
		} else {
			args = append(args, "--mode", "plan")
		}
		if cfg.Model != "" {
			args = append(args, "--model", cfg.Model)
		}
		if req.SessionID != "" {
			args = append(args, "--resume", req.SessionID)
		}
		args = append(args, "-p", "-")
	case "custom":
		args = append(args, cfg.Args...)
		if write {
			args = append(args, cfg.WriteArgs...)
		} else if len(cfg.ReadOnlyArgs) > 0 {
			args = append(args, cfg.ReadOnlyArgs...)
		} else {
			return nil, errors.New("custom agent has no readOnlyArgs")
		}
	default:
		return nil, fmt.Errorf("unsupported cli-direct kind %q", cfg.Kind)
	}
	return args, nil
}

func (a *CliDirectAdapter) Execute(ctx context.Context, req PromptRequest, sink EventSink) (PromptResult, error) {
	bin := ResolveBinary(req.Agent.Binary)
	if bin == "" {
		bin = ResolveBinary(req.Agent.Kind)
	}
	if bin == "" {
		return PromptResult{}, fmt.Errorf("agent binary %q not found", req.Agent.Binary)
	}
	args, err := BuildCliArgs(req.Agent, req)
	if err != nil {
		return PromptResult{}, err
	}

	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = req.Cwd
	if len(req.Env) > 0 {
		cmd.Env = req.Env
	}
	cmd.Stdin = strings.NewReader(req.Prompt)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return PromptResult{}, err
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &stderrBuf

	if err := cmd.Start(); err != nil {
		return PromptResult{}, err
	}

	res := PromptResult{SessionID: req.SessionID, Stop: "end_turn"}
	var textBuf strings.Builder
	streamedChunk := false

	scanErr := scanLines(stdout, func(line string) error {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			return nil
		}
		chunk, sid, mdl, usage, finalText, isJSON := parseCliLine(trimmed)
		if sid != "" && res.SessionID == "" {
			res.SessionID = sid
		}
		if mdl != "" {
			res.Model = mdl
		}
		if usage != nil {
			res.Usage = usage
		}
		if chunk != "" {
			streamedChunk = true
			textBuf.WriteString(chunk)
			return sink.OnChunk(chunk)
		}
		if finalText != "" && !streamedChunk {
			textBuf.WriteString(finalText)
			return sink.OnChunk(finalText)
		}
		if !isJSON {
			kind := strings.ToLower(req.Agent.Kind)
			if kind == "claude" || kind == "codex" || kind == "agy" {
				// Ignore stray non-JSON CLI banners/notices on structured JSON streams.
				return nil
			}
			piece := trimmed + "\n"
			textBuf.WriteString(piece)
			return sink.OnChunk(piece)
		}
		return nil
	})

	waitErr := cmd.Wait()
	if scanErr != nil {
		return res, scanErr
	}
	res.Text = strings.TrimSpace(textBuf.String())
	if waitErr != nil {
		if ctx.Err() != nil {
			return res, ctx.Err()
		}
		errMsg := strings.TrimSpace(stderrBuf.String())
		if errMsg != "" {
			return res, fmt.Errorf("agent exited with %w: %s", waitErr, errMsg)
		}
		return res, fmt.Errorf("agent exited with %w", waitErr)
	}
	return res, nil
}

func scanLines(r io.Reader, fn func(line string) error) error {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for sc.Scan() {
		if err := fn(sc.Text()); err != nil {
			return err
		}
	}
	return sc.Err()
}

// parseCliLine extracts text deltas, session id, model, and usage from Claude/Codex/Agy JSON lines.
func parseCliLine(line string) (chunk, sessionID, mdl string, usage map[string]any, finalText string, isJSON bool) {
	if !strings.HasPrefix(line, "{") {
		return "", "", "", nil, "", false
	}
	var obj map[string]any
	if err := json.Unmarshal([]byte(line), &obj); err != nil {
		return "", "", "", nil, "", false
	}
	isJSON = true
	if v, ok := obj["session_id"].(string); ok && v != "" {
		sessionID = v
	}
	if v, ok := obj["sessionId"].(string); ok && v != "" && sessionID == "" {
		sessionID = v
	}
	if v, ok := obj["thread_id"].(string); ok && v != "" && sessionID == "" {
		sessionID = v
	}
	if v, ok := obj["model"].(string); ok && v != "" {
		mdl = v
	}
	if u, ok := obj["usage"].(map[string]any); ok {
		usage = u
	}

	evType, _ := obj["type"].(string)
	switch evType {
	case "assistant":
		if msg, ok := obj["message"].(map[string]any); ok {
			isSynthetic := false
			if m, ok := msg["model"].(string); ok && m != "" {
				if strings.EqualFold(m, "<synthetic>") {
					isSynthetic = true
				} else {
					mdl = m
				}
			}
			if apiErr, ok := obj["is_api_error_message"].(bool); ok && apiErr {
				isSynthetic = true
			}
			if apiErr, ok := obj["isApiErrorMessage"].(bool); ok && apiErr {
				isSynthetic = true
			}
			if isSynthetic {
				return "", sessionID, mdl, usage, "", true
			}
			if u, ok := msg["usage"].(map[string]any); ok {
				usage = u
			}
			if content, ok := msg["content"].([]any); ok {
				var b strings.Builder
				for _, item := range content {
					if part, ok := item.(map[string]any); ok {
						if part["type"] == "text" {
							if txt, ok := part["text"].(string); ok {
								if strings.HasPrefix(strings.TrimSpace(txt), "Optional API features are off after a refused request.") {
									continue
								}
								b.WriteString(txt)
							}
						}
					}
				}
				return b.String(), sessionID, mdl, usage, "", true
			}
		}
	case "item.completed":
		if item, ok := obj["item"].(map[string]any); ok {
			if txt, ok := item["text"].(string); ok && txt != "" {
				return txt, sessionID, mdl, usage, "", true
			}
		}
	case "result":
		if r, ok := obj["result"].(string); ok && r != "" {
			return "", sessionID, mdl, usage, r, true
		}
	case "system", "user", "rate_limit_event", "thread.started", "turn.started", "turn.completed":
		return "", sessionID, mdl, usage, "", true
	}

	if evType != "" {
		return "", sessionID, mdl, usage, "", true
	}
	for _, key := range []string{"delta", "text", "response"} {
		if txt, ok := obj[key].(string); ok && txt != "" {
			return txt, sessionID, mdl, usage, "", true
		}
	}
	return "", sessionID, mdl, usage, "", true
}
