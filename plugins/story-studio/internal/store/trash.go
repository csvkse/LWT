package store

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
)

// TrashItem represents a soft-deleted entity stored under state/.trash/<id>.
type TrashItem struct {
	ID         string    `json:"id"`
	Kind       string    `json:"kind"` // "novel" | "rp"
	OriginalID string    `json:"original_id"`
	Title      string    `json:"title"`
	DeletedAt  time.Time `json:"deleted_at"`
}

// UserPreset represents a user-managed prompt/parameter preset.
type UserPreset struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	Mode        string    `json:"mode,omitempty"` // "rp" | "novel" | "general"
	Description string    `json:"description,omitempty"`
	SystemPrompt string   `json:"system_prompt,omitempty"`
	Temperature float64   `json:"temperature,omitempty"`
	TopP        float64   `json:"top_p,omitempty"`
	Builtin     bool      `json:"builtin,omitempty"`
	UpdatedAt   time.Time `json:"updated_at,omitempty"`
}

func (s *Store) TrashNovel(id string) (TrashItem, error) {
	if err := validateID(id); err != nil {
		return TrashItem{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	srcDir := filepath.Join(s.dir, "novels", id)
	var p model.NovelProject
	if err := readJSON(filepath.Join(srcDir, "project.json"), &p); err != nil {
		return TrashItem{}, err
	}
	item := TrashItem{
		ID:         NewID("trash"),
		Kind:       "novel",
		OriginalID: id,
		Title:      p.Title,
		DeletedAt:  time.Now().UTC(),
	}
	dstDir := filepath.Join(s.dir, ".trash", item.ID)
	if err := os.MkdirAll(dstDir, 0o700); err != nil {
		return TrashItem{}, err
	}
	if err := writeJSON(filepath.Join(dstDir, "trash.json"), item, 0o600); err != nil {
		_ = os.RemoveAll(dstDir)
		return TrashItem{}, err
	}
	if err := os.Rename(srcDir, filepath.Join(dstDir, "payload")); err != nil {
		_ = os.RemoveAll(dstDir)
		return TrashItem{}, err
	}
	return item, nil
}

func (s *Store) TrashRPSession(id string) (TrashItem, error) {
	if err := validateID(id); err != nil {
		return TrashItem{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	sessPath := filepath.Join(s.dir, "rp", id+".json")
	turnsPath := filepath.Join(s.dir, "rp", id+".turns.jsonl")
	var sess model.RPSession
	if err := readJSON(sessPath, &sess); err != nil {
		return TrashItem{}, err
	}
	item := TrashItem{
		ID:         NewID("trash"),
		Kind:       "rp",
		OriginalID: id,
		Title:      sess.Title,
		DeletedAt:  time.Now().UTC(),
	}
	dstDir := filepath.Join(s.dir, ".trash", item.ID)
	if err := os.MkdirAll(dstDir, 0o700); err != nil {
		return TrashItem{}, err
	}
	if err := writeJSON(filepath.Join(dstDir, "trash.json"), item, 0o600); err != nil {
		_ = os.RemoveAll(dstDir)
		return TrashItem{}, err
	}
	if err := os.Rename(sessPath, filepath.Join(dstDir, "session.json")); err != nil {
		_ = os.RemoveAll(dstDir)
		return TrashItem{}, err
	}
	if _, err := os.Stat(turnsPath); err == nil {
		_ = os.Rename(turnsPath, filepath.Join(dstDir, "turns.jsonl"))
	}
	return item, nil
}

func (s *Store) ListTrash() ([]TrashItem, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	trashRoot := filepath.Join(s.dir, ".trash")
	entries, err := os.ReadDir(trashRoot)
	if errors.Is(err, os.ErrNotExist) {
		return []TrashItem{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := []TrashItem{}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		var item TrashItem
		if readJSON(filepath.Join(trashRoot, e.Name(), "trash.json"), &item) == nil {
			out = append(out, item)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].DeletedAt.After(out[j].DeletedAt) })
	return out, nil
}

func (s *Store) RestoreTrash(trashID string) (TrashItem, error) {
	if err := validateID(trashID); err != nil {
		return TrashItem{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	srcDir := filepath.Join(s.dir, ".trash", trashID)
	var item TrashItem
	if err := readJSON(filepath.Join(srcDir, "trash.json"), &item); err != nil {
		return TrashItem{}, err
	}
	switch item.Kind {
	case "novel":
		dst := filepath.Join(s.dir, "novels", item.OriginalID)
		if _, err := os.Stat(dst); err == nil {
			return TrashItem{}, fmt.Errorf("%w：目标小说 ID 已存在，无法还原", ErrConflict)
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
			return TrashItem{}, err
		}
		if err := os.Rename(filepath.Join(srcDir, "payload"), dst); err != nil {
			return TrashItem{}, err
		}
	case "rp":
		dstSess := filepath.Join(s.dir, "rp", item.OriginalID+".json")
		dstTurns := filepath.Join(s.dir, "rp", item.OriginalID+".turns.jsonl")
		if _, err := os.Stat(dstSess); err == nil {
			return TrashItem{}, fmt.Errorf("%w：目标 RP 会话 ID 已存在，无法还原", ErrConflict)
		}
		if err := os.MkdirAll(filepath.Dir(dstSess), 0o700); err != nil {
			return TrashItem{}, err
		}
		if _, err := os.Stat(filepath.Join(srcDir, "turns.jsonl")); err == nil {
			if err := os.Rename(filepath.Join(srcDir, "turns.jsonl"), dstTurns); err != nil {
				return TrashItem{}, err
			}
		}
		if err := os.Rename(filepath.Join(srcDir, "session.json"), dstSess); err != nil {
			return TrashItem{}, err
		}
	default:
		return TrashItem{}, ErrInvalidID
	}
	_ = os.RemoveAll(srcDir)
	return item, nil
}

func (s *Store) PurgeTrash(trashID string) error {
	if err := validateID(trashID); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	dir := filepath.Join(s.dir, ".trash", trashID)
	if _, err := os.Stat(dir); errors.Is(err, os.ErrNotExist) {
		return ErrNotFound
	}
	return os.RemoveAll(dir)
}

func (s *Store) CloneNovel(id string) (model.NovelDetail, error) {
	src, err := s.GetNovel(id)
	if err != nil {
		return model.NovelDetail{}, err
	}
	now := time.Now().UTC()
	p := src.Project
	p.ID = NewID("novel")
	p.Title = p.Title + " (副本)"
	p.Revision = 1
	p.CreatedAt = now
	p.UpdatedAt = now
	p.ImportedKeys = nil

	var chs []model.NovelChapter
	for _, ch := range src.Chapters {
		ch.ID = NewID("ch")
		ch.ProjectID = p.ID
		ch.Revision = 1
		ch.CreatedAt = now
		ch.UpdatedAt = now
		chs = append(chs, ch)
	}
	p.ChapterCount = len(chs)

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := writeJSON(filepath.Join(s.dir, "novels", p.ID, "project.json"), p, 0o600); err != nil {
		return model.NovelDetail{}, err
	}
	for _, ch := range chs {
		if err := writeJSON(filepath.Join(s.dir, "novels", p.ID, "chapters", ch.ID+".json"), ch, 0o600); err != nil {
			return model.NovelDetail{}, err
		}
	}
	return model.NovelDetail{Project: p, Chapters: chs}, nil
}

func (s *Store) CloneCharacter(id string) (model.CharacterCard, error) {
	c, err := s.GetCharacter(id)
	if err != nil {
		return model.CharacterCard{}, err
	}
	c.ID = ""
	c.Revision = 0
	c.Archived = false
	c.Name = c.Name + " (副本)"
	return s.SaveCharacter(c)
}

func (s *Store) SetCharacterArchived(id string, archived bool) (model.CharacterCard, error) {
	c, err := s.GetCharacter(id)
	if err != nil {
		return model.CharacterCard{}, err
	}
	c.Archived = archived
	return s.SaveCharacter(c)
}

func (s *Store) SetWorldArchived(id string, archived bool) (model.WorldBible, error) {
	w, err := s.GetWorld(id)
	if err != nil {
		return model.WorldBible{}, err
	}
	w.Archived = archived
	return s.SaveWorld(w)
}

// DeleteRPCandidate removes one swipe candidate from a turn while guaranteeing at least 1 remains.
func (s *Store) DeleteRPCandidate(sessionID, turnID string, idx int) (model.RPSessionDetail, error) {
	if err := validateID(sessionID); err != nil {
		return model.RPSessionDetail{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	var sess model.RPSession
	if err := readJSON(filepath.Join(s.dir, "rp", sessionID+".json"), &sess); err != nil {
		return model.RPSessionDetail{}, err
	}
	turns, err := s.readTurnsLocked(sessionID)
	if err != nil {
		return model.RPSessionDetail{}, err
	}
	found := false
	for i := range turns {
		if turns[i].ID == turnID {
			found = true
			if len(turns[i].Candidates) <= 1 {
				return model.RPSessionDetail{}, fmt.Errorf("%w：至少需保留 1 条候选，不能删空", ErrConflict)
			}
			if idx < 0 || idx >= len(turns[i].Candidates) {
				return model.RPSessionDetail{}, ErrNotFound
			}
			turns[i].Candidates = append(turns[i].Candidates[:idx], turns[i].Candidates[idx+1:]...)
			if turns[i].ActiveCandidateIdx >= len(turns[i].Candidates) {
				turns[i].ActiveCandidateIdx = len(turns[i].Candidates) - 1
			} else if turns[i].ActiveCandidateIdx > idx {
				turns[i].ActiveCandidateIdx--
			}
			turns[i].UpdatedAt = time.Now().UTC()
			break
		}
	}
	if !found {
		return model.RPSessionDetail{}, ErrNotFound
	}
	if err := s.writeTurnsLocked(sessionID, turns); err != nil {
		return model.RPSessionDetail{}, err
	}
	sess.Revision++
	sess.UpdatedAt = time.Now().UTC()
	if err := writeJSON(filepath.Join(s.dir, "rp", sessionID+".json"), sess, 0o600); err != nil {
		return model.RPSessionDetail{}, err
	}
	return model.RPSessionDetail{Session: sess, Turns: turns}, nil
}

func (s *Store) ListUserPresets() ([]UserPreset, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	dir := filepath.Join(s.dir, "presets")
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return []UserPreset{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := []UserPreset{}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		var p UserPreset
		if readJSON(filepath.Join(dir, e.Name()), &p) == nil {
			out = append(out, p)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt.After(out[j].UpdatedAt) })
	return out, nil
}

func (s *Store) SaveUserPreset(p UserPreset) (UserPreset, error) {
	if strings.TrimSpace(p.Name) == "" {
		return UserPreset{}, errors.New("invalid: 预设名称不能为空")
	}
	if p.ID == "" {
		p.ID = NewID("preset_user")
	} else if !strings.HasPrefix(p.ID, "preset_user_") {
		return UserPreset{}, fmt.Errorf("%w：内置预设禁止修改", ErrConflict)
	}
	if err := validateID(p.ID); err != nil {
		return UserPreset{}, err
	}
	p.Builtin = false
	p.UpdatedAt = time.Now().UTC()

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := writeJSON(filepath.Join(s.dir, "presets", p.ID+".json"), p, 0o600); err != nil {
		return UserPreset{}, err
	}
	return p, nil
}

func (s *Store) DeleteUserPreset(id string) error {
	if !strings.HasPrefix(id, "preset_user_") {
		return fmt.Errorf("%w：内置预设禁止删除", ErrConflict)
	}
	if err := validateID(id); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	path := filepath.Join(s.dir, "presets", id+".json")
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return ErrNotFound
	}
	return os.Remove(path)
}
