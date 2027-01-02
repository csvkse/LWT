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

var ErrConflict = errors.New("作品已变化，请复制未保存内容并重新载入后再试")

// Change holds only the previous values of affected chapters.
type Change struct {
	AddedDocs []string             `json:"added_docs,omitempty"`
	Project   model.NovelProject   `json:"project"`
	Chapters  []model.NovelChapter `json:"chapters"`
	Added     []string             `json:"added"`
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
		for _, key := range before.AddedDocs {
			if !strings.HasPrefix(key, "cast/") || !strings.HasSuffix(key, ".md") || validateID(strings.TrimSuffix(strings.TrimPrefix(key, "cast/"), ".md")) != nil {
				return ErrInvalidID
			}
			for _, shared := range []bool{false, true} {
				if err = removeFile(documentPath(dir, key, shared)); err != nil {
					return err
				}
			}
		}
		if err = writeProject(dir, &before.Project); err != nil {
			return err
		}
		for _, ch := range before.Chapters {
			if validateID(ch.ID) != nil || ch.ProjectID != id {
				return ErrInvalidID
			}
			if err = writeChapter(dir, &ch); err != nil {
				return err
			}
		}
		for _, key := range before.Added {
			if validateID(key) != nil {
				return ErrInvalidID
			}
			if err = removeChapter(dir, key); err != nil {
				return err
			}
		}
		if err = syncDir(chapterDir(dir)); err != nil {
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
	savedProj, savedChanges, memoryTouched, err := s.commitReviewedLocked(p, changes, remove, refs)
	if err == nil && memoryTouched {
		s.notifyMemoryChange(savedProj.ID)
	}
	return savedProj, savedChanges, err
}

func (s *Store) commitReviewedLocked(p model.NovelProject, changes []model.NovelChapter, remove []string, refs Sources) (model.NovelProject, []model.NovelChapter, bool, error) {
	if validateID(p.ID) != nil {
		return p, nil, false, ErrInvalidID
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.recoverBook(p.ID); err != nil {
		return p, nil, false, err
	}
	dir := s.bookDir(p.ID)

	var old Change
	if err := readProject(dir, &old.Project); err != nil {
		return p, nil, false, err
	}
	if old.Project.DocumentsHash != p.DocumentsHash || old.Project.Revision != p.Revision {
		return p, nil, false, ErrConflict
	}
	if refs == nil && !sameCast(old.Project, p) {
		return p, nil, false, ErrConflict
	}
	if refs != nil {
		if err := s.checkSourcesLocked(refs); err != nil {
			return p, nil, false, err
		}
		if _, _, _, err := s.resolveLocked(p.WorldID, p.CharacterIDs); err != nil {
			return p, nil, false, err
		}
	}
	// Ordinary draft saves cannot change numbering. Read only the affected
	// sidecar, retaining full validation for insertions, deletions and reorders.
	var current []model.NovelChapter
	local := len(changes) == 0 && len(remove) == 0
	if len(changes) == 1 && len(remove) == 0 && changes[0].ID != "" {
		id := changes[0].ID
		if validateID(id) != nil {
			return p, nil, false, ErrInvalidID
		}
		var ch model.NovelChapter
		if err := readJSON(filepath.Join(chapterDir(dir), id+".json"), &ch); err != nil {
			return p, nil, false, err
		}
		if ch.ID != id || ch.ProjectID != p.ID {
			return p, nil, false, ErrInvalidID
		}
		if ch.ChapterNo == changes[0].ChapterNo {
			local = true
			current = []model.NovelChapter{ch}
		}
	}
	var err error
	if !local {
		current, err = s.listChaptersLocked(p.ID, false)
	}
	if err != nil {
		return p, nil, false, err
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
	prevByID := map[string]model.NovelChapter{}
	addedSet := map[string]bool{}
	memoryTouched := false
	for i := range changes {
		ch := &changes[i]
		if ch.ProjectID != p.ID || ch.ChapterNo < 1 {
			return p, nil, false, ErrInvalidID
		}
		if ch.ID == "" {
			ch.ID = NewID("ch")
			ch.CreatedAt = now
			if p.AutoSyncMemory && strings.TrimSpace(ch.ContentMD) != "" {
				ch.InMemory = true
			}
			old.Added = append(old.Added, ch.ID)
			addedSet[ch.ID] = true
		} else {
			prev, ok := byID[ch.ID]
			if !ok || prev.Revision != ch.Revision || seen[ch.ID] {
				return p, nil, false, ErrConflict
			}
			if err := loadBody(dir, &prev); err != nil {
				return p, nil, false, err
			}
			if ch.BodyHash != prev.BodyHash {
				return p, nil, false, ErrConflict
			}
			if prev.ContentMD != ch.ContentMD && prev.Summary == ch.Summary {
				ch.SummaryStale = true
			}
			// When AutoSyncMemory is enabled, automatically include chapters that
			// weren't previously in memory once they have non-empty content.
			// Preserve explicit withdrawal when prev.InMemory == true && !ch.InMemory.
			if p.AutoSyncMemory && !prev.InMemory && !ch.InMemory && strings.TrimSpace(ch.ContentMD) != "" {
				ch.InMemory = true
			}
			ch.CreatedAt = prev.CreatedAt
			old.Chapters = append(old.Chapters, prev)
			prevByID[ch.ID] = prev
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
			return p, nil, false, ErrConflict
		}
		if err := loadBody(dir, &prev); err != nil {
			return p, nil, false, err
		}
		if prev.InMemory {
			memoryTouched = true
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
			return p, nil, false, errors.New("invalid: 章号重复")
		}
		numbers[ch.ChapterNo]++
	}
	p.ChapterCount = len(byID)
	if local {
		p.ChapterCount = old.Project.ChapterCount
	}
	chDir := chapterDir(dir)
	if err = prepareBook(dir); err != nil {
		return p, nil, false, err
	}
	for _, ch := range changes {
		if strings.ContainsAny(ch.Title, "\r\n") {
			return p, nil, false, ErrInvalidID
		}
	}
	for _, prev := range old.Chapters {
		if _, e := os.Lstat(chapterFile(dir, prev.ID, !prev.InMemory)); !errors.Is(e, os.ErrNotExist) {
			return p, nil, false, ErrConflict
		}
	}
	priorDocs, err := projectFiles(&old.Project)
	if err != nil {
		return p, nil, false, err
	}
	docs, err := projectFiles(&p)
	if err != nil {
		return p, nil, false, err
	}
	for key := range p.MemoryDocuments {
		if docs[key] == nil {
			delete(p.MemoryDocuments, key)
		}
	}
	for key := range docs {
		if priorDocs[key] == nil {
			old.AddedDocs = append(old.AddedDocs, key)
			if _, e := os.Lstat(documentPath(dir, key, false)); !errors.Is(e, os.ErrNotExist) {
				return p, nil, false, ErrConflict
			}
			if p.MemoryDocuments[key] {
				memoryTouched = true
			}
		} else {
			oldMem := old.Project.MemoryDocuments[key]
			newMem := p.MemoryDocuments[key]
			if oldMem != newMem || (newMem && *priorDocs[key] != *docs[key]) {
				memoryTouched = true
			}
		}
		if _, e := os.Lstat(documentPath(dir, key, !old.Project.MemoryDocuments[key])); !errors.Is(e, os.ErrNotExist) {
			return p, nil, false, ErrConflict
		}
	}
	for key := range priorDocs {
		if docs[key] == nil && old.Project.MemoryDocuments[key] {
			memoryTouched = true
		}
	}
	if err = writeJSON(filepath.Join(dir, "pending.json"), old, 0600); err != nil {
		return p, nil, false, err
	}
	err = func() error {
		if err := syncDir(dir); err != nil {
			return err
		}
		for i := range changes {
			if err := writeChapter(dir, &changes[i]); err != nil {
				return err
			}
			if addedSet[changes[i].ID] {
				if changes[i].InMemory {
					memoryTouched = true
				}
			} else if prev, ok := prevByID[changes[i].ID]; ok {
				if prev.InMemory != changes[i].InMemory || (changes[i].InMemory && prev.BodyHash != changes[i].BodyHash) {
					memoryTouched = true
				}
			}
		}
		for _, id := range remove {
			if err := removeChapter(dir, id); err != nil {
				return err
			}
		}
		if err := syncDir(chDir); err != nil {
			return err
		}
		for key := range priorDocs {
			if docs[key] == nil {
				path := documentPath(dir, key, old.Project.MemoryDocuments[key])
				if err := removeFile(path); err != nil {
					return err
				}
				if err := syncDir(filepath.Dir(path)); err != nil {
					return err
				}
			}
		}
		if err := writeProject(dir, &p); err != nil {
			return err
		}
		return syncDir(dir)
	}()
	return p, changes, memoryTouched, errors.Join(err, s.recoverBook(p.ID))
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
	p.DocumentsHash = d.Project.DocumentsHash
	p.Revision = d.Project.Revision
	result := Change{Project: p}
	for _, ch := range d.Chapters {
		if !touched[ch.ID] {
			continue
		}
		if prev, ok := original[ch.ID]; ok {
			prev.BodyHash = ch.BodyHash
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
