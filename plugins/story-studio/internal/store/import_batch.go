package store

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
)

const maxImportedKeys = 128

// ImportChapterInput represents one sanitized chapter payload to commit in a batch.
type ImportChapterInput struct {
	Volume    string
	Title     string
	ContentMD string
}

// ImportBatchRequest configures a single-transaction bulk novel import.
type ImportBatchRequest struct {
	TargetMode     string // "create_new" | "append_existing"
	TargetNovelID  string
	Title          string
	Premise        string
	StyleGuide     string
	IdempotencyKey string
	DedupeByTitle  bool
	Chapters       []ImportChapterInput
	IterChapters   func(fn func(ImportChapterInput) error) error
}

// ImportBatchResult summarizes the outcome of CommitImportBatch.
type ImportBatchResult struct {
	Novel         model.NovelProject `json:"novel"`
	ImportedCount int                `json:"imported_count"`
	SkippedCount  int                `json:"skipped_count"`
	Idempotent    bool               `json:"idempotent,omitempty"`
}

// CommitImportBatch atomically imports chapters into a new or existing novel.
// All imported chapters land in private/chapters/ (InMemory=false), with UTF-8/LF
// normalization and title sanitization. For append_existing, the entire batch
// increments Revision once and generates a single undo-*.json journal.
func (s *Store) CommitImportBatch(req ImportBatchRequest) (ImportBatchResult, error) {
	mode := strings.TrimSpace(req.TargetMode)
	if mode == "" {
		mode = "create_new"
	}
	switch mode {
	case "create_new":
		return s.commitImportCreateNew(req)
	case "append_existing":
		return s.commitImportAppendExisting(req)
	default:
		return ImportBatchResult{}, fmt.Errorf("invalid: 不支持的导入模式 %q", mode)
	}
}

func (s *Store) commitImportCreateNew(req ImportBatchRequest) (ImportBatchResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if req.IdempotencyKey != "" {
		if existing, ok, err := s.findNovelByImportedKeyLocked(req.IdempotencyKey); err != nil {
			return ImportBatchResult{}, err
		} else if ok {
			return ImportBatchResult{
				Novel:      existing,
				Idempotent: true,
			}, nil
		}
	}

	novelID := NewID("novel")
	now := time.Now().UTC()
	title := sanitizeImportLine(req.Title)
	if title == "" {
		title = "未命名导入作品"
	}

	p := model.NovelProject{
		ID:           novelID,
		Revision:     1,
		Title:        title,
		Premise:      normalizeImportText(req.Premise),
		StyleGuide:   normalizeImportText(req.StyleGuide),
		ImportedKeys: appendImportedKey(nil, req.IdempotencyKey),
		CreatedAt:    now,
		UpdatedAt:    now,
	}

	novelsRoot := filepath.Join(s.dir, "novels")
	tempDir := filepath.Join(novelsRoot, ".creating-"+novelID)
	finalDir := s.bookDir(novelID)
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.RemoveAll(tempDir)
		}
	}()

	if err := prepareBook(tempDir); err != nil {
		return ImportBatchResult{}, err
	}

	importedCount := 0
	err := iterImportChapters(req, func(in ImportChapterInput) error {
		importedCount++
		ch := buildImportedChapter(novelID, importedCount, p.Revision, now, in)
		return writeChapter(tempDir, &ch)
	})
	if err != nil {
		return ImportBatchResult{}, err
	}
	if importedCount == 0 {
		return ImportBatchResult{}, errors.New("invalid: 没有可导入的章节")
	}

	if err := syncDir(chapterDir(tempDir)); err != nil {
		return ImportBatchResult{}, err
	}
	if err := syncDir(filepath.Join(tempDir, "private", "chapters")); err != nil {
		return ImportBatchResult{}, err
	}

	p.ChapterCount = importedCount
	if err := writeProject(tempDir, &p); err != nil {
		return ImportBatchResult{}, err
	}
	if err := syncDir(tempDir); err != nil {
		return ImportBatchResult{}, err
	}
	if err := os.Rename(tempDir, finalDir); err != nil {
		return ImportBatchResult{}, err
	}
	cleanup = false
	if err := syncDir(novelsRoot); err != nil {
		return ImportBatchResult{}, err
	}

	return ImportBatchResult{
		Novel:         p,
		ImportedCount: importedCount,
	}, nil
}

func (s *Store) commitImportAppendExisting(req ImportBatchRequest) (ImportBatchResult, error) {
	res, memoryTouched, err := s.commitImportAppendExistingLocked(req)
	if err == nil && memoryTouched {
		s.notifyMemoryChange(res.Novel.ID)
	}
	return res, err
}

func (s *Store) commitImportAppendExistingLocked(req ImportBatchRequest) (ImportBatchResult, bool, error) {
	if err := validateID(req.TargetNovelID); err != nil {
		return ImportBatchResult{}, false, ErrInvalidID
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if err := s.recoverBook(req.TargetNovelID); err != nil {
		return ImportBatchResult{}, false, err
	}
	dir := s.bookDir(req.TargetNovelID)

	var oldProject model.NovelProject
	if err := readProject(dir, &oldProject); err != nil {
		return ImportBatchResult{}, false, err
	}

	if req.IdempotencyKey != "" && containsKey(oldProject.ImportedKeys, req.IdempotencyKey) {
		existing, err := s.listChaptersLocked(req.TargetNovelID, false)
		if err != nil {
			return ImportBatchResult{}, false, err
		}
		oldProject.ChapterCount = len(existing)
		return ImportBatchResult{
			Novel:      oldProject,
			Idempotent: true,
		}, false, nil
	}

	existing, err := s.listChaptersLocked(req.TargetNovelID, false)
	if err != nil {
		return ImportBatchResult{}, false, err
	}
	oldProject.ChapterCount = len(existing)

	maxChapterNo := 0
	existingTitles := make(map[string]bool, len(existing))
	existingHashes := make(map[string]bool, len(existing))
	for _, ch := range existing {
		if ch.ChapterNo > maxChapterNo {
			maxChapterNo = ch.ChapterNo
		}
		if norm := normalizeTitleKey(ch.Title); norm != "" {
			existingTitles[norm] = true
		}
		if ch.BodyHash != "" {
			existingHashes[ch.BodyHash] = true
		}
	}

	now := time.Now().UTC()
	p := oldProject
	p.Revision++
	p.UpdatedAt = now
	p.ImportedKeys = appendImportedKey(p.ImportedKeys, req.IdempotencyKey)

	nextNo := maxChapterNo
	skippedCount := 0
	memoryTouched := false
	var toAdd []model.NovelChapter
	var addedIDs []string

	err = iterImportChapters(req, func(in ImportChapterInput) error {
		ch := buildImportedChapter(p.ID, nextNo+1, p.Revision, now, in)
		if p.AutoSyncMemory && strings.TrimSpace(ch.ContentMD) != "" {
			ch.InMemory = true
		}
		if req.DedupeByTitle {
			bodyHash := digest([]byte("# " + ch.Title + "\n\n" + ch.ContentMD))
			if existingTitles[normalizeTitleKey(ch.Title)] || existingHashes[bodyHash] {
				skippedCount++
				return nil
			}
		}
		nextNo++
		ch.ChapterNo = nextNo
		toAdd = append(toAdd, ch)
		addedIDs = append(addedIDs, ch.ID)
		return nil
	})
	if err != nil {
		return ImportBatchResult{}, false, err
	}
	if len(toAdd) == 0 {
		if skippedCount == 0 {
			return ImportBatchResult{}, false, errors.New("invalid: 没有可导入的章节")
		}
		return ImportBatchResult{
			Novel:         oldProject,
			ImportedCount: 0,
			SkippedCount:  skippedCount,
		}, false, nil
	}

	p.ChapterCount = len(existing) + len(toAdd)
	if err := prepareBook(dir); err != nil {
		return ImportBatchResult{}, false, err
	}

	oldChange := Change{
		Project: oldProject,
		Added:   addedIDs,
	}
	if err := writeJSON(filepath.Join(dir, "pending.json"), oldChange, 0600); err != nil {
		return ImportBatchResult{}, false, err
	}

	writeErr := func() error {
		if err := syncDir(dir); err != nil {
			return err
		}
		for i := range toAdd {
			if err := writeChapter(dir, &toAdd[i]); err != nil {
				return err
			}
			if toAdd[i].InMemory {
				memoryTouched = true
			}
		}
		if err := syncDir(chapterDir(dir)); err != nil {
			return err
		}
		if err := syncDir(filepath.Join(dir, "private", "chapters")); err != nil {
			return err
		}
		if memoryTouched {
			if err := syncDir(filepath.Join(dir, "memory", "chapters")); err != nil {
				return err
			}
		}
		if err := writeProject(dir, &p); err != nil {
			return err
		}
		return syncDir(dir)
	}()

	if err := errors.Join(writeErr, s.recoverBook(p.ID)); err != nil {
		return ImportBatchResult{}, false, err
	}

	return ImportBatchResult{
		Novel:         p,
		ImportedCount: len(toAdd),
		SkippedCount:  skippedCount,
	}, memoryTouched, nil
}

func (s *Store) findNovelByImportedKeyLocked(key string) (model.NovelProject, bool, error) {
	entries, err := os.ReadDir(filepath.Join(s.dir, "novels"))
	if err != nil {
		return model.NovelProject{}, false, err
	}
	for _, e := range entries {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") || validateID(e.Name()) != nil {
			continue
		}
		var p model.NovelProject
		if err := readJSON(filepath.Join(s.dir, "novels", e.Name(), "project.json"), &p); err != nil {
			continue
		}
		if containsKey(p.ImportedKeys, key) {
			if err := s.recoverBook(p.ID); err != nil {
				return model.NovelProject{}, false, err
			}
			var full model.NovelProject
			if err := readProject(s.bookDir(p.ID), &full); err != nil {
				return model.NovelProject{}, false, err
			}
			chapters, err := s.listChaptersLocked(p.ID, false)
			if err != nil {
				return model.NovelProject{}, false, err
			}
			full.ChapterCount = len(chapters)
			return full, true, nil
		}
	}
	return model.NovelProject{}, false, nil
}

func iterImportChapters(req ImportBatchRequest, fn func(ImportChapterInput) error) error {
	if req.IterChapters != nil {
		return req.IterChapters(fn)
	}
	for _, ch := range req.Chapters {
		if err := fn(ch); err != nil {
			return err
		}
	}
	return nil
}

func buildImportedChapter(projectID string, chapterNo int, revision int64, now time.Time, in ImportChapterInput) model.NovelChapter {
	title := sanitizeImportLine(in.Title)
	if title == "" {
		title = fmt.Sprintf("第 %d 章", chapterNo)
	}
	return model.NovelChapter{
		ID:        NewID("ch"),
		ProjectID: projectID,
		ChapterNo: chapterNo,
		Volume:    sanitizeImportLine(in.Volume),
		Title:     title,
		ContentMD: normalizeImportText(in.ContentMD),
		InMemory:  false,
		Status:    "draft",
		Revision:  revision,
		CreatedAt: now,
		UpdatedAt: now,
	}
}

func sanitizeImportLine(s string) string {
	s = strings.ToValidUTF8(s, "")
	s = strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ", "\t", " ").Replace(s)
	return strings.TrimSpace(s)
}

func normalizeImportText(s string) string {
	s = strings.ToValidUTF8(s, "")
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return s
}

func normalizeTitleKey(s string) string {
	return strings.ToLower(strings.TrimSpace(s))
}

func containsKey(keys []string, target string) bool {
	for _, k := range keys {
		if k == target {
			return true
		}
	}
	return false
}

func appendImportedKey(keys []string, key string) []string {
	if key == "" || containsKey(keys, key) {
		return keys
	}
	out := append(append([]string(nil), keys...), key)
	if len(out) > maxImportedKeys {
		out = out[len(out)-maxImportedKeys:]
	}
	return out
}
