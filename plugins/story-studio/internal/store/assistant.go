package store

import (
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// AssistantChangeItem is one reviewable, selectable edit targeting any story-studio entity.
type AssistantChangeItem struct {
	ID            string `json:"id"`
	TargetKind    string `json:"target_kind"` // "novel_project" | "novel_chapter" | "character_card" | "world_bible"
	TargetID      string `json:"target_id"`
	TargetTitle   string `json:"target_title"`
	Field         string `json:"field"`
	Before        string `json:"before"`
	After         string `json:"after"`
	BaseRevision  int64  `json:"base_revision"`
	ImpactWarning string `json:"impact_warning,omitempty"`
	Applied       bool   `json:"applied,omitempty"`
}

// AssistantMessage is one persisted turn in an assistant session.
type AssistantMessage struct {
	ID        string                `json:"id"`
	Role      string                `json:"role"` // "user" | "assistant"
	Content   string                `json:"content"`
	Changes   []AssistantChangeItem `json:"changes,omitempty"`
	Token     string                `json:"token,omitempty"`
	CreatedAt time.Time             `json:"created_at"`
}

// AssistantContextRef tracks pinned context chips for an assistant session.
type AssistantContextRef struct {
	NovelID      string   `json:"novel_id,omitempty"`
	ChapterID    string   `json:"chapter_id,omitempty"`
	CharacterIDs []string `json:"character_ids,omitempty"`
	WorldIDs     []string `json:"world_ids,omitempty"`
}

// AssistantSession persists a multi-turn unified AI assistant conversation.
type AssistantSession struct {
	ID        string              `json:"id"`
	Title     string              `json:"title"`
	Context   AssistantContextRef `json:"context"`
	Messages  []AssistantMessage  `json:"messages"`
	CreatedAt time.Time           `json:"created_at"`
	UpdatedAt time.Time           `json:"updated_at"`
}

func (s *Store) ListAssistantSessions() ([]AssistantSession, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	dir := filepath.Join(s.dir, "assistant")
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return []AssistantSession{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := []AssistantSession{}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		var sess AssistantSession
		if readJSON(filepath.Join(dir, e.Name()), &sess) == nil {
			// Return lightweight summary without full message history
			sess.Messages = nil
			out = append(out, sess)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt.After(out[j].UpdatedAt) })
	return out, nil
}

func (s *Store) GetAssistantSession(id string) (AssistantSession, error) {
	if err := validateID(id); err != nil {
		return AssistantSession{}, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()

	var sess AssistantSession
	if err := readJSON(filepath.Join(s.dir, "assistant", id+".json"), &sess); err != nil {
		return AssistantSession{}, err
	}
	if sess.Messages == nil {
		sess.Messages = []AssistantMessage{}
	}
	return sess, nil
}

func (s *Store) SaveAssistantSession(sess AssistantSession) (AssistantSession, error) {
	if sess.ID == "" {
		sess.ID = NewID("asst")
	}
	if err := validateID(sess.ID); err != nil {
		return AssistantSession{}, err
	}
	now := time.Now().UTC()
	if sess.CreatedAt.IsZero() {
		sess.CreatedAt = now
	}
	sess.UpdatedAt = now
	if strings.TrimSpace(sess.Title) == "" {
		sess.Title = "新创作对话"
	}
	if sess.Messages == nil {
		sess.Messages = []AssistantMessage{}
	}
	// Rolling cap to keep session files lean (last 60 messages)
	if len(sess.Messages) > 60 {
		sess.Messages = sess.Messages[len(sess.Messages)-60:]
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := writeJSON(filepath.Join(s.dir, "assistant", sess.ID+".json"), sess, 0o600); err != nil {
		return AssistantSession{}, err
	}
	return sess, nil
}

func (s *Store) DeleteAssistantSession(id string) error {
	if err := validateID(id); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	path := filepath.Join(s.dir, "assistant", id+".json")
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return ErrNotFound
	}
	return os.Remove(path)
}
