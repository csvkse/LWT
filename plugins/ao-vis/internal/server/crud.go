package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"ao-vis/internal/cli"
	"ao-vis/internal/lock"
)

type createItemReq struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Summary     string `json:"summary"`
	Description string `json:"description"`
	Content     string `json:"content"`
	Scope       string `json:"scope"`
}

type restoreItemReq struct {
	Version string `json:"version"`
	Scope   string `json:"scope"`
	Note    string `json:"note"`
}

func (s *Server) handleBookCreate(w http.ResponseWriter, r *http.Request) {
	s.handleDomainCreate(w, r, "books", "book")
}

func (s *Server) handlePromptCreate(w http.ResponseWriter, r *http.Request) {
	s.handleDomainCreate(w, r, "prompts", "prompt")
}

func (s *Server) handleDomainCreate(w http.ResponseWriter, r *http.Request, domain, kind string) {
	var body createItemReq
	if err := decodeJSONBody(w, r, &body); err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	body.ID = strings.TrimSpace(body.ID)
	body.Title = strings.TrimSpace(body.Title)
	body.Summary = strings.TrimSpace(body.Summary)
	if err := cli.ValidateID(kind, body.ID); err != nil {
		s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
		return
	}
	if body.Title == "" {
		body.Title = body.ID
	}
	if body.Summary == "" {
		body.Summary = body.Title
	}
	if strings.TrimSpace(body.Content) == "" {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, "content is required", nil)
		return
	}

	lk, err := s.locks.Acquire(r.Context(), lock.Key{Scope: "global", Kind: domain, ID: body.ID}, 5*time.Second)
	if err != nil {
		s.fail(w, http.StatusConflict, CodeLockTimeout, err.Error(), nil)
		return
	}
	defer lk.Release()

	tmpFile, err := os.CreateTemp(s.tmpDir, "ao-create-*.md")
	if err != nil {
		s.fail(w, http.StatusInternalServerError, CodeCLIFailed, "failed to create temp file", nil)
		return
	}
	tmpPath := tmpFile.Name()
	defer os.Remove(tmpPath)
	if _, err := tmpFile.WriteString(body.Content); err != nil {
		_ = tmpFile.Close()
		s.fail(w, http.StatusInternalServerError, CodeCLIFailed, "failed to write temp file", nil)
		return
	}
	_ = tmpFile.Close()

	args := []string{
		"add",
		"--id", body.ID,
		"--title", body.Title,
		"--summary", body.Summary,
		"--file", tmpPath,
	}
	if domain == "prompts" && strings.TrimSpace(body.Description) != "" {
		args = append(args, "--description", strings.TrimSpace(body.Description))
	}
	obj, res, cerr := s.runner.RunJSON(r.Context(), domain, args...)
	if cerr != nil {
		detail := map[string]any{}
		if res != nil {
			detail["cliExitCode"] = res.ExitCode
			detail["stderr"] = cli.Redact(res.Stderr)
		}
		s.fail(w, http.StatusBadGateway, CodeCLIFailed, cerr.Error(), detail)
		return
	}
	s.invalidateCache(domain)
	s.audit.add(AuditEntry{
		Time:   s.now().UTC().Format("2006-01-02T15:04:05Z"),
		Actor:  actorOf(r),
		Action: "create",
		Domain: domain,
		ID:     body.ID,
		Result: "OK",
		Status: http.StatusCreated,
		Detail: cli.Redact(body.Summary),
	})
	s.ok(w, unwrapData(obj), nil)
}

func (s *Server) handleBookRestore(w http.ResponseWriter, r *http.Request) {
	s.handleDomainRestore(w, r, "books", "book")
}

func (s *Server) handlePromptRestore(w http.ResponseWriter, r *http.Request) {
	s.handleDomainRestore(w, r, "prompts", "prompt")
}

func (s *Server) handleDomainRestore(w http.ResponseWriter, r *http.Request, domain, kind string) {
	id := pathID(r)
	if err := cli.ValidateID(kind, id); err != nil {
		s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
		return
	}
	var body restoreItemReq
	if err := decodeJSONBody(w, r, &body); err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	ver := strings.TrimSpace(body.Version)
	if err := cli.ValidateVersion("version", ver); err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	lk, err := s.locks.Acquire(r.Context(), lock.Key{Scope: "global", Kind: domain, ID: id}, 5*time.Second)
	if err != nil {
		s.fail(w, http.StatusConflict, CodeLockTimeout, err.Error(), nil)
		return
	}
	defer lk.Release()

	args := []string{"restore", "--id", scopedID(id, body.Scope), "--version", ver}
	obj, res, cerr := s.runner.RunJSON(r.Context(), domain, args...)
	if cerr != nil {
		detail := map[string]any{}
		if res != nil {
			detail["cliExitCode"] = res.ExitCode
			detail["stderr"] = cli.Redact(res.Stderr)
		}
		s.fail(w, http.StatusBadGateway, CodeCLIFailed, cerr.Error(), detail)
		return
	}
	s.invalidateCache(domain)
	s.audit.add(AuditEntry{
		Time:            s.now().UTC().Format("2006-01-02T15:04:05Z"),
		Actor:           actorOf(r),
		Action:          "restore",
		Domain:          domain,
		ID:              id,
		ExpectedVersion: ver,
		Result:          "OK",
		Status:          http.StatusOK,
	})
	s.ok(w, unwrapData(obj), nil)
}

func (s *Server) handleBookDelete(w http.ResponseWriter, r *http.Request) {
	s.handleDomainSoftDelete(w, r, "books", "book", s.paths.BooksDir, []string{".md"})
}

func (s *Server) handlePromptDelete(w http.ResponseWriter, r *http.Request) {
	s.handleDomainSoftDelete(w, r, "prompts", "prompt", s.paths.PromptsDir, []string{".md", ".json"})
}

// handleDomainSoftDelete 安全软删：将目标文件移入 stateDir/trash/<domain>/ 保留可恢复能力，并触发 reindex + 缓存失效。
func (s *Server) handleDomainSoftDelete(w http.ResponseWriter, r *http.Request, domain, kind, rootDir string, exts []string) {
	id := pathID(r)
	if err := cli.ValidateID(kind, id); err != nil {
		s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
		return
	}
	if rootDir == "" {
		s.fail(w, http.StatusServiceUnavailable, CodeRootNotVisible, "root dir not configured", nil)
		return
	}
	rootReal, err := filepath.EvalSymlinks(rootDir)
	if err != nil {
		s.fail(w, http.StatusServiceUnavailable, CodeRootNotVisible, "root dir not visible", nil)
		return
	}

	lk, err := s.locks.Acquire(r.Context(), lock.Key{Scope: "global", Kind: domain, ID: id}, 5*time.Second)
	if err != nil {
		s.fail(w, http.StatusConflict, CodeLockTimeout, err.Error(), nil)
		return
	}
	defer lk.Release()

	trashDir := filepath.Join(s.stateDir, "trash", domain)
	if err := os.MkdirAll(trashDir, 0o700); err != nil {
		s.fail(w, http.StatusInternalServerError, CodeCLIFailed, "failed to prepare trash dir", nil)
		return
	}
	ts := s.now().UTC().Format("20060102T150405Z")
	safeSlug := strings.ReplaceAll(id, "/", "__")
	moved := 0
	for _, ext := range exts {
		src := filepath.Join(rootReal, filepath.FromSlash(id)+ext)
		srcReal, serr := filepath.EvalSymlinks(src)
		if serr != nil {
			continue
		}
		if !strings.HasPrefix(srcReal, rootReal+string(filepath.Separator)) {
			s.fail(w, http.StatusForbidden, CodePathForbidden, "path escapes root", nil)
			return
		}
		dst := filepath.Join(trashDir, fmt.Sprintf("%s_%s%s", ts, safeSlug, ext))
		if rerr := os.Rename(srcReal, dst); rerr != nil {
			// 跨文件系统时回退为复制后删除
			raw, rdErr := os.ReadFile(srcReal)
			if rdErr != nil {
				s.fail(w, http.StatusInternalServerError, CodeCLIFailed, "failed to archive file", nil)
				return
			}
			if wrErr := os.WriteFile(dst, raw, 0o600); wrErr != nil {
				s.fail(w, http.StatusInternalServerError, CodeCLIFailed, "failed to write trash copy", nil)
				return
			}
			_ = os.Remove(srcReal)
		}
		moved++
	}
	if moved == 0 {
		s.fail(w, http.StatusNotFound, CodeNotFound, "item not found in global store", nil)
		return
	}

	_, _, _ = s.runner.RunJSON(r.Context(), domain, "reindex")
	s.invalidateCache(domain)
	s.audit.add(AuditEntry{
		Time:   s.now().UTC().Format("2006-01-02T15:04:05Z"),
		Actor:  actorOf(r),
		Action: "soft_delete",
		Domain: domain,
		ID:     id,
		Result: "OK",
		Status: http.StatusOK,
	})
	s.ok(w, map[string]any{"id": id, "archivedFiles": moved, "softDeleted": true}, nil)
}

type renameItemReq struct {
	NewID string `json:"newId"`
}

func (s *Server) handleBookRename(w http.ResponseWriter, r *http.Request) {
	s.handleDomainRename(w, r, "books", "book", s.paths.BooksDir, []string{".md"})
}

func (s *Server) handlePromptRename(w http.ResponseWriter, r *http.Request) {
	s.handleDomainRename(w, r, "prompts", "prompt", s.paths.PromptsDir, []string{".md", ".json"})
}

// handleDomainRename 安全重命名/移动 ID：校验新旧 ID、防冲突、同步更新 id/category 字段并 reindex。
func (s *Server) handleDomainRename(w http.ResponseWriter, r *http.Request, domain, kind, rootDir string, exts []string) {
	oldID := pathID(r)
	if err := cli.ValidateID(kind, oldID); err != nil {
		s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
		return
	}
	var body renameItemReq
	if err := decodeJSONBody(w, r, &body); err != nil {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, err.Error(), nil)
		return
	}
	newID := strings.TrimSpace(body.NewID)
	if err := cli.ValidateID(kind, newID); err != nil {
		s.fail(w, http.StatusForbidden, CodePathForbidden, err.Error(), nil)
		return
	}
	if newID == oldID {
		s.fail(w, http.StatusBadRequest, CodeBadRequest, "newId is identical to current id", nil)
		return
	}
	if rootDir == "" {
		s.fail(w, http.StatusServiceUnavailable, CodeRootNotVisible, "root dir not configured", nil)
		return
	}
	rootReal, err := filepath.EvalSymlinks(rootDir)
	if err != nil {
		s.fail(w, http.StatusServiceUnavailable, CodeRootNotVisible, "root dir not visible", nil)
		return
	}

	// 按字典序加锁，避免并发重命名死锁
	firstID, secondID := oldID, newID
	if firstID > secondID {
		firstID, secondID = secondID, firstID
	}
	lk1, err := s.locks.Acquire(r.Context(), lock.Key{Scope: "global", Kind: domain, ID: firstID}, 5*time.Second)
	if err != nil {
		s.fail(w, http.StatusConflict, CodeLockTimeout, err.Error(), nil)
		return
	}
	defer lk1.Release()
	lk2, err := s.locks.Acquire(r.Context(), lock.Key{Scope: "global", Kind: domain, ID: secondID}, 5*time.Second)
	if err != nil {
		s.fail(w, http.StatusConflict, CodeLockTimeout, err.Error(), nil)
		return
	}
	defer lk2.Release()

	// 检查目标是否已存在
	for _, ext := range exts {
		dst := filepath.Join(rootReal, filepath.FromSlash(newID)+ext)
		if _, serr := os.Stat(dst); serr == nil {
			s.fail(w, http.StatusConflict, CodeVersionConflct, "target id already exists: "+newID, nil)
			return
		}
	}

	newCat := "general"
	if idx := strings.Index(newID, "/"); idx > 0 {
		newCat = newID[:idx]
	}

	moved := 0
	for _, ext := range exts {
		src := filepath.Join(rootReal, filepath.FromSlash(oldID)+ext)
		srcReal, serr := filepath.EvalSymlinks(src)
		if serr != nil {
			continue
		}
		if !strings.HasPrefix(srcReal, rootReal+string(filepath.Separator)) {
			s.fail(w, http.StatusForbidden, CodePathForbidden, "source path escapes root", nil)
			return
		}
		dst := filepath.Join(rootReal, filepath.FromSlash(newID)+ext)
		if !strings.HasPrefix(filepath.Clean(dst), rootReal+string(filepath.Separator)) {
			s.fail(w, http.StatusForbidden, CodePathForbidden, "target path escapes root", nil)
			return
		}
		if mkErr := os.MkdirAll(filepath.Dir(dst), 0o755); mkErr != nil {
			s.fail(w, http.StatusInternalServerError, CodeCLIFailed, "failed to create target directory", nil)
			return
		}
		raw, rdErr := os.ReadFile(srcReal)
		if rdErr != nil {
			s.fail(w, http.StatusInternalServerError, CodeCLIFailed, "failed to read source file", nil)
			return
		}
		updated := raw
		if domain == "books" && ext == ".md" {
			updated = []byte(rewriteFrontmatterID(string(raw), newID, newCat))
		} else if domain == "prompts" && ext == ".json" {
			updated = rewriteManifestID(raw, newID, newCat)
		}
		if wrErr := os.WriteFile(dst, updated, 0o644); wrErr != nil {
			s.fail(w, http.StatusInternalServerError, CodeCLIFailed, "failed to write target file", nil)
			return
		}
		_ = os.Remove(srcReal)
		moved++
	}
	if moved == 0 {
		s.fail(w, http.StatusNotFound, CodeNotFound, "source item not found in global store", nil)
		return
	}

	_, _, _ = s.runner.RunJSON(r.Context(), domain, "reindex")
	s.invalidateCache(domain)
	s.audit.add(AuditEntry{
		Time:   s.now().UTC().Format("2006-01-02T15:04:05Z"),
		Actor:  actorOf(r),
		Action: "rename",
		Domain: domain,
		ID:     oldID + " -> " + newID,
		Result: "OK",
		Status: http.StatusOK,
	})
	s.ok(w, map[string]any{"oldId": oldID, "newId": newID, "movedFiles": moved}, nil)
}

func rewriteFrontmatterID(text, newID, newCat string) string {
	sep := "\n"
	if strings.HasPrefix(text, "---\r\n") {
		sep = "\r\n"
	}
	prefix := "---" + sep
	if !strings.HasPrefix(text, prefix) {
		return text
	}
	rest := text[len(prefix):]
	idx := strings.Index(rest, sep+"---")
	if idx < 0 {
		return text
	}
	fm := rest[:idx]
	after := rest[idx:]
	lines := strings.Split(fm, sep)
	for i, line := range lines {
		trim := strings.TrimSpace(line)
		if strings.HasPrefix(trim, "id:") {
			lines[i] = "id: " + newID
		} else if strings.HasPrefix(trim, "category:") {
			lines[i] = "category: " + newCat
		}
	}
	return prefix + strings.Join(lines, sep) + after
}

func rewriteManifestID(raw []byte, newID, newCat string) []byte {
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return raw
	}
	m["id"] = newID
	if _, ok := m["category"]; ok {
		m["category"] = newCat
	}
	out, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return raw
	}
	return append(out, '\n')
}
