package service

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"

	"lwt/obsidian-vault/internal/model"
	"lwt/obsidian-vault/internal/security"
)

// PatchNoteOp 描述结构化局部修改笔记的指令。
type PatchNoteOp struct {
	Op           string         `json:"op"` // append | prepend | replace_heading | replace_text | merge_frontmatter
	Content      string         `json:"content,omitempty"`
	Heading      string         `json:"heading,omitempty"`
	OldText      string         `json:"oldText,omitempty"`
	NewText      string         `json:"newText,omitempty"`
	ReplaceAll   bool           `json:"replaceAll,omitempty"`
	Frontmatter  map[string]any `json:"frontmatter,omitempty"`
	ExpectedETag string         `json:"expectedEtag,omitempty"`
	DryRun       bool           `json:"dryRun,omitempty"`
}

// PatchResult 返回结构化 Patch 的执行或 DryRun 结果。
type PatchResult struct {
	OK           bool   `json:"ok"`
	DryRun       bool   `json:"dryRun,omitempty"`
	Path         string `json:"path"`
	Op           string `json:"op"`
	ETagBefore   string `json:"etagBefore"`
	ETagAfter    string `json:"etagAfter"`
	DiffSummary  string `json:"diffSummary"`
	PreviewBytes int    `json:"previewBytes"`
}

// GetVault 返回单个 Vault 的当前状态快照。
func (s *VaultService) GetVault(vaultID string) (model.Vault, error) {
	return s.getVaultSnapshot(vaultID)
}

// CreateNoteWithFrontmatter 新建笔记，可选在顶部注入 YAML Frontmatter（禁止覆盖已存在文件）。
func (s *VaultService) CreateNoteWithFrontmatter(vaultID, relPath, content string, fm map[string]any) (model.NoteDetail, error) {
	finalContent := content
	if len(fm) > 0 {
		merged, err := mergeFrontmatterIntoMarkdown(content, fm)
		if err != nil {
			return model.NoteDetail{}, err
		}
		finalContent = merged
	}
	return s.CreateNote(vaultID, relPath, finalContent)
}

// PatchNote 在 Per-Note Keyed Mutex 保护下执行结构化局部修改（支持 dryRun 与 expectedEtag）。
func (s *VaultService) PatchNote(vaultID, relPath string, op PatchNoteOp) (PatchResult, error) {
	cleanExpected := strings.Trim(strings.TrimSpace(op.ExpectedETag), `"`)
	if op.DryRun {
		note, err := s.GetNote(vaultID, relPath)
		if err != nil {
			return PatchResult{}, err
		}
		if cleanExpected != "" && cleanExpected != note.ETag {
			return PatchResult{}, &model.ConflictError{
				CurrentETag: note.ETag,
				CurrentRaw:  note.Raw,
				Message:     "ETag mismatch during patch dryRun",
			}
		}
		next, summary, err := ApplyPatch(note.Raw, op)
		if err != nil {
			return PatchResult{}, err
		}
		return PatchResult{
			OK:           true,
			DryRun:       true,
			Path:         note.Path,
			Op:           op.Op,
			ETagBefore:   note.ETag,
			ETagAfter:    security.ComputeETag([]byte(next)),
			DiffSummary:  summary,
			PreviewBytes: len(next),
		}, nil
	}

	var etagBefore, diffSummary string
	updated, err := s.MutateNote(vaultID, relPath, func(current, currentETag string) (string, error) {
		if cleanExpected != "" && cleanExpected != currentETag {
			return "", &model.ConflictError{
				CurrentETag: currentETag,
				CurrentRaw:  current,
				Message:     "ETag mismatch during patch",
			}
		}
		etagBefore = currentETag
		next, summary, err := ApplyPatch(current, op)
		if err != nil {
			return "", err
		}
		diffSummary = summary
		return next, nil
	})
	if err != nil {
		return PatchResult{}, err
	}
	return PatchResult{
		OK:           true,
		DryRun:       false,
		Path:         updated.Path,
		Op:           op.Op,
		ETagBefore:   etagBefore,
		ETagAfter:    updated.ETag,
		DiffSummary:  diffSummary,
		PreviewBytes: len(updated.Raw),
	}, nil
}

// DeleteNoteWithETag 支持可选 If-Match 乐观锁的删除（默认软删移入 .trash/）。
func (s *VaultService) DeleteNoteWithETag(vaultID, relPath string, permanent bool, expectedETag string) (string, error) {
	cleanExpected := strings.Trim(strings.TrimSpace(expectedETag), `"`)
	if cleanExpected != "" {
		idx, err := s.getIndex(vaultID)
		if err != nil {
			return "", err
		}
		abs, norm, err := security.ResolveInsideVault(idx.vault.RootPath, relPath)
		if err != nil || norm == "" {
			return "", security.ErrInvalidPath
		}
		curBytes, err := os.ReadFile(abs)
		if err != nil {
			if os.IsNotExist(err) {
				return "", ErrNoteNotFound
			}
			return "", err
		}
		curETag := security.ComputeETag(curBytes)
		if curETag != cleanExpected {
			return "", &model.ConflictError{
				CurrentETag: curETag,
				Message:     "ETag mismatch before delete",
			}
		}
	}
	return s.DeleteNote(vaultID, relPath, permanent)
}

// ApplyPatch 对 Markdown 文本执行纯函数式结构化 Patch，返回新文本与变更摘要。
func ApplyPatch(current string, op PatchNoteOp) (string, string, error) {
	switch strings.ToLower(strings.TrimSpace(op.Op)) {
	case "append":
		if current == "" {
			return op.Content, fmt.Sprintf("appended %d bytes", len(op.Content)), nil
		}
		sep := "\n"
		if strings.HasSuffix(current, "\n") {
			sep = ""
		}
		next := current + sep + op.Content
		return next, fmt.Sprintf("appended %d bytes", len(op.Content)), nil

	case "prepend":
		fmBlock, body, hasFM := splitFrontmatter(current)
		sep := "\n"
		if op.Content == "" || strings.HasSuffix(op.Content, "\n") || body == "" {
			sep = ""
		}
		if hasFM {
			next := fmBlock + op.Content + sep + body
			return next, fmt.Sprintf("prepended %d bytes after frontmatter", len(op.Content)), nil
		}
		next := op.Content + sep + current
		return next, fmt.Sprintf("prepended %d bytes", len(op.Content)), nil

	case "replace_heading":
		heading := strings.TrimSpace(op.Heading)
		if heading == "" {
			return "", "", errors.New("heading is required for replace_heading")
		}
		next, err := replaceHeadingSection(current, heading, op.Content)
		if err != nil {
			return "", "", err
		}
		return next, fmt.Sprintf("replaced section %q (%d bytes)", heading, len(op.Content)), nil

	case "replace_text":
		if op.OldText == "" {
			return "", "", errors.New("oldText is required for replace_text")
		}
		if !strings.Contains(current, op.OldText) {
			return "", "", errors.New("oldText not found in note")
		}
		var next string
		var count int
		if op.ReplaceAll {
			count = strings.Count(current, op.OldText)
			next = strings.ReplaceAll(current, op.OldText, op.NewText)
		} else {
			count = 1
			next = strings.Replace(current, op.OldText, op.NewText, 1)
		}
		return next, fmt.Sprintf("replaced %d occurrence(s)", count), nil

	case "merge_frontmatter":
		if len(op.Frontmatter) == 0 {
			return current, "no frontmatter changes", nil
		}
		next, err := mergeFrontmatterIntoMarkdown(current, op.Frontmatter)
		if err != nil {
			return "", "", err
		}
		return next, fmt.Sprintf("merged %d frontmatter key(s)", len(op.Frontmatter)), nil

	default:
		return "", "", fmt.Errorf("unsupported patch op: %q", op.Op)
	}
}

func splitFrontmatter(raw string) (fmBlock string, body string, ok bool) {
	norm := strings.ReplaceAll(raw, "\r\n", "\n")
	if !strings.HasPrefix(norm, "---\n") {
		return "", raw, false
	}
	rest := norm[4:]
	idx := strings.Index(rest, "\n---\n")
	if idx >= 0 {
		return norm[:4+idx+5], rest[idx+5:], true
	}
	if strings.HasSuffix(rest, "\n---") {
		return norm + "\n", "", true
	}
	return "", raw, false
}

func mergeFrontmatterIntoMarkdown(raw string, patch map[string]any) (string, error) {
	fmMap := make(map[string]any)
	fmBlock, body, hasFM := splitFrontmatter(raw)
	if hasFM {
		yamlText := strings.TrimPrefix(fmBlock, "---\n")
		yamlText = strings.TrimSuffix(yamlText, "\n---\n")
		yamlText = strings.TrimSuffix(yamlText, "\n---")
		if strings.TrimSpace(yamlText) != "" {
			if err := yaml.Unmarshal([]byte(yamlText), &fmMap); err != nil {
				return "", fmt.Errorf("failed to parse existing frontmatter: %w", err)
			}
		}
	} else {
		body = raw
	}
	for k, v := range patch {
		if v == nil {
			delete(fmMap, k)
		} else {
			fmMap[k] = v
		}
	}
	if len(fmMap) == 0 {
		return body, nil
	}
	var buf bytes.Buffer
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(fmMap); err != nil {
		return "", err
	}
	_ = enc.Close()
	return "---\n" + buf.String() + "---\n" + body, nil
}

func replaceHeadingSection(raw, targetHeading, replacement string) (string, error) {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	targetClean := strings.TrimSpace(strings.TrimLeft(targetHeading, "#"))
	targetExact := strings.TrimSpace(targetHeading)

	startIdx := -1
	startLevel := 0
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if !strings.HasPrefix(trimmed, "#") {
			continue
		}
		lvl := 0
		for lvl < len(trimmed) && trimmed[lvl] == '#' {
			lvl++
		}
		if lvl == 0 || lvl > 6 || (len(trimmed) > lvl && trimmed[lvl] != ' ') {
			continue
		}
		text := strings.TrimSpace(trimmed[lvl:])
		if trimmed == targetExact || strings.EqualFold(text, targetClean) {
			startIdx = i
			startLevel = lvl
			break
		}
	}
	if startIdx < 0 {
		return "", fmt.Errorf("heading not found: %s", targetHeading)
	}

	endIdx := len(lines)
	for i := startIdx + 1; i < len(lines); i++ {
		trimmed := strings.TrimSpace(lines[i])
		if !strings.HasPrefix(trimmed, "#") {
			continue
		}
		lvl := 0
		for lvl < len(trimmed) && trimmed[lvl] == '#' {
			lvl++
		}
		if lvl > 0 && lvl <= startLevel && (len(trimmed) == lvl || trimmed[lvl] == ' ') {
			endIdx = i
			break
		}
	}

	var out []string
	out = append(out, lines[:startIdx]...)
	if strings.HasPrefix(strings.TrimSpace(replacement), "#") {
		out = append(out, strings.Split(strings.TrimRight(replacement, "\n"), "\n")...)
	} else {
		out = append(out, lines[startIdx])
		if replacement != "" {
			out = append(out, strings.Split(strings.TrimRight(replacement, "\n"), "\n")...)
		}
	}
	if endIdx < len(lines) {
		out = append(out, lines[endIdx:]...)
	}
	return strings.Join(out, "\n"), nil
}

// SearchFiltered 支持前缀、Frontmatter 精确过滤、自定义路径守卫（用于外部授权裁剪）及分页。
func (s *VaultService) SearchFiltered(
	vaultID, query, tag, prefix string,
	fmFilter map[string]string,
	limit, offset int,
	allowPath func(relPath string) bool,
) ([]model.SearchResult, int, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return nil, 0, err
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	if offset < 0 {
		offset = 0
	}
	qLower := strings.ToLower(strings.TrimSpace(query))
	tagLower := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(tag), "#"))
	normPrefix := strings.Trim(strings.ReplaceAll(strings.TrimSpace(prefix), "\\", "/"), "/")

	idx.mu.RLock()
	defer idx.mu.RUnlock()

	var results []model.SearchResult
	for _, rec := range idx.notes {
		if allowPath != nil && !allowPath(rec.summary.Path) {
			continue
		}
		if normPrefix != "" && rec.summary.Path != normPrefix && !strings.HasPrefix(rec.summary.Path, normPrefix+"/") {
			continue
		}
		if len(fmFilter) > 0 && !matchFrontmatterFilter(rec.parsed.Frontmatter, fmFilter) {
			continue
		}
		if tagLower != "" {
			matched := false
			for _, t := range rec.lowerTags {
				if t == tagLower || strings.HasPrefix(t, tagLower+"/") {
					matched = true
					break
				}
			}
			if !matched {
				continue
			}
		}
		score := 0
		snippet := rec.summary.Excerpt
		if qLower == "" {
			score = 1
		} else {
			if strings.Contains(rec.lowerTitle, qLower) {
				score += 100
			}
			if strings.Contains(rec.lowerPath, qLower) {
				score += 50
			}
			for _, a := range rec.lowerAliases {
				if strings.Contains(a, qLower) {
					score += 80
					break
				}
			}
			for _, t := range rec.lowerTags {
				if strings.Contains(t, qLower) {
					score += 40
					break
				}
			}
			if strings.Contains(rec.lowerRaw, qLower) {
				score += 20
				if sn := makeSnippetForQuery(rec.raw, qLower); sn != "" {
					snippet = sn
				}
			}
			if score == 0 {
				continue
			}
		}
		results = append(results, model.SearchResult{
			NoteSummary: rec.summary,
			Score:       score,
			Snippet:     snippet,
		})
	}
	sort.Slice(results, func(i, j int) bool {
		if results[i].Score != results[j].Score {
			return results[i].Score > results[j].Score
		}
		return results[i].ModifiedAt.After(results[j].ModifiedAt)
	})
	total := len(results)
	if offset >= total {
		return []model.SearchResult{}, total, nil
	}
	end := offset + limit
	if end > total {
		end = total
	}
	return results[offset:end], total, nil
}

func matchFrontmatterFilter(fm map[string]any, filter map[string]string) bool {
	if len(fm) == 0 {
		return false
	}
	for k, want := range filter {
		val, ok := fm[k]
		if !ok {
			return false
		}
		if !strings.EqualFold(strings.TrimSpace(fmt.Sprintf("%v", val)), strings.TrimSpace(want)) {
			return false
		}
	}
	return true
}

// GetTagsFiltered 按可选前缀与路径权限守卫重新聚合标签计数，防止越权元数据泄漏。
func (s *VaultService) GetTagsFiltered(vaultID, prefix string, allowPath func(relPath string) bool) (map[string]int, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return nil, err
	}
	normPrefix := strings.Trim(strings.ReplaceAll(strings.TrimSpace(prefix), "\\", "/"), "/")

	idx.mu.RLock()
	defer idx.mu.RUnlock()

	out := make(map[string]int)
	for _, rec := range idx.notes {
		if allowPath != nil && !allowPath(rec.summary.Path) {
			continue
		}
		if normPrefix != "" && rec.summary.Path != normPrefix && !strings.HasPrefix(rec.summary.Path, normPrefix+"/") {
			continue
		}
		for _, tag := range rec.summary.Tags {
			out[tag]++
		}
	}
	return out, nil
}

// ListRecentNotes 按修改时间倒序返回最近修改的笔记列表（供 MCP resources/list Top-50 使用）。
func (s *VaultService) ListRecentNotes(vaultID string, limit int, allowPath func(relPath string) bool) ([]model.NoteSummary, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 50
	}
	idx.mu.RLock()
	list := make([]model.NoteSummary, 0, len(idx.notes))
	for _, rec := range idx.notes {
		if allowPath != nil && !allowPath(rec.summary.Path) {
			continue
		}
		list = append(list, rec.summary)
	}
	idx.mu.RUnlock()

	sort.Slice(list, func(i, j int) bool {
		if !list[i].ModifiedAt.Equal(list[j].ModifiedAt) {
			return list[i].ModifiedAt.After(list[j].ModifiedAt)
		}
		return list[i].Path < list[j].Path
	})
	if len(list) > limit {
		list = list[:limit]
	}
	return list, nil
}
