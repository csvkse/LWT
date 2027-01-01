package download

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/processor"
	"linuxwebtool.local/resource-hub/internal/provider"
	"linuxwebtool.local/resource-hub/internal/security"
	"linuxwebtool.local/resource-hub/internal/storage"
)

// CanTransition enforces the download task state machine.
func CanTransition(from, to domain.DownloadState) bool {
	if from == to {
		return true
	}
	if from.IsTerminal() {
		return false
	}
	switch from {
	case domain.StateQueued:
		return to == domain.StateResolving || to == domain.StatePaused || to == domain.StateCancelled || to == domain.StateFailed
	case domain.StateResolving:
		return to == domain.StateDownloading || to == domain.StatePaused || to == domain.StateFailed || to == domain.StateCancelled
	case domain.StateDownloading:
		return to == domain.StateVerifying || to == domain.StatePaused || to == domain.StateFailed || to == domain.StateCancelled
	case domain.StateVerifying:
		return to == domain.StateProcessing || to == domain.StateCompleted || to == domain.StateFailed || to == domain.StateCancelled
	case domain.StateProcessing:
		return to == domain.StateCompleted || to == domain.StateFailed || to == domain.StateCancelled
	case domain.StatePaused:
		return to == domain.StateQueued || to == domain.StateCancelled
	case domain.StateFailed:
		return to == domain.StateQueued || to == domain.StateCancelled
	default:
		return false
	}
}

type EnqueueRequest struct {
	ResourceID     string                 `json:"resourceId"`
	FormatID       string                 `json:"formatId"`
	Options        domain.DownloadOptions `json:"options"`
	IdempotencyKey string                 `json:"idempotencyKey"`
}

type Engine struct {
	store    *storage.Store
	registry *provider.Registry
	rc       provider.RuntimeContext

	mu          sync.Mutex
	running     int
	hostRunning map[string]int
	cancels     map[string]context.CancelFunc
	stopCh      chan struct{}
	wakeCh      chan struct{}
	wg          sync.WaitGroup
	started     bool
}

func NewEngine(store *storage.Store, registry *provider.Registry, rc provider.RuntimeContext) *Engine {
	return &Engine{
		store:       store,
		registry:    registry,
		rc:          rc,
		hostRunning: make(map[string]int),
		cancels:     make(map[string]context.CancelFunc),
		stopCh:      make(chan struct{}),
		wakeCh:      make(chan struct{}, 32),
	}
}

// RecoverOnStartup reconciles interrupted in-flight tasks while preserving manually paused tasks.
func (e *Engine) RecoverOnStartup() (int, error) {
	tasks := e.store.ListTasks()
	recovered := 0
	for _, t := range tasks {
		switch t.State {
		case domain.StateResolving, domain.StateDownloading, domain.StateVerifying, domain.StateProcessing:
			_, err := e.store.UpdateTaskVersioned(t.ID, t.Version, func(cur *domain.DownloadTask) error {
				cur.State = domain.StateQueued
				cur.ErrorCode = ""
				cur.ErrorMessage = "服务重启后自动恢复排队"
				return nil
			})
			if err != nil {
				return recovered, err
			}
			recovered++
		case domain.StatePaused:
			// Explicitly preserve manual pauses across restart.
		}
	}
	return recovered, nil
}

func (e *Engine) Start() {
	e.mu.Lock()
	if e.started {
		e.mu.Unlock()
		return
	}
	e.started = true
	e.mu.Unlock()

	e.wg.Add(1)
	go e.loop()
	e.signal()
}

func (e *Engine) Stop() {
	e.mu.Lock()
	if !e.started {
		e.mu.Unlock()
		return
	}
	e.started = false
	close(e.stopCh)
	for _, cancel := range e.cancels {
		cancel()
	}
	e.mu.Unlock()
	e.wg.Wait()
}

func (e *Engine) signal() {
	select {
	case e.wakeCh <- struct{}{}:
	default:
	}
}

func downloadAllowed(info domain.ProviderInfo) bool {
	return info.Enabled && slices.Contains(info.Capabilities, domain.CapDownload) && slices.Contains([]domain.RightsStatus{domain.RightsLicensed, domain.RightsOpenAccess, domain.RightsPublicDomain}, info.RightsStatus)
}
func (e *Engine) Enqueue(ctx context.Context, req EnqueueRequest) (*domain.DownloadTask, bool, error) {
	sourceID, externalID, ok := provider.ParseResourceID(req.ResourceID)
	if !ok {
		return nil, false, domain.ErrBadRequest("INVALID_RESOURCE_ID", "resourceId 格式非法")
	}
	prov, ok := e.registry.Get(sourceID)
	if !ok {
		return nil, false, domain.ErrNotFound("SOURCE_NOT_FOUND", "所属来源不存在")
	}
	if !downloadAllowed(prov.Info()) {
		return nil, false, domain.ErrForbidden("DOWNLOAD_FORBIDDEN", "来源未启用或无下载授权")
	}
	res, err := prov.Detail(ctx, externalID)
	if err != nil {
		return nil, false, err
	}

	settings := e.store.GetSettings()
	opts := req.Options
	if !opts.ExportUTF8 && !opts.KeepOriginal {
		opts.ExportUTF8 = settings.DefaultExportUTF8
		opts.KeepOriginal = settings.KeepOriginal
	}

	fmtID := req.FormatID
	if fmtID == "" && len(res.Formats) > 0 {
		fmtID = res.Formats[0].FormatID
	}

	if res.RightsStatus == domain.RightsUnknown || !slices.ContainsFunc(res.Formats, func(f domain.Format) bool { return f.FormatID == fmtID && f.Downloadable }) {
		return nil, false, domain.ErrForbidden("FORMAT_FORBIDDEN", "所选格式不可下载")
	}
	if fmtID == "pdf" {
		opts.KeepOriginal = true
		opts.ExportUTF8 = false
	}
	task := &domain.DownloadTask{
		ID:             newTaskID("dl"),
		IdempotencyKey: strings.TrimSpace(req.IdempotencyKey),
		ResourceID:     res.ID,
		SourceID:       res.SourceID,
		ExternalID:     res.ExternalID,
		FormatID:       fmtID,
		Title:          res.Title,
		Authors:        res.Authors,
		Edition:        res.Edition,
		License:        res.License,
		DetailURL:      res.DetailURL,
		Options:        opts,
		State:          domain.StateQueued,
	}
	saved, created, err := e.store.CreateOrGetTask(task)
	if err != nil {
		return nil, false, err
	}
	if created {
		e.signal()
	}
	return saved, created, nil
}

func (e *Engine) Pause(id string) (*domain.DownloadTask, error) {
	cur, ok := e.store.GetTask(id)
	if !ok {
		return nil, domain.ErrNotFound("TASK_NOT_FOUND", "下载任务不存在")
	}
	if !CanTransition(cur.State, domain.StatePaused) {
		return nil, domain.ErrConflict("INVALID_STATE_TRANSITION",
			fmt.Sprintf("当前状态 %s 不允许暂停", cur.State))
	}
	updated, err := e.store.UpdateTaskVersioned(id, cur.Version, func(t *domain.DownloadTask) error {
		if !CanTransition(t.State, domain.StatePaused) {
			return domain.ErrConflict("INVALID_STATE_TRANSITION", fmt.Sprintf("当前状态 %s 不允许暂停", t.State))
		}
		t.State = domain.StatePaused
		return nil
	})
	if err != nil {
		return nil, err
	}
	e.cancelActive(id)
	return updated, nil
}

func (e *Engine) Resume(id string) (*domain.DownloadTask, error) {
	cur, ok := e.store.GetTask(id)
	if !ok {
		return nil, domain.ErrNotFound("TASK_NOT_FOUND", "下载任务不存在")
	}
	if cur.State != domain.StatePaused {
		return nil, domain.ErrConflict("INVALID_STATE_TRANSITION",
			fmt.Sprintf("仅 Paused 状态可恢复，当前状态为 %s", cur.State))
	}
	updated, err := e.store.UpdateTaskVersioned(id, cur.Version, func(t *domain.DownloadTask) error {
		if t.State != domain.StatePaused {
			return domain.ErrConflict("INVALID_STATE_TRANSITION", "状态已变更")
		}
		t.State = domain.StateQueued
		t.ErrorCode = ""
		t.ErrorMessage = ""
		return nil
	})
	if err != nil {
		return nil, err
	}
	e.signal()
	return updated, nil
}

func (e *Engine) Retry(id string) (*domain.DownloadTask, error) {
	cur, ok := e.store.GetTask(id)
	if !ok {
		return nil, domain.ErrNotFound("TASK_NOT_FOUND", "下载任务不存在")
	}
	if cur.State != domain.StateFailed && cur.State != domain.StatePaused {
		return nil, domain.ErrConflict("INVALID_STATE_TRANSITION",
			fmt.Sprintf("仅 Failed 或 Paused 状态可重试，当前状态为 %s", cur.State))
	}
	updated, err := e.store.UpdateTaskVersioned(id, cur.Version, func(t *domain.DownloadTask) error {
		t.State = domain.StateQueued
		t.Retries = 0
		t.ErrorCode = ""
		t.ErrorMessage = ""
		t.Retryable = false
		return nil
	})
	if err != nil {
		return nil, err
	}
	e.signal()
	return updated, nil
}

// CancelOrDelete cancels an active task or deletes a terminal/paused/failed task record.
// Registered final files are NEVER deleted.
func (e *Engine) CancelOrDelete(id string) error {
	cur, ok := e.store.GetTask(id)
	if !ok {
		return domain.ErrNotFound("TASK_NOT_FOUND", "下载任务不存在")
	}
	if !cur.State.IsTerminal() && cur.State != domain.StateFailed && cur.State != domain.StatePaused {
		_, err := e.store.UpdateTaskVersioned(id, cur.Version, func(t *domain.DownloadTask) error {
			t.State = domain.StateCancelled
			return nil
		})
		if err != nil {
			return err
		}
		e.cancelActive(id)
		return nil
	}
	// Clean partial temp file if any, but preserve all registered downloads/exports.
	if partPath, err := security.SafeJoin(e.store.Layout().Partial, id+".part"); err == nil {
		_ = os.Remove(partPath)
	}
	return e.store.DeleteTask(id)
}

func (e *Engine) cancelActive(id string) {
	e.mu.Lock()
	cancel, ok := e.cancels[id]
	e.mu.Unlock()
	if ok && cancel != nil {
		cancel()
	}
}

func (e *Engine) loop() {
	defer e.wg.Done()
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		e.dispatchAvailable()
		select {
		case <-e.stopCh:
			return
		case <-e.wakeCh:
		case <-ticker.C:
		}
	}
}

func (e *Engine) dispatchAvailable() {
	settings := e.store.GetSettings()
	maxGlobal := settings.MaxConcurrentGlobal
	if maxGlobal <= 0 {
		maxGlobal = 4
	}
	maxPerHost := settings.MaxConcurrentPerHost
	if maxPerHost <= 0 {
		maxPerHost = 2
	}

	for {
		e.mu.Lock()
		if e.running >= maxGlobal {
			e.mu.Unlock()
			return
		}
		e.mu.Unlock()

		claimed, err := e.store.ClaimNextQueuedTask(func(sourceID string) bool {
			e.mu.Lock()
			defer e.mu.Unlock()
			return e.hostRunning[sourceID] < maxPerHost
		})
		if err != nil || claimed == nil {
			return
		}

		ctx, cancel := context.WithCancel(context.Background())
		e.mu.Lock()
		e.running++
		e.hostRunning[claimed.SourceID]++
		e.cancels[claimed.ID] = cancel
		e.mu.Unlock()

		e.wg.Add(1)
		go func(task *domain.DownloadTask, tCtx context.Context) {
			defer e.wg.Done()
			defer func() {
				cancel()
				e.mu.Lock()
				e.running--
				e.hostRunning[task.SourceID]--
				delete(e.cancels, task.ID)
				e.mu.Unlock()
				e.signal()
			}()
			e.executeTask(tCtx, task)
		}(claimed, ctx)
	}
}

func (e *Engine) executeTask(ctx context.Context, task *domain.DownloadTask) {
	prov, ok := e.registry.Get(task.SourceID)
	if !ok {
		e.failTask(task, "SOURCE_NOT_FOUND", "所属来源已不存在", false)
		return
	}

	if !downloadAllowed(prov.Info()) {
		e.failTask(task, "DOWNLOAD_FORBIDDEN", "来源已停用或下载授权已撤销", false)
		return
	}
	// Step 1: Server-side Resolve -> DownloadPlan.
	plan, err := prov.Resolve(ctx, task.ExternalID, task.FormatID)
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		ae := domain.AsAppError(err)
		e.failTask(task, ae.Code, ae.Message, ae.Retryable)
		return
	}

	// Transition Resolving -> Downloading.
	task, err = e.store.UpdateTaskVersioned(task.ID, task.Version, func(t *domain.DownloadTask) error {
		if !CanTransition(t.State, domain.StateDownloading) {
			return domain.ErrConflict("INVALID_STATE_TRANSITION", "任务已被暂停或取消")
		}
		t.State = domain.StateDownloading
		if plan.ExpectedSize > 0 {
			t.TotalBytes = plan.ExpectedSize
		}
		return nil
	})
	if err != nil {
		return // stale version (e.g. paused/cancelled concurrently)
	}

	// Pre-flight disk & quota check.
	settings := e.store.GetSettings()
	if err := security.CheckFreeDiskSpace(e.store.Layout().Root, settings.MinFreeDiskBytes); err != nil {
		ae := domain.AsAppError(err)
		e.failTask(task, ae.Code, ae.Message, false)
		return
	}
	if settings.MaxStorageBytes > 0 && e.store.TotalStoredBytes() >= settings.MaxStorageBytes {
		e.failTask(task, "STORAGE_QUOTA_EXCEEDED", "本地存储已达到总容量上限", false)
		return
	}

	partPath, err := security.SafeJoin(e.store.Layout().Partial, task.ID+".part")
	if err != nil {
		e.failTask(task, "INVALID_PARTIAL_PATH", err.Error(), false)
		return
	}

	// Step 2: Execute plan with transient retries.
	var actualSize int64
	var etag, lastMod string
	switch plan.Kind {
	case "inline-text":
		data := []byte(plan.InlineText)
		if err := os.WriteFile(partPath, data, 0o640); err != nil {
			e.failTask(task, "WRITE_PARTIAL_FAILED", err.Error(), false)
			return
		}
		actualSize = int64(len(data))
	case "local-file":
		n, err := copyFileToPartial(ctx, plan.LocalPath, partPath, plan.MaxBytes)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			ae := domain.AsAppError(err)
			e.failTask(task, ae.Code, ae.Message, false)
			return
		}
		actualSize = n
	case "http":
		if settings.Aria2.Enabled {
			var dlErr error
			actualSize, dlErr = e.downloadViaAria2(ctx, task, settings.Aria2, plan, partPath)
			if dlErr != nil {
				if ctx.Err() != nil {
					return
				}
				ae := domain.AsAppError(dlErr)
				e.failTask(task, ae.Code, ae.Message, ae.Retryable)
				return
			}
			// Refresh task version after progress updates inside downloadViaAria2.
			if refreshed, ok := e.store.GetTask(task.ID); ok {
				task = refreshed
			}
			break
		}
		var dlErr error
		for attempt := 0; attempt <= 3; attempt++ {
			var retryAfter time.Duration
			actualSize, etag, lastMod, retryAfter, dlErr = e.downloadHTTPWithResume(ctx, task, plan, partPath)
			if dlErr == nil {
				break
			}
			if ctx.Err() != nil {
				return
			}
			ae := domain.AsAppError(dlErr)
			if !ae.Retryable || attempt == 3 {
				break
			}
			task, _ = e.store.UpdateTaskVersioned(task.ID, task.Version, func(t *domain.DownloadTask) error {
				t.Retries = attempt + 1
				t.ErrorMessage = fmt.Sprintf("临时错误，准备第 %d 次重试: %s", attempt+1, ae.Message)
				return nil
			})
			if task == nil {
				return
			}
			wait := retryAfter
			if wait <= 0 {
				wait = time.Duration(attempt+1) * 500 * time.Millisecond
			}
			if wait > 15*time.Second {
				wait = 15 * time.Second
			}
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
		}
		if dlErr != nil {
			ae := domain.AsAppError(dlErr)
			e.failTask(task, ae.Code, ae.Message, ae.Retryable)
			return
		}
	default:
		e.failTask(task, "UNSUPPORTED_PLAN", "不支持的下载计划类型", false)
		return
	}

	// Step 3: Verifying (size & SHA-256).
	task, err = e.store.UpdateTaskVersioned(task.ID, task.Version, func(t *domain.DownloadTask) error {
		if !CanTransition(t.State, domain.StateVerifying) {
			return domain.ErrConflict("INVALID_STATE_TRANSITION", "任务状态已变更")
		}
		t.State = domain.StateVerifying
		t.BytesDownloaded = actualSize
		if t.TotalBytes <= 0 {
			t.TotalBytes = actualSize
		}
		if etag != "" {
			t.ETag = etag
		}
		if lastMod != "" {
			t.LastModified = lastMod
		}
		return nil
	})
	if err != nil {
		return
	}

	if plan.MIME == "application/pdf" {
		f, openErr := os.Open(partPath)
		if openErr != nil {
			e.failTask(task, "PDF_READ_FAILED", "无法读取 PDF", true)
			return
		}
		var sig [5]byte
		_, readErr := io.ReadFull(f, sig[:])
		f.Close()
		if readErr != nil || string(sig[:]) != "%PDF-" {
			e.failTask(task, "INVALID_PDF", "文件头不符合 PDF 格式", false)
			return
		}
	}
	shaHex, verifiedSize, err := hashFile(partPath)
	if err != nil {
		e.failTask(task, "VERIFY_FAILED", err.Error(), false)
		return
	}
	if plan.ExpectedSize > 0 && verifiedSize != plan.ExpectedSize {
		e.failTask(task, "SIZE_MISMATCH",
			fmt.Sprintf("文件大小校验失败：期望 %d 字节，实际 %d 字节", plan.ExpectedSize, verifiedSize), true)
		return
	}
	if plan.ExpectedSHA != "" && !strings.EqualFold(shaHex, plan.ExpectedSHA) {
		e.failTask(task, "CHECKSUM_MISMATCH", "文件 SHA-256 摘要校验失败", true)
		return
	}

	// Step 4: Atomic publish to downloads/ (never overwrite existing files).
	targetName, finalPath, err := processor.AllocateUniquePath(e.store.Layout().Downloads, plan.Filename)
	if err != nil {
		e.failTask(task, "ALLOCATE_PATH_FAILED", err.Error(), false)
		return
	}
	if err := os.Rename(partPath, finalPath); err != nil {
		e.failTask(task, "ATOMIC_PUBLISH_FAILED", err.Error(), false)
		return
	}

	dupID := ""
	if existing, ok := e.store.FindFileBySHA256(shaHex, "original"); ok {
		dupID = existing.ID
	}
	relOrig, _ := filepath.Rel(e.store.Layout().Root, finalPath)
	origFile, err := e.store.SaveFile(domain.StoredFile{
		ID:            newTaskID("file"),
		TaskID:        task.ID,
		ResourceID:    task.ResourceID,
		SourceID:      task.SourceID,
		Title:         task.Title,
		Authors:       task.Authors,
		Edition:       task.Edition,
		License:       task.License,
		DetailURL:     task.DetailURL,
		Kind:          "original",
		Filename:      targetName,
		RelativePath:  filepath.ToSlash(relOrig),
		MIME:          plan.MIME,
		Encoding:      plan.Encoding,
		Size:          verifiedSize,
		SHA256:        shaHex,
		DuplicateOfID: dupID,
	})
	if err != nil {
		e.failTask(task, "SAVE_FILE_META_FAILED", err.Error(), false)
		return
	}

	// Step 5: Processing (UTF-8 export saved separately in exports/).
	var exportFileID string
	var needsConfirm bool
	if task.Options.ExportUTF8 {
		task, err = e.store.UpdateTaskVersioned(task.ID, task.Version, func(t *domain.DownloadTask) error {
			if !CanTransition(t.State, domain.StateProcessing) {
				return domain.ErrConflict("INVALID_STATE_TRANSITION", "任务状态已变更")
			}
			t.State = domain.StateProcessing
			t.OriginalFileID = origFile.ID
			return nil
		})
		if err != nil {
			return
		}

		charset := task.Options.PreferredCharset
		if charset == "" {
			charset = plan.Encoding
		}
		scriptMode := task.Options.ScriptConvert
		if scriptMode == "" {
			scriptMode = settings.DefaultScriptConvert
		}
		expOut, expErr := processor.ExportUTF8WithOptions(ctx, finalPath, e.store.Layout().Exports, e.store.Layout().Root, plan.Filename, charset, plan.MIME, scriptMode)
		if expErr == nil {
			if expOut.NeedsConfirm {
				needsConfirm = true
			} else {
				expDup := ""
				if existing, ok := e.store.FindFileBySHA256(expOut.SHA256, "export"); ok {
					expDup = existing.ID
				}
				expFile, saveErr := e.store.SaveFile(domain.StoredFile{
					ID:            newTaskID("file"),
					TaskID:        task.ID,
					ResourceID:    task.ResourceID,
					SourceID:      task.SourceID,
					Title:         task.Title,
					Authors:       task.Authors,
					Edition:       task.Edition,
					License:       task.License,
					DetailURL:     task.DetailURL,
					Kind:          "export",
					Filename:      expOut.Filename,
					RelativePath:  expOut.RelativePath,
					MIME:          "text/plain; charset=utf-8",
					Encoding:      "utf-8",
					Size:          expOut.Size,
					SHA256:        expOut.SHA256,
					DuplicateOfID: expDup,
				})
				if saveErr == nil {
					exportFileID = expFile.ID
				}
			}
		}
	}

	// Step 6: Completed.
	_, _ = e.store.UpdateTaskVersioned(task.ID, task.Version, func(t *domain.DownloadTask) error {
		if !CanTransition(t.State, domain.StateCompleted) {
			return domain.ErrConflict("INVALID_STATE_TRANSITION", "任务状态已变更")
		}
		t.State = domain.StateCompleted
		t.OriginalFileID = origFile.ID
		t.ExportFileID = exportFileID
		t.NeedsConfirm = needsConfirm
		t.ErrorCode = ""
		t.ErrorMessage = ""
		return nil
	})
}

func (e *Engine) downloadHTTPWithResume(ctx context.Context, task *domain.DownloadTask, plan domain.DownloadPlan, partPath string) (int64, string, string, time.Duration, error) {
	cfg, _ := e.registry.GetConfig(task.SourceID)
	client := e.rc.NewHTTPClient(cfg)

	var existingSize int64
	if info, err := os.Stat(partPath); err == nil {
		existingSize = info.Size()
	}

	canAttemptResume := existingSize > 0 && (task.ETag != "" || task.LastModified != "")

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, plan.URL, nil)
	if err != nil {
		return 0, "", "", 0, err
	}
	req.Header.Set("User-Agent", "LWT-ResourceHub/0.1")
	for k, v := range plan.Headers {
		req.Header.Set(k, v)
	}
	if canAttemptResume {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", existingSize))
		if task.ETag != "" {
			req.Header.Set("If-Range", task.ETag)
		} else if task.LastModified != "" {
			req.Header.Set("If-Range", task.LastModified)
		}
	}

	resp, err := client.Do(req)
	if err != nil {
		return 0, "", "", 0, domain.ErrUpstream("DOWNLOAD_HTTP_FAILED", "下载请求失败", true, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500 {
		ra := parseRetryAfter(resp.Header.Get("Retry-After"))
		return 0, "", "", ra, domain.ErrUpstream("DOWNLOAD_UPSTREAM_TRANSIENT",
			fmt.Sprintf("远端返回 HTTP %d", resp.StatusCode), true, nil)
	}

	respETag := strings.TrimSpace(resp.Header.Get("ETag"))
	respLastMod := strings.TrimSpace(resp.Header.Get("Last-Modified"))

	appendMode := false
	if canAttemptResume && resp.StatusCode == http.StatusPartialContent {
		if validateResumeHeaders(resp.Header, existingSize, task.ETag, task.LastModified) {
			appendMode = true
		}
	} else if resp.StatusCode != http.StatusOK {
		return 0, "", "", 0, domain.ErrUpstream("DOWNLOAD_HTTP_ERROR",
			fmt.Sprintf("远端返回非预期 HTTP %d", resp.StatusCode), false, nil)
	}

	// Persist ETag / Last-Modified early so a mid-download pause can resume later.
	if respETag != "" || respLastMod != "" {
		if updated, uerr := e.store.UpdateTaskVersioned(task.ID, task.Version, func(t *domain.DownloadTask) error {
			if respETag != "" {
				t.ETag = respETag
			}
			if respLastMod != "" {
				t.LastModified = respLastMod
			}
			if resp.ContentLength > 0 {
				if appendMode {
					t.TotalBytes = existingSize + resp.ContentLength
				} else {
					t.TotalBytes = resp.ContentLength
				}
			}
			return nil
		}); uerr == nil && updated != nil {
			*task = *updated
		}
	}

	flags := os.O_CREATE | os.O_WRONLY
	var written int64
	if appendMode {
		flags |= os.O_APPEND
		written = existingSize
	} else {
		flags |= os.O_TRUNC
		written = 0
	}

	f, err := os.OpenFile(partPath, flags, 0o640)
	if err != nil {
		return 0, "", "", 0, err
	}
	defer f.Close()

	maxBytes := plan.MaxBytes
	if maxBytes <= 0 {
		maxBytes = 100 * 1024 * 1024
	}
	buf := make([]byte, 32*1024)
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			written += int64(n)
			if written > maxBytes {
				return written, respETag, respLastMod, 0, domain.ErrBadRequest("FILE_TOO_LARGE", "文件体积超过允许上限")
			}
			if _, werr := f.Write(buf[:n]); werr != nil {
				return written, respETag, respLastMod, 0, werr
			}
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				break
			}
			return written, respETag, respLastMod, 0, domain.ErrUpstream("DOWNLOAD_STREAM_INTERRUPTED", "下载流中断", true, rerr)
		}
	}
	if err := f.Sync(); err != nil {
		return written, respETag, respLastMod, 0, err
	}
	return written, respETag, respLastMod, 0, nil
}

func validateResumeHeaders(h http.Header, expectedOffset int64, prevETag, prevLastMod string) bool {
	cr := strings.TrimSpace(h.Get("Content-Range"))
	if !strings.HasPrefix(cr, fmt.Sprintf("bytes %d-", expectedOffset)) {
		return false
	}
	if prevETag != "" {
		curETag := strings.TrimSpace(h.Get("ETag"))
		if curETag != "" && curETag != prevETag {
			return false
		}
	}
	if prevLastMod != "" {
		curLM := strings.TrimSpace(h.Get("Last-Modified"))
		if curLM != "" && curLM != prevLastMod {
			return false
		}
	}
	return true
}

func parseRetryAfter(val string) time.Duration {
	val = strings.TrimSpace(val)
	if val == "" {
		return 0
	}
	if secs, err := strconv.Atoi(val); err == nil && secs > 0 {
		return time.Duration(secs) * time.Second
	}
	if t, err := http.ParseTime(val); err == nil {
		if d := time.Until(t); d > 0 {
			return d
		}
	}
	return 0
}

func (e *Engine) failTask(task *domain.DownloadTask, code, msg string, retryable bool) {
	_, _ = e.store.UpdateTaskVersioned(task.ID, task.Version, func(t *domain.DownloadTask) error {
		if t.State.IsTerminal() || t.State == domain.StatePaused {
			return domain.ErrConflict("STALE_FAILURE", "任务已终结或暂停")
		}
		t.State = domain.StateFailed
		t.ErrorCode = code
		t.ErrorMessage = security.RedactText(msg)
		t.Retryable = retryable
		return nil
	})
}

func copyFileToPartial(ctx context.Context, srcPath, dstPath string, maxBytes int64) (int64, error) {
	in, err := os.Open(srcPath)
	if err != nil {
		return 0, domain.ErrNotFound("LOCAL_FILE_MISSING", "本地源文件不存在")
	}
	defer in.Close()
	out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o640)
	if err != nil {
		return 0, err
	}
	defer out.Close()

	if maxBytes <= 0 {
		maxBytes = 100 * 1024 * 1024
	}
	n, err := io.Copy(out, io.LimitReader(in, maxBytes+1))
	if err != nil {
		return 0, err
	}
	if n > maxBytes {
		return 0, domain.ErrBadRequest("FILE_TOO_LARGE", "本地文件超出大小限制")
	}
	if err := out.Sync(); err != nil {
		return 0, err
	}
	return n, nil
}

func hashFile(path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

func newTaskID(prefix string) string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return prefix + "-" + hex.EncodeToString(b[:])
}

func (e *Engine) downloadViaAria2(ctx context.Context, task *domain.DownloadTask, cfg domain.Aria2Settings, plan domain.DownloadPlan, partPath string) (int64, error) {
	// Strictly validate the server-generated HTTP plan before delegating to aria2.
	policy := security.NetworkPolicy{
		AllowedHosts:          plan.AllowedHosts,
		AllowHTTPForTest:      e.rc.AllowHTTPForTest,
		AllowPrivateIPForTest: e.rc.AllowPrivateIPForTest,
	}
	if _, err := security.ValidateURL(plan.URL, policy); err != nil {
		return 0, err
	}

	client := Aria2Client{
		AllowHTTPForTest:      e.rc.AllowHTTPForTest,
		AllowPrivateIPForTest: e.rc.AllowPrivateIPForTest,
	}
	gid, err := client.AddURI(ctx, cfg, plan, filepath.Dir(partPath), filepath.Base(partPath))
	if err != nil {
		return 0, err
	}

	pollInterval := 500 * time.Millisecond
	if e.rc.AllowHTTPForTest {
		pollInterval = 25 * time.Millisecond
	}
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()

	curVer := task.Version
	var lastBytes int64 = -1

	for {
		st, err := client.TellStatus(ctx, cfg, gid)
		if err != nil {
			if ctx.Err() != nil {
				rmCtx, rmCancel := context.WithTimeout(context.Background(), 3*time.Second)
				_ = client.ForceRemove(rmCtx, cfg, gid)
				rmCancel()
				return 0, ctx.Err()
			}
			return 0, err
		}

		if st.CompletedLength != lastBytes {
			lastBytes = st.CompletedLength
			if updated, uerr := e.store.UpdateTaskVersioned(task.ID, curVer, func(t *domain.DownloadTask) error {
				t.BytesDownloaded = st.CompletedLength
				if st.TotalLength > 0 {
					t.TotalBytes = st.TotalLength
				}
				return nil
			}); uerr == nil && updated != nil {
				curVer = updated.Version
			}
		}

		switch strings.ToLower(st.Status) {
		case "complete":
			info, statErr := os.Stat(partPath)
			if statErr != nil {
				return 0, domain.ErrUpstream("ARIA2_OUTPUT_MISSING", "aria2 报告完成但未在暂存目录找到下载文件", true, statErr)
			}
			maxBytes := plan.MaxBytes
			if maxBytes <= 0 {
				maxBytes = 100 * 1024 * 1024
			}
			if info.Size() > maxBytes {
				_ = os.Remove(partPath)
				return 0, domain.ErrBadRequest("FILE_TOO_LARGE", "aria2 下载文件超出大小限制")
			}
			return info.Size(), nil
		case "error", "removed":
			msg := st.ErrorMessage
			if msg == "" {
				msg = fmt.Sprintf("aria2 任务异常结束 (status=%s, code=%s)", st.Status, st.ErrorCode)
			}
			return 0, domain.ErrUpstream("ARIA2_DOWNLOAD_FAILED", msg, true, nil)
		}

		select {
		case <-ctx.Done():
			rmCtx, rmCancel := context.WithTimeout(context.Background(), 3*time.Second)
			_ = client.ForceRemove(rmCtx, cfg, gid)
			rmCancel()
			return 0, ctx.Err()
		case <-ticker.C:
		}
	}
}
