package importer

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
)

const (
	// MaxUploadBytes caps uploaded novel files to 30 MiB.
	MaxUploadBytes int64 = 30 * 1024 * 1024
	// MaxPasteBytes caps pasted raw novel text to 5 MiB.
	MaxPasteBytes int64 = 5 * 1024 * 1024
	// MaxUncompressedBytes caps cumulative decompressed bytes for EPUB/DOCX/ZIP at 50 MiB (Zip Bomb guard).
	MaxUncompressedBytes int64 = 50 * 1024 * 1024
	// MaxArchiveEntries caps total files inside EPUB/DOCX/ZIP archives.
	MaxArchiveEntries = 2000
	// MaxActiveJobs limits concurrent disk staging jobs to prevent disk exhaustion.
	MaxActiveJobs = 8
	// DefaultJobTTL sets the default staging expiration window to 2 hours.
	DefaultJobTTL = 2 * time.Hour
)

// Sentinel errors for callers and HTTP handlers to classify failures cleanly.
var (
	ErrFileTooLarge      = errors.New("import file exceeds size limit")
	ErrBinaryFile        = errors.New("binary file rejected")
	ErrUnsupportedFormat = errors.New("unsupported import format")
	ErrInvalidArchive    = errors.New("invalid archive")
	ErrZipSlip           = errors.New("zip slip path traversal rejected")
	ErrZipBomb           = errors.New("zip bomb uncompressed limit exceeded")
	ErrTooManyEntries    = errors.New("archive entry count exceeds limit")
	ErrEncodingConfirm   = errors.New("encoding requires manual confirmation")
	ErrInvalidRegex      = errors.New("invalid custom split regex")
	ErrJobNotFound       = errors.New("import job not found")
	ErrJobExpired        = errors.New("import job expired")
	ErrChapterNotFound   = errors.New("staged chapter not found")
	ErrInvalidOperation  = errors.New("invalid import operation")
	ErrTooManyActiveJobs = errors.New("too many active import staging jobs")
)

// ImportError carries a structured HTTP status and machine-readable code alongside a wrapped sentinel error.
type ImportError struct {
	Sentinel   error
	HTTPStatus int
	Code       string
	Message    string
}

func (e *ImportError) Error() string { return e.Message }
func (e *ImportError) Unwrap() error { return e.Sentinel }

func newImportError(sentinel error, status int, code, msg string) error {
	return &ImportError{
		Sentinel:   sentinel,
		HTTPStatus: status,
		Code:       code,
		Message:    msg,
	}
}

// ParseOptions configures format parsing, encoding override, and chapter splitting.
type ParseOptions struct {
	Filename      string
	Format        string // txt | md | epub | docx | zip | paste
	Encoding      string // optional explicit charset
	SplitStrategy string // auto | native | zh_standard | en_chapter | markdown | length | custom | one_file_per_chapter
	CustomRegex   string
	MaxChunkWords int
}

// ParseMeta carries document metadata and encoding diagnostics produced by format parsers.
type ParseMeta struct {
	Title            string
	Author           string
	Premise          string
	Tags             []string
	DetectedEncoding string
	EncodingConf     string
	EncodingPreviews map[string]string
	NeedsConfirm     bool
	EffectiveSplit   string
}

// CreateOptions configures a new staged import job.
type CreateOptions struct {
	Filename      string
	Title         string
	Encoding      string
	SplitStrategy string
	CustomRegex   string
	MaxChunkWords int
	TargetMode    string // create_new | append_existing
	TargetNovelID string
}

// ReparseOptions configures re-parsing an existing staged job from its persisted source.bin.
type ReparseOptions struct {
	Encoding      string `json:"encoding,omitempty"`
	SplitStrategy string `json:"split_strategy,omitempty"`
	CustomRegex   string `json:"custom_regex,omitempty"`
	MaxChunkWords int    `json:"max_chunk_words,omitempty"`
}

// PatchChapterRequest describes a non-destructive edit to staged chapters before commit.
type PatchChapterRequest struct {
	Op     string  `json:"op"`                // merge_prev | split_at | exclude | include | rename
	Index  int     `json:"index"`             // 0-based chapter index
	LineNo int     `json:"line_no,omitempty"` // 1-based line number for split_at
	Title  *string `json:"title,omitempty"`   // new title for rename or split_at second half
	Volume *string `json:"volume,omitempty"`  // new volume for rename
}

// diskJob is the internal on-disk manifest for <stateDir>/.imports/<jobId>/job.json.
// ChapterFiles keeps internal staging filenames persistent across restarts while ImportChapterEntry.FilePath stays json:"-".
type diskJob struct {
	model.ImportJob
	ChapterFiles []string `json:"chapter_files,omitempty"`
}

var jobIDRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{4,64}$`)

// Service manages disk-staged external novel import jobs under <stateDir>/.imports/<jobId>/.
type Service struct {
	rootDir       string
	ttl           time.Duration
	maxActiveJobs int
	now           func() time.Time
	mu            sync.Mutex
}

// NewService creates an import staging service storing temporary artifacts under <stateDir>/.imports.
func NewService(stateDir string) *Service {
	return &Service{
		rootDir:       filepath.Join(stateDir, ".imports"),
		ttl:           DefaultJobTTL,
		maxActiveJobs: MaxActiveJobs,
		now:           func() time.Time { return time.Now().UTC() },
	}
}

// CreateFromReader streams an uploaded file directly to source.bin (enforcing the 30 MiB cap),
// computes its SHA-256 on the fly, and runs format parsing + chapter staging.
func (s *Service) CreateFromReader(ctx context.Context, opts CreateOptions, r io.Reader) (*model.ImportJob, error) {
	format, err := detectFormatFromFilename(opts.Filename)
	if err != nil {
		return nil, err
	}
	return s.createFromStream(ctx, opts, format, MaxUploadBytes, r)
}

// CreateFromText stages raw pasted text (enforcing the 5 MiB cap) and parses it into chapters.
func (s *Service) CreateFromText(ctx context.Context, opts CreateOptions, text string) (*model.ImportJob, error) {
	if int64(len(text)) > MaxPasteBytes {
		return nil, newImportError(ErrFileTooLarge, 413, "FILE_TOO_LARGE", "粘贴文本体积超过 5 MiB 上限")
	}
	if opts.Filename == "" {
		opts.Filename = "paste.txt"
	}
	if opts.Encoding == "" {
		opts.Encoding = "utf-8"
	}
	return s.createFromStream(ctx, opts, "paste", MaxPasteBytes, strings.NewReader(text))
}

func (s *Service) createFromStream(ctx context.Context, opts CreateOptions, format string, maxBytes int64, r io.Reader) (*model.ImportJob, error) {
	s.mu.Lock()
	_, _ = s.cleanupExpiredLocked()
	active, err := s.countActiveJobsLocked()
	if err != nil {
		s.mu.Unlock()
		return nil, err
	}
	if active >= s.maxActiveJobs {
		s.mu.Unlock()
		return nil, newImportError(ErrTooManyActiveJobs, 429, "TOO_MANY_IMPORT_JOBS", fmt.Sprintf("同时活跃的导入任务已达上限 (%d)，请先提交或取消旧任务", s.maxActiveJobs))
	}

	jobID := newImportJobID()
	jobDir := filepath.Join(s.rootDir, jobID)
	chaptersDir := filepath.Join(jobDir, "chapters")
	if err := os.MkdirAll(chaptersDir, 0700); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	s.mu.Unlock()

	cleanupOnErr := func() {
		_ = os.RemoveAll(jobDir)
	}

	sourcePath := filepath.Join(jobDir, "source.bin")
	written, shaHex, err := writeBoundedSource(sourcePath, r, maxBytes)
	if err != nil {
		cleanupOnErr()
		return nil, err
	}

	now := s.now()
	targetMode := opts.TargetMode
	if targetMode == "" {
		targetMode = "create_new"
	}
	splitStrategy := normalizeSplitStrategy(opts.SplitStrategy)
	if splitStrategy == "" {
		splitStrategy = "auto"
	}

	dj := &diskJob{
		ImportJob: model.ImportJob{
			ID:            jobID,
			Status:        model.ImportStatusUploaded,
			Filename:      filepath.Base(opts.Filename),
			Format:        format,
			SourceSize:    written,
			SourceSHA256:  shaHex,
			SplitStrategy: splitStrategy,
			CustomRegex:   opts.CustomRegex,
			MaxChunkWords: opts.MaxChunkWords,
			TargetMode:    targetMode,
			TargetNovelID: opts.TargetNovelID,
			Title:         sanitizeTitle(opts.Title),
			Chapters:      []model.ImportChapterEntry{},
			CreatedAt:     now,
			ExpiresAt:     now.Add(s.ttl),
		},
	}
	if dj.Title == "" {
		dj.Title = defaultTitleFromFilename(opts.Filename)
	}

	if err := s.parseIntoDiskJob(ctx, jobDir, sourcePath, opts.Encoding, dj); err != nil {
		// Persist failed job state for inspection, or clean up security-rejected archives?
		// Keep failed status on disk only if not a pre-validation fatal rejection; for security/format errors return the error clearly.
		dj.Status = model.ImportStatusFailed
		dj.Error = err.Error()
		_ = s.saveDiskJob(jobDir, dj)
		return nil, err
	}

	if err := s.saveDiskJob(jobDir, dj); err != nil {
		cleanupOnErr()
		return nil, err
	}
	return cloneJobWithFiles(dj, chaptersDir), nil
}

// GetJob loads a staged job and returns a paginated slice of its chapter entries.
// When page <= 0 and pageSize <= 0, all chapters are returned.
func (s *Service) GetJob(jobID string, page, pageSize int) (*model.ImportJob, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	dj, jobDir, err := s.loadDiskJobLocked(jobID)
	if err != nil {
		return nil, err
	}
	out := cloneJobWithFiles(dj, filepath.Join(jobDir, "chapters"))
	out.TotalChapters = len(out.Chapters)

	if page > 0 || pageSize > 0 {
		if page <= 0 {
			page = 1
		}
		if pageSize <= 0 {
			pageSize = 100
		}
		start := (page - 1) * pageSize
		if start >= len(out.Chapters) {
			out.Chapters = []model.ImportChapterEntry{}
		} else {
			end := start + pageSize
			if end > len(out.Chapters) {
				end = len(out.Chapters)
			}
			out.Chapters = append([]model.ImportChapterEntry(nil), out.Chapters[start:end]...)
		}
	}
	return out, nil
}

// GetChapterContent reads the full UTF-8/LF text of a single staged chapter on demand from disk.
func (s *Service) GetChapterContent(jobID string, index int) (model.ImportChapterEntry, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	dj, jobDir, err := s.loadDiskJobLocked(jobID)
	if err != nil {
		return model.ImportChapterEntry{}, "", err
	}
	if index < 0 || index >= len(dj.Chapters) || index >= len(dj.ChapterFiles) {
		return model.ImportChapterEntry{}, "", newImportError(ErrChapterNotFound, 404, "CHAPTER_NOT_FOUND", fmt.Sprintf("预览章节索引 %d 不存在", index))
	}
	entry := dj.Chapters[index]
	filePath := filepath.Join(jobDir, "chapters", dj.ChapterFiles[index])
	entry.FilePath = filePath

	raw, err := os.ReadFile(filePath)
	if err != nil {
		return model.ImportChapterEntry{}, "", err
	}
	return entry, string(raw), nil
}

// Reparse re-runs encoding decoding and chapter splitting from the staged source.bin without re-uploading.
func (s *Service) Reparse(ctx context.Context, jobID string, opts ReparseOptions) (*model.ImportJob, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	dj, jobDir, err := s.loadDiskJobLocked(jobID)
	if err != nil {
		return nil, err
	}
	sourcePath := filepath.Join(jobDir, "source.bin")
	if _, err := os.Stat(sourcePath); err != nil {
		return nil, newImportError(ErrInvalidOperation, 400, "SOURCE_MISSING", "原始上传文件已清理，无法重新解析")
	}

	if opts.SplitStrategy != "" {
		dj.SplitStrategy = normalizeSplitStrategy(opts.SplitStrategy)
	}
	if opts.SplitStrategy == "custom" || opts.CustomRegex != "" {
		dj.CustomRegex = opts.CustomRegex
	}
	if opts.MaxChunkWords > 0 {
		dj.MaxChunkWords = opts.MaxChunkWords
	}

	encOverride := opts.Encoding
	if encOverride == "" && dj.Status != model.ImportStatusEncodingConfirm && dj.DetectedEncoding != "" && dj.DetectedEncoding != "unknown" {
		// Preserve previously detected encoding when only changing split strategy.
		encOverride = dj.DetectedEncoding
	}

	if err := s.parseIntoDiskJob(ctx, jobDir, sourcePath, encOverride, dj); err != nil {
		dj.Status = model.ImportStatusFailed
		dj.Error = err.Error()
		_ = s.saveDiskJob(jobDir, dj)
		return nil, err
	}

	dj.ExpiresAt = s.now().Add(s.ttl)
	if err := s.saveDiskJob(jobDir, dj); err != nil {
		return nil, err
	}
	return cloneJobWithFiles(dj, filepath.Join(jobDir, "chapters")), nil
}

// PatchChapter applies manual preview adjustments (merge_prev, split_at, exclude, include, rename)
// directly to the staging directory and manifest.
func (s *Service) PatchChapter(jobID string, req PatchChapterRequest) (*model.ImportJob, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	dj, jobDir, err := s.loadDiskJobLocked(jobID)
	if err != nil {
		return nil, err
	}
	if dj.Status != model.ImportStatusPreviewReady {
		return nil, newImportError(ErrInvalidOperation, 400, "INVALID_STATE", fmt.Sprintf("当前状态 (%s) 不允许修改分章", dj.Status))
	}
	if req.Index < 0 || req.Index >= len(dj.Chapters) {
		return nil, newImportError(ErrChapterNotFound, 404, "CHAPTER_NOT_FOUND", fmt.Sprintf("章节索引 %d 超出范围", req.Index))
	}

	chaptersDir := filepath.Join(jobDir, "chapters")

	switch strings.ToLower(strings.TrimSpace(req.Op)) {
	case "merge_prev":
		if req.Index == 0 {
			return nil, newImportError(ErrInvalidOperation, 400, "CANNOT_MERGE_FIRST", "第一章无法向前合并")
		}
		prevPath := filepath.Join(chaptersDir, dj.ChapterFiles[req.Index-1])
		curPath := filepath.Join(chaptersDir, dj.ChapterFiles[req.Index])
		prevRaw, err := os.ReadFile(prevPath)
		if err != nil {
			return nil, err
		}
		curRaw, err := os.ReadFile(curPath)
		if err != nil {
			return nil, err
		}
		merged := strings.TrimSpace(string(prevRaw))
		curText := strings.TrimSpace(string(curRaw))
		if curText != "" {
			if merged != "" {
				merged += "\n\n" + curText
			} else {
				merged = curText
			}
		}
		if err := writeFileAtomic(prevPath, []byte(merged), 0600); err != nil {
			return nil, err
		}
		_ = os.Remove(curPath)

		prev := &dj.Chapters[req.Index-1]
		prev.WordCount = CountWords(merged)
		prev.Preview = BuildPreview(merged, ChapterPreviewRunes)

		dj.Chapters = append(dj.Chapters[:req.Index], dj.Chapters[req.Index+1:]...)
		dj.ChapterFiles = append(dj.ChapterFiles[:req.Index], dj.ChapterFiles[req.Index+1:]...)

	case "split_at":
		curPath := filepath.Join(chaptersDir, dj.ChapterFiles[req.Index])
		curRaw, err := os.ReadFile(curPath)
		if err != nil {
			return nil, err
		}
		lines := strings.Split(normalizeLineEndings(string(curRaw)), "\n")
		if req.LineNo < 1 || req.LineNo >= len(lines) {
			return nil, newImportError(ErrInvalidOperation, 400, "INVALID_SPLIT_LINE", fmt.Sprintf("拆分行号 %d 无效（有效范围 1..%d）", req.LineNo, len(lines)-1))
		}
		firstPart := strings.TrimSpace(strings.Join(lines[:req.LineNo], "\n"))
		secondPart := strings.TrimSpace(strings.Join(lines[req.LineNo:], "\n"))

		if err := writeFileAtomic(curPath, []byte(firstPart), 0600); err != nil {
			return nil, err
		}

		newFileName := nextUniqueStageFile(dj.ChapterFiles)
		newPath := filepath.Join(chaptersDir, newFileName)
		if err := writeFileAtomic(newPath, []byte(secondPart), 0600); err != nil {
			return nil, err
		}

		orig := &dj.Chapters[req.Index]
		orig.WordCount = CountWords(firstPart)
		orig.Preview = BuildPreview(firstPart, ChapterPreviewRunes)

		newTitle := orig.Title + " (续)"
		if req.Title != nil && sanitizeTitle(*req.Title) != "" {
			newTitle = sanitizeTitle(*req.Title)
		}
		newEntry := model.ImportChapterEntry{
			Volume:    orig.Volume,
			Title:     newTitle,
			WordCount: CountWords(secondPart),
			Preview:   BuildPreview(secondPart, ChapterPreviewRunes),
			FilePath:  newPath,
		}

		insertAt := req.Index + 1
		dj.Chapters = append(dj.Chapters, model.ImportChapterEntry{})
		copy(dj.Chapters[insertAt+1:], dj.Chapters[insertAt:])
		dj.Chapters[insertAt] = newEntry

		dj.ChapterFiles = append(dj.ChapterFiles, "")
		copy(dj.ChapterFiles[insertAt+1:], dj.ChapterFiles[insertAt:])
		dj.ChapterFiles[insertAt] = newFileName

	case "exclude":
		dj.Chapters[req.Index].Excluded = true

	case "include":
		dj.Chapters[req.Index].Excluded = false

	case "rename":
		if req.Title != nil {
			cleaned := sanitizeTitle(*req.Title)
			if cleaned == "" {
				return nil, newImportError(ErrInvalidOperation, 400, "EMPTY_TITLE", "章节标题不能为空")
			}
			dj.Chapters[req.Index].Title = cleaned
		}
		if req.Volume != nil {
			dj.Chapters[req.Index].Volume = sanitizeTitle(*req.Volume)
		}

	default:
		return nil, newImportError(ErrInvalidOperation, 400, "UNKNOWN_PATCH_OP", fmt.Sprintf("不支持的章节操作: %s", req.Op))
	}

	reindexAndRecalc(dj)
	dj.ExpiresAt = s.now().Add(s.ttl)
	if err := s.saveDiskJob(jobDir, dj); err != nil {
		return nil, err
	}
	return cloneJobWithFiles(dj, chaptersDir), nil
}

// IterIncludedChapters streams all non-excluded staged chapters sequentially from disk (O(1) memory).
func (s *Service) IterIncludedChapters(jobID string, fn func(entry model.ImportChapterEntry, content string) error) error {
	s.mu.Lock()
	dj, jobDir, err := s.loadDiskJobLocked(jobID)
	if err != nil {
		s.mu.Unlock()
		return err
	}
	chapters := append([]model.ImportChapterEntry(nil), dj.Chapters...)
	files := append([]string(nil), dj.ChapterFiles...)
	chaptersDir := filepath.Join(jobDir, "chapters")
	s.mu.Unlock()

	for i, ch := range chapters {
		if ch.Excluded {
			continue
		}
		fp := filepath.Join(chaptersDir, files[i])
		ch.FilePath = fp
		raw, err := os.ReadFile(fp)
		if err != nil {
			return err
		}
		if err := fn(ch, string(raw)); err != nil {
			return err
		}
	}
	return nil
}

// MarkCommitted transitions the job to committed state and immediately removes source.bin to free disk space.
func (s *Service) MarkCommitted(jobID, novelID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	dj, jobDir, err := s.loadDiskJobLocked(jobID)
	if err != nil {
		return err
	}
	dj.Status = model.ImportStatusCommitted
	dj.CommittedNovelID = novelID
	_ = os.Remove(filepath.Join(jobDir, "source.bin"))
	return s.saveDiskJob(jobDir, dj)
}

// DeleteJob cancels and immediately deletes the entire staging directory for jobID.
func (s *Service) DeleteJob(jobID string) error {
	if !jobIDRe.MatchString(jobID) {
		return newImportError(ErrJobNotFound, 404, "JOB_NOT_FOUND", "无效的导入任务 ID")
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	jobDir := filepath.Join(s.rootDir, jobID)
	if _, err := os.Stat(jobDir); errors.Is(err, os.ErrNotExist) {
		return newImportError(ErrJobNotFound, 404, "JOB_NOT_FOUND", "导入任务不存在")
	}
	return os.RemoveAll(jobDir)
}

// CleanupExpired deletes all staging directories whose ExpiresAt has passed.
func (s *Service) CleanupExpired() (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cleanupExpiredLocked()
}

// StartCleanupLoop periodically cleans expired staging directories until ctx is cancelled.
func (s *Service) StartCleanupLoop(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		interval = 15 * time.Minute
	}
	_, _ = s.CleanupExpired()
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				_, _ = s.CleanupExpired()
			}
		}
	}()
}

// ComputeIdempotencyKey computes the deterministic key per Section 4.4:
// imp_<sha256(source_bytes)[:16]>_<sha256(target_novel_id+split_rule)[:8]>.
func ComputeIdempotencyKey(job *model.ImportJob, targetNovelID string) string {
	srcPrefix := job.SourceSHA256
	if len(srcPrefix) > 16 {
		srcPrefix = srcPrefix[:16]
	}
	ruleSum := sha256.Sum256([]byte(targetNovelID + "|" + job.SplitStrategy + "|" + job.CustomRegex))
	rulePrefix := hex.EncodeToString(ruleSum[:])[:8]
	return fmt.Sprintf("imp_%s_%s", srcPrefix, rulePrefix)
}

func (s *Service) parseIntoDiskJob(ctx context.Context, jobDir, sourcePath, encOverride string, dj *diskJob) error {
	chaptersDir := filepath.Join(jobDir, "chapters")
	if err := clearDir(chaptersDir); err != nil {
		return err
	}

	sink := &stagingSink{chaptersDir: chaptersDir}
	parseOpts := ParseOptions{
		Filename:      dj.Filename,
		Format:        dj.Format,
		Encoding:      encOverride,
		SplitStrategy: dj.SplitStrategy,
		CustomRegex:   dj.CustomRegex,
		MaxChunkWords: dj.MaxChunkWords,
	}

	var meta ParseMeta
	var err error
	switch dj.Format {
	case "txt", "md", "paste":
		meta, err = ParseTextFile(ctx, sourcePath, parseOpts, sink)
	case "epub":
		meta, err = ParseEPUBFile(ctx, sourcePath, parseOpts, sink)
	case "docx":
		meta, err = ParseDOCXFile(ctx, sourcePath, parseOpts, sink)
	case "zip":
		meta, err = ParseZIPFile(ctx, sourcePath, parseOpts, sink)
	default:
		return newImportError(ErrUnsupportedFormat, 400, "UNSUPPORTED_FORMAT", fmt.Sprintf("不支持的导入格式: %s", dj.Format))
	}
	if err != nil {
		return err
	}

	dj.DetectedEncoding = meta.DetectedEncoding
	dj.EncodingConf = meta.EncodingConf
	dj.EncodingPreviews = meta.EncodingPreviews
	if meta.EffectiveSplit != "" {
		dj.SplitStrategy = meta.EffectiveSplit
	}
	if meta.Title != "" && (dj.Title == "" || dj.Title == defaultTitleFromFilename(dj.Filename)) {
		dj.Title = meta.Title
	}
	if meta.Author != "" {
		dj.Author = meta.Author
	}
	if meta.Premise != "" {
		dj.Premise = meta.Premise
	}
	if len(meta.Tags) > 0 {
		dj.Tags = meta.Tags
	}

	if meta.NeedsConfirm {
		_ = sink.Reset()
		dj.Status = model.ImportStatusEncodingConfirm
		dj.Chapters = []model.ImportChapterEntry{}
		dj.ChapterFiles = nil
		dj.TotalChapters = 0
		dj.TotalWords = 0
		dj.Error = ""
		return nil
	}

	dj.Chapters = sink.entries
	dj.ChapterFiles = sink.files
	if dj.Chapters == nil {
		dj.Chapters = []model.ImportChapterEntry{}
	}
	reindexAndRecalc(dj)
	dj.Status = model.ImportStatusPreviewReady
	dj.Error = ""
	return nil
}

type stagingSink struct {
	chaptersDir string
	nextSeq     int
	entries     []model.ImportChapterEntry
	files       []string
}

func (s *stagingSink) Emit(ch RawChapter) error {
	s.nextSeq++
	fileName := fmt.Sprintf("%06d.md", s.nextSeq)
	filePath := filepath.Join(s.chaptersDir, fileName)

	body := strings.TrimSpace(normalizeLineEndings(ch.Content))
	if err := writeFileAtomic(filePath, []byte(body), 0600); err != nil {
		return err
	}

	title := sanitizeTitle(ch.Title)
	if title == "" {
		title = fmt.Sprintf("第 %d 章", len(s.entries)+1)
	}
	var warns []string
	if ch.IsProloguePreamble {
		warns = []string{WarningProloguePreamble}
	}

	entry := model.ImportChapterEntry{
		Index:     len(s.entries),
		Volume:    sanitizeTitle(ch.Volume),
		Title:     title,
		WordCount: CountWords(body),
		Preview:   BuildPreview(body, ChapterPreviewRunes),
		Warnings:  warns,
		FilePath:  filePath,
	}
	s.entries = append(s.entries, entry)
	s.files = append(s.files, fileName)
	return nil
}

func (s *stagingSink) Reset() error {
	s.nextSeq = 0
	s.entries = nil
	s.files = nil
	return clearDir(s.chaptersDir)
}

func reindexAndRecalc(dj *diskJob) {
	totalWords := 0
	for i := range dj.Chapters {
		dj.Chapters[i].Index = i
		if !dj.Chapters[i].Excluded {
			totalWords += dj.Chapters[i].WordCount
		}
	}
	DiagnoseChapters(dj.Chapters)
	dj.TotalWords = totalWords
	dj.TotalChapters = len(dj.Chapters)
}

func (s *Service) loadDiskJobLocked(jobID string) (*diskJob, string, error) {
	if !jobIDRe.MatchString(jobID) {
		return nil, "", newImportError(ErrJobNotFound, 404, "JOB_NOT_FOUND", "无效的导入任务 ID")
	}
	jobDir := filepath.Join(s.rootDir, jobID)
	raw, err := os.ReadFile(filepath.Join(jobDir, "job.json"))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, "", newImportError(ErrJobNotFound, 404, "JOB_NOT_FOUND", "导入任务不存在")
		}
		return nil, "", err
	}
	var dj diskJob
	if err := json.Unmarshal(raw, &dj); err != nil {
		return nil, "", err
	}
	if !dj.ExpiresAt.IsZero() && s.now().After(dj.ExpiresAt) &&
		dj.Status != model.ImportStatusCommitted && dj.Status != model.ImportStatusCompleted {
		_ = os.RemoveAll(jobDir)
		return nil, "", newImportError(ErrJobExpired, 410, "JOB_EXPIRED", "导入预览已过期，请重新上传")
	}
	return &dj, jobDir, nil
}

func (s *Service) saveDiskJob(jobDir string, dj *diskJob) error {
	b, err := json.MarshalIndent(dj, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(jobDir, "job.json"), b, 0600)
}

func (s *Service) cleanupExpiredLocked() (int, error) {
	entries, err := os.ReadDir(s.rootDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, err
	}
	now := s.now()
	removed := 0
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		jobDir := filepath.Join(s.rootDir, e.Name())
		raw, rerr := os.ReadFile(filepath.Join(jobDir, "job.json"))
		if rerr != nil {
			// Clean orphan directory without job.json if older than TTL.
			if info, serr := e.Info(); serr == nil && now.Sub(info.ModTime()) > s.ttl {
				_ = os.RemoveAll(jobDir)
				removed++
			}
			continue
		}
		var dj diskJob
		if jerr := json.Unmarshal(raw, &dj); jerr != nil {
			_ = os.RemoveAll(jobDir)
			removed++
			continue
		}
		if !dj.ExpiresAt.IsZero() && now.After(dj.ExpiresAt) {
			_ = os.RemoveAll(jobDir)
			removed++
		}
	}
	return removed, nil
}

func (s *Service) countActiveJobsLocked() (int, error) {
	entries, err := os.ReadDir(s.rootDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, err
	}
	active := 0
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		raw, rerr := os.ReadFile(filepath.Join(s.rootDir, e.Name(), "job.json"))
		if rerr != nil {
			continue
		}
		var dj diskJob
		if jerr := json.Unmarshal(raw, &dj); jerr != nil {
			continue
		}
		switch dj.Status {
		case model.ImportStatusCompleted, model.ImportStatusCancelled, model.ImportStatusExpired, model.ImportStatusFailed:
			continue
		default:
			active++
		}
	}
	return active, nil
}

func cloneJobWithFiles(dj *diskJob, chaptersDir string) *model.ImportJob {
	out := dj.ImportJob
	out.Chapters = make([]model.ImportChapterEntry, len(dj.Chapters))
	for i, ch := range dj.Chapters {
		if i < len(dj.ChapterFiles) && dj.ChapterFiles[i] != "" {
			ch.FilePath = filepath.Join(chaptersDir, dj.ChapterFiles[i])
		}
		if len(ch.Warnings) > 0 {
			ch.Warnings = append([]string(nil), ch.Warnings...)
		}
		out.Chapters[i] = ch
	}
	if len(dj.EncodingPreviews) > 0 {
		out.EncodingPreviews = make(map[string]string, len(dj.EncodingPreviews))
		for k, v := range dj.EncodingPreviews {
			out.EncodingPreviews[k] = v
		}
	}
	if len(dj.Tags) > 0 {
		out.Tags = append([]string(nil), dj.Tags...)
	}
	out.TotalChapters = len(out.Chapters)
	return &out
}

func detectFormatFromFilename(filename string) (string, error) {
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(filename)))
	switch ext {
	case ".txt":
		return "txt", nil
	case ".md", ".markdown":
		return "md", nil
	case ".epub":
		return "epub", nil
	case ".docx":
		return "docx", nil
	case ".zip":
		return "zip", nil
	default:
		return "", newImportError(ErrUnsupportedFormat, 400, "UNSUPPORTED_FORMAT", fmt.Sprintf("不支持的文件扩展名: %s（支持 .txt/.md/.epub/.docx/.zip）", ext))
	}
}

func defaultTitleFromFilename(filename string) string {
	base := filepath.Base(strings.TrimSpace(filename))
	if base == "" || base == "." || base == string(filepath.Separator) {
		return "未命名导入作品"
	}
	ext := filepath.Ext(base)
	title := sanitizeTitle(strings.TrimSuffix(base, ext))
	if title == "" {
		return "未命名导入作品"
	}
	return title
}

func writeBoundedSource(dstPath string, r io.Reader, maxBytes int64) (int64, string, error) {
	tmpPath := dstPath + ".tmp"
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return 0, "", err
	}
	hasher := sha256.New()
	mw := io.MultiWriter(f, hasher)

	n, copyErr := io.Copy(mw, io.LimitReader(r, maxBytes+1))
	syncErr := f.Sync()
	closeErr := f.Close()
	if copyErr != nil {
		_ = os.Remove(tmpPath)
		return 0, "", copyErr
	}
	if n > maxBytes {
		_ = os.Remove(tmpPath)
		return 0, "", newImportError(ErrFileTooLarge, 413, "FILE_TOO_LARGE", fmt.Sprintf("上传文件体积超过安全上限 (%d MiB)", maxBytes/(1024*1024)))
	}
	if syncErr != nil {
		_ = os.Remove(tmpPath)
		return 0, "", syncErr
	}
	if closeErr != nil {
		_ = os.Remove(tmpPath)
		return 0, "", closeErr
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		_ = os.Remove(tmpPath)
		return 0, "", err
	}
	return n, hex.EncodeToString(hasher.Sum(nil)), nil
}

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

func clearDir(dir string) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if err := os.RemoveAll(filepath.Join(dir, e.Name())); err != nil {
			return err
		}
	}
	return nil
}

func nextUniqueStageFile(existing []string) string {
	used := make(map[string]bool, len(existing))
	for _, f := range existing {
		used[f] = true
	}
	for seq := len(existing) + 1; ; seq++ {
		cand := fmt.Sprintf("%06d.md", seq)
		if !used[cand] {
			return cand
		}
	}
}

func newImportJobID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "imp-" + hex.EncodeToString(b[:])
}
