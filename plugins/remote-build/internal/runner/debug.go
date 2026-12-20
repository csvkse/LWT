package runner

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/remote-build/internal/model"
	"linuxwebtool.local/remote-build/internal/transport"
	"linuxwebtool.local/remote-build/internal/wrapper"
)

// ErrConfirmRequired is returned when a high-risk exec command lacks a valid confirmation token.
var ErrConfirmRequired = errors.New("高危远程执行命令需要二次确认令牌（请先调用 POST /api/builds/{id}/exec/prepare）")

type localConfirmEntry struct {
	jobID     string
	cmdHash   string
	expiresAt time.Time
}

var (
	confirmMu     sync.Mutex
	localConfirms = make(map[string]localConfirmEntry)

	debugMu       sync.Mutex
	debugSessions = make(map[string]*model.DebugSession)
)

func cmdDigest(jobID, command string) string {
	sum := sha256.Sum256([]byte(jobID + "|" + strings.TrimSpace(command)))
	return hex.EncodeToString(sum[:])
}

// PrepareArtifactExec evaluates risk and mints a single-use 60s confirmation token via the LWT host
// HighRiskConfirmService (falling back cleanly to local single-use token if broker is offline).
func (m *Manager) PrepareArtifactExec(ctx context.Context, jobID, command string) (model.ArtifactExecPrepareResponse, error) {
	job, ok := m.store.GetJob(jobID)
	if !ok {
		return model.ArtifactExecPrepareResponse{}, fmt.Errorf("构建任务不存在: %s", jobID)
	}
	if job.State != model.StateSucceeded {
		return model.ArtifactExecPrepareResponse{}, fmt.Errorf("仅允许在已成功 (Succeeded) 的构建任务上执行透传命令")
	}
	cmd := strings.TrimSpace(command)
	if cmd == "" {
		return model.ArtifactExecPrepareResponse{}, fmt.Errorf("command 不能为空")
	}
	isHigh, reason := wrapper.IsHighRiskDeployCommand(cmd)
	preview := fmt.Sprintf("[%s / %s] %s", job.ProjectName, job.ID, m.scrubber.Scrub(cmd))
	argsJSON, _ := json.Marshal(map[string]string{"jobId": jobID, "command": cmd})

	if m.notifier.Configured() {
		body, _ := json.Marshal(map[string]any{
			"action":            "remote-build.exec",
			"target":            jobID,
			"argsCanonicalJson": string(argsJSON),
			"riskLevel":         map[bool]int{true: 2, false: 1}[isHigh],
			"preview":           preview,
		})
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.notifier.HostBaseURL()+"/api/PluginHostBroker/Confirm/prepare", bytes.NewReader(body))
		if err == nil {
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("X-LWT-Internal-Secret", m.notifier.Secret())
			if resp, rerr := (&http.Client{Timeout: 5 * time.Second}).Do(req); rerr == nil {
				defer resp.Body.Close()
				if resp.StatusCode == http.StatusOK {
					var hres struct {
						ConfirmToken string    `json:"confirmToken"`
						ExpiresAt    time.Time `json:"expiresAt"`
						Preview      string    `json:"preview"`
					}
					if json.NewDecoder(resp.Body).Decode(&hres) == nil && hres.ConfirmToken != "" {
						return model.ArtifactExecPrepareResponse{
							IsHighRisk:   isHigh,
							RiskReason:   reason,
							Preview:      hres.Preview,
							ConfirmToken: hres.ConfirmToken,
							ExpiresAt:    hres.ExpiresAt,
							Source:       "host_confirm_service",
						}, nil
					}
				}
			}
		}
	}

	raw := make([]byte, 24)
	_, _ = rand.Read(raw)
	tok := "lwtc_" + hex.EncodeToString(raw)
	exp := time.Now().UTC().Add(60 * time.Second)
	confirmMu.Lock()
	localConfirms[tok] = localConfirmEntry{
		jobID:     jobID,
		cmdHash:   cmdDigest(jobID, cmd),
		expiresAt: exp,
	}
	confirmMu.Unlock()
	return model.ArtifactExecPrepareResponse{
		IsHighRisk:   isHigh,
		RiskReason:   reason,
		Preview:      preview,
		ConfirmToken: tok,
		ExpiresAt:    exp,
		Source:       "local_fallback",
	}, nil
}

func (m *Manager) consumeConfirmToken(ctx context.Context, jobID, command, token string) error {
	tok := strings.TrimSpace(token)
	if tok == "" {
		return ErrConfirmRequired
	}
	if !strings.HasPrefix(tok, "lwtc_") && m.notifier.Configured() {
		argsJSON, _ := json.Marshal(map[string]string{"jobId": jobID, "command": strings.TrimSpace(command)})
		body, _ := json.Marshal(map[string]any{
			"confirmToken":      tok,
			"action":            "remote-build.exec",
			"target":            jobID,
			"argsCanonicalJson": string(argsJSON),
		})
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.notifier.HostBaseURL()+"/api/PluginHostBroker/Confirm/consume", bytes.NewReader(body))
		if err != nil {
			return ErrConfirmRequired
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-LWT-Internal-Secret", m.notifier.Secret())
		resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
		if err != nil {
			return fmt.Errorf("确认令牌校验失败: %w", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			return nil
		}
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("确认令牌无效或已过期: %s", strings.TrimSpace(string(b)))
	}

	confirmMu.Lock()
	defer confirmMu.Unlock()
	ent, ok := localConfirms[tok]
	if !ok {
		return fmt.Errorf("确认令牌无效或已被消费")
	}
	delete(localConfirms, tok)
	if time.Now().UTC().After(ent.expiresAt) {
		return fmt.Errorf("确认令牌已过期（TTL 60s）")
	}
	if ent.jobID != jobID || ent.cmdHash != cmdDigest(jobID, command) {
		return fmt.Errorf("确认令牌与当前任务或命令参数不匹配")
	}
	return nil
}

// StartDebugSession launches a loopback-only (127.0.0.1:<port>) long-lived debugger on the remote host.
func (m *Manager) StartDebugSession(ctx context.Context, jobID string, req model.StartDebugRequest) (model.DebugSession, error) {
	job, ok := m.store.GetJob(jobID)
	if !ok {
		return model.DebugSession{}, fmt.Errorf("构建任务不存在: %s", jobID)
	}
	if job.State != model.StateSucceeded {
		return model.DebugSession{}, fmt.Errorf("仅支持在已成功 (Succeeded) 的构建任务上启动远程调试会话")
	}
	host, ok := m.store.GetHost(job.HostID)
	if !ok {
		return model.DebugSession{}, fmt.Errorf("关联的远端主机不存在")
	}

	preset := strings.ToLower(strings.TrimSpace(req.Preset))
	if preset == "" {
		preset = "dlv"
	}
	port := req.RemotePort
	if port == 0 {
		switch preset {
		case "dlv":
			port = 2345
		case "node":
			port = 9229
		case "python":
			port = 5678
		case "vsdbg":
			port = 4711
		default:
			port = 2345
		}
	}
	if port < 1024 || port > 65535 {
		return model.DebugSession{}, fmt.Errorf("remotePort 必须在 1024~65535 之间（禁止特权端口）")
	}

	cmd := strings.TrimSpace(req.Command)
	if cmd == "" {
		switch preset {
		case "dlv":
			if len(job.Artifacts) > 0 {
				cmd = fmt.Sprintf("dlv exec --headless --listen=127.0.0.1:%d --api-version=2 --accept-multiclient %s", port, wrapper.ShellQuote(job.RemoteJobDir+"/out/"+job.Artifacts[0].Name))
			} else {
				return model.DebugSession{}, fmt.Errorf("dlv 预设需存在至少一个二进制产物或显式传入 command")
			}
		case "node":
			cmd = fmt.Sprintf("node --inspect-brk=127.0.0.1:%d server.js", port)
		case "python":
			cmd = fmt.Sprintf("python3 -m debugpy --listen 127.0.0.1:%d --wait-for-client app.py", port)
		case "vsdbg":
			cmd = fmt.Sprintf("vsdbg --interpreter=vscode --server --port=%d", port)
		default:
			return model.DebugSession{}, fmt.Errorf("custom 预设必须显式提供 command（且须绑定 127.0.0.1:%d）", port)
		}
	}
	// Security guardrail: reject commands that explicitly attempt to expose the debugger on all interfaces.
	if strings.Contains(cmd, "0.0.0.0") || strings.Contains(cmd, "[::]") {
		return model.DebugSession{}, fmt.Errorf("安全拦截：远程调试器严禁绑定 0.0.0.0 或 [::]，必须仅监听 127.0.0.1:%d", port)
	}

	ttl := req.IdleTtlSec
	if ttl <= 0 {
		ttl = 1800
	}
	if ttl > 14400 {
		ttl = 14400
	}

	sid := newJobID()
	sessDir := job.RemoteWorkspaceDir + "/debug/" + sid
	tr, err := transport.Resolve(host, m.store, m.notifier)
	if err != nil {
		return model.DebugSession{}, err
	}
	out, err := tr.Exec(ctx, wrapper.DebugStartScript(sessDir, job.RemoteJobDir+"/out", cmd))
	if err != nil || out.ExitCode != 0 {
		return model.DebugSession{}, fmt.Errorf("启动远程调试会话失败: %v %s", err, strings.TrimSpace(out.Stderr))
	}
	pgid := 0
	for _, l := range strings.Split(out.Stdout, "\n") {
		if strings.HasPrefix(strings.TrimSpace(l), "PGID=") {
			pgid, _ = strconv.Atoi(strings.TrimPrefix(strings.TrimSpace(l), "PGID="))
		}
	}

	now := time.Now().UTC()
	triggeredBy := req.TriggeredBy
	if triggeredBy == "" {
		triggeredBy = "manual"
	}
	sess := &model.DebugSession{
		ID:             sid,
		JobID:          job.ID,
		ProjectID:      job.ProjectID,
		ProjectName:    job.ProjectName,
		HostID:         host.ID,
		HostName:       host.Name,
		Preset:         preset,
		Command:        m.scrubber.Scrub(cmd),
		RemotePort:     port,
		RemotePgid:     pgid,
		RemoteDir:      sessDir,
		State:          "Running",
		IdleTtlSec:     ttl,
		WsPath:         fmt.Sprintf("/api/debug/sessions/%s/ws", sid),
		ForwardHint:    fmt.Sprintf("lwt-rb debug-forward %s --local 127.0.0.1:%d", sid, port),
		TriggeredBy:    triggeredBy,
		CreatedAt:      now,
		LastActivityAt: now,
	}
	debugMu.Lock()
	debugSessions[sid] = sess
	debugMu.Unlock()
	return *sess, nil
}

// ListDebugSessions returns all tracked debug sessions.
func (m *Manager) ListDebugSessions() []model.DebugSession {
	debugMu.Lock()
	defer debugMu.Unlock()
	out := make([]model.DebugSession, 0, len(debugSessions))
	for _, s := range debugSessions {
		out = append(out, *s)
	}
	return out
}

// GetDebugSession fetches a single debug session snapshot.
func (m *Manager) GetDebugSession(sid string) (model.DebugSession, bool) {
	debugMu.Lock()
	defer debugMu.Unlock()
	s, ok := debugSessions[sid]
	if !ok {
		return model.DebugSession{}, false
	}
	return *s, true
}

// TouchDebugSession updates lastActivityAt for idle-TTL accounting.
func (m *Manager) TouchDebugSession(sid string) {
	debugMu.Lock()
	if s, ok := debugSessions[sid]; ok {
		s.LastActivityAt = time.Now().UTC()
	}
	debugMu.Unlock()
}

// StopDebugSession terminates the remote debugger process group and marks session Stopped.
func (m *Manager) StopDebugSession(ctx context.Context, sid string) (model.DebugSession, error) {
	debugMu.Lock()
	s, ok := debugSessions[sid]
	if !ok {
		debugMu.Unlock()
		return model.DebugSession{}, fmt.Errorf("调试会话不存在: %s", sid)
	}
	sessCopy := *s
	debugMu.Unlock()

	if sessCopy.State == "Running" {
		if host, hok := m.store.GetHost(sessCopy.HostID); hok {
			if tr, err := transport.Resolve(host, m.store, m.notifier); err == nil {
				cCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
				_, _ = tr.Exec(cCtx, wrapper.DebugStopScript(sessCopy.RemoteDir))
				cancel()
			}
		}
	}

	now := time.Now().UTC()
	debugMu.Lock()
	if live, exists := debugSessions[sid]; exists {
		live.State = "Stopped"
		live.StoppedAt = &now
		sessCopy = *live
	}
	debugMu.Unlock()
	return sessCopy, nil
}

// DialDebugSession opens a loopback TCP connection to the remote debugger via ssh_native Dialer.
func (m *Manager) DialDebugSession(ctx context.Context, sid string) (net.Conn, model.DebugSession, error) {
	sess, ok := m.GetDebugSession(sid)
	if !ok {
		return nil, model.DebugSession{}, fmt.Errorf("调试会话不存在: %s", sid)
	}
	if sess.State != "Running" {
		return nil, sess, fmt.Errorf("调试会话未处于运行状态: %s", sess.State)
	}
	host, ok := m.store.GetHost(sess.HostID)
	if !ok {
		return nil, sess, fmt.Errorf("远端主机不存在")
	}
	tr, err := transport.Resolve(host, m.store, m.notifier)
	if err != nil {
		return nil, sess, err
	}
	dialer, ok := tr.(transport.Dialer)
	if !ok {
		return nil, sess, fmt.Errorf("当前主机后端 '%s' 不支持直通调试隧道（请使用 ssh_native 后端）", host.Backend)
	}
	conn, err := dialer.DialTCP(ctx, fmt.Sprintf("127.0.0.1:%d", sess.RemotePort))
	if err != nil {
		return nil, sess, err
	}
	m.TouchDebugSession(sid)
	return conn, sess, nil
}

func (m *Manager) debugReaperLoop() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-m.bgCtx.Done():
			return
		case <-ticker.C:
		}
		var expired []string
		now := time.Now().UTC()
		debugMu.Lock()
		for id, s := range debugSessions {
			if s.State == "Running" && now.Sub(s.LastActivityAt) > time.Duration(s.IdleTtlSec)*time.Second {
				expired = append(expired, id)
			}
		}
		debugMu.Unlock()
		for _, id := range expired {
			_, _ = m.StopDebugSession(context.Background(), id)
		}
	}
}
