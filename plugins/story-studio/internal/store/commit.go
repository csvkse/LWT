package store

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
)

var ErrConflict = errors.New("作品已变化，请复制未保存内容并重新载入后再试")

// Change holds only the previous values of affected chapters.
type Change struct {
	Project  model.NovelProject   `json:"project"`
	Chapters []model.NovelChapter `json:"chapters"`
	Added    []string             `json:"added"`
}

func (s *Store) bookDir(id string) string { return filepath.Join(s.dir, "novels", id) }
func syncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}
func removeFile(path string) error {
	err := os.Remove(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// project.json is the commit marker. The journal is durable before chapter writes.
func (s *Store) recoverBook(id string) error {
	dir := s.bookDir(id)
	pending := filepath.Join(dir, "pending.json")
	var before Change
	err := readJSON(pending, &before)
	if errors.Is(err, ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	var p model.NovelProject
	if err = readJSON(filepath.Join(dir, "project.json"), &p); err != nil {
		return err
	}
	if before.Project.ID != id || p.ID != id {
		return ErrInvalidID
	}
	if p.Revision == before.Project.Revision+1 {
		dest := filepath.Join(dir, fmt.Sprintf("undo-%020d.json", p.Revision))
		if err = os.Rename(pending, dest); err != nil {
			return err
		}
		paths, _ := filepath.Glob(filepath.Join(dir, "undo-*.json"))
		sort.Strings(paths)
		for len(paths) > 30 {
			if err = removeFile(paths[0]); err != nil {
				return err
			}
			paths = paths[1:]
		}
	} else if p.Revision == before.Project.Revision {
		for _, ch := range before.Chapters {
			if validateID(ch.ID) != nil || ch.ProjectID != id {
				return ErrInvalidID
			}
			if err = writeJSON(filepath.Join(dir, "chapters", ch.ID+".json"), ch, 0600); err != nil {
				return err
			}
		}
		for _, key := range before.Added {
			if validateID(key) != nil {
				return ErrInvalidID
			}
			if err = removeFile(filepath.Join(dir, "chapters", key+".json")); err != nil {
				return err
			}
		}
		if err = syncDir(filepath.Join(dir, "chapters")); err != nil {
			return err
		}
		if err = removeFile(pending); err != nil {
			return err
		}
	} else {
		return ErrConflict
	}
	return syncDir(dir)
}

func (s *Store) Commit(p model.NovelProject, changes []model.NovelChapter, remove []string) (model.NovelProject, []model.NovelChapter, error) {
	return s.CommitReviewed(p, changes, remove, nil)
}

// A non-nil read set is only supplied by server-generated proposals.
func (s *Store) CommitReviewed(p model.NovelProject, changes []model.NovelChapter, remove []string, refs Sources) (model.NovelProject, []model.NovelChapter, error) {
	if validateID(p.ID) != nil {
		return p, nil, ErrInvalidID
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.recoverBook(p.ID); err != nil {
		return p, nil, err
	}
	dir := s.bookDir(p.ID)
	path := filepath.Join(dir, "project.json")
	var old Change
	if err := readJSON(path, &old.Project); err != nil {
		return p, nil, err
	}
	if old.Project.Revision != p.Revision {
		return p, nil, ErrConflict
	}
	if refs == nil && !sameCast(old.Project, p) {
		return p, nil, ErrConflict
	}
	if refs != nil {
		if err := s.checkSourcesLocked(refs); err != nil {
			return p, nil, err
		}
		if _, _, _, err := s.resolveLocked(p.WorldID, p.CharacterIDs); err != nil {
			return p, nil, err
		}
	}
	current, err := s.listChaptersLocked(p.ID)
	if err != nil {
		return p, nil, err
	}
	byID := map[string]model.NovelChapter{}
	for _, ch := range current {
		byID[ch.ID] = ch
	}
	now := time.Now().UTC()
	p.Revision++
	p.CreatedAt = old.Project.CreatedAt
	p.UpdatedAt = now
	seen := map[string]bool{}
	for i := range changes {
		ch := &changes[i]
		if ch.ProjectID != p.ID || ch.ChapterNo < 1 {
			return p, nil, ErrInvalidID
		}
		if ch.ID == "" {
			ch.ID = NewID("ch")
			ch.CreatedAt = now
			old.Added = append(old.Added, ch.ID)
		} else {
			prev, ok := byID[ch.ID]
			if !ok || prev.Revision != ch.Revision || seen[ch.ID] {
				return p, nil, ErrConflict
			}
			ch.CreatedAt = prev.CreatedAt
			old.Chapters = append(old.Chapters, prev)
		}
		if ch.Status == "" {
			ch.Status = "draft"
		}
		ch.UpdatedAt = now
		ch.Revision = p.Revision
		byID[ch.ID] = *ch
		seen[ch.ID] = true
	}
	for _, id := range remove {
		prev, ok := byID[id]
		if !ok || seen[id] {
			return p, nil, ErrConflict
		}
		old.Chapters = append(old.Chapters, prev)
		delete(byID, id)
	}
	// Legacy split operations could already have created duplicate numbers.
	priorCounts := map[int]int{}
	for _, ch := range current {
		priorCounts[ch.ChapterNo]++
	}
	numbers := map[int]int{}
	for _, ch := range byID {
		if numbers[ch.ChapterNo] >= max(1, priorCounts[ch.ChapterNo]) {
			return p, nil, errors.New("invalid: 章号重复")
		}
		numbers[ch.ChapterNo]++
	}
	p.ChapterCount = len(byID)
	chDir := filepath.Join(dir, "chapters")
	if err = os.MkdirAll(chDir, 0700); err != nil {
		return p, nil, err
	}
	if err = writeJSON(filepath.Join(dir, "pending.json"), old, 0600); err != nil {
		return p, nil, err
	}
	err = func() error {
		if err := syncDir(dir); err != nil {
			return err
		}
		for _, ch := range changes {
			if err := writeJSON(filepath.Join(chDir, ch.ID+".json"), ch, 0600); err != nil {
				return err
			}
		}
		for _, id := range remove {
			if err := os.Remove(filepath.Join(chDir, id+".json")); err != nil {
				return err
			}
		}
		if err := syncDir(chDir); err != nil {
			return err
		}
		if err := writeJSON(path, p, 0600); err != nil {
			return err
		}
		return syncDir(dir)
	}()
	return p, changes, errors.Join(err, s.recoverBook(p.ID))
}

// RestorePlan walks the contiguous undo log backwards without writing anything.
// Only chapters affected since the target revision are offered for review.
func (s *Store) RestorePlan(d model.NovelDetail, target int64) (Change, error) {
	p := d.Project
	if validateID(p.ID) != nil || target < 0 || target >= p.Revision || p.Revision-target > 30 {
		return Change{}, ErrConflict
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.recoverBook(p.ID); err != nil {
		return Change{}, err
	}
	original := map[string]model.NovelChapter{}
	touched := map[string]bool{}
	for revision := p.Revision; revision > target; revision-- {
		var prev Change
		if err := readJSON(filepath.Join(s.bookDir(p.ID), fmt.Sprintf("undo-%020d.json", revision)), &prev); err != nil {
			return Change{}, err
		}
		if prev.Project.ID != p.ID || prev.Project.Revision != revision-1 {
			return Change{}, ErrConflict
		}
		p = prev.Project
		for _, id := range prev.Added {
			touched[id] = true
			delete(original, id)
		}
		for _, ch := range prev.Chapters {
			touched[ch.ID] = true
			original[ch.ID] = ch
		}
	}
	p.Revision = d.Project.Revision
	result := Change{Project: p}
	for _, ch := range d.Chapters {
		if !touched[ch.ID] {
			continue
		}
		if prev, ok := original[ch.ID]; ok {
			prev.Revision = ch.Revision
			result.Chapters = append(result.Chapters, prev)
			delete(original, ch.ID)
		} else {
			result.Added = append(result.Added, ch.ID)
		}
	}
	for _, ch := range original {
		ch.ID = ""
		result.Chapters = append(result.Chapters, ch)
	}
	sort.Slice(result.Chapters, func(i, j int) bool { return result.Chapters[i].ChapterNo < result.Chapters[j].ChapterNo })
	return result, nil
}

func (s *Store) History(id string) ([]int64, error) {
	if validateID(id) != nil {
		return nil, ErrInvalidID
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.recoverBook(id); err != nil {
		return nil, err
	}
	var p model.NovelProject
	if err := readJSON(filepath.Join(s.bookDir(id), "project.json"), &p); err != nil {
		return nil, err
	}
	revisions := []int64{}
	for n := p.Revision; n > 0 && len(revisions) < 30; n-- {
		_, err := os.Stat(filepath.Join(s.bookDir(id), fmt.Sprintf("undo-%020d.json", n)))
		if errors.Is(err, os.ErrNotExist) {
			break
		}
		if err != nil {
			return nil, err
		}
		revisions = append(revisions, n-1)
	}
	return revisions, nil
}
