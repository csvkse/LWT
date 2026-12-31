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

// AssistantAttachment stores lightweight metadata for an uploaded image or text file.
type AssistantAttachment struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"` // "image" | "text"
	Name      string `json:"name"`
	Mime      string `json:"mime"`
	Bytes     int    `json:"bytes"`
	EstTokens int    `json:"est_tokens"`
}

// AssistantUsageBreakdown reports per-bucket token usage.
type AssistantUsageBreakdown struct {
	System      int `json:"system"`
	Novel       int `json:"novel"`
	History     int `json:"history"`
	Attachments int `json:"attachments"`
	RAG         int `json:"rag,omitempty"`
}

// AssistantUsage tracks current context window utilization for a session.
type AssistantUsage struct {
	PromptTokens  int                     `json:"prompt_tokens"`
	ContextWindow int                     `json:"context_window"`
	Ratio         float64                 `json:"ratio"`
	Source        string                  `json:"source"` // "estimated" | "upstream"
	Breakdown     AssistantUsageBreakdown `json:"breakdown"`
}

// AssistantMessage is one persisted turn in an assistant session.
type AssistantMessage struct {
	ID          string                `json:"id"`
	Role        string                `json:"role"` // "user" | "assistant"
	Content     string                `json:"content"`
	Attachments []AssistantAttachment `json:"attachments,omitempty"`
	Changes     []AssistantChangeItem `json:"changes,omitempty"`
	Token       string                `json:"token,omitempty"`
	CreatedAt   time.Time             `json:"created_at"`
}

// AssistantContextRef tracks pinned context chips for an assistant session.
type AssistantContextRef struct {
	NovelID          string   `json:"novel_id,omitempty"`
	ChapterID        string   `json:"chapter_id,omitempty"`
	CharacterIDs     []string `json:"character_ids,omitempty"`
	WorldIDs         []string `json:"world_ids,omitempty"`
	RPSessionIDs     []string `json:"rp_session_ids,omitempty"`
	KnowledgeBaseIDs []string `json:"knowledge_base_ids,omitempty"`
	PresetID         string   `json:"preset_id,omitempty"`
}

// AssistantSession persists a multi-turn unified AI assistant conversation.
type AssistantSession struct {
	ID              string              `json:"id"`
	Title           string              `json:"title"`
	Context         AssistantContextRef `json:"context"`
	CompactSummary  string              `json:"compact_summary,omitempty"`
	CompactAnchorID string              `json:"compact_anchor_id,omitempty"`
	Usage           *AssistantUsage     `json:"usage,omitempty"`
	Messages        []AssistantMessage  `json:"messages"`
	CreatedAt       time.Time           `json:"created_at"`
	UpdatedAt       time.Time           `json:"updated_at"`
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
	var sess AssistantSession
	if err := readJSON(path, &sess); err != nil {
		return err
	}
	for _, m := range sess.Messages {
		for _, att := range m.Attachments {
			if validateID(att.ID) == nil {
				_ = os.Remove(filepath.Join(s.dir, "assistant", "uploads", att.ID+".bin"))
				_ = os.Remove(filepath.Join(s.dir, "assistant", "uploads", att.ID+".json"))
			}
		}
	}
	return os.Remove(path)
}

// SaveAssistantUpload persists an uploaded image or text file outside session JSON.
func (s *Store) SaveAssistantUpload(meta AssistantAttachment, data []byte) (AssistantAttachment, error) {
	if meta.ID == "" {
		meta.ID = NewID("att")
	}
	if err := validateID(meta.ID); err != nil {
		return AssistantAttachment{}, err
	}
	meta.Bytes = len(data)
	dir := filepath.Join(s.dir, "assistant", "uploads")
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return AssistantAttachment{}, err
	}
	binPath := filepath.Join(dir, meta.ID+".bin")
	if err := os.WriteFile(binPath+".tmp", data, 0o600); err != nil {
		return AssistantAttachment{}, err
	}
	if err := os.Rename(binPath+".tmp", binPath); err != nil {
		_ = os.Remove(binPath + ".tmp")
		return AssistantAttachment{}, err
	}
	if err := writeJSON(filepath.Join(dir, meta.ID+".json"), meta, 0o600); err != nil {
		return AssistantAttachment{}, err
	}
	return meta, nil
}

// GetAssistantUpload reads attachment metadata and raw bytes by validated ID.
func (s *Store) GetAssistantUpload(id string) (AssistantAttachment, []byte, error) {
	if err := validateID(id); err != nil {
		return AssistantAttachment{}, nil, err
	}
	dir := filepath.Join(s.dir, "assistant", "uploads")
	s.mu.RLock()
	defer s.mu.RUnlock()
	var meta AssistantAttachment
	if err := readJSON(filepath.Join(dir, id+".json"), &meta); err != nil {
		return AssistantAttachment{}, nil, err
	}
	data, err := os.ReadFile(filepath.Join(dir, id+".bin"))
	if err != nil {
		return AssistantAttachment{}, nil, err
	}
	return meta, data, nil
}
