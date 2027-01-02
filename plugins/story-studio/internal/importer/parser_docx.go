package importer

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/xml"
	"io"
	"strconv"
	"strings"
)

// ParseDOCXFile streams word/document.xml (with word/styles.xml heading resolution) from a DOCX archive,
// recognizing Heading1/Heading2 (including localized names like "标题 1"/"标题 2" and outlineLvl) as chapter boundaries.
func ParseDOCXFile(ctx context.Context, sourcePath string, opts ParseOptions, sink ChapterSink) (ParseMeta, error) {
	zr, err := zip.OpenReader(sourcePath)
	if err != nil {
		return ParseMeta{}, newImportError(ErrInvalidArchive, 400, "INVALID_DOCX", "无法打开 DOCX 归档文件")
	}
	defer zr.Close()

	if err := validateZipArchiveEntries(zr.File); err != nil {
		return ParseMeta{}, err
	}

	var docFile, stylesFile *zip.File
	for _, f := range zr.File {
		lower := strings.ToLower(normalizeZipPath(f.Name))
		switch lower {
		case "word/document.xml":
			docFile = f
		case "word/styles.xml":
			stylesFile = f
		}
	}
	if docFile == nil {
		return ParseMeta{}, newImportError(ErrInvalidArchive, 400, "INVALID_DOCX", "DOCX 缺少 word/document.xml")
	}

	var totalRead int64
	headingLevels := map[string]int{}
	if stylesFile != nil {
		stylesRaw, serr := readZipEntryBounded(stylesFile, &totalRead, MaxUncompressedBytes)
		if serr != nil {
			return ParseMeta{}, serr
		}
		headingLevels = parseDOCXStyleHeadings(stylesRaw)
	}

	rc, err := docFile.Open()
	if err != nil {
		return ParseMeta{}, newImportError(ErrInvalidArchive, 400, "INVALID_DOCX", "无法读取 word/document.xml")
	}
	defer rc.Close()

	remaining := MaxUncompressedBytes - totalRead
	if remaining <= 0 {
		return ParseMeta{}, newImportError(ErrZipBomb, 413, "ZIP_BOMB", "DOCX 解压体积超过 50 MiB 安全上限")
	}
	// Stream word/document.xml with a strict byte-counting LimitReader to enforce 50 MiB uncompressed guard.
	cr := &boundedReader{r: rc, limit: remaining}

	type docxParagraph struct {
		headingLevel int // 0=normal, 1=Heading1, 2=Heading2
		text         string
	}

	var paragraphs []docxParagraph
	hasHeadings := false
	if err := streamDOCXParagraphs(ctx, cr, headingLevels, func(level int, text string) error {
		if level == 1 || level == 2 {
			hasHeadings = true
		}
		paragraphs = append(paragraphs, docxParagraph{headingLevel: level, text: text})
		return nil
	}); err != nil {
		return ParseMeta{}, err
	}

	meta := ParseMeta{
		DetectedEncoding: "utf-8",
		EncodingConf:     "high",
	}

	strategy := normalizeSplitStrategy(opts.SplitStrategy)
	useNative := hasHeadings && (strategy == "" || strategy == "auto" || strategy == "native")

	if useNative {
		meta.EffectiveSplit = "native"
		var currentVolume string
		var currentTitle string
		var hasChapter bool
		var bodyBuf strings.Builder
		var preambleBuf strings.Builder

		flushChapter := func() error {
			if !hasChapter {
				return nil
			}
			err := sink.Emit(RawChapter{
				Volume:  currentVolume,
				Title:   currentTitle,
				Content: strings.TrimSpace(bodyBuf.String()),
			})
			bodyBuf.Reset()
			hasChapter = false
			currentTitle = ""
			return err
		}

		for i, p := range paragraphs {
			trimmed := strings.TrimSpace(p.text)
			if trimmed == "" {
				continue
			}

			if p.headingLevel == 1 {
				// Determine if Heading1 acts as a Volume header (matches volume pattern or immediately precedes Heading2)
				// or as a standalone Chapter heading.
				isVol := looksLikeVolumeHeading(trimmed)
				if !isVol {
					// Look ahead to next non-empty paragraph.
					for j := i + 1; j < len(paragraphs); j++ {
						if strings.TrimSpace(paragraphs[j].text) == "" {
							continue
						}
						if paragraphs[j].headingLevel == 2 {
							isVol = true
						}
						break
					}
				}

				if isVol {
					if err := flushChapter(); err != nil {
						return meta, err
					}
					currentVolume = sanitizeTitle(trimmed)
					continue
				}

				// Heading1 is a Chapter.
				if !hasChapter && strings.TrimSpace(preambleBuf.String()) != "" {
					if err := sink.Emit(RawChapter{
						Title:              "序言 / 简介候选",
						Content:            strings.TrimSpace(preambleBuf.String()),
						IsProloguePreamble: true,
					}); err != nil {
						return meta, err
					}
					preambleBuf.Reset()
				}
				if err := flushChapter(); err != nil {
					return meta, err
				}
				currentTitle = sanitizeTitle(trimmed)
				hasChapter = true
				continue
			}

			if p.headingLevel == 2 {
				if !hasChapter && strings.TrimSpace(preambleBuf.String()) != "" {
					if err := sink.Emit(RawChapter{
						Title:              "序言 / 简介候选",
						Content:            strings.TrimSpace(preambleBuf.String()),
						IsProloguePreamble: true,
					}); err != nil {
						return meta, err
					}
					preambleBuf.Reset()
				}
				if err := flushChapter(); err != nil {
					return meta, err
				}
				currentTitle = sanitizeTitle(trimmed)
				hasChapter = true
				continue
			}

			// Normal paragraph.
			if hasChapter {
				if bodyBuf.Len() > 0 {
					bodyBuf.WriteString("\n\n")
				}
				bodyBuf.WriteString(trimmed)
			} else {
				if preambleBuf.Len() > 0 {
					preambleBuf.WriteString("\n\n")
				}
				preambleBuf.WriteString(trimmed)
			}
		}

		if err := flushChapter(); err != nil {
			return meta, err
		}
		if strings.TrimSpace(preambleBuf.String()) != "" {
			if err := sink.Emit(RawChapter{
				Title:   "第 1 章",
				Content: strings.TrimSpace(preambleBuf.String()),
			}); err != nil {
				return meta, err
			}
		}
		return meta, nil
	}

	// No Heading1/2 or user explicitly requested a regex/length strategy.
	var joined strings.Builder
	for _, p := range paragraphs {
		if joined.Len() > 0 {
			joined.WriteByte('\n')
		}
		joined.WriteString(p.text)
	}
	fullText := joined.String()

	effectiveSplit := strategy
	if effectiveSplit == "" || effectiveSplit == "auto" || effectiveSplit == "native" {
		effectiveSplit = ChooseTextSplitStrategy("txt", fullText)
	}
	meta.EffectiveSplit = effectiveSplit

	splitter, err := NewLineSplitter(effectiveSplit, opts.CustomRegex, opts.MaxChunkWords, sink)
	if err != nil {
		return meta, err
	}
	for _, line := range strings.Split(fullText, "\n") {
		if err := splitter.FeedLine(line); err != nil {
			return meta, err
		}
	}
	if err := splitter.Finish(); err != nil {
		return meta, err
	}
	if (strategy == "" || strategy == "auto") && splitter.MatchedHeadings() == 0 && effectiveSplit != "length" && sinkResettable(sink) {
		if err := resetSink(sink); err == nil {
			lenSplitter, lerr := NewLineSplitter("length", "", opts.MaxChunkWords, sink)
			if lerr == nil {
				for _, line := range strings.Split(fullText, "\n") {
					if err := lenSplitter.FeedLine(line); err != nil {
						return meta, err
					}
				}
				if err := lenSplitter.Finish(); err != nil {
					return meta, err
				}
				meta.EffectiveSplit = "length"
			}
		}
	}
	return meta, nil
}

// parseDOCXStyleHeadings builds a map of lowercase styleId -> heading level (1 or 2) from word/styles.xml.
func parseDOCXStyleHeadings(raw []byte) map[string]int {
	res := make(map[string]int)
	dec := xml.NewDecoder(bytes.NewReader(raw))
	dec.Strict = false

	var curStyleID string
	var curName string
	var curOutline int = -1

	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			local := strings.ToLower(t.Name.Local)
			switch local {
			case "style":
				curStyleID = ""
				curName = ""
				curOutline = -1
				for _, a := range t.Attr {
					if strings.ToLower(a.Name.Local) == "styleid" {
						curStyleID = strings.TrimSpace(a.Value)
					}
				}
			case "name":
				if curStyleID != "" {
					for _, a := range t.Attr {
						if strings.ToLower(a.Name.Local) == "val" {
							curName = strings.TrimSpace(a.Value)
						}
					}
				}
			case "outlinelvl":
				if curStyleID != "" {
					for _, a := range t.Attr {
						if strings.ToLower(a.Name.Local) == "val" {
							if lvl, err := strconv.Atoi(strings.TrimSpace(a.Value)); err == nil {
								curOutline = lvl
							}
						}
					}
				}
			}
		case xml.EndElement:
			if strings.ToLower(t.Name.Local) == "style" && curStyleID != "" {
				lvl := classifyDOCXHeading(curStyleID, curName, curOutline)
				if lvl > 0 {
					res[strings.ToLower(curStyleID)] = lvl
				}
				curStyleID = ""
				curName = ""
				curOutline = -1
			}
		}
	}
	return res
}

func classifyDOCXHeading(styleID, styleName string, outlineLvl int) int {
	for _, candidate := range []string{styleID, styleName} {
		norm := strings.ToLower(strings.TrimSpace(candidate))
		normNoSpace := strings.ReplaceAll(norm, " ", "")
		switch normNoSpace {
		case "heading1", "标题1", "title":
			return 1
		case "heading2", "标题2", "subtitle":
			return 2
		}
	}
	if outlineLvl == 0 {
		return 1
	}
	if outlineLvl == 1 {
		return 2
	}
	return 0
}

func streamDOCXParagraphs(ctx context.Context, r io.Reader, styleMap map[string]int, onPara func(level int, text string) error) error {
	dec := xml.NewDecoder(r)
	dec.Strict = false

	inP := false
	inPPr := false
	inT := false
	paraHeading := 0
	var paraBuf strings.Builder
	paraCount := 0

	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			if err == ErrZipBomb {
				return newImportError(ErrZipBomb, 413, "ZIP_BOMB", "DOCX word/document.xml 解压体积超过 50 MiB 安全上限")
			}
			// Check wrapped ErrZipBomb
			if _, ok := err.(*ImportError); ok {
				return err
			}
			return newImportError(ErrInvalidArchive, 400, "INVALID_DOCX", "解析 DOCX word/document.xml 失败")
		}

		switch t := tok.(type) {
		case xml.StartElement:
			local := strings.ToLower(t.Name.Local)
			switch local {
			case "p":
				inP = true
				inPPr = false
				inT = false
				paraHeading = 0
				paraBuf.Reset()
			case "ppr":
				if inP {
					inPPr = true
				}
			case "pstyle":
				if inP && inPPr {
					for _, a := range t.Attr {
						if strings.ToLower(a.Name.Local) == "val" {
							val := strings.TrimSpace(a.Value)
							if lvl, ok := styleMap[strings.ToLower(val)]; ok {
								paraHeading = lvl
							} else if lvl := classifyDOCXHeading(val, "", -1); lvl > 0 {
								paraHeading = lvl
							}
						}
					}
				}
			case "outlinelvl":
				if inP && inPPr && paraHeading == 0 {
					for _, a := range t.Attr {
						if strings.ToLower(a.Name.Local) == "val" {
							if lvl, err := strconv.Atoi(strings.TrimSpace(a.Value)); err == nil {
								if lvl == 0 {
									paraHeading = 1
								} else if lvl == 1 {
									paraHeading = 2
								}
							}
						}
					}
				}
			case "t":
				if inP {
					inT = true
				}
			case "br", "cr":
				if inP {
					paraBuf.WriteByte('\n')
				}
			case "tab":
				if inP {
					paraBuf.WriteByte('\t')
				}
			}
		case xml.CharData:
			if inP && inT {
				paraBuf.Write(t)
			}
		case xml.EndElement:
			local := strings.ToLower(t.Name.Local)
			switch local {
			case "t":
				inT = false
			case "ppr":
				inPPr = false
			case "p":
				if inP {
					inP = false
					paraCount++
					if ctx != nil && paraCount%256 == 0 {
						if err := ctx.Err(); err != nil {
							return err
						}
					}
					txt := cleanControlChars(normalizeLineEndings(paraBuf.String()))
					if err := onPara(paraHeading, txt); err != nil {
						return err
					}
				}
			}
		}
	}
	return nil
}

type boundedReader struct {
	r     io.Reader
	limit int64
	read  int64
}

func (b *boundedReader) Read(p []byte) (int, error) {
	if b.read > b.limit {
		return 0, newImportError(ErrZipBomb, 413, "ZIP_BOMB", "压缩包解压体积超过 50 MiB 安全上限")
	}
	n, err := b.r.Read(p)
	b.read += int64(n)
	if b.read > b.limit {
		return 0, newImportError(ErrZipBomb, 413, "ZIP_BOMB", "压缩包解压体积超过 50 MiB 安全上限")
	}
	return n, err
}
