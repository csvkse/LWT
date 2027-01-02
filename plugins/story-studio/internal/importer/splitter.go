package importer

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"linuxwebtool.local/story-studio/internal/model"
)

const (
	// MaxCustomRegexLineLen caps the rune length of any line considered as a chapter/volume heading.
	MaxCustomRegexLineLen = 120
	// DefaultMaxChunkWords is the default target size for LengthFallbackStrategy.
	DefaultMaxChunkWords = 3000
	// ShortChapterThreshold flags chapters shorter than 100 words as too_short.
	ShortChapterThreshold = 100
	// LongChapterThreshold flags chapters longer than 15,000 words as too_long.
	LongChapterThreshold = 15000
	// ChapterPreviewRunes caps ImportChapterEntry.Preview length.
	ChapterPreviewRunes = 160
)

// Warning codes emitted by DiagnoseChapters.
const (
	WarningTooShort         = "too_short"
	WarningTooLong          = "too_long"
	WarningNumberGap        = "number_gap"
	WarningDuplicateTitle   = "duplicate_title"
	WarningProloguePreamble = "prologue_preamble"
)

var (
	zhVolumeRe  = regexp.MustCompile(`^\s*(?:第[零一二三四五六七八九十百千万〇两0-9]+[卷部篇辑]|卷[零一二三四五六七八九十百千万〇两0-9]+|外传|番外卷)(?:[\s:：—\-·].*)?$`)
	zhChapterRe = regexp.MustCompile(`^\s*(?:第[零一二三四五六七八九十百千万〇两0-9]+[章节回集幕话]|[（(]?[0-9]{1,4}[）)][\.、\s]+|(?:楔子|序章|序幕|引言|前言|终章|尾声|番外|后记))(?:[\s:：—\-·].*)?$`)

	enVolumeRe  = regexp.MustCompile(`(?i)^\s*(?:Book|Volume)\s+[0-9IVXLCDM]+(?:[\s:：—\-].*)?$`)
	enChapterRe = regexp.MustCompile(`(?i)^\s*(?:(?:Chapter|Part)\s+[0-9IVXLCDM]+|(?:Prologue|Epilogue)(?:\s+[0-9IVXLCDM]+)?)(?:[\s:：—\-].*)?$`)

	mdHeadingRe = regexp.MustCompile(`^(#{1,2})\s+(.+?)\s*#*\s*$`)

	numZhRe    = regexp.MustCompile(`第([零一二三四五六七八九十百千万〇两0-9]+)[章节回集幕话]`)
	numEnRe    = regexp.MustCompile(`(?i)(?:Chapter|Part)\s+([0-9]+|[IVXLCDM]+)\b`)
	numLeadRe  = regexp.MustCompile(`^\s*[（(]?([0-9]{1,5})[）)]?[\.、\s]`)
)

// RawChapter represents one finalized chapter ready to be written to staging.
type RawChapter struct {
	Volume             string
	Title              string
	Content            string
	IsProloguePreamble bool
}

// ChapterSink receives finalized chapters incrementally so full book text is never buffered in RAM.
type ChapterSink interface {
	Emit(ch RawChapter) error
}

type sliceSink struct {
	items *[]RawChapter
}

func (s sliceSink) Emit(ch RawChapter) error {
	*s.items = append(*s.items, ch)
	return nil
}

// LineSplitter defines the streaming chapter splitting strategy contract.
type LineSplitter interface {
	FeedLine(line string) error
	Finish() error
	MatchedHeadings() int
}

// NativeStructureStrategy normalizes and emits pre-structured chapters (EPUB spine / DOCX headings / ZIP files).
type NativeStructureStrategy struct {
	sink ChapterSink
}

// NewNativeStructureStrategy creates a pass-through strategy for natively structured formats.
func NewNativeStructureStrategy(sink ChapterSink) *NativeStructureStrategy {
	return &NativeStructureStrategy{sink: sink}
}

// EmitChapters emits pre-structured chapters through the sink with sanitized titles and normalized bodies.
func (n *NativeStructureStrategy) EmitChapters(chapters []RawChapter) error {
	for i, ch := range chapters {
		title := sanitizeTitle(ch.Title)
		if title == "" {
			title = fmt.Sprintf("第 %d 章", i+1)
		}
		if err := n.sink.Emit(RawChapter{
			Volume:             sanitizeTitle(ch.Volume),
			Title:              title,
			Content:            strings.TrimSpace(normalizeLineEndings(ch.Content)),
			IsProloguePreamble: ch.IsProloguePreamble,
		}); err != nil {
			return err
		}
	}
	return nil
}

// NewLineSplitter creates a LineSplitter for the named strategy (zh_standard, en_chapter, markdown, custom, length).
func NewLineSplitter(strategy, customRegex string, maxChunkWords int, sink ChapterSink) (LineSplitter, error) {
	switch normalizeSplitStrategy(strategy) {
	case "", "auto", "zh_standard":
		return &RegexChapterStrategy{
			mode:      "zh_standard",
			volumeRe:  zhVolumeRe,
			chapterRe: zhChapterRe,
			sink:      sink,
		}, nil
	case "en_chapter":
		return &RegexChapterStrategy{
			mode:      "en_chapter",
			volumeRe:  enVolumeRe,
			chapterRe: enChapterRe,
			sink:      sink,
		}, nil
	case "markdown", "markdown_h1_h2":
		return &RegexChapterStrategy{
			mode: "markdown",
			sink: sink,
		}, nil
	case "custom":
		pat := strings.TrimSpace(customRegex)
		if pat == "" {
			return nil, newImportError(ErrInvalidRegex, 400, "INVALID_REGEX", "自定义分章模式必须提供正则表达式")
		}
		re, err := regexp.Compile(pat)
		if err != nil {
			return nil, newImportError(ErrInvalidRegex, 400, "INVALID_REGEX", fmt.Sprintf("自定义分章正则编译失败: %v", err))
		}
		return &RegexChapterStrategy{
			mode:      "custom",
			chapterRe: re,
			sink:      sink,
		}, nil
	case "length":
		if maxChunkWords <= 0 {
			maxChunkWords = DefaultMaxChunkWords
		}
		return &LengthFallbackStrategy{
			maxWords: maxChunkWords,
			sink:     sink,
		}, nil
	default:
		return nil, newImportError(ErrInvalidOperation, 400, "INVALID_SPLIT_STRATEGY", fmt.Sprintf("不支持的分章策略: %s", strategy))
	}
}

// RegexChapterStrategy splits streaming lines using linear-time RE2 patterns (zh_standard / en_chapter / markdown / custom).
type RegexChapterStrategy struct {
	mode      string
	volumeRe  *regexp.Regexp
	chapterRe *regexp.Regexp
	sink      ChapterSink

	inFence       bool
	fenceMarker   string
	currentVolume string
	hasChapter    bool
	currentTitle  string
	bodyBuf       strings.Builder
	preambleBuf   strings.Builder
	matchedCount  int
}

// MatchedHeadings returns the number of chapter headings matched during streaming.
func (s *RegexChapterStrategy) MatchedHeadings() int {
	return s.matchedCount
}

// FeedLine processes one decoded line.
func (s *RegexChapterStrategy) FeedLine(line string) error {
	trimmed := strings.TrimSpace(line)

	// Track fenced code blocks in markdown mode so `# comment` inside code is ignored.
	if s.mode == "markdown" {
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			marker := trimmed[:3]
			if !s.inFence {
				s.inFence = true
				s.fenceMarker = marker
			} else if marker == s.fenceMarker {
				s.inFence = false
				s.fenceMarker = ""
			}
			s.appendBodyLine(line)
			return nil
		}
		if s.inFence {
			s.appendBodyLine(line)
			return nil
		}
	}

	if trimmed != "" && utf8.RuneCountInString(trimmed) <= MaxCustomRegexLineLen {
		if isVol, volTitle := s.matchVolume(trimmed); isVol {
			if err := s.flushCurrentChapter(); err != nil {
				return err
			}
			s.currentVolume = sanitizeTitle(volTitle)
			return nil
		}
		if isCh, chTitle := s.matchChapter(trimmed); isCh {
			if !s.hasChapter {
				if err := s.flushPreamble(); err != nil {
					return err
				}
			} else {
				if err := s.flushCurrentChapter(); err != nil {
					return err
				}
			}
			s.currentTitle = sanitizeTitle(chTitle)
			s.hasChapter = true
			s.matchedCount++
			return nil
		}
	}

	s.appendBodyLine(line)
	return nil
}

// Finish flushes any pending chapter or unsplit preamble.
func (s *RegexChapterStrategy) Finish() error {
	if s.hasChapter {
		return s.flushCurrentChapter()
	}
	preamble := strings.TrimSpace(s.preambleBuf.String())
	if preamble != "" {
		return s.sink.Emit(RawChapter{
			Volume:  s.currentVolume,
			Title:   "第 1 章",
			Content: preamble,
		})
	}
	return nil
}

func (s *RegexChapterStrategy) matchVolume(trimmed string) (bool, string) {
	if s.mode == "markdown" {
		if m := mdHeadingRe.FindStringSubmatch(trimmed); m != nil && m[1] == "#" {
			title := strings.TrimSpace(m[2])
			if looksLikeVolumeHeading(title) {
				return true, title
			}
		}
		return false, ""
	}
	if s.volumeRe != nil && s.volumeRe.MatchString(trimmed) {
		return true, trimmed
	}
	return false, ""
}

func (s *RegexChapterStrategy) matchChapter(trimmed string) (bool, string) {
	if s.mode == "markdown" {
		if m := mdHeadingRe.FindStringSubmatch(trimmed); m != nil {
			return true, strings.TrimSpace(m[2])
		}
		return false, ""
	}
	if s.chapterRe != nil && s.chapterRe.MatchString(trimmed) {
		return true, trimmed
	}
	return false, ""
}

func (s *RegexChapterStrategy) appendBodyLine(line string) {
	if s.hasChapter {
		if s.bodyBuf.Len() > 0 {
			s.bodyBuf.WriteByte('\n')
		}
		s.bodyBuf.WriteString(line)
		return
	}
	if s.preambleBuf.Len() > 0 {
		s.preambleBuf.WriteByte('\n')
	}
	s.preambleBuf.WriteString(line)
}

func (s *RegexChapterStrategy) flushPreamble() error {
	preamble := strings.TrimSpace(s.preambleBuf.String())
	s.preambleBuf.Reset()
	if preamble == "" {
		return nil
	}
	return s.sink.Emit(RawChapter{
		Title:              "序言 / 简介候选",
		Content:            preamble,
		IsProloguePreamble: true,
	})
}

func (s *RegexChapterStrategy) flushCurrentChapter() error {
	if !s.hasChapter {
		return nil
	}
	title := s.currentTitle
	if title == "" {
		title = fmt.Sprintf("第 %d 章", s.matchedCount)
	}
	err := s.sink.Emit(RawChapter{
		Volume:  s.currentVolume,
		Title:   title,
		Content: strings.TrimSpace(s.bodyBuf.String()),
	})
	s.bodyBuf.Reset()
	s.hasChapter = false
	s.currentTitle = ""
	return err
}

// LengthFallbackStrategy splits unstructured text into balanced chunks by word count at line/sentence boundaries.
type LengthFallbackStrategy struct {
	maxWords int
	sink     ChapterSink

	buf       strings.Builder
	curWords  int
	emitted   int
}

// MatchedHeadings always returns 0 for length-based fallback.
func (l *LengthFallbackStrategy) MatchedHeadings() int { return 0 }

// FeedLine appends one line and flushes a chunk when maxWords is reached.
func (l *LengthFallbackStrategy) FeedLine(line string) error {
	lineWords := CountWords(line)

	// If a single line exceeds maxWords by itself, flush existing buffer then slice the line cleanly.
	if lineWords > l.maxWords {
		if err := l.flush(); err != nil {
			return err
		}
		for _, chunk := range splitLongLineByWords(line, l.maxWords) {
			l.emitted++
			if err := l.sink.Emit(RawChapter{
				Title:   fmt.Sprintf("第 %d 章", l.emitted),
				Content: strings.TrimSpace(chunk),
			}); err != nil {
				return err
			}
		}
		return nil
	}

	if l.curWords > 0 && l.curWords+lineWords > l.maxWords {
		if err := l.flush(); err != nil {
			return err
		}
	}

	if l.buf.Len() > 0 {
		l.buf.WriteByte('\n')
	}
	l.buf.WriteString(line)
	l.curWords += lineWords
	return nil
}

// Finish flushes any remaining text.
func (l *LengthFallbackStrategy) Finish() error {
	return l.flush()
}

func (l *LengthFallbackStrategy) flush() error {
	text := strings.TrimSpace(l.buf.String())
	l.buf.Reset()
	l.curWords = 0
	if text == "" {
		return nil
	}
	l.emitted++
	return l.sink.Emit(RawChapter{
		Title:   fmt.Sprintf("第 %d 章", l.emitted),
		Content: text,
	})
}

func splitLongLineByWords(line string, maxWords int) []string {
	runes := []rune(strings.TrimSpace(line))
	if len(runes) == 0 {
		return nil
	}
	var out []string
	start := 0
	words := 0
	lastBreak := -1
	for i, r := range runes {
		if !unicode.IsSpace(r) {
			words++
		}
		if r == '。' || r == '！' || r == '？' || r == '.' || r == '!' || r == '?' {
			lastBreak = i + 1
		}
		if words >= maxWords {
			cut := i + 1
			if lastBreak > start && (i+1-lastBreak) < maxWords/3 {
				cut = lastBreak
			}
			out = append(out, string(runes[start:cut]))
			start = cut
			words = 0
			lastBreak = -1
		}
	}
	if start < len(runes) {
		if rem := strings.TrimSpace(string(runes[start:])); rem != "" {
			out = append(out, rem)
		}
	}
	return out
}

// ChooseTextSplitStrategy inspects a decoded text sample to pick the best built-in strategy.
func ChooseTextSplitStrategy(format, sample string) string {
	var mdHits, zhHits, enHits int
	inFence := false
	for _, line := range strings.Split(sample, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		if utf8.RuneCountInString(trimmed) > MaxCustomRegexLineLen {
			continue
		}
		if format == "md" && mdHeadingRe.MatchString(trimmed) {
			mdHits++
		}
		if zhChapterRe.MatchString(trimmed) {
			zhHits++
		}
		if enChapterRe.MatchString(trimmed) {
			enHits++
		}
	}
	if format == "md" && mdHits > 0 {
		return "markdown"
	}
	if zhHits > 0 && zhHits >= enHits {
		return "zh_standard"
	}
	if enHits > 0 {
		return "en_chapter"
	}
	return "zh_standard"
}

// DiagnoseChapters computes anomaly warnings (too_short, too_long, number_gap, duplicate_title, prologue_preamble)
// across all staged chapters in place.
func DiagnoseChapters(chapters []model.ImportChapterEntry) {
	// Count normalized titles among non-excluded chapters for duplicate detection.
	titleCounts := make(map[string]int, len(chapters))
	for _, ch := range chapters {
		if ch.Excluded {
			continue
		}
		norm := strings.ToLower(strings.TrimSpace(ch.Title))
		if norm != "" {
			titleCounts[norm]++
		}
	}

	prevNum := -1
	prevVol := ""

	for i := range chapters {
		ch := &chapters[i]
		keepPrologue := hasWarning(ch.Warnings, WarningProloguePreamble)
		var warns []string
		if keepPrologue {
			warns = append(warns, WarningProloguePreamble)
		}
		if ch.WordCount < ShortChapterThreshold {
			warns = append(warns, WarningTooShort)
		}
		if ch.WordCount > LongChapterThreshold {
			warns = append(warns, WarningTooLong)
		}

		if !ch.Excluded {
			norm := strings.ToLower(strings.TrimSpace(ch.Title))
			if norm != "" && titleCounts[norm] > 1 {
				warns = append(warns, WarningDuplicateTitle)
			}

			if num, ok := ExtractChapterNumber(ch.Title); ok && num > 0 {
				if ch.Volume != prevVol {
					prevVol = ch.Volume
					prevNum = num
				} else {
					if prevNum > 0 && num > prevNum+1 {
						warns = append(warns, WarningNumberGap)
					}
					if num > prevNum {
						prevNum = num
					}
				}
			}
		}

		ch.Warnings = warns
	}
}

func hasWarning(warns []string, code string) bool {
	for _, w := range warns {
		if w == code {
			return true
		}
	}
	return false
}

// ExtractChapterNumber extracts a positive integer chapter number from Chinese, English, or Arabic-prefixed titles.
func ExtractChapterNumber(title string) (int, bool) {
	if m := numZhRe.FindStringSubmatch(title); m != nil {
		if n, ok := parseArabicOrChineseInt(m[1]); ok {
			return n, true
		}
	}
	if m := numEnRe.FindStringSubmatch(title); m != nil {
		if n, err := strconv.Atoi(m[1]); err == nil && n > 0 {
			return n, true
		}
		if n, ok := parseRomanInt(m[1]); ok {
			return n, true
		}
	}
	if m := numLeadRe.FindStringSubmatch(title); m != nil {
		if n, err := strconv.Atoi(m[1]); err == nil && n > 0 {
			return n, true
		}
	}
	return 0, false
}

func parseArabicOrChineseInt(s string) (int, bool) {
	if n, err := strconv.Atoi(s); err == nil && n > 0 {
		return n, true
	}
	return parseChineseInt(s)
}

func parseChineseInt(s string) (int, bool) {
	digitMap := map[rune]int{
		'零': 0, '〇': 0,
		'一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
		'五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
	}
	unitMap := map[rune]int{
		'十': 10, '百': 100, '千': 1000, '万': 10000,
	}

	total := 0
	section := 0
	num := 0
	hasAny := false
	for _, r := range s {
		if d, ok := digitMap[r]; ok {
			num = d
			hasAny = true
			continue
		}
		if u, ok := unitMap[r]; ok {
			hasAny = true
			if u == 10000 {
				section = (section + num) * u
				total += section
				section = 0
				num = 0
			} else {
				if num == 0 {
					num = 1
				}
				section += num * u
				num = 0
			}
			continue
		}
		return 0, false
	}
	if !hasAny {
		return 0, false
	}
	val := total + section + num
	return val, val > 0
}

func parseRomanInt(s string) (int, bool) {
	s = strings.ToUpper(strings.TrimSpace(s))
	if s == "" {
		return 0, false
	}
	vals := map[byte]int{'I': 1, 'V': 5, 'X': 10, 'L': 50, 'C': 100, 'D': 500, 'M': 1000}
	total := 0
	prev := 0
	for i := len(s) - 1; i >= 0; i-- {
		v, ok := vals[s[i]]
		if !ok {
			return 0, false
		}
		if v < prev {
			total -= v
		} else {
			total += v
			prev = v
		}
	}
	return total, total > 0
}

func looksLikeVolumeHeading(s string) bool {
	return zhVolumeRe.MatchString(s) || enVolumeRe.MatchString(s)
}

func normalizeSplitStrategy(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "markdown_h1_h2" {
		return "markdown"
	}
	return s
}

// CountWords counts non-whitespace runes (standard Chinese/mixed web-novel character count).
func CountWords(s string) int {
	n := 0
	for _, r := range s {
		if !unicode.IsSpace(r) {
			n++
		}
	}
	return n
}

// BuildPreview extracts up to maxRunes runes from text with collapsed whitespace for compact UI display.
func BuildPreview(s string, maxRunes int) string {
	if maxRunes <= 0 {
		maxRunes = ChapterPreviewRunes
	}
	var b strings.Builder
	count := 0
	prevSpace := true
	for _, r := range s {
		if unicode.IsSpace(r) {
			if !prevSpace && count < maxRunes {
				b.WriteByte(' ')
				count++
				prevSpace = true
			}
			continue
		}
		if count >= maxRunes {
			break
		}
		b.WriteRune(r)
		count++
		prevSpace = false
	}
	return strings.TrimSpace(b.String())
}

// sanitizeTitle enforces the store/markdown.go contract: single-line UTF-8 title without \r, \n, or control chars.
func sanitizeTitle(s string) string {
	s = normalizeLineEndings(s)
	s = strings.ReplaceAll(s, "\n", " ")
	s = cleanControlChars(s)
	return strings.TrimSpace(s)
}
