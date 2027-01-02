// Package store provides atomic JSON/JSONL file persistence under stateDir.
package store

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
)

var safeIDRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)

var (
	ErrNotFound  = errors.New("not found")
	ErrInvalidID = errors.New("invalid id")
)

type secretFile struct {
	APIKey         string    `json:"api_key"`
	FallbackAPIKey string    `json:"fallback_api_key,omitempty"`
	UpdatedAt      time.Time `json:"updated_at"`
}

// Store manages all persisted data for story-studio.
type Store struct {
	dir            string
	mu             sync.RWMutex
	onMemoryChange func(novelID string)
}

// SetOnMemoryChange registers a callback invoked (outside the store lock) whenever
// a novel's memory/ directory has files added, modified, or removed.
func (s *Store) SetOnMemoryChange(fn func(novelID string)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onMemoryChange = fn
}

func (s *Store) notifyMemoryChange(novelID string) {
	s.mu.RLock()
	fn := s.onMemoryChange
	s.mu.RUnlock()
	if fn != nil && novelID != "" {
		fn(novelID)
	}
}

// New initializes the directory layout under dir.
func New(dir string) (*Store, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, errors.New("state directory must not be empty")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	for _, sub := range []string{"worlds", "characters", "rp", "novels"} {
		if err := os.MkdirAll(filepath.Join(abs, sub), 0o700); err != nil {
			return nil, fmt.Errorf("mkdir %s: %w", sub, err)
		}
	}
	st := &Store{dir: abs}
	entries, err := os.ReadDir(filepath.Join(abs, "novels"))
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		if e.IsDir() && validateID(e.Name()) == nil {
			if err := st.recoverBook(e.Name()); err != nil {
				return nil, err
			}
			if err := st.recoverRewriteJobs(e.Name()); err != nil {
				return nil, err
			}
		}
	}
	return st, nil
}

// Dir returns the root state directory of the store.
func (s *Store) Dir() string {
	return s.dir
}

// NewID generates a URL-safe random identifier with prefix.
func NewID(prefix string) string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%s_%s", prefix, hex.EncodeToString(b[:]))
}

func validateID(id string) error {
	if !safeIDRe.MatchString(id) {
		return ErrInvalidID
	}
	return nil
}

func writeAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func writeJSON(path string, v any, perm os.FileMode) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	return writeAtomic(path, append(b, '\n'), perm)
}

func readJSON(path string, dst any) error {
	b, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ErrNotFound
		}
		return err
	}
	return json.Unmarshal(b, dst)
}

// --- Settings & Secrets ---

func (s *Store) GetSettings() (model.Settings, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var cfg model.Settings
	err := readJSON(filepath.Join(s.dir, "settings.json"), &cfg)
	if errors.Is(err, ErrNotFound) {
		cfg = model.DefaultSettings()
	} else if err != nil {
		return model.Settings{}, err
	}
	sf, _ := s.getSecretsLocked()
	cfg.NormalizeAgentSettings()
	cfg.HasAPIKey = strings.TrimSpace(sf.APIKey) != ""
	cfg.HasFallbackAPIKey = strings.TrimSpace(sf.FallbackAPIKey) != ""
	return cfg, nil
}

func (s *Store) SaveSettings(cfg model.Settings) (model.Settings, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cfg.NormalizeAgentSettings()
	cfg.UpdatedAt = time.Now().UTC()
	cfg.HasAPIKey = false
	cfg.HasFallbackAPIKey = false
	if err := writeJSON(filepath.Join(s.dir, "settings.json"), cfg, 0o600); err != nil {
		return model.Settings{}, err
	}
	sf, _ := s.getSecretsLocked()
	cfg.HasAPIKey = strings.TrimSpace(sf.APIKey) != ""
	cfg.HasFallbackAPIKey = strings.TrimSpace(sf.FallbackAPIKey) != ""
	return cfg, nil
}

func (s *Store) getSecretsLocked() (secretFile, error) {
	var sf secretFile
	err := readJSON(filepath.Join(s.dir, "secrets.json"), &sf)
	if errors.Is(err, ErrNotFound) {
		return secretFile{}, nil
	}
	if err != nil {
		return secretFile{}, err
	}
	return sf, nil
}

func (s *Store) GetAPIKey() (string, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	sf, err := s.getSecretsLocked()
	return sf.APIKey, err
}

func (s *Store) GetFallbackAPIKey() (string, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	sf, err := s.getSecretsLocked()
	return sf.FallbackAPIKey, err
}

func (s *Store) SaveAPIKey(key string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	sf, _ := s.getSecretsLocked()
	sf.APIKey = strings.TrimSpace(key)
	sf.UpdatedAt = time.Now().UTC()
	return writeJSON(filepath.Join(s.dir, "secrets.json"), sf, 0o600)
}

func (s *Store) SaveFallbackAPIKey(key string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	sf, _ := s.getSecretsLocked()
	sf.FallbackAPIKey = strings.TrimSpace(key)
	sf.UpdatedAt = time.Now().UTC()
	return writeJSON(filepath.Join(s.dir, "secrets.json"), sf, 0o600)
}

// --- Worlds ---

func (s *Store) ListWorlds() ([]model.WorldBible, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	entries, err := os.ReadDir(filepath.Join(s.dir, "worlds"))
	if err != nil {
		return nil, err
	}
	out := make([]model.WorldBible, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		var w model.WorldBible
		if err := readJSON(filepath.Join(s.dir, "worlds", e.Name()), &w); err == nil {
			out = append(out, w)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt.After(out[j].UpdatedAt) })
	return out, nil
}

func (s *Store) GetWorld(id string) (model.WorldBible, error) {
	if err := validateID(id); err != nil {
		return model.WorldBible{}, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	var w model.WorldBible
	if err := readJSON(filepath.Join(s.dir, "worlds", id+".json"), &w); err != nil {
		return model.WorldBible{}, err
	}
	return w, nil
}

func (s *Store) SaveWorld(w model.WorldBible) (model.WorldBible, error) {
	creating := w.ID == ""
	if w.ID == "" {
		w.ID = NewID("world")
	}
	if err := validateID(w.ID); err != nil {
		return model.WorldBible{}, err
	}
	now := time.Now().UTC()
	if w.CreatedAt.IsZero() {
		w.CreatedAt = now
	}
	w.UpdatedAt = now
	if w.Lorebook == nil {
		w.Lorebook = []model.LorebookEntry{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if creating {
		w.Revision = 1
	} else {
		var prev model.WorldBible
		if err := readJSON(filepath.Join(s.dir, "worlds", w.ID+".json"), &prev); err != nil {
			return model.WorldBible{}, err
		}
		if prev.Revision != w.Revision {
			return model.WorldBible{}, ErrConflict
		}
		w.Revision++
	}
	if err := writeJSON(filepath.Join(s.dir, "worlds", w.ID+".json"), w, 0o600); err != nil {
		return model.WorldBible{}, err
	}
	return w, nil
}

func (s *Store) DeleteWorld(id string) error {
	if err := validateID(id); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.guardDeleteLocked("worlds", id); err != nil {
		return err
	}
	err := os.Remove(filepath.Join(s.dir, "worlds", id+".json"))
	if errors.Is(err, os.ErrNotExist) {
		return ErrNotFound
	}
	return err
}

// --- Characters ---

func (s *Store) ListCharacters() ([]model.CharacterCard, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	entries, err := os.ReadDir(filepath.Join(s.dir, "characters"))
	if err != nil {
		return nil, err
	}
	out := make([]model.CharacterCard, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		var c model.CharacterCard
		if err := readJSON(filepath.Join(s.dir, "characters", e.Name()), &c); err == nil {
			out = append(out, c)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt.After(out[j].UpdatedAt) })
	return out, nil
}

func (s *Store) GetCharacter(id string) (model.CharacterCard, error) {
	if err := validateID(id); err != nil {
		return model.CharacterCard{}, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	var c model.CharacterCard
	if err := readJSON(filepath.Join(s.dir, "characters", id+".json"), &c); err != nil {
		return model.CharacterCard{}, err
	}
	return c, nil
}

func (s *Store) SaveCharacter(c model.CharacterCard) (model.CharacterCard, error) {
	creating := c.ID == ""
	if c.ID == "" {
		c.ID = NewID("char")
	}
	if err := validateID(c.ID); err != nil {
		return model.CharacterCard{}, err
	}
	now := time.Now().UTC()
	if c.CreatedAt.IsZero() {
		c.CreatedAt = now
	}
	c.UpdatedAt = now
	s.mu.Lock()
	defer s.mu.Unlock()
	if creating {
		c.Revision = 1
	} else {
		var prev model.CharacterCard
		if err := readJSON(filepath.Join(s.dir, "characters", c.ID+".json"), &prev); err != nil {
			return model.CharacterCard{}, err
		}
		if prev.Revision != c.Revision {
			return model.CharacterCard{}, ErrConflict
		}
		c.Revision++
	}
	if err := writeJSON(filepath.Join(s.dir, "characters", c.ID+".json"), c, 0o600); err != nil {
		return model.CharacterCard{}, err
	}
	return c, nil
}

func (s *Store) DeleteCharacter(id string) error {
	if err := validateID(id); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.guardDeleteLocked("characters", id); err != nil {
		return err
	}
	err := os.Remove(filepath.Join(s.dir, "characters", id+".json"))
	if errors.Is(err, os.ErrNotExist) {
		return ErrNotFound
	}
	return err
}

// --- Roleplay Sessions & Turns ---

func (s *Store) ListRPSessions() ([]model.RPSession, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	entries, err := os.ReadDir(filepath.Join(s.dir, "rp"))
	if err != nil {
		return nil, err
	}
	out := make([]model.RPSession, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		var sess model.RPSession
		if err := readJSON(filepath.Join(s.dir, "rp", e.Name()), &sess); err == nil {
			out = append(out, sess)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt.After(out[j].UpdatedAt) })
	return out, nil
}

func (s *Store) GetRPSession(id string) (model.RPSessionDetail, error) {
	if err := validateID(id); err != nil {
		return model.RPSessionDetail{}, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	var sess model.RPSession
	if err := readJSON(filepath.Join(s.dir, "rp", id+".json"), &sess); err != nil {
		return model.RPSessionDetail{}, err
	}
	turns, err := s.readTurnsLocked(id)
	if err != nil {
		return model.RPSessionDetail{}, err
	}
	sess.TurnCount = len(turns)
	return model.RPSessionDetail{Session: sess, Turns: turns}, nil
}

func (s *Store) readTurnsLocked(sessionID string) ([]model.RPTurn, error) {
	path := filepath.Join(s.dir, "rp", sessionID+".turns.jsonl")
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []model.RPTurn{}, nil
		}
		return nil, err
	}
	defer f.Close()
	var turns []model.RPTurn
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var t model.RPTurn
		if err := json.Unmarshal([]byte(line), &t); err != nil {
			continue
		}
		turns = append(turns, t)
	}
	return turns, sc.Err()
}

func (s *Store) writeTurnsLocked(sessionID string, turns []model.RPTurn) error {
	var buf strings.Builder
	for _, t := range turns {
		b, err := json.Marshal(t)
		if err != nil {
			return err
		}
		buf.Write(b)
		buf.WriteByte('\n')
	}
	return writeAtomic(filepath.Join(s.dir, "rp", sessionID+".turns.jsonl"), []byte(buf.String()), 0o600)
}

func (s *Store) SaveRPSession(sess model.RPSession, turns []model.RPTurn) (model.RPSessionDetail, error) {
	if sess.ID == "" {
		sess.ID = NewID("rp")
	}
	if err := validateID(sess.ID); err != nil {
		return model.RPSessionDetail{}, err
	}
	now := time.Now().UTC()
	if sess.CreatedAt.IsZero() {
		sess.CreatedAt = now
	}
	sess.UpdatedAt = now
	if turns != nil {
		sess.TurnCount = len(turns)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if turns == nil {
		var old model.RPSession
		err := readJSON(filepath.Join(s.dir, "rp", sess.ID+".json"), &old)
		if err == nil {
			if old.Pinned != sess.Pinned || old.WorldID != sess.WorldID || !slices.Equal(old.CharacterIDs, sess.CharacterIDs) {
				return model.RPSessionDetail{}, ErrConflict
			}
			sess.FixedCharacters = old.FixedCharacters
			sess.FixedWorld = old.FixedWorld
		} else if !errors.Is(err, ErrNotFound) {
			return model.RPSessionDetail{}, err
		}
	}
	if !sess.Pinned {
		if _, _, _, err := s.resolveLocked(sess.WorldID, sess.CharacterIDs); err != nil {
			return model.RPSessionDetail{}, err
		}
	}
	if turns != nil {
		if err := s.writeTurnsLocked(sess.ID, turns); err != nil {
			return model.RPSessionDetail{}, err
		}
	} else {
		var err error
		turns, err = s.readTurnsLocked(sess.ID)
		if err != nil {
			return model.RPSessionDetail{}, err
		}
		sess.TurnCount = len(turns)
	}
	if err := writeJSON(filepath.Join(s.dir, "rp", sess.ID+".json"), sess, 0o600); err != nil {
		return model.RPSessionDetail{}, err
	}
	return model.RPSessionDetail{Session: sess, Turns: turns}, nil
}

func (s *Store) DeleteRPSession(id string) error {
	if err := validateID(id); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	err := os.Remove(filepath.Join(s.dir, "rp", id+".json"))
	_ = os.Remove(filepath.Join(s.dir, "rp", id+".turns.jsonl"))
	if errors.Is(err, os.ErrNotExist) {
		return ErrNotFound
	}
	return err
}

// --- Novels & Chapters ---

func (s *Store) ListNovels() ([]model.NovelProject, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	entries, err := os.ReadDir(filepath.Join(s.dir, "novels"))
	if err != nil {
		return nil, err
	}
	out := make([]model.NovelProject, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		var p model.NovelProject
		if err := readJSON(filepath.Join(s.dir, "novels", e.Name(), "project.json"), &p); err == nil {
			out = append(out, p)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt.After(out[j].UpdatedAt) })
	return out, nil
}

func (s *Store) GetNovel(id string) (model.NovelDetail, error) {
	return s.getNovel(id, true)
}

// GetNovelMeta loads project documents and ordered chapter metadata without reading chapter bodies.
func (s *Store) GetNovelMeta(id string) (model.NovelDetail, error) {
	return s.getNovel(id, false)
}

func (s *Store) getNovel(id string, bodies bool) (model.NovelDetail, error) {
	if err := validateID(id); err != nil {
		return model.NovelDetail{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.recoverBook(id); err != nil {
		return model.NovelDetail{}, err
	}
	var p model.NovelProject
	if err := readProject(s.bookDir(id), &p); err != nil {
		return model.NovelDetail{}, err
	}
	chapters, err := s.listChaptersLocked(id, bodies)
	if err != nil {
		return model.NovelDetail{}, err
	}
	p.ChapterCount = len(chapters)
	return model.NovelDetail{Project: p, Chapters: chapters}, nil
}

func (s *Store) listChaptersLocked(projectID string, bodies bool) ([]model.NovelChapter, error) {
	chDir := chapterDir(s.bookDir(projectID))
	entries, err := os.ReadDir(chDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []model.NovelChapter{}, nil
		}
		return nil, err
	}
	out := make([]model.NovelChapter, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		var ch model.NovelChapter
		if err := readJSON(filepath.Join(chDir, e.Name()), &ch); err != nil {
			return nil, err
		}
		if validateID(ch.ID) != nil || ch.ID+".json" != e.Name() || ch.ProjectID != projectID {
			return nil, ErrInvalidID
		}
		if bodies {
			if err := loadBody(s.bookDir(projectID), &ch); err != nil {
				return nil, err
			}
		}
		out = append(out, ch)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].ChapterNo != out[j].ChapterNo {
			return out[i].ChapterNo < out[j].ChapterNo
		}
		return out[i].CreatedAt.Before(out[j].CreatedAt)
	})
	return out, nil
}

func (s *Store) SaveNovel(p model.NovelProject) (model.NovelProject, error) {
	if p.ID != "" {
		saved, _, err := s.Commit(p, nil, nil)
		return saved, err
	}
	p.ID = NewID("novel")
	p.Revision = 1
	p.CreatedAt = time.Now().UTC()
	p.UpdatedAt = p.CreatedAt
	p.ChapterCount = 0
	p.MemoryDocuments = nil
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(p.Cast) > 0 || p.FixedWorld != nil {
		return p, ErrInvalidID
	}
	if _, _, _, err := s.resolveLocked(p.WorldID, p.CharacterIDs); err != nil {
		return p, err
	}
	if err := prepareBook(s.bookDir(p.ID)); err != nil {
		return p, err
	}
	err := writeProject(s.bookDir(p.ID), &p)
	return p, err
}

func (s *Store) DeleteNovel(id string) error {
	if err := validateID(id); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	path := filepath.Join(s.dir, "novels", id)
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return ErrNotFound
	}
	return os.RemoveAll(path)
}

func (s *Store) SaveChapter(ch model.NovelChapter) (model.NovelChapter, error) {
	p, err := s.currentProject(ch.ProjectID)
	if err != nil {
		return ch, err
	}
	_, saved, err := s.Commit(p, []model.NovelChapter{ch}, nil)
	if err != nil {
		return ch, err
	}
	return saved[0], nil
}

func (s *Store) GetChapter(projectID, chID string) (model.NovelChapter, error) {
	if err := validateID(projectID); err != nil {
		return model.NovelChapter{}, err
	}
	if err := validateID(chID); err != nil {
		return model.NovelChapter{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.recoverBook(projectID); err != nil {
		return model.NovelChapter{}, err
	}
	if err := checkBook(s.bookDir(projectID)); err != nil {
		return model.NovelChapter{}, err
	}
	var ch model.NovelChapter
	if err := readJSON(filepath.Join(chapterDir(s.bookDir(projectID)), chID+".json"), &ch); err != nil {
		return model.NovelChapter{}, err
	}
	err := loadBody(s.bookDir(projectID), &ch)
	return ch, err
}

func (s *Store) DeleteChapter(projectID, chID string) error {
	if err := validateID(projectID); err != nil {
		return err
	}
	if err := validateID(chID); err != nil {
		return err
	}
	p, err := s.currentProject(projectID)
	if err != nil {
		return err
	}
	_, _, err = s.Commit(p, nil, []string{chID})
	return err
}
