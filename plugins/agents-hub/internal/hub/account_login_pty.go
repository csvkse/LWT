package hub

import (
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"linuxwebtool.local/agents-hub/internal/provider"
)

const (
	loginPTYMaxSessions = 2
	loginPTYMaxTTL      = 10 * time.Minute
	loginPTYMaxBuffer   = 256 * 1024
	loginPTYMaxWait     = 8 * time.Second
	loginPTYMaxInput    = 8 * 1024
)

var (
	ansiEscapePattern = regexp.MustCompile(`\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])`)
	oauthURLPattern   = regexp.MustCompile(`https://[^\s"'<>\]\)]+`)
	deviceCodePattern = regexp.MustCompile(`\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b`)
)

func isTrustedOAuthHost(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	allowedHosts := []string{
		"accounts.google.com",
		"oauth2.googleapis.com",
		"antigravity.google",
		"claude.ai",
		"console.anthropic.com",
		"anthropic.com",
		"auth.openai.com",
		"auth0.openai.com",
		"chatgpt.com",
		"platform.openai.com",
		"commandcode.ai",
	}
	for _, ah := range allowedHosts {
		if host == ah || strings.HasSuffix(host, "."+ah) {
			return true
		}
	}
	lowerPath := strings.ToLower(u.Path)
	return strings.Contains(lowerPath, "/oauth") || strings.Contains(lowerPath, "/authorize") || strings.Contains(lowerPath, "/device")
}

func extractOAuthArtifacts(cleanText string, existingURLs []string) (urls []string, deviceCode string) {
	seen := make(map[string]bool, len(existingURLs))
	urls = append([]string(nil), existingURLs...)
	for _, u := range existingURLs {
		seen[u] = true
	}
	for _, raw := range oauthURLPattern.FindAllString(cleanText, 16) {
		candidate := strings.TrimRight(raw, ".,;:!?")
		if len(candidate) > 1024 || !isTrustedOAuthHost(candidate) {
			continue
		}
		if !seen[candidate] && len(urls) < 8 {
			seen[candidate] = true
			urls = append(urls, candidate)
		}
	}
	for _, code := range deviceCodePattern.FindAllString(cleanText, 8) {
		// Avoid matching common YYYY-XXXX ids; require at least one letter.
		hasLetter := false
		for i := 0; i < len(code); i++ {
			if code[i] >= 'A' && code[i] <= 'Z' {
				hasLetter = true
				break
			}
		}
		if hasLetter {
			deviceCode = code
			break
		}
	}
	return urls, deviceCode
}

type loginPTYSession struct {
	id          string
	accountID   string
	agent       string
	stagingDir  string
	command     string
	autoCapture bool

	mu           sync.Mutex
	state        string // "running" | "exited" | "closed" | "timeout" | "error"
	exitCode     int
	errMsg       string
	seq          int64
	baseSeq      int64
	buf          []byte
	scanTail     string
	detectedURLs []string
	deviceCode   string
	stagingReady bool
	captured     bool
	autoCaptured bool
	emailMasked  string
	createdAt    time.Time
	expiresAt    time.Time
	notifyCh     chan struct{}

	ptmx *os.File
	cmd  *exec.Cmd
	done chan struct{}
}

type loginPTYManager struct {
	mu       sync.Mutex
	sessions map[string]*loginPTYSession
}

func newLoginPTYManager() *loginPTYManager {
	return &loginPTYManager{sessions: map[string]*loginPTYSession{}}
}

func (s *Server) ptyManager() *loginPTYManager {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.loginPTYs == nil {
		s.loginPTYs = newLoginPTYManager()
	}
	return s.loginPTYs
}

func (s *Server) closeAllLoginPTYs() {
	s.mu.Lock()
	mgr := s.loginPTYs
	s.mu.Unlock()
	if mgr == nil {
		return
	}
	mgr.mu.Lock()
	list := make([]*loginPTYSession, 0, len(mgr.sessions))
	for _, sess := range mgr.sessions {
		list = append(list, sess)
	}
	mgr.mu.Unlock()
	for _, sess := range list {
		sess.close("closed")
	}
}

func (sess *loginPTYSession) appendOutput(chunk []byte) {
	if len(chunk) == 0 {
		return
	}
	sess.mu.Lock()
	sess.buf = append(sess.buf, chunk...)
	sess.seq += int64(len(chunk))
	if len(sess.buf) > loginPTYMaxBuffer {
		drop := len(sess.buf) - loginPTYMaxBuffer
		sess.buf = append([]byte(nil), sess.buf[drop:]...)
		sess.baseSeq += int64(drop)
	}
	// Strip ANSI escapes on a sliding tail window to catch URLs split across reads.
	stripped := ansiEscapePattern.ReplaceAllString(string(chunk), "")
	combined := sess.scanTail + stripped
	if len(combined) > 8192 {
		combined = combined[len(combined)-8192:]
	}
	sess.scanTail = combined
	urls, code := extractOAuthArtifacts(combined, sess.detectedURLs)
	sess.detectedURLs = urls
	if code != "" {
		sess.deviceCode = code
	}
	sess.broadcastLocked()
	sess.mu.Unlock()
}

func (sess *loginPTYSession) broadcastLocked() {
	if sess.notifyCh != nil {
		close(sess.notifyCh)
		sess.notifyCh = make(chan struct{})
	}
}

func (sess *loginPTYSession) waitCh() <-chan struct{} {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.notifyCh == nil {
		sess.notifyCh = make(chan struct{})
	}
	return sess.notifyCh
}

func (sess *loginPTYSession) close(reason string) {
	sess.mu.Lock()
	if sess.state == "running" {
		sess.state = reason
	}
	ptmx := sess.ptmx
	cmd := sess.cmd
	sess.broadcastLocked()
	sess.mu.Unlock()

	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Signal(syscall.SIGTERM)
		go func(p *os.Process) {
			time.Sleep(1500 * time.Millisecond)
			_ = p.Kill()
		}(cmd.Process)
	}
	if ptmx != nil {
		_ = ptmx.Close()
	}
}

func accountLoginBinaryAndArgs(agent string) (exe string, args []string, ok bool) {
	switch agent {
	case provider.AgentClaude:
		return resolveAgentExecutable("claude"), []string{"auth", "login", "--claudeai"}, true
	case provider.AgentCodex:
		return resolveAgentExecutable("codex"), []string{"login", "--device-auth"}, true
	case provider.AgentCmdc:
		return resolveAgentExecutable("cmdc"), []string{"login"}, true
	case provider.AgentAgy:
		return resolveAgentExecutable("agy"), []string{"login", "--no-browser"}, true
	default:
		return "", nil, false
	}
}

func (s *Server) pruneExpiredPTYLocked(mgr *loginPTYManager) {
	now := time.Now()
	for id, sess := range mgr.sessions {
		sess.mu.Lock()
		expired := sess.state != "running" && now.Sub(sess.createdAt) > 15*time.Minute
		overTTL := sess.state == "running" && now.After(sess.expiresAt)
		sess.mu.Unlock()
		if overTTL {
			go sess.close("timeout")
		}
		if expired {
			delete(mgr.sessions, id)
		}
	}
}

func (s *Server) captureStagingInternal(accountID, agent string) (emailMasked string, ok bool, err error) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()

	state, loadErr := s.store.LoadAccounts()
	if loadErr != nil {
		return "", false, loadErr
	}
	account, idx, found := findAccount(state, accountID)
	if !found || account.Agent != agent {
		return "", false, errors.New("account not found")
	}
	captured, capErr := s.captureCredentialsFromStaging(agent, accountID)
	if capErr != nil {
		return "", false, capErr
	}
	names := make([]string, 0, len(captured))
	for name := range captured {
		names = append(names, name)
	}
	sort.Strings(names)
	// Require structured OAuth shape before auto-capturing so a half-written stub
	// never triggers premature completion.
	shape, _, _, masked := extractCredentialMeta(agent, names[0], captured[names[0]])
	if shape != "oauth" {
		return "", false, nil
	}
	if writeErr := s.writeAccountSnapshot(agent, accountID, "staging", captured); writeErr != nil {
		return "", false, writeErr
	}
	updated := account
	updated.HasSnapshot = true
	if updated.SnapshotVersion <= 0 {
		updated.SnapshotVersion = 1
	} else {
		updated.SnapshotVersion++
	}
	updated.CapturedFrom = "staging"
	updated.UpdatedAt = nowRFC3339()
	if h := credentialEmailHash(agent, names[0], captured[names[0]]); h != "" {
		updated.EmailHash = h
	}
	state.Accounts[idx] = updated
	if saveErr := s.store.SaveAccounts(state); saveErr != nil {
		return "", false, saveErr
	}
	s.invalidateProbeCache(agent)
	s.audit("account-capture", accountID, "agent="+agent+" source=staging auto=true", true)
	return masked, true, nil
}

func (s *Server) checkStagingOAuthReady(agent, stagingDir string) (ready bool, emailMasked string) {
	allowed := accountAllowedNames(agent)
	for _, file := range accountWhitelist(agent) {
		path := filepath.Join(append([]string{stagingDir}, file.StagingParts...)...)
		data, exists, err := readSourceCredential(path, allowed)
		if err != nil || !exists {
			continue
		}
		shape, _, _, masked := extractCredentialMeta(agent, file.Name, data)
		if shape == "oauth" {
			return true, masked
		}
	}
	return false, ""
}

// ---------- HTTP handlers ----------

func (s *Server) handleAccountLoginPTYStart(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	id := r.PathValue("id")
	var req struct {
		Confirm     bool  `json:"confirm"`
		Cols        int   `json:"cols"`
		Rows        int   `json:"rows"`
		AutoCapture *bool `json:"autoCapture"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to launch login terminal")
		return
	}

	s.providerMu.Lock()
	state, err := s.store.LoadAccounts()
	if err != nil {
		s.providerMu.Unlock()
		writeErr(w, http.StatusInternalServerError, "ACCOUNTS_READ_FAILED", err.Error())
		return
	}
	account, _, found := findAccount(state, id)
	if !found {
		s.providerMu.Unlock()
		writeErr(w, http.StatusNotFound, "ACCOUNT_NOT_FOUND", "no account named "+id)
		return
	}
	if err := s.accountGuardsWithoutProviderActive(account.Agent); err != nil {
		s.providerMu.Unlock()
		writeAccountError(w, err)
		return
	}
	stagingDir, err := s.prepareIsolatedStagingDir(account.Agent, id)
	s.providerMu.Unlock()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "STAGING_FAILED", err.Error())
		return
	}

	exe, args, ok := accountLoginBinaryAndArgs(account.Agent)
	if !ok {
		writeErr(w, http.StatusBadRequest, "INVALID_AGENT", "unsupported agent")
		return
	}

	mgr := s.ptyManager()
	mgr.mu.Lock()
	s.pruneExpiredPTYLocked(mgr)
	running := 0
	for _, existing := range mgr.sessions {
		existing.mu.Lock()
		isRunning := existing.state == "running"
		existing.mu.Unlock()
		if isRunning {
			running++
		}
	}
	if running >= loginPTYMaxSessions {
		mgr.mu.Unlock()
		writeErr(w, http.StatusConflict, "PTY_LIMIT_REACHED", "too many concurrent login terminals; close an existing login session first")
		return
	}

	autoCapture := true
	if req.AutoCapture != nil {
		autoCapture = *req.AutoCapture
	}
	cmd := exec.Command(exe, args...)
	cmd.Dir = stagingDir
	cmd.Env = buildIsolatedCLIEnv(account.Agent, stagingDir)
	ptmx, err := startCommandInPTY(cmd, req.Cols, req.Rows)
	if err != nil {
		mgr.mu.Unlock()
		s.audit("account-login-pty", id, "agent="+account.Agent+" start failed", false)
		writeErr(w, http.StatusInternalServerError, "PTY_START_FAILED", err.Error())
		return
	}

	now := time.Now()
	sessID := "pty-" + randomID("l")
	sess := &loginPTYSession{
		id:          sessID,
		accountID:   id,
		agent:       account.Agent,
		stagingDir:  stagingDir,
		command:     accountLoginCommand(account.Agent),
		autoCapture: autoCapture,
		state:       "running",
		createdAt:   now,
		expiresAt:   now.Add(loginPTYMaxTTL),
		notifyCh:    make(chan struct{}),
		ptmx:        ptmx,
		cmd:         cmd,
		done:        make(chan struct{}),
	}
	mgr.sessions[sessID] = sess
	mgr.mu.Unlock()

	s.audit("account-login-pty", id, "agent="+account.Agent+" started", true)

	// Reader goroutine: streams PTY output into the bounded ring buffer.
	go func() {
		buf := make([]byte, 4096)
		for {
			n, readErr := ptmx.Read(buf)
			if n > 0 {
				sess.appendOutput(buf[:n])
			}
			if readErr != nil {
				if readErr != io.EOF {
					// EIO is normal on Linux when the slave PTY closes.
					var pathErr *os.PathError
					if !errors.As(readErr, &pathErr) || !errors.Is(pathErr.Err, syscall.EIO) {
						sess.mu.Lock()
						if sess.state == "running" {
							sess.errMsg = readErr.Error()
						}
						sess.mu.Unlock()
					}
				}
				break
			}
		}
	}()

	// Waiter + TTL + staging auto-capture goroutine.
	go func() {
		defer close(sess.done)
		waitDone := make(chan error, 1)
		go func() { waitDone <- cmd.Wait() }()

		ticker := time.NewTicker(1 * time.Second)
		defer ticker.Stop()
		ttlTimer := time.NewTimer(loginPTYMaxTTL)
		defer ttlTimer.Stop()

		tryAutoCapture := func() {
			sess.mu.Lock()
			already := sess.captured || !sess.autoCapture
			sess.mu.Unlock()
			if already {
				return
			}
			ready, masked := s.checkStagingOAuthReady(sess.agent, sess.stagingDir)
			if !ready {
				return
			}
			// Short settle pause so the CLI finishes writing/closing the token.
			time.Sleep(300 * time.Millisecond)
			capMasked, ok, capErr := s.captureStagingInternal(sess.accountID, sess.agent)
			sess.mu.Lock()
			sess.stagingReady = true
			if masked != "" && sess.emailMasked == "" {
				sess.emailMasked = masked
			}
			if capErr == nil && ok {
				sess.captured = true
				sess.autoCaptured = true
				if capMasked != "" {
					sess.emailMasked = capMasked
				}
				_ = os.RemoveAll(sess.stagingDir)
			}
			sess.broadcastLocked()
			sess.mu.Unlock()
		}

		for {
			select {
			case waitErr := <-waitDone:
				exitCode := 0
				if waitErr != nil {
					if ee, ok := waitErr.(*exec.ExitError); ok {
						exitCode = ee.ExitCode()
					} else {
						exitCode = -1
					}
				}
				// Final staging check before marking exited.
				if ready, masked := s.checkStagingOAuthReady(sess.agent, sess.stagingDir); ready {
					sess.mu.Lock()
					sess.stagingReady = true
					if masked != "" && sess.emailMasked == "" {
						sess.emailMasked = masked
					}
					sess.mu.Unlock()
					tryAutoCapture()
				}
				sess.mu.Lock()
				sess.exitCode = exitCode
				if sess.state == "running" {
					sess.state = "exited"
				}
				sess.broadcastLocked()
				sess.mu.Unlock()
				_ = ptmx.Close()
				return
			case <-ttlTimer.C:
				sess.close("timeout")
			case <-ticker.C:
				ready, masked := s.checkStagingOAuthReady(sess.agent, sess.stagingDir)
				if ready {
					sess.mu.Lock()
					sess.stagingReady = true
					if masked != "" && sess.emailMasked == "" {
						sess.emailMasked = masked
					}
					sess.broadcastLocked()
					sess.mu.Unlock()
					tryAutoCapture()
				}
			}
		}
	}()

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"sessionId":   sessID,
		"state":       "running",
		"agent":       account.Agent,
		"accountId":   id,
		"stagingDir":  stagingDir,
		"env":         accountLoginEnv(account.Agent, stagingDir),
		"command":     sess.command,
		"autoCapture": autoCapture,
		"expiresAt":   sess.expiresAt.UTC().Format(time.RFC3339),
	})
}

func (s *Server) lookupLoginPTY(accountID, sessionID string) (*loginPTYSession, bool) {
	mgr := s.ptyManager()
	mgr.mu.Lock()
	defer mgr.mu.Unlock()
	sess, ok := mgr.sessions[sessionID]
	if !ok || sess.accountID != accountID {
		return nil, false
	}
	return sess, true
}

func (s *Server) handleAccountLoginPTYPoll(w http.ResponseWriter, r *http.Request) {
	accountID := r.PathValue("id")
	sessionID := r.PathValue("sessionId")
	sess, ok := s.lookupLoginPTY(accountID, sessionID)
	if !ok {
		writeErr(w, http.StatusNotFound, "PTY_SESSION_NOT_FOUND", "login terminal session not found")
		return
	}
	after, _ := strconv.ParseInt(r.URL.Query().Get("after"), 10, 64)
	waitMs, _ := strconv.Atoi(r.URL.Query().Get("waitMs"))
	if waitMs < 0 {
		waitMs = 0
	}
	maxWait := time.Duration(waitMs) * time.Millisecond
	if maxWait > loginPTYMaxWait {
		maxWait = loginPTYMaxWait
	}

	buildResp := func() (map[string]any, bool) {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		truncated := false
		start := after - sess.baseSeq
		if start < 0 {
			start = 0
			truncated = after > 0
		}
		if start > int64(len(sess.buf)) {
			start = int64(len(sess.buf))
		}
		chunk := string(sess.buf[start:])
		hasUpdate := chunk != "" || sess.state != "running" || sess.captured || sess.stagingReady
		urls := append([]string(nil), sess.detectedURLs...)
		return map[string]any{
			"ok":           true,
			"sessionId":    sess.id,
			"state":        sess.state,
			"seq":          sess.seq,
			"data":         chunk,
			"truncated":    truncated,
			"exitCode":     sess.exitCode,
			"detectedUrls": urls,
			"deviceCode":   sess.deviceCode,
			"stagingReady": sess.stagingReady,
			"captured":     sess.captured,
			"autoCaptured": sess.autoCaptured,
			"emailMasked":  sess.emailMasked,
			"error":        sess.errMsg,
		}, hasUpdate
	}

	if resp, ready := buildResp(); ready || maxWait == 0 {
		writeJSON(w, http.StatusOK, resp)
		return
	}
	ch := sess.waitCh()
	timer := time.NewTimer(maxWait)
	defer timer.Stop()
	select {
	case <-ch:
	case <-timer.C:
	case <-r.Context().Done():
		return
	}
	resp, _ := buildResp()
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleAccountLoginPTYInput(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	sess, ok := s.lookupLoginPTY(r.PathValue("id"), r.PathValue("sessionId"))
	if !ok {
		writeErr(w, http.StatusNotFound, "PTY_SESSION_NOT_FOUND", "login terminal session not found")
		return
	}
	var req struct {
		Data string `json:"data"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if len(req.Data) > loginPTYMaxInput {
		writeErr(w, http.StatusBadRequest, "INPUT_TOO_LARGE", "input exceeds 8 KiB limit")
		return
	}
	sess.mu.Lock()
	running := sess.state == "running"
	ptmx := sess.ptmx
	sess.mu.Unlock()
	if !running || ptmx == nil {
		writeErr(w, http.StatusConflict, "PTY_NOT_RUNNING", "login terminal session is no longer running")
		return
	}
	if _, err := ptmx.Write([]byte(req.Data)); err != nil {
		writeErr(w, http.StatusInternalServerError, "PTY_WRITE_FAILED", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAccountLoginPTYResize(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	sess, ok := s.lookupLoginPTY(r.PathValue("id"), r.PathValue("sessionId"))
	if !ok {
		writeErr(w, http.StatusNotFound, "PTY_SESSION_NOT_FOUND", "login terminal session not found")
		return
	}
	var req struct {
		Cols int `json:"cols"`
		Rows int `json:"rows"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	sess.mu.Lock()
	ptmx := sess.ptmx
	sess.mu.Unlock()
	if ptmx != nil {
		_ = setPTYSize(ptmx, req.Cols, req.Rows)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAccountLoginPTYClose(w http.ResponseWriter, r *http.Request) {
	sess, ok := s.lookupLoginPTY(r.PathValue("id"), r.PathValue("sessionId"))
	if !ok {
		writeErr(w, http.StatusNotFound, "PTY_SESSION_NOT_FOUND", "login terminal session not found")
		return
	}
	sess.close("closed")
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
