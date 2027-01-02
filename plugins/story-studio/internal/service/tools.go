package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	storyctx "linuxwebtool.local/story-studio/internal/context"
	"linuxwebtool.local/story-studio/internal/rag"
	"linuxwebtool.local/story-studio/internal/store"
)

var (
	defaultChapterSpill = storyctx.NewChapterSpillStore(5 * time.Minute)
	defaultStoryROCache = storyctx.NewStoryReadOnlyCache(30 * time.Second)
)

// ToolSchema mirrors MCP Tool definition for seamless internal/external MCP interop.
type ToolSchema struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	ReadOnly    bool           `json:"read_only"`
	InputSchema map[string]any `json:"inputSchema"`
}

// ToolProvider is the unified contract shared by built-in story tools and external MCP clients.
type ToolProvider interface {
	ListTools() []ToolSchema
	CallTool(ctx context.Context, name string, args map[string]any) (string, error)
}

// WorkspaceBackend abstracts novel storage (StoreWorkspace vs future LocalDirWorkspace).
type WorkspaceBackend interface {
	Manifest(novelID string) (string, error)
	ReadChapter(novelID, chapterRef string, startLine, endLine int) (string, error)
	GrepNovel(novelID, query string, maxHits int) (string, error)
	StyleMetrics(novelID, chapterRef string) (string, error)
}

// StoreWorkspace implements WorkspaceBackend over story-studio's atomic JSON store.
type StoreWorkspace struct {
	Store *store.Store
}

func (w *StoreWorkspace) Manifest(novelID string) (string, error) {
	return w.ManifestWithFocus(novelID, "")
}

// ManifestWithFocus builds the lightweight novel index, applying focal-window
// truncation (first 10 + current +/- 15 + last 10) when len(chapters) > 60.
func (w *StoreWorkspace) ManifestWithFocus(novelID, focusRef string) (string, error) {
	d, err := w.Store.GetNovel(novelID)
	if err != nil {
		return "", err
	}
	focusIdx := -1
	focusRef = strings.TrimSpace(focusRef)
	if focusRef != "" {
		for i, ch := range d.Chapters {
			if ch.ID == focusRef || fmt.Sprintf("%d", ch.ChapterNo) == focusRef || fmt.Sprintf("第%d章", ch.ChapterNo) == focusRef || ch.Title == focusRef {
				focusIdx = i
				break
			}
		}
	}
	mask, truncated := focalChapterMask(len(d.Chapters), focusIdx)

	var b strings.Builder
	fmt.Fprintf(&b, "【工作区索引】小说《%s》(ID=%s, 共%d章)\n", d.Project.Title, d.Project.ID, len(d.Chapters))
	if strings.TrimSpace(d.Project.Premise) != "" {
		fmt.Fprintf(&b, "简介：%s\n", trimRunes(d.Project.Premise, 200))
	}
	if strings.TrimSpace(d.Project.OutlineMD) != "" {
		fmt.Fprintf(&b, "总纲：%s\n", trimRunes(d.Project.OutlineMD, 400))
	}
	if truncated {
		fmt.Fprintf(&b, "章节目录（全书共%d章，已启用焦点窗口截断：展示前10章 + 当前章前后各15章 + 末10章；其余章节请使用 grep_novel / read_chapter 按需读取）：\n", len(d.Chapters))
	} else {
		b.WriteString("章节目录（正文可通过 read_chapter/grep_novel 按需读取）：\n")
	}
	for i := 0; i < len(d.Chapters); i++ {
		if truncated && !mask[i] {
			j := i
			for j+1 < len(d.Chapters) && !mask[j+1] {
				j++
			}
			b.WriteString(formatFocalOmissionNote(d.Chapters, i, j))
			i = j
			continue
		}
		ch := d.Chapters[i]
		words := utf8.RuneCountInString(strings.TrimSpace(ch.ContentMD))
		summary := strings.TrimSpace(ch.Summary)
		if summary == "" {
			summary = strings.TrimSpace(ch.BeatSheet)
		}
		marker := "-"
		if i == focusIdx {
			marker = ">>> [当前聚焦]"
		}
		fmt.Fprintf(&b, "%s 第%d章《%s》[ID=%s, 正文%d字] 摘要：%s\n", marker, ch.ChapterNo, ch.Title, ch.ID, words, trimRunes(summary, 120))
	}
	return b.String(), nil
}

func findChapterByRef(d *store.Store, novelID, ref string) (string, int, string, string, error) {
	detail, err := d.GetNovel(novelID)
	if err != nil {
		return "", 0, "", "", err
	}
	ref = strings.TrimSpace(ref)
	for _, ch := range detail.Chapters {
		if ch.ID == ref || fmt.Sprintf("%d", ch.ChapterNo) == ref || fmt.Sprintf("第%d章", ch.ChapterNo) == ref || ch.Title == ref {
			return ch.ID, ch.ChapterNo, ch.Title, ch.ContentMD, nil
		}
	}
	return "", 0, "", "", store.ErrNotFound
}

func (w *StoreWorkspace) ReadChapter(novelID, chapterRef string, startLine, endLine int) (string, error) {
	chID, chNo, title, content, err := findChapterByRef(w.Store, novelID, chapterRef)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(content) == "" {
		return fmt.Sprintf("第%d章《%s》(ID=%s) 当前正文为空（0字）。", chNo, title, chID), nil
	}
	lines := strings.Split(content, "\n")
	if startLine <= 0 {
		startLine = 1
	}
	if endLine <= 0 || endLine > len(lines) {
		endLine = len(lines)
	}
	if startLine > len(lines) {
		return fmt.Sprintf("第%d章共 %d 行，请求的起始行 %d 超出范围。", chNo, len(lines), startLine), nil
	}
	if endLine < startLine {
		endLine = startLine
	}
	var b strings.Builder
	fmt.Fprintf(&b, "【第%d章《%s》第%d-%d行 / 共%d行】\n", chNo, title, startLine, endLine, len(lines))
	totalRunes := 0
	for i := startLine - 1; i < endLine; i++ {
		line := lines[i]
		rLen := utf8.RuneCountInString(line)
		if totalRunes+rLen > 2400 {
			fmt.Fprintf(&b, "...(已达单次读取上限 2400 字，可用 start_line=%d 继续读取)\n", i+1)
			break
		}
		fmt.Fprintf(&b, "%d: %s\n", i+1, line)
		totalRunes += rLen
	}
	return b.String(), nil
}

func (w *StoreWorkspace) GrepNovel(novelID, query string, maxHits int) (string, error) {
	query = strings.TrimSpace(query)
	if query == "" {
		return "", errors.New("invalid: query 不能为空")
	}
	if maxHits <= 0 || maxHits > 20 {
		maxHits = 12
	}
	d, err := w.Store.GetNovel(novelID)
	if err != nil {
		return "", err
	}
	re, err := regexp.Compile("(?i)" + query)
	if err != nil {
		// Fallback to literal substring search if not valid regex
		re = regexp.MustCompile("(?i)" + regexp.QuoteMeta(query))
	}
	var b strings.Builder
	hits := 0
	for _, ch := range d.Chapters {
		lines := strings.Split(ch.ContentMD, "\n")
		for idx, line := range lines {
			if re.MatchString(line) {
				fmt.Fprintf(&b, "第%d章《%s》[ID=%s] L%d: %s\n", ch.ChapterNo, ch.Title, ch.ID, idx+1, trimRunes(line, 140))
				hits++
				if hits >= maxHits {
					fmt.Fprintf(&b, "...(已达最大命中数 %d)\n", maxHits)
					return b.String(), nil
				}
			}
		}
	}
	if hits == 0 {
		return fmt.Sprintf("全书未找到匹配 %q 的正文片段。", query), nil
	}
	return b.String(), nil
}

func (w *StoreWorkspace) StyleMetrics(novelID, chapterRef string) (string, error) {
	_, chNo, title, content, err := findChapterByRef(w.Store, novelID, chapterRef)
	if err != nil {
		return "", err
	}
	total := utf8.RuneCountInString(strings.TrimSpace(content))
	if total == 0 {
		return fmt.Sprintf("第%d章《%s》正文为空。", chNo, title), nil
	}
	paragraphs := 0
	dialogueChars := 0
	quoteRe := regexp.MustCompile(`[“「"]([^”」"]+)[”」"]`)
	for _, p := range strings.Split(content, "\n") {
		if strings.TrimSpace(p) != "" {
			paragraphs++
		}
	}
	for _, m := range quoteRe.FindAllStringSubmatch(content, -1) {
		dialogueChars += utf8.RuneCountInString(m[1])
	}
	ratio := float64(dialogueChars) * 100 / float64(total)
	return fmt.Sprintf("第%d章《%s》统计：总字数 %d 字，有效段落 %d 段，对白占比 %.1f%%。", chNo, title, total, paragraphs, ratio), nil
}

// StoryToolProvider exposes standard MCP-compatible tools backed by WorkspaceBackend.
type StoryToolProvider struct {
	Backend WorkspaceBackend
	Spill   *storyctx.ChapterSpillStore
	RAG     *rag.Client
}

func (p *StoryToolProvider) spillStore() *storyctx.ChapterSpillStore {
	if p.Spill != nil {
		return p.Spill
	}
	return defaultChapterSpill
}

func (p *StoryToolProvider) ListTools() []ToolSchema {
	return []ToolSchema{
		{
			Name:        "workspace_manifest",
			Description: "获取当前小说的轻量目录索引（总纲、各章字数与摘要，低 Token 消耗；超长小说自动启用焦点窗口截断）",
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"novel_id":      map[string]any{"type": "string"},
					"focus_chapter": map[string]any{"type": "string", "description": "可选：当前聚焦章号或章节ID，用于长篇目录焦点窗口定位"},
				},
				"required": []string{"novel_id"},
			},
		},
		{
			Name:        "read_chapter",
			Description: "按章号或章节ID与行号范围精准读取章节原文（避免靠摘要猜测）",
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"novel_id":   map[string]any{"type": "string"},
					"chapter":    map[string]any{"type": "string", "description": "章号如 1 或章节ID"},
					"start_line": map[string]any{"type": "integer"},
					"end_line":   map[string]any{"type": "integer"},
				},
				"required": []string{"novel_id", "chapter"},
			},
		},
		{
			Name:        "grep_novel",
			Description: "在整部小说正文中检索关键词或正则表达式，返回命中的章号与行号",
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"novel_id": map[string]any{"type": "string"},
					"query":    map[string]any{"type": "string"},
				},
				"required": []string{"novel_id", "query"},
			},
		},
		{
			Name:        "style_metrics",
			Description: "统计指定章节的字数、段落数与对白占比，辅助节奏精修",
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"novel_id": map[string]any{"type": "string"},
					"chapter":  map[string]any{"type": "string"},
				},
				"required": []string{"novel_id", "chapter"},
			},
		},
		{
			Name:        "rag_search",
			Description: "跨插件语义检索 ReferenceRAG 知识库（考据资料、Obsidian 笔记、文风范本或历史章节记忆）",
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"query":  map[string]any{"type": "string", "description": "检索关键词或语义描述"},
					"kb_ids": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "可选：限定知识库 ID 列表"},
					"top_k":  map[string]any{"type": "integer", "description": "返回条数上限（默认 4，最大 8）"},
				},
				"required": []string{"query"},
			},
		},
	}
}

func strArg(args map[string]any, key string) string {
	v, ok := args[key]
	if !ok || v == nil {
		return ""
	}
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return fmt.Sprintf("%.0f", x)
	default:
		b, _ := json.Marshal(x)
		return strings.Trim(string(b), `"`)
	}
}

func intArg(args map[string]any, key string) int {
	v, ok := args[key]
	if !ok || v == nil {
		return 0
	}
	switch x := v.(type) {
	case float64:
		return int(x)
	case int:
		return x
	default:
		return 0
	}
}

func (p *StoryToolProvider) CallTool(ctx context.Context, name string, args map[string]any) (string, error) {
	// PolicyGuard: reject path traversal in any argument
	for _, v := range args {
		if s, ok := v.(string); ok && strings.Contains(s, "..") {
			return "", errors.New("forbidden: 检测到非法路径越界参数")
		}
	}
	novelID := strArg(args, "novel_id")
	switch name {
	case "workspace_manifest":
		start := time.Now()
		focusChapter := strArg(args, "focus_chapter")
		if focusChapter == "" {
			focusChapter = strArg(args, "chapter")
		}
		cacheKey := "manifest:" + novelID
		if focusChapter != "" {
			cacheKey += ":" + focusChapter
		}
		if cached, ok := defaultStoryROCache.Get(cacheKey); ok {
			storyctx.DefaultStoryTraces.Add(storyctx.StoryTraceRecord{
				Tool: name, NovelID: novelID, Cached: true, DurationMs: time.Since(start).Milliseconds(), Status: "ok",
			})
			return cached, nil
		}
		var (
			out string
			err error
		)
		if focusChapter != "" {
			if fb, ok := p.Backend.(interface {
				ManifestWithFocus(novelID, focusRef string) (string, error)
			}); ok {
				out, err = fb.ManifestWithFocus(novelID, focusChapter)
			} else {
				out, err = p.Backend.Manifest(novelID)
			}
		} else {
			out, err = p.Backend.Manifest(novelID)
		}
		status := "ok"
		if err != nil {
			status = "error"
		} else {
			defaultStoryROCache.Set(cacheKey, out)
		}
		storyctx.DefaultStoryTraces.Add(storyctx.StoryTraceRecord{
			Tool: name, NovelID: novelID, Cached: false, DurationMs: time.Since(start).Milliseconds(), Status: status,
		})
		return out, err
	case "read_chapter":
		if refID := strArg(args, "ref_id"); refID != "" {
			chunk, hasMore, ok := p.spillStore().ReadChunk(refID, intArg(args, "offset"), intArg(args, "limit"))
			if !ok {
				return "", fmt.Errorf("chapter spill ref '%s' not found or expired", refID)
			}
			if hasMore {
				return chunk + fmt.Sprintf("\n[...仍有后续内容，可继续调用 read_chapter(ref_id=%q, offset=%d, limit=1200)]", refID, intArg(args, "offset")+len([]rune(chunk))), nil
			}
			return chunk, nil
		}
		startLine := intArg(args, "start_line")
		endLine := intArg(args, "end_line")
		chapterArg := strArg(args, "chapter")
		text, err := p.Backend.ReadChapter(novelID, chapterArg, startLine, endLine)
		if err != nil {
			return "", err
		}
		if endLine == 0 && len(text) > storyctx.DefaultChapterSpillThreshold {
			refID := fmt.Sprintf("ch_%s_%s", novelID, chapterArg)
			p.spillStore().Put(refID, text)
			runes := []rune(text)
			previewLen := 2400
			if previewLen > len(runes) {
				previewLen = len(runes)
			}
			return string(runes[:previewLen]) + fmt.Sprintf("\n[正文较长共 %d 字，已内存暂存为 ref_id=%q；可调用 read_chapter(ref_id=%q, offset=%d, limit=1200) 分片继续读取]", len(runes), refID, refID, previewLen), nil
		}
		return text, nil
	case "grep_novel":
		return p.Backend.GrepNovel(novelID, strArg(args, "query"), intArg(args, "max_hits"))
	case "style_metrics":
		start := time.Now()
		ch := strArg(args, "chapter")
		cacheKey := "style:" + novelID + ":" + ch
		if cached, ok := defaultStoryROCache.Get(cacheKey); ok {
			storyctx.DefaultStoryTraces.Add(storyctx.StoryTraceRecord{
				Tool: name, NovelID: novelID, Cached: true, DurationMs: time.Since(start).Milliseconds(), Status: "ok",
			})
			return cached, nil
		}
		out, err := p.Backend.StyleMetrics(novelID, ch)
		status := "ok"
		if err != nil {
			status = "error"
		} else {
			defaultStoryROCache.Set(cacheKey, out)
		}
		storyctx.DefaultStoryTraces.Add(storyctx.StoryTraceRecord{
			Tool: name, NovelID: novelID, Cached: false, DurationMs: time.Since(start).Milliseconds(), Status: status,
		})
		return out, err
	case "rag_search":
		start := time.Now()
		if p.RAG == nil || !p.RAG.Configured() {
			return "ReferenceRAG 知识库未配置或不可用，已自动跳过外部检索。", nil
		}
		q := strings.TrimSpace(strArg(args, "query"))
		if q == "" {
			return "", errors.New("query is required")
		}
		topK := intArg(args, "top_k")
		if topK <= 0 {
			topK = 4
		}
		if topK > 8 {
			topK = 8
		}
		var kbIDs []string
		if rawList, ok := args["kb_ids"].([]any); ok {
			for _, it := range rawList {
				if s, ok := it.(string); ok && strings.TrimSpace(s) != "" {
					kbIDs = append(kbIDs, strings.TrimSpace(s))
				}
			}
		}
		resp := p.RAG.Search(ctx, rag.SearchRequest{
			Query:         q,
			KBIDs:         kbIDs,
			TopK:          topK,
			Mode:          "hybrid",
			MaxChunkChars: 450,
		}, 6*time.Second)
		status := "ok"
		if !resp.OK {
			status = "skipped:" + resp.Skipped
		}
		storyctx.DefaultStoryTraces.Add(storyctx.StoryTraceRecord{
			Tool: name, NovelID: novelID, Cached: false, DurationMs: time.Since(start).Milliseconds(), Status: status,
		})
		if !resp.OK {
			return fmt.Sprintf("ReferenceRAG 检索已跳过（%s），请仅基于当前作品上下文作答。", resp.Skipped), nil
		}
		if len(resp.Hits) == 0 {
			return "未在知识库中检索到与该问题直接相关的片段。", nil
		}
		var sb strings.Builder
		fmt.Fprintf(&sb, "共检索到 %d 条相关资料（引擎：%s）：\n", len(resp.Hits), resp.Engine)
		for i, h := range resp.Hits {
			fmt.Fprintf(&sb, "%d. 《%s》", i+1, h.Title)
			if h.Section != "" {
				fmt.Fprintf(&sb, " [%s]", h.Section)
			}
			fmt.Fprintf(&sb, "（相关度 %.2f）：%s\n", h.Score, strings.TrimSpace(h.Content))
		}
		return sb.String(), nil
	default:
		return "", fmt.Errorf("unknown tool: %s", name)
	}
}

// StoryTools returns the default MCP-compatible ToolProvider for this Service.
func (s *Service) StoryTools() *StoryToolProvider {
	return &StoryToolProvider{Backend: &StoreWorkspace{Store: s.Store}, RAG: s.RAG}
}
