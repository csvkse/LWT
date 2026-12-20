package parser

import (
	"bytes"
	"fmt"
	"html"
	"regexp"
	"strings"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	extast "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/parser"
	gmhtml "github.com/yuin/goldmark/renderer/html"
	"github.com/yuin/goldmark/text"
	"go.abhg.dev/goldmark/wikilink"
	"gopkg.in/yaml.v3"

	"lwt/obsidian-vault/internal/model"
)

const (
	TocStartMarker = "<!-- lwt:toc:start -->"
	TocEndMarker   = "<!-- lwt:toc:end -->"
)

var (
	reTag        = regexp.MustCompile(`(?:^|[\s(])#([A-Za-z\p{Han}][A-Za-z0-9_\-/\p{Han}]*)`)
	reHighlight  = regexp.MustCompile(`==([^=\n]+)==`)
	reComment    = regexp.MustCompile(`(?s)%%.*?%%`)
	reCallout    = regexp.MustCompile(`(?s)<blockquote>\s*<p>\[!([A-Za-z-]+)\]([+-]?)\s*([^\n<]*)(.*?)</p>(.*?)</blockquote>`)
	reWikiEmbed  = regexp.MustCompile(`!\[\[([^\]|]+)(?:\|([^\]]*))?\]\]`)
	reWikiLink   = regexp.MustCompile(`\[\[([^\]|]+)(?:\|([^\]]*))?\]\]`)
	reHrefDanger = regexp.MustCompile(`(?i)href="(?:javascript|vbscript|data):[^"]*"`)
	reWordSplit  = regexp.MustCompile(`[\s,.;:!?()\[\]{}"'` + "`" + `]+`)
	reHeadingID  = regexp.MustCompile(`[^\p{L}\p{N}\s_-]+`)
)

// ParsedNote 是解析后的单篇笔记结构。
type ParsedNote struct {
	Frontmatter map[string]any
	Body        string
	Title       string
	Tags        []string
	Aliases     []string
	Headings    []model.Heading
	Links       []model.LinkItem
	Excerpt     string
	WordCount   int
}

// ExtractFrontmatter 剥离并解析 YAML Frontmatter（兼容 Windows/工具链 UTF-8 BOM 与 CRLF）。
func ExtractFrontmatter(raw string) (map[string]any, string) {
	norm := strings.TrimLeft(strings.ReplaceAll(raw, "\r\n", "\n"), "\uFEFF")
	if !strings.HasPrefix(norm, "---\n") {
		return nil, norm
	}
	rest := norm[4:]
	endIdx := strings.Index(rest, "\n---\n")
	endLen := 5
	if endIdx < 0 {
		if strings.HasSuffix(rest, "\n---") {
			endIdx = len(rest) - 4
			endLen = 4
		} else {
			endIdx = strings.Index(rest, "\n...\n")
			if endIdx < 0 {
				return nil, norm
			}
			endLen = 5
		}
	}
	yamlBlock := rest[:endIdx]
	body := rest[endIdx+endLen:]
	var fm map[string]any
	if err := yaml.Unmarshal([]byte(yamlBlock), &fm); err != nil {
		return nil, norm
	}
	return fm, body
}

// Parse 解析笔记元数据、标题、标签、别名、大纲（含精确行号）与双链/嵌入。
func Parse(raw string, fallbackTitle string) ParsedNote {
	normRaw := strings.TrimLeft(strings.ReplaceAll(raw, "\r\n", "\n"), "\uFEFF")
	fm, body := ExtractFrontmatter(normRaw)
	fmLines := 0
	if len(body) < len(normRaw) {
		fmLines = strings.Count(normRaw[:len(normRaw)-len(body)], "\n")
	}
	cleanBody := transformOutsideCodeMD(body, func(seg string) string {
		return reComment.ReplaceAllString(seg, "")
	})

	title := fallbackTitle
	if fm != nil {
		if t, ok := fm["title"].(string); ok && strings.TrimSpace(t) != "" {
			title = strings.TrimSpace(t)
		}
	}

	tagSet := make(map[string]bool)
	var tags []string
	addTag := func(t string) {
		t = strings.TrimPrefix(strings.TrimSpace(t), "#")
		if t == "" || tagSet[strings.ToLower(t)] {
			return
		}
		tagSet[strings.ToLower(t)] = true
		tags = append(tags, t)
	}

	var aliases []string
	if fm != nil {
		for _, t := range extractStringList(fm["tags"]) {
			addTag(t)
		}
		for _, t := range extractStringList(fm["tag"]) {
			addTag(t)
		}
		aliases = extractStringList(fm["aliases"])
		if len(aliases) == 0 {
			aliases = extractStringList(fm["alias"])
		}
	}

	// 使用 Goldmark AST 提取标题大纲与非代码正文（100% 遵循 CommonMark，规避嵌套围栏/行内多反引号/缩进代码块误判）
	md := goldmark.New(goldmark.WithExtensions(extension.GFM))
	bodyBytes := []byte(cleanBody)
	reader := text.NewReader(bodyBytes)
	doc := md.Parser().Parse(reader)

	proseText := extractProseTextFromAST(doc, bodyBytes)
	for _, m := range reTag.FindAllStringSubmatch(proseText, -1) {
		addTag(m[1])
	}

	var links []model.LinkItem
	seenLink := make(map[string]bool)
	addLink := func(rawTarget, display string, isEmbed bool) {
		t := strings.TrimSpace(rawTarget)
		if t == "" {
			return
		}
		key := fmt.Sprintf("%v|%s", isEmbed, t)
		if seenLink[key] {
			return
		}
		seenLink[key] = true
		links = append(links, model.LinkItem{
			RawTarget: t,
			Display:   strings.TrimSpace(display),
			IsEmbed:   isEmbed,
		})
	}
	for _, m := range reWikiEmbed.FindAllStringSubmatch(proseText, -1) {
		addLink(m[1], m[2], true)
	}
	noEmbeds := reWikiEmbed.ReplaceAllString(proseText, "")
	for _, m := range reWikiLink.FindAllStringSubmatch(noEmbeds, -1) {
		addLink(m[1], m[2], false)
	}

	var headings []model.Heading
	_ = ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if entering && n.Kind() == ast.KindHeading {
			h := n.(*ast.Heading)
			txt := strings.TrimSpace(string(h.Text(bodyBytes)))
			if txt != "" {
				lineNo := 1
				if h.Lines() != nil && h.Lines().Len() > 0 {
					start := h.Lines().At(0).Start
					if start >= 0 && start <= len(bodyBytes) {
						lineNo = fmLines + strings.Count(cleanBody[:start], "\n") + 1
					}
				}
				headings = append(headings, model.Heading{
					Level: h.Level,
					Text:  txt,
					ID:    SlugifyHeading(txt),
					Line:  lineNo,
				})
				if title == fallbackTitle && h.Level == 1 && (fm == nil || fm["title"] == nil) {
					title = txt
				}
			}
		}
		return ast.WalkContinue, nil
	})

	excerpt := buildExcerptFromProse(proseText)
	wordCount := countWordsFromProse(proseText)

	return ParsedNote{
		Frontmatter: fm,
		Body:        body,
		Title:       title,
		Tags:        tags,
		Aliases:     aliases,
		Headings:    headings,
		Links:       links,
		Excerpt:     excerpt,
		WordCount:   wordCount,
	}
}

// RenderOptions 控制渲染 HTML 时的双链与附件解析。
type RenderOptions struct {
	ResolveLink  func(rawTarget string) (href string, exists bool, isImage bool)
	ResolveAsset func(rawTarget string) (src string, exists bool)
}

// RenderHTML 将 Obsidian Markdown 渲染为安全 HTML（剥离原始 HTML 与危险协议，严格保护围栏与行内代码）。
func RenderHTML(raw string, opts RenderOptions) string {
	_, body := ExtractFrontmatter(raw)
	// 仅在代码块与行内代码之外剥离 %%注释%% 与转换 ![[嵌入]]，避免破坏教程/BAT/SQL 中的示例代码
	clean := transformOutsideCodeMD(body, func(seg string) string {
		seg = reComment.ReplaceAllString(seg, "")
		return reWikiEmbed.ReplaceAllStringFunc(seg, func(full string) string {
			m := reWikiEmbed.FindStringSubmatch(full)
			if len(m) < 2 {
				return full
			}
			target := strings.TrimSpace(m[1])
			alt := strings.TrimSpace(m[2])
			if alt == "" {
				alt = target
			}
			if opts.ResolveAsset != nil && isImageExt(target) {
				if src, ok := opts.ResolveAsset(target); ok && src != "" {
					return fmt.Sprintf("![%s](%s)", escapeMDAlt(alt), src)
				}
			}
			return fmt.Sprintf("[[%s|%s]]", target, alt)
		})
	})

	resolver := &customWikiResolver{resolve: opts.ResolveLink}
	md := goldmark.New(
		goldmark.WithExtensions(
			extension.GFM,
			extension.TaskList,
			extension.Strikethrough,
			extension.Table,
			&wikilink.Extender{Resolver: resolver},
		),
		goldmark.WithParserOptions(
			parser.WithAutoHeadingID(),
		),
		goldmark.WithRendererOptions(
			gmhtml.WithHardWraps(),
			// 默认不启用 WithUnsafe()，彻底阻断内嵌 <script>/<iframe> 等原始 HTML
		),
	)

	var buf bytes.Buffer
	if err := md.Convert([]byte(clean), &buf); err != nil {
		return "<pre>" + html.EscapeString(clean) + "</pre>"
	}

	out := buf.String()
	// 安全过滤危险协议链接
	out = reHrefDanger.ReplaceAllString(out, `href="#"`)
	// ==高亮== 转换（跳过代码块）
	out = transformOutsideCode(out, func(seg string) string {
		return reHighlight.ReplaceAllString(seg, `<mark class="obs-highlight">$1</mark>`)
	})
	// Obsidian Callout 转换：> [!NOTE] 标题
	out = reCallout.ReplaceAllStringFunc(out, func(block string) string {
		m := reCallout.FindStringSubmatch(block)
		if len(m) < 6 {
			return block
		}
		kind := strings.ToLower(m[1])
		fold := m[2]
		title := strings.TrimSpace(m[3])
		if title == "" {
			title = strings.ToUpper(kind[:1]) + kind[1:]
		}
		firstRest := strings.TrimSpace(m[4])
		otherBlocks := m[5]
		var inner strings.Builder
		if firstRest != "" {
			inner.WriteString("<p>")
			inner.WriteString(firstRest)
			inner.WriteString("</p>")
		}
		inner.WriteString(otherBlocks)
		icon := calloutIcon(kind)
		if fold == "-" || fold == "+" {
			openAttr := ""
			if fold == "+" {
				openAttr = " open"
			}
			return fmt.Sprintf(`<details class="obs-callout obs-callout-%s"%s><summary class="obs-callout-title">%s %s</summary><div class="obs-callout-body">%s</div></details>`,
				html.EscapeString(kind), openAttr, icon, title, inner.String())
		}
		return fmt.Sprintf(`<div class="obs-callout obs-callout-%s"><div class="obs-callout-title">%s %s</div><div class="obs-callout-body">%s</div></div>`,
			html.EscapeString(kind), icon, title, inner.String())
	})
	return out
}

type customWikiResolver struct {
	resolve func(rawTarget string) (href string, exists bool, isImage bool)
}

func (r *customWikiResolver) ResolveWikilink(n *wikilink.Node) ([]byte, error) {
	target := string(n.Target)
	if len(n.Fragment) > 0 {
		target += "#" + string(n.Fragment)
	}
	if r.resolve == nil {
		return []byte("#note:" + target), nil
	}
	href, exists, _ := r.resolve(target)
	if !exists && href == "" {
		return []byte("#ghost:" + target), nil
	}
	return []byte(href), nil
}

// SyncTocBlock 在 <!-- lwt:toc:start --> 与 <!-- lwt:toc:end --> 之间写入目录树索引，不触碰标记外正文。
func SyncTocBlock(existing string, tocBody string) string {
	block := TocStartMarker + "\n" + strings.TrimRight(tocBody, "\n") + "\n" + TocEndMarker
	start := strings.Index(existing, TocStartMarker)
	end := strings.Index(existing, TocEndMarker)
	if start >= 0 && end > start {
		end += len(TocEndMarker)
		return existing[:start] + block + existing[end:]
	}
	if strings.TrimSpace(existing) == "" {
		return block + "\n"
	}
	return strings.TrimRight(existing, "\n") + "\n\n" + block + "\n"
}

// SlugifyHeading 生成稳定的标题锚点 ID。
func SlugifyHeading(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = reHeadingID.ReplaceAllString(s, "")
	s = strings.Join(strings.Fields(s), "-")
	if s == "" {
		return "section"
	}
	return s
}

func extractStringList(v any) []string {
	switch val := v.(type) {
	case string:
		var out []string
		for _, part := range strings.Split(val, ",") {
			p := strings.TrimSpace(part)
			if p != "" {
				out = append(out, p)
			}
		}
		return out
	case []any:
		var out []string
		for _, item := range val {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	case []string:
		return val
	default:
		return nil
	}
}

// extractProseTextFromAST 基于 Goldmark AST 提取排除围栏代码块、缩进代码块与行内代码后的正文文本。
func extractProseTextFromAST(doc ast.Node, src []byte) string {
	var b strings.Builder
	_ = ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		switch n.Kind() {
		case ast.KindFencedCodeBlock, ast.KindCodeBlock, ast.KindCodeSpan, ast.KindHTMLBlock, ast.KindRawHTML:
			return ast.WalkSkipChildren, nil
		case ast.KindText:
			if entering {
				tn := n.(*ast.Text)
				b.Write(tn.Segment.Value(src))
				if tn.SoftLineBreak() || tn.HardLineBreak() {
					b.WriteByte('\n')
				}
			}
		case ast.KindParagraph, ast.KindHeading, ast.KindListItem, ast.KindBlockquote, extast.KindTableCell:
			if !entering {
				b.WriteByte('\n')
			}
		}
		return ast.WalkContinue, nil
	})
	return b.String()
}

// transformOutsideCodeMD 按 CommonMark 规则仅对围栏代码块（含引用块内嵌围栏、波浪号与任意长度嵌套围栏）
// 以及多反引号行内代码之外的片段执行 fn，避免破坏代码内的 %% 或 ![[...]]。
func transformOutsideCodeMD(s string, fn func(string) string) string {
	lines := strings.Split(s, "\n")
	var out []string
	var proseBuf []string
	flushProse := func() {
		if len(proseBuf) == 0 {
			return
		}
		transformed := transformOutsideInlineCode(strings.Join(proseBuf, "\n"), fn)
		out = append(out, transformed)
		proseBuf = proseBuf[:0]
	}

	var fenceChar byte
	fenceLen := 0
	fenceQuoteDepth := 0

	for _, line := range lines {
		quoteDepth, rest := stripBlockquotePrefix(line)
		markerChar, markerLen, info := parseFenceMarker(rest)

		if fenceChar == 0 {
			if markerLen >= 3 && (markerChar != '`' || !strings.ContainsRune(info, '`')) {
				flushProse()
				fenceChar = markerChar
				fenceLen = markerLen
				fenceQuoteDepth = quoteDepth
				out = append(out, line)
				continue
			}
			proseBuf = append(proseBuf, line)
			continue
		}

		// 处于围栏内部：只有 quoteDepth 匹配（或未嵌套）、同种字符、长度 >= 开启长度且后随纯空白才闭合
		out = append(out, line)
		if quoteDepth >= fenceQuoteDepth && markerChar == fenceChar && markerLen >= fenceLen && strings.TrimSpace(info) == "" {
			fenceChar = 0
			fenceLen = 0
			fenceQuoteDepth = 0
		}
	}
	flushProse()
	return strings.Join(out, "\n")
}

func stripBlockquotePrefix(line string) (int, string) {
	depth := 0
	rest := line
	for {
		trimmed := strings.TrimLeft(rest, " \t")
		if len(trimmed) > 0 && trimmed[0] == '>' {
			depth++
			rest = trimmed[1:]
			if len(rest) > 0 && (rest[0] == ' ' || rest[0] == '\t') {
				rest = rest[1:]
			}
			continue
		}
		return depth, rest
	}
}

func parseFenceMarker(s string) (byte, int, string) {
	// CommonMark 允许最多 3 个前导空格
	spaces := 0
	i := 0
	for i < len(s) && s[i] == ' ' && spaces < 4 {
		spaces++
		i++
	}
	if spaces >= 4 || i >= len(s) {
		return 0, 0, ""
	}
	ch := s[i]
	if ch != '`' && ch != '~' {
		return 0, 0, ""
	}
	start := i
	for i < len(s) && s[i] == ch {
		i++
	}
	count := i - start
	if count < 3 {
		return 0, 0, ""
	}
	return ch, count, s[i:]
}

func transformOutsideInlineCode(s string, fn func(string) string) string {
	var b strings.Builder
	i := 0
	segStart := 0
	n := len(s)
	for i < n {
		if s[i] != '`' {
			i++
			continue
		}
		runStart := i
		for i < n && s[i] == '`' {
			i++
		}
		runLen := i - runStart
		// 查找同长度闭合反引号串（CommonMark exact run-length match）
		closePos := -1
		j := i
		for j < n {
			if s[j] != '`' {
				j++
				continue
			}
			cStart := j
			for j < n && s[j] == '`' {
				j++
			}
			if j-cStart == runLen {
				closePos = j
				break
			}
		}
		if closePos >= 0 {
			if runStart > segStart {
				b.WriteString(fn(s[segStart:runStart]))
			}
			b.WriteString(s[runStart:closePos])
			i = closePos
			segStart = closePos
		}
	}
	if segStart < n {
		b.WriteString(fn(s[segStart:]))
	}
	return b.String()
}

func buildExcerptFromProse(prose string) string {
	lines := strings.Split(prose, "\n")
	var parts []string
	total := 0
	for _, line := range lines {
		t := strings.TrimSpace(line)
		if t == "" || strings.HasPrefix(t, "<!--") || t == "---" {
			continue
		}
		t = strings.ReplaceAll(t, "==", "")
		parts = append(parts, t)
		total += len([]rune(t))
		if total >= 160 {
			break
		}
	}
	joined := strings.Join(parts, " ")
	runes := []rune(joined)
	if len(runes) > 160 {
		return string(runes[:160]) + "…"
	}
	return joined
}

func countWordsFromProse(prose string) int {
	text := prose
	// 中文按字计数 + 英文按词计数
	han := 0
	for _, r := range text {
		if r >= 0x4E00 && r <= 0x9FFF {
			han++
		}
	}
	latin := 0
	for _, tok := range reWordSplit.Split(text, -1) {
		if tok == "" {
			continue
		}
		hasLatin := false
		for _, r := range tok {
			if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
				hasLatin = true
				break
			}
		}
		if hasLatin {
			latin++
		}
	}
	return han + latin
}

func transformOutsideCode(h string, fn func(string) string) string {
	var out strings.Builder
	rest := h
	for {
		idx := strings.Index(rest, "<code")
		if idx < 0 {
			out.WriteString(fn(rest))
			break
		}
		out.WriteString(fn(rest[:idx]))
		end := strings.Index(rest[idx:], "</code>")
		if end < 0 {
			out.WriteString(rest[idx:])
			break
		}
		out.WriteString(rest[idx : idx+end+7])
		rest = rest[idx+end+7:]
	}
	return out.String()
}

func isImageExt(p string) bool {
	low := strings.ToLower(p)
	for _, ext := range []string{".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".svg"} {
		if strings.HasSuffix(low, ext) {
			return true
		}
	}
	return false
}

func escapeMDAlt(s string) string {
	s = strings.ReplaceAll(s, "[", "")
	s = strings.ReplaceAll(s, "]", "")
	return s
}

func calloutIcon(kind string) string {
	switch kind {
	case "note", "info":
		return `<span class="obs-callout-badge">INFO</span>`
	case "tip", "hint":
		return `<span class="obs-callout-badge">TIP</span>`
	case "warning", "caution", "attention":
		return `<span class="obs-callout-badge">WARN</span>`
	case "danger", "error", "bug":
		return `<span class="obs-callout-badge">ALERT</span>`
	case "important":
		return `<span class="obs-callout-badge">IMPORTANT</span>`
	case "success", "check", "done":
		return `<span class="obs-callout-badge">DONE</span>`
	case "todo":
		return `<span class="obs-callout-badge">TODO</span>`
	case "quote", "cite":
		return `<span class="obs-callout-badge">QUOTE</span>`
	case "example":
		return `<span class="obs-callout-badge">EXAMPLE</span>`
	default:
		return `<span class="obs-callout-badge">NOTE</span>`
	}
}
