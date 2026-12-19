package history

import (
	"bufio"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/ui-assistant/internal/policy"
	"linuxwebtool.local/ui-assistant/internal/provider"
)

const (
	// MaxTranscriptMessages bounds messages kept per session transcript.
	MaxTranscriptMessages = 200
	// MaxTranscriptSessions bounds sessions kept in transcript.jsonl.
	MaxTranscriptSessions = 20
	maxTranscriptMsgBytes = 16 * 1024
)

// TranscriptUsage stores cumulative token usage alongside the latest request's
// prompt/completion counts for accurate context window estimation on resume.
type TranscriptUsage struct {
	PromptTokens         int `json:"promptTokens"`
	CompletionTokens     int `json:"completionTokens"`
	TotalTokens          int `json:"totalTokens"`
	LastPromptTokens     int `json:"lastPromptTokens,omitempty"`
	LastCompletionTokens int `json:"lastCompletionTokens,omitempty"`
}

// TranscriptMessage is a provider-agnostic chat message persisted in transcript.jsonl.
type TranscriptMessage = provider.Message

// TranscriptMeta carries session metadata written alongside messages.
type TranscriptMeta struct {
	Title     string
	Actor     string
	Mode      string
	CreatedAt string
}

// TranscriptSession is the reconstructed persisted conversation for one session.
type TranscriptSession struct {
	SessionID   string              `json:"sessionId"`
	Title       string              `json:"title,omitempty"`
	Actor       string              `json:"actor,omitempty"`
	Mode        string              `json:"mode,omitempty"`
	CreatedAt   string              `json:"createdAt,omitempty"`
	UpdatedAt   string              `json:"updatedAt,omitempty"`
	Messages    []TranscriptMessage `json:"messages,omitempty"`
	Summary     string              `json:"summary,omitempty"`
	SummaryID   string              `json:"summaryId,omitempty"`
	CompactedAt string              `json:"compactedAt,omitempty"`
	Usage       *TranscriptUsage    `json:"usage,omitempty"`
}

type transcriptLine struct {
	Type        string              `json:"type"`
	SessionID   string              `json:"sessionId"`
	Ts          string              `json:"ts"`
	Title       string              `json:"title,omitempty"`
	Actor       string              `json:"actor,omitempty"`
	Mode        string              `json:"mode,omitempty"`
	CreatedAt   string              `json:"createdAt,omitempty"`
	UpdatedAt   string              `json:"updatedAt,omitempty"`
	Message     *TranscriptMessage  `json:"message,omitempty"`
	Messages    []TranscriptMessage `json:"messages,omitempty"`
	Summary     string              `json:"summary,omitempty"`
	SummaryID   string              `json:"summaryId,omitempty"`
	CompactedAt string              `json:"compactedAt,omitempty"`
	Usage       *TranscriptUsage    `json:"usage,omitempty"`
}

// TranscriptStore persists a redacted per-session transcript as JSONL.
type TranscriptStore struct {
	mu       sync.Mutex
	path     string
	sessions map[string]*TranscriptSession
}

// OpenTranscript loads or initializes transcript.jsonl.
func OpenTranscript(path string) (*TranscriptStore, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	t := &TranscriptStore{path: path, sessions: make(map[string]*TranscriptSession)}
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return t, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 8*1024*1024)
	for sc.Scan() {
		raw := strings.TrimSpace(sc.Text())
		if raw == "" {
			continue
		}
		var line transcriptLine
		if err := json.Unmarshal([]byte(raw), &line); err != nil {
			continue // corrupt line must never block startup
		}
		if line.SessionID == "" || line.Type == "" {
			continue
		}
		sess := t.ensureLocked(line.SessionID)
		if line.Ts != "" {
			sess.UpdatedAt = line.Ts
		}
		switch line.Type {
		case "meta":
			if line.Title != "" {
				sess.Title = redact(line.Title)
			}
			if line.Actor != "" {
				sess.Actor = redact(line.Actor)
			}
			if line.Mode != "" {
				sess.Mode = line.Mode
			}
			if line.CreatedAt != "" {
				sess.CreatedAt = line.CreatedAt
			}
		case "message":
			if line.Message != nil {
				sess.Messages = append(sess.Messages, sanitizeTranscriptMessage(*line.Message))
			}
		case "snapshot":
			if line.Title != "" {
				sess.Title = redact(line.Title)
			}
			if line.Actor != "" {
				sess.Actor = redact(line.Actor)
			}
			if line.Mode != "" {
				sess.Mode = line.Mode
			}
			if line.CreatedAt != "" {
				sess.CreatedAt = line.CreatedAt
			}
			sess.Messages = sanitizeTranscriptMessages(line.Messages)
			sess.Summary = redact(line.Summary)
			sess.SummaryID = line.SummaryID
			sess.CompactedAt = line.CompactedAt
			if line.Usage != nil {
				u := *line.Usage
				sess.Usage = &u
			}
		case "usage":
			if line.Usage != nil {
				u := *line.Usage
				sess.Usage = &u
			}
		}
	}
	if err := sc.Err(); err != nil && !errors.Is(err, os.ErrClosed) {
		return nil, err
	}
	for id, sess := range t.sessions {
		if len(sess.Messages) == 0 && sess.Title == "" && sess.Summary == "" {
			delete(t.sessions, id)
			continue
		}
		sess.Messages = trimTranscriptMessages(sess.Messages)
	}
	t.evictLocked()
	return t, nil
}

func (t *TranscriptStore) ensureLocked(sessionID string) *TranscriptSession {
	sess, ok := t.sessions[sessionID]
	if !ok {
		now := time.Now().UTC().Format(time.RFC3339Nano)
		sess = &TranscriptSession{SessionID: sessionID, CreatedAt: now, UpdatedAt: now}
		t.sessions[sessionID] = sess
	}
	return sess
}

func (t *TranscriptStore) evictLocked() {
	if len(t.sessions) <= MaxTranscriptSessions {
		return
	}
	type pair struct {
		id string
		at string
	}
	list := make([]pair, 0, len(t.sessions))
	for id, sess := range t.sessions {
		at := sess.UpdatedAt
		if at == "" {
			at = sess.CreatedAt
		}
		list = append(list, pair{id: id, at: at})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].at < list[j].at })
	for len(list) > MaxTranscriptSessions {
		delete(t.sessions, list[0].id)
		list = list[1:]
	}
}

func redactTruncate(s string, maxBytes int) string {
	s = policy.RedactString(s)
	s, _ = policy.TruncateString(s, maxBytes)
	return s
}

func sanitizeTranscriptMessage(m provider.Message) provider.Message {
	cp := provider.Message{
		Role:       m.Role,
		Content:    redactTruncate(m.Content, maxTranscriptMsgBytes),
		ToolCallID: m.ToolCallID,
		Name:       policy.RedactString(m.Name),
	}
	// Parts (which may hold base64 image payloads) are never persisted; only
	// metadata-only attachment projections survive in the transcript.
	for _, a := range m.Attachments {
		cp.Attachments = append(cp.Attachments, provider.AttachmentMeta{
			ID: a.ID, Name: policy.RedactString(a.Name), Kind: a.Kind, Mime: a.Mime,
			Size: a.Size, Width: a.Width, Height: a.Height, PreviewURL: a.PreviewURL, Truncated: a.Truncated,
		})
	}
	for _, tc := range m.ToolCalls {
		cp.ToolCalls = append(cp.ToolCalls, provider.ToolCall{
			ID:   tc.ID,
			Type: tc.Type,
			Function: provider.FunctionCall{
				Name:      policy.RedactString(tc.Function.Name),
				Arguments: redactTruncate(tc.Function.Arguments, maxTranscriptMsgBytes),
			},
		})
	}
	return cp
}

func sanitizeTranscriptMessages(msgs []provider.Message) []provider.Message {
	out := make([]provider.Message, 0, len(msgs))
	for _, m := range msgs {
		out = append(out, sanitizeTranscriptMessage(m))
	}
	return out
}

func trimTranscriptMessages(msgs []provider.Message) []provider.Message {
	if len(msgs) <= MaxTranscriptMessages {
		return msgs
	}
	var head []provider.Message
	rest := msgs
	if len(msgs) > 0 && msgs[0].Role == "system" {
		head = append(head, msgs[0])
		rest = msgs[1:]
	}
	room := MaxTranscriptMessages - len(head)
	if room < 1 {
		room = 1
	}
	if len(rest) > room {
		rest = rest[len(rest)-room:]
	}
	out := make([]provider.Message, 0, len(head)+len(rest))
	out = append(out, head...)
	out = append(out, rest...)
	return out
}

func (t *TranscriptStore) appendLineLocked(line transcriptLine) error {
	line.Ts = time.Now().UTC().Format(time.RFC3339Nano)
	data, err := json.Marshal(line)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	f, err := os.OpenFile(t.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	_ = os.Chmod(t.path, 0o600)
	return nil
}

// AppendMessage redacts and appends one message to the session transcript.
func (t *TranscriptStore) AppendMessage(sessionID string, msg provider.Message, meta TranscriptMeta) error {
	if t == nil || sessionID == "" {
		return nil
	}
	safe := sanitizeTranscriptMessage(msg)
	t.mu.Lock()
	defer t.mu.Unlock()
	sess := t.ensureLocked(sessionID)
	if meta.Title != "" {
		sess.Title = redact(meta.Title)
	}
	if meta.Actor != "" {
		sess.Actor = redact(meta.Actor)
	}
	if meta.Mode != "" {
		sess.Mode = meta.Mode
	}
	if meta.CreatedAt != "" && sess.CreatedAt == "" {
		sess.CreatedAt = meta.CreatedAt
	}
	sess.Messages = trimTranscriptMessages(append(sess.Messages, safe))
	sess.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	t.evictLocked()
	return t.appendLineLocked(transcriptLine{
		Type: "message", SessionID: sessionID, Message: &safe,
		Title: sess.Title, Actor: sess.Actor, Mode: sess.Mode, CreatedAt: sess.CreatedAt,
	})
}

// Snapshot replaces the persisted messages for a session (compaction/rewind/fork).
func (t *TranscriptStore) Snapshot(sessionID string, messages []provider.Message, summary, summaryID, compactedAt string) error {
	if t == nil || sessionID == "" {
		return nil
	}
	safe := sanitizeTranscriptMessages(messages)
	safe = trimTranscriptMessages(safe)
	t.mu.Lock()
	defer t.mu.Unlock()
	sess := t.ensureLocked(sessionID)
	sess.Messages = safe
	sess.Summary = redact(summary)
	sess.SummaryID = summaryID
	if compactedAt != "" {
		sess.CompactedAt = compactedAt
	} else if summaryID != "" || summary != "" {
		sess.CompactedAt = time.Now().UTC().Format(time.RFC3339)
	} else {
		sess.CompactedAt = ""
	}
	sess.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return t.appendLineLocked(transcriptLine{
		Type: "snapshot", SessionID: sessionID, Messages: safe,
		Title: sess.Title, Actor: sess.Actor, Mode: sess.Mode, CreatedAt: sess.CreatedAt,
		Summary: sess.Summary, SummaryID: sess.SummaryID, CompactedAt: sess.CompactedAt, Usage: sess.Usage,
	})
}

// SetTitle updates the persisted transcript title.
func (t *TranscriptStore) SetTitle(sessionID, title string) error {
	if t == nil || sessionID == "" {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	sess := t.ensureLocked(sessionID)
	sess.Title = redact(strings.TrimSpace(title))
	sess.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return t.appendLineLocked(transcriptLine{
		Type: "meta", SessionID: sessionID, Title: sess.Title, Actor: sess.Actor, Mode: sess.Mode, CreatedAt: sess.CreatedAt,
	})
}

// RecordUsage persists the latest aggregate usage for a session.
func (t *TranscriptStore) RecordUsage(sessionID string, u TranscriptUsage) error {
	if t == nil || sessionID == "" {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	sess := t.ensureLocked(sessionID)
	cp := u
	sess.Usage = &cp
	sess.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return t.appendLineLocked(transcriptLine{Type: "usage", SessionID: sessionID, Usage: &cp})
}

// SetMeta records session metadata (title/actor/mode) without adding messages.
func (t *TranscriptStore) SetMeta(sessionID string, meta TranscriptMeta) error {
	if t == nil || sessionID == "" {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	sess := t.ensureLocked(sessionID)
	if meta.Title != "" {
		sess.Title = redact(meta.Title)
	}
	if meta.Actor != "" {
		sess.Actor = redact(meta.Actor)
	}
	if meta.Mode != "" {
		sess.Mode = meta.Mode
	}
	if meta.CreatedAt != "" && sess.CreatedAt == "" {
		sess.CreatedAt = meta.CreatedAt
	}
	sess.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return t.appendLineLocked(transcriptLine{
		Type: "meta", SessionID: sessionID, Title: sess.Title, Actor: sess.Actor, Mode: sess.Mode, CreatedAt: sess.CreatedAt,
	})
}

// Get returns a copy of the persisted transcript session.
func (t *TranscriptStore) Get(sessionID string) (TranscriptSession, bool) {
	if t == nil || sessionID == "" {
		return TranscriptSession{}, false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	sess, ok := t.sessions[sessionID]
	if !ok {
		return TranscriptSession{}, false
	}
	cp := *sess
	cp.Messages = sanitizeTranscriptMessages(sess.Messages)
	if sess.Usage != nil {
		u := *sess.Usage
		cp.Usage = &u
	}
	return cp, true
}

// Delete removes a session transcript and rewrites the file atomically.
func (t *TranscriptStore) Delete(sessionID string) error {
	if t == nil || sessionID == "" {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, ok := t.sessions[sessionID]; !ok {
		return nil
	}
	delete(t.sessions, sessionID)
	return t.persistAllLocked()
}

func (t *TranscriptStore) persistAllLocked() error {
	var sb strings.Builder
	for _, sess := range t.sessions {
		line := transcriptLine{
			Type: "snapshot", SessionID: sess.SessionID, Messages: sess.Messages,
			Title: sess.Title, Actor: sess.Actor, Mode: sess.Mode, CreatedAt: sess.CreatedAt, UpdatedAt: sess.UpdatedAt,
			Summary: sess.Summary, SummaryID: sess.SummaryID, CompactedAt: sess.CompactedAt, Usage: sess.Usage,
		}
		data, err := json.Marshal(line)
		if err != nil {
			return err
		}
		sb.Write(data)
		sb.WriteByte('\n')
	}
	tmp, err := os.CreateTemp(filepath.Dir(t.path), ".transcript-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.WriteString(sb.String()); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, t.path); err != nil {
		return err
	}
	_ = os.Chmod(t.path, 0o600)
	return nil
}
