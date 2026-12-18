// Package history persists a redacted ring buffer of recent assistant sessions.
package history

import (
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
	// MaxSessions is the number of recent sessions kept in the ring.
	MaxSessions = 20
	// MaxRecordsPerSession bounds stored records per session.
	MaxRecordsPerSession = 200
	maxPreviewBytes      = 2048
)

// UsageRecord is the redacted per-message token accounting persisted in history.
type UsageRecord struct {
	PromptTokens     int `json:"promptTokens"`
	CompletionTokens int `json:"completionTokens"`
	TotalTokens      int `json:"totalTokens"`
}

// Record is one redacted conversation message, tool record or summary card.
type Record struct {
	Seq          int64                     `json:"seq"`
	Kind         string                    `json:"kind"`
	Role         string                    `json:"role,omitempty"`
	Content      string                    `json:"content,omitempty"`
	MessageID    string                    `json:"messageId,omitempty"`
	CallID       string                    `json:"callId,omitempty"`
	ToolName     string                    `json:"toolName,omitempty"`
	Title        string                    `json:"title,omitempty"`
	Risk         string                    `json:"risk,omitempty"`
	ArgsSummary  string                    `json:"argsSummary,omitempty"`
	OK           *bool                     `json:"ok,omitempty"`
	DurationMs   int64                     `json:"durationMs"`
	Preview      string                    `json:"preview,omitempty"`
	Truncated    bool                      `json:"truncated,omitempty"`
	ErrorCode    string                    `json:"errorCode,omitempty"`
	ErrorMessage string                    `json:"errorMessage,omitempty"`
	SummaryID    string                    `json:"summaryId,omitempty"`
	Strategy     string                    `json:"strategy,omitempty"`
	TokensBefore int                       `json:"tokensBefore,omitempty"`
	TokensAfter  int                       `json:"tokensAfter,omitempty"`
	CoveredTurns int                       `json:"coveredTurns,omitempty"`
	Usage        *UsageRecord              `json:"usage,omitempty"`
	Attachments  []provider.AttachmentMeta `json:"attachments,omitempty"`
	CreatedAt    string                    `json:"createdAt"`
}

// Session is a persisted session transcript.
type Session struct {
	SessionID          string   `json:"sessionId"`
	Title              string   `json:"title,omitempty"`
	Actor              string   `json:"actor,omitempty"`
	Mode               string   `json:"mode,omitempty"`
	State              string   `json:"state,omitempty"`
	ControllerClientID string   `json:"controllerClientId,omitempty"`
	CreatedAt          string   `json:"createdAt"`
	UpdatedAt          string   `json:"updatedAt"`
	Records            []Record `json:"records"`
}

// Meta is the session metadata updated alongside each record.
type Meta struct {
	SessionID          string
	Title              string
	Actor              string
	Mode               string
	State              string
	ControllerClientID string
	CreatedAt          string
}

// Summary is the list view of a persisted session.
type Summary struct {
	SessionID          string `json:"sessionId"`
	Title              string `json:"title,omitempty"`
	Actor              string `json:"actor,omitempty"`
	Mode               string `json:"mode,omitempty"`
	State              string `json:"state,omitempty"`
	ControllerClientID string `json:"controllerClientId,omitempty"`
	CreatedAt          string `json:"createdAt"`
	UpdatedAt          string `json:"updatedAt"`
	MessageCount       int    `json:"messageCount"`
	LastMessage        string `json:"lastMessage,omitempty"`
}

type fileFormat struct {
	Version  int       `json:"version"`
	Sessions []Session `json:"sessions"`
}

// Store is the persisted redacted ring buffer.
type Store struct {
	mu       sync.Mutex
	path     string
	sessions map[string]*Session
}

// Open loads or initializes history.json.
func Open(path string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	s := &Store{path: path, sessions: make(map[string]*Session)}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	var ff fileFormat
	if err := json.Unmarshal(data, &ff); err != nil {
		// A corrupted history file must never block plugin startup.
		return s, nil
	}
	for i := range ff.Sessions {
		sess := ff.Sessions[i]
		if sess.SessionID == "" {
			continue
		}
		cp := redactSession(sess)
		s.sessions[cp.SessionID] = &cp
	}
	s.evictLocked()
	return s, nil
}

func redact(s string) string {
	return policy.RedactString(s)
}

func redactRecord(r Record) Record {
	r.Content = redact(r.Content)
	r.ArgsSummary = redact(r.ArgsSummary)
	r.Preview = redact(r.Preview)
	if len(r.Preview) > maxPreviewBytes {
		r.Preview, _ = policy.TruncateString(r.Preview, maxPreviewBytes)
	}
	r.ErrorMessage = redact(r.ErrorMessage)
	r.Title = redact(r.Title)
	if len(r.Attachments) > 0 {
		clean := make([]provider.AttachmentMeta, len(r.Attachments))
		for i, a := range r.Attachments {
			a.Name = redact(a.Name)
			clean[i] = a
		}
		r.Attachments = clean
	}
	return r
}

func redactSession(sess Session) Session {
	for i := range sess.Records {
		sess.Records[i] = redactRecord(sess.Records[i])
	}
	sess.Title = redact(sess.Title)
	return sess
}

// Append stores a redacted record for the session, creating or updating it.
func (s *Store) Append(meta Meta, rec Record) error {
	if s == nil {
		return nil
	}
	rec = redactRecord(rec)
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if rec.CreatedAt == "" {
		rec.CreatedAt = now
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok := s.sessions[meta.SessionID]
	if !ok {
		created := meta.CreatedAt
		if created == "" {
			created = now
		}
		sess = &Session{SessionID: meta.SessionID, CreatedAt: created}
		s.sessions[meta.SessionID] = sess
	}
	if meta.Title != "" {
		sess.Title = redact(meta.Title)
	}
	if sess.Title == "" && rec.Kind == "message" && rec.Role == "user" {
		t := strings.TrimSpace(rec.Content)
		if len(t) > 60 {
			t = t[:60]
		}
		sess.Title = redact(t)
	}
	if meta.Actor != "" {
		sess.Actor = redact(meta.Actor)
	}
	if meta.Mode != "" {
		sess.Mode = meta.Mode
	}
	if meta.State != "" {
		sess.State = meta.State
	}
	if meta.ControllerClientID != "" {
		sess.ControllerClientID = meta.ControllerClientID
	}
	var maxSeq int64
	for _, existing := range sess.Records {
		if existing.Seq > maxSeq {
			maxSeq = existing.Seq
		}
	}
	rec.Seq = maxSeq + 1
	sess.Records = append(sess.Records, rec)
	if len(sess.Records) > MaxRecordsPerSession {
		sess.Records = append([]Record(nil), sess.Records[len(sess.Records)-MaxRecordsPerSession:]...)
	}
	sess.UpdatedAt = now
	s.evictLocked()
	return s.persistLocked()
}

// Touch updates session metadata without adding a record.
func (s *Store) Touch(meta Meta) error {
	if s == nil || meta.SessionID == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok := s.sessions[meta.SessionID]
	if !ok {
		return nil
	}
	if meta.Title != "" {
		sess.Title = redact(meta.Title)
	}
	if meta.Actor != "" {
		sess.Actor = redact(meta.Actor)
	}
	if meta.Mode != "" {
		sess.Mode = meta.Mode
	}
	if meta.State != "" {
		sess.State = meta.State
	}
	sess.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return s.persistLocked()
}

func (s *Store) evictLocked() {
	if len(s.sessions) <= MaxSessions {
		return
	}
	type pair struct {
		id string
		at string
	}
	list := make([]pair, 0, len(s.sessions))
	for id, sess := range s.sessions {
		at := sess.UpdatedAt
		if at == "" {
			at = sess.CreatedAt
		}
		list = append(list, pair{id: id, at: at})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].at < list[j].at })
	for len(list) > MaxSessions {
		delete(s.sessions, list[0].id)
		list = list[1:]
	}
}

// Get returns a copy of a persisted session transcript.
func (s *Store) Get(sessionID string) (Session, bool) {
	if s == nil {
		return Session{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok := s.sessions[sessionID]
	if !ok {
		return Session{}, false
	}
	cp := *sess
	cp.Records = append([]Record(nil), sess.Records...)
	return redactSession(cp), true
}

// List returns recent session summaries ordered by most recently updated.
func (s *Store) List(limit int) []Summary {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Summary, 0, len(s.sessions))
	for _, sess := range s.sessions {
		sum := Summary{
			SessionID:          sess.SessionID,
			Title:              sess.Title,
			Actor:              sess.Actor,
			Mode:               sess.Mode,
			State:              sess.State,
			ControllerClientID: sess.ControllerClientID,
			CreatedAt:          sess.CreatedAt,
			UpdatedAt:          sess.UpdatedAt,
			MessageCount:       len(sess.Records),
		}
		for i := len(sess.Records) - 1; i >= 0; i-- {
			rec := sess.Records[i]
			if rec.Content != "" {
				sum.LastMessage = rec.Content
				if len(sum.LastMessage) > 120 {
					sum.LastMessage = sum.LastMessage[:120]
				}
				break
			}
		}
		out = append(out, sum)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].UpdatedAt != out[j].UpdatedAt {
			return out[i].UpdatedAt > out[j].UpdatedAt
		}
		return out[i].SessionID < out[j].SessionID
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

// SetTitle renames a session, creating a metadata-only entry when missing.
func (s *Store) SetTitle(sessionID, title string) error {
	if s == nil || sessionID == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	sess, ok := s.sessions[sessionID]
	if !ok {
		sess = &Session{SessionID: sessionID, CreatedAt: now, Records: []Record{}}
		s.sessions[sessionID] = sess
	}
	sess.Title = redact(strings.TrimSpace(title))
	sess.UpdatedAt = now
	s.evictLocked()
	return s.persistLocked()
}

// CloneTo copies the redacted records of sourceID into a new session ID.
func (s *Store) CloneTo(sourceID, newSessionID, title string) bool {
	if s == nil || sourceID == "" || newSessionID == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	src, ok := s.sessions[sourceID]
	if !ok {
		return false
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	cloneTitle := strings.TrimSpace(title)
	if cloneTitle == "" {
		cloneTitle = src.Title
	}
	cp := &Session{
		SessionID: newSessionID,
		Title:     redact(cloneTitle),
		Actor:     src.Actor,
		Mode:      src.Mode,
		State:     "IDLE",
		CreatedAt: now,
		UpdatedAt: now,
		Records:   append([]Record(nil), src.Records...),
	}
	s.sessions[newSessionID] = cp
	s.evictLocked()
	return s.persistLocked() == nil
}

func summaryOf(sess *Session) Summary {
	sum := Summary{
		SessionID:          sess.SessionID,
		Title:              sess.Title,
		Actor:              sess.Actor,
		Mode:               sess.Mode,
		State:              sess.State,
		ControllerClientID: sess.ControllerClientID,
		CreatedAt:          sess.CreatedAt,
		UpdatedAt:          sess.UpdatedAt,
		MessageCount:       len(sess.Records),
	}
	for i := len(sess.Records) - 1; i >= 0; i-- {
		rec := sess.Records[i]
		if rec.Content != "" {
			sum.LastMessage = rec.Content
			if len(sum.LastMessage) > 120 {
				sum.LastMessage = sum.LastMessage[:120]
			}
			break
		}
	}
	return sum
}

// Search returns recent sessions whose title, id or redacted records match q.
func (s *Store) Search(q string, limit int) []Summary {
	if s == nil {
		return nil
	}
	q = strings.ToLower(strings.TrimSpace(q))
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Summary, 0, len(s.sessions))
	for _, sess := range s.sessions {
		if q != "" && !sessionMatches(sess, q) {
			continue
		}
		out = append(out, summaryOf(sess))
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].UpdatedAt != out[j].UpdatedAt {
			return out[i].UpdatedAt > out[j].UpdatedAt
		}
		return out[i].SessionID < out[j].SessionID
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

func sessionMatches(sess *Session, q string) bool {
	if strings.Contains(strings.ToLower(sess.Title), q) || strings.Contains(strings.ToLower(sess.SessionID), q) {
		return true
	}
	for _, rec := range sess.Records {
		if strings.Contains(strings.ToLower(rec.Content), q) || strings.Contains(strings.ToLower(rec.Preview), q) {
			return true
		}
	}
	return false
}

// Delete removes a session from the ring buffer.
func (s *Store) Delete(sessionID string) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.sessions[sessionID]; !ok {
		return nil
	}
	delete(s.sessions, sessionID)
	return s.persistLocked()
}

func (s *Store) persistLocked() error {
	ff := fileFormat{Version: 1, Sessions: make([]Session, 0, len(s.sessions))}
	for _, sess := range s.sessions {
		cp := *sess
		cp.Records = append([]Record(nil), sess.Records...)
		ff.Sessions = append(ff.Sessions, redactSession(cp))
	}
	sort.Slice(ff.Sessions, func(i, j int) bool { return ff.Sessions[i].SessionID < ff.Sessions[j].SessionID })
	data, err := json.MarshalIndent(ff, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(filepath.Dir(s.path), ".history-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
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
	if err := os.Rename(tmpName, s.path); err != nil {
		return err
	}
	_ = os.Chmod(s.path, 0o600)
	return nil
}
