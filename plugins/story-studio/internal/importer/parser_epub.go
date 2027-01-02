package importer

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"net/url"
	"path"
	"strings"
)

// ParseEPUBFile parses an EPUB archive strictly following:
// META-INF/container.xml -> OPF metadata/manifest/spine -> NCX (EPUB2) / NAV (EPUB3) TOC titles,
// while enforcing ZipSlip, symlink, entry-count, and 50 MiB total uncompressed size guards.
func ParseEPUBFile(ctx context.Context, sourcePath string, opts ParseOptions, sink ChapterSink) (ParseMeta, error) {
	zr, err := zip.OpenReader(sourcePath)
	if err != nil {
		return ParseMeta{}, newImportError(ErrInvalidArchive, 400, "INVALID_EPUB", "无法打开 EPUB 归档文件")
	}
	defer zr.Close()

	if err := validateZipArchiveEntries(zr.File); err != nil {
		return ParseMeta{}, err
	}

	entryMap := make(map[string]*zip.File, len(zr.File))
	entryLowerMap := make(map[string]*zip.File, len(zr.File))
	for _, f := range zr.File {
		norm := normalizeZipPath(f.Name)
		entryMap[norm] = f
		entryLowerMap[strings.ToLower(norm)] = f
	}

	var totalRead int64
	readEntry := func(entryPath string) ([]byte, error) {
		norm := normalizeZipPath(entryPath)
		f := entryMap[norm]
		if f == nil {
			f = entryLowerMap[strings.ToLower(norm)]
		}
		if f == nil {
			return nil, nil
		}
		return readZipEntryBounded(f, &totalRead, MaxUncompressedBytes)
	}

	// 1. Parse META-INF/container.xml to locate OPF package document.
	containerRaw, err := readEntry("META-INF/container.xml")
	if err != nil {
		return ParseMeta{}, err
	}
	if len(containerRaw) == 0 {
		return ParseMeta{}, newImportError(ErrInvalidArchive, 400, "INVALID_EPUB", "EPUB 缺少 META-INF/container.xml")
	}
	opfPath, err := parseEPUBContainer(containerRaw)
	if err != nil {
		return ParseMeta{}, err
	}

	// 2. Parse OPF metadata, manifest, and spine.
	opfRaw, err := readEntry(opfPath)
	if err != nil {
		return ParseMeta{}, err
	}
	if len(opfRaw) == 0 {
		return ParseMeta{}, newImportError(ErrInvalidArchive, 400, "INVALID_EPUB", "EPUB 缺少 OPF 包描述文件")
	}
	pkg, err := parseEPUBOPF(opfRaw)
	if err != nil {
		return ParseMeta{}, err
	}

	opfDir := path.Dir(normalizeZipPath(opfPath))
	if opfDir == "." {
		opfDir = ""
	}
	resolveOPF := func(href string) string {
		clean := stripHrefFragment(href)
		if unesc, uerr := url.PathUnescape(clean); uerr == nil {
			clean = unesc
		}
		if opfDir == "" {
			return normalizeZipPath(clean)
		}
		return normalizeZipPath(path.Join(opfDir, clean))
	}

	manifestByID := make(map[string]opfManifestItem, len(pkg.Manifest))
	var navItem *opfManifestItem
	var ncxItem *opfManifestItem
	for i := range pkg.Manifest {
		item := pkg.Manifest[i]
		manifestByID[item.ID] = item
		if hasWord(item.Properties, "nav") {
			c := item
			navItem = &c
		}
		if strings.EqualFold(item.MediaType, "application/x-dtbncx+xml") || (pkg.SpineTOC != "" && item.ID == pkg.SpineTOC) {
			c := item
			ncxItem = &c
		}
	}

	// 3. Parse EPUB3 NAV or EPUB2 NCX TOC for accurate chapter/volume titles.
	tocByPath := make(map[string]epubTOCEntry)
	if navItem != nil {
		navPath := resolveOPF(navItem.Href)
		if raw, rerr := readEntry(navPath); rerr == nil && len(raw) > 0 {
			parseEPUB3Nav(raw, path.Dir(navPath), tocByPath)
		} else if rerr != nil {
			return ParseMeta{}, rerr
		}
	}
	if len(tocByPath) == 0 && ncxItem != nil {
		ncxPath := resolveOPF(ncxItem.Href)
		if raw, rerr := readEntry(ncxPath); rerr == nil && len(raw) > 0 {
			parseEPUB2NCX(raw, path.Dir(ncxPath), tocByPath)
		} else if rerr != nil {
			return ParseMeta{}, rerr
		}
	}

	meta := ParseMeta{
		Title:            sanitizeTitle(pkg.Title),
		Author:           sanitizeTitle(pkg.Creator),
		Premise:          strings.TrimSpace(pkg.Description),
		DetectedEncoding: "utf-8",
		EncodingConf:     "high",
	}

	strategy := normalizeSplitStrategy(opts.SplitStrategy)
	useCustomSplit := strategy != "" && strategy != "auto" && strategy != "native"

	// 4. Read spine items in exact OPF spine order.
	type spineDoc struct {
		href    string
		toc     epubTOCEntry
		heading string
		text    string
		isNav   bool
	}
	var navFullPath string
	if navItem != nil {
		navFullPath = resolveOPF(navItem.Href)
	}

	var docs []spineDoc
	for _, ref := range pkg.Spine {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return meta, err
			}
		}
		if strings.EqualFold(ref.Linear, "no") {
			continue
		}
		item, ok := manifestByID[ref.IDRef]
		if !ok {
			continue
		}
		itemPath := resolveOPF(item.Href)
		if navFullPath != "" && strings.EqualFold(itemPath, navFullPath) {
			continue
		}
		raw, err := readEntry(itemPath)
		if err != nil {
			return meta, err
		}
		if len(raw) == 0 {
			continue
		}
		heading, body := extractXHTMLHeadingAndText(raw)
		if strings.TrimSpace(body) == "" {
			continue
		}
		toc := tocByPath[strings.ToLower(itemPath)]
		docs = append(docs, spineDoc{
			href:    itemPath,
			toc:     toc,
			heading: heading,
			text:    body,
		})
	}

	if useCustomSplit {
		meta.EffectiveSplit = strategy
		splitter, err := NewLineSplitter(strategy, opts.CustomRegex, opts.MaxChunkWords, sink)
		if err != nil {
			return meta, err
		}
		for _, d := range docs {
			for _, line := range strings.Split(d.text, "\n") {
				if err := splitter.FeedLine(line); err != nil {
					return meta, err
				}
			}
		}
		if err := splitter.Finish(); err != nil {
			return meta, err
		}
		return meta, nil
	}

	// NativeStructureStrategy: if EPUB has only 1 big spine document containing regex chapter markers,
	// sub-split it automatically; otherwise emit 1 chapter per spine document in exact spine order.
	if len(docs) == 1 {
		guessed := ChooseTextSplitStrategy("txt", docs[0].text)
		if guessed == "zh_standard" || guessed == "en_chapter" {
			var probe []RawChapter
			probeSink := sliceSink{items: &probe}
			sp, err := NewLineSplitter(guessed, "", opts.MaxChunkWords, probeSink)
			if err == nil {
				for _, line := range strings.Split(docs[0].text, "\n") {
					_ = sp.FeedLine(line)
				}
				_ = sp.Finish()
				if sp.MatchedHeadings() >= 2 {
					meta.EffectiveSplit = guessed
					for _, ch := range probe {
						if err := sink.Emit(ch); err != nil {
							return meta, err
						}
					}
					return meta, nil
				}
			}
		}
	}

	meta.EffectiveSplit = "native"
	chapterIdx := 0
	for _, d := range docs {
		chapterIdx++
		title := sanitizeTitle(d.toc.Title)
		if title == "" {
			title = sanitizeTitle(d.heading)
		}
		if title == "" {
			title = fmt.Sprintf("第 %d 章", chapterIdx)
		}
		body := stripDuplicateLeadingTitle(d.text, title)
		if err := sink.Emit(RawChapter{
			Volume:  sanitizeTitle(d.toc.Volume),
			Title:   title,
			Content: body,
		}); err != nil {
			return meta, err
		}
	}

	return meta, nil
}

type epubContainer struct {
	Rootfiles []struct {
		FullPath string `xml:"full-path,attr"`
	} `xml:"rootfiles>rootfile"`
}

func parseEPUBContainer(raw []byte) (string, error) {
	dec := newSafeXMLDecoder(raw)
	var c epubContainer
	if err := dec.Decode(&c); err != nil {
		return "", newImportError(ErrInvalidArchive, 400, "INVALID_EPUB", "解析 EPUB container.xml 失败")
	}
	for _, rf := range c.Rootfiles {
		if strings.TrimSpace(rf.FullPath) != "" {
			return strings.TrimSpace(rf.FullPath), nil
		}
	}
	return "", newImportError(ErrInvalidArchive, 400, "INVALID_EPUB", "EPUB container.xml 未声明 OPF 路径")
}

type opfPackage struct {
	Title       string
	Creator     string
	Description string
	Manifest    []opfManifestItem
	SpineTOC    string
	Spine       []opfSpineRef
}

type opfManifestItem struct {
	ID         string
	Href       string
	MediaType  string
	Properties string
}

type opfSpineRef struct {
	IDRef  string
	Linear string
}

func parseEPUBOPF(raw []byte) (opfPackage, error) {
	dec := newSafeXMLDecoder(raw)
	var pkg opfPackage
	var inMetadata bool
	var curMetaTag string
	var metaBuf strings.Builder

	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return pkg, newImportError(ErrInvalidArchive, 400, "INVALID_EPUB", "解析 EPUB OPF 元数据失败")
		}
		switch t := tok.(type) {
		case xml.StartElement:
			local := strings.ToLower(t.Name.Local)
			switch local {
			case "metadata":
				inMetadata = true
			case "title", "creator", "description":
				if inMetadata {
					curMetaTag = local
					metaBuf.Reset()
				}
			case "item":
				var item opfManifestItem
				for _, a := range t.Attr {
					switch strings.ToLower(a.Name.Local) {
					case "id":
						item.ID = a.Value
					case "href":
						item.Href = a.Value
					case "media-type":
						item.MediaType = a.Value
					case "properties":
						item.Properties = a.Value
					}
				}
				if item.ID != "" && item.Href != "" {
					pkg.Manifest = append(pkg.Manifest, item)
				}
			case "spine":
				for _, a := range t.Attr {
					if strings.ToLower(a.Name.Local) == "toc" {
						pkg.SpineTOC = a.Value
					}
				}
			case "itemref":
				var ref opfSpineRef
				for _, a := range t.Attr {
					switch strings.ToLower(a.Name.Local) {
					case "idref":
						ref.IDRef = a.Value
					case "linear":
						ref.Linear = a.Value
					}
				}
				if ref.IDRef != "" {
					pkg.Spine = append(pkg.Spine, ref)
				}
			}
		case xml.CharData:
			if inMetadata && curMetaTag != "" {
				metaBuf.Write(t)
			}
		case xml.EndElement:
			local := strings.ToLower(t.Name.Local)
			if local == "metadata" {
				inMetadata = false
			}
			if inMetadata && local == curMetaTag {
				val := strings.TrimSpace(metaBuf.String())
				switch curMetaTag {
				case "title":
					if pkg.Title == "" {
						pkg.Title = val
					}
				case "creator":
					if pkg.Creator == "" {
						pkg.Creator = val
					}
				case "description":
					if pkg.Description == "" {
						pkg.Description = val
					}
				}
				curMetaTag = ""
				metaBuf.Reset()
			}
		}
	}
	if len(pkg.Spine) == 0 {
		return pkg, newImportError(ErrInvalidArchive, 400, "INVALID_EPUB", "EPUB OPF 未包含有效阅读序列 (spine)")
	}
	return pkg, nil
}

type epubTOCEntry struct {
	Volume string
	Title  string
}

type ncxDoc struct {
	NavPoints []ncxNavPoint `xml:"navMap>navPoint"`
}

type ncxNavPoint struct {
	Text      string        `xml:"navLabel>text"`
	Content   ncxContent    `xml:"content"`
	NavPoints []ncxNavPoint `xml:"navPoint"`
}

type ncxContent struct {
	Src string `xml:"src,attr"`
}

func parseEPUB2NCX(raw []byte, baseDir string, out map[string]epubTOCEntry) {
	dec := newSafeXMLDecoder(raw)
	var doc ncxDoc
	if err := dec.Decode(&doc); err != nil {
		return
	}
	var walk func(points []ncxNavPoint, volume string)
	walk = func(points []ncxNavPoint, volume string) {
		for _, p := range points {
			label := sanitizeTitle(p.Text)
			src := resolveRelativeHref(baseDir, p.Content.Src)
			if len(p.NavPoints) > 0 {
				nextVol := volume
				if label != "" {
					nextVol = label
				}
				walk(p.NavPoints, nextVol)
				if src != "" {
					key := strings.ToLower(src)
					if _, exists := out[key]; !exists && label != "" {
						out[key] = epubTOCEntry{Volume: volume, Title: label}
					}
				}
			} else if src != "" && label != "" {
				key := strings.ToLower(src)
				if _, exists := out[key]; !exists {
					out[key] = epubTOCEntry{Volume: volume, Title: label}
				}
			}
		}
	}
	walk(doc.NavPoints, "")
}

func parseEPUB3Nav(raw []byte, baseDir string, out map[string]epubTOCEntry) {
	dec := newSafeHTMLXMLDecoder(raw)
	inTocNav := false
	navDepth := 0
	olDepth := 0
	var liStack []string
	inAnchor := false
	anchorHref := ""
	var anchorText strings.Builder

	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			local := strings.ToLower(t.Name.Local)
			if local == "nav" {
				if !inTocNav {
					for _, a := range t.Attr {
						if strings.ToLower(a.Name.Local) == "type" && hasWord(strings.ToLower(a.Value), "toc") {
							inTocNav = true
							navDepth = 1
							break
						}
					}
				} else {
					navDepth++
				}
			} else if inTocNav {
				switch local {
				case "ol":
					olDepth++
				case "li":
					liStack = append(liStack, "")
				case "a":
					inAnchor = true
					anchorHref = ""
					anchorText.Reset()
					for _, a := range t.Attr {
						if strings.ToLower(a.Name.Local) == "href" {
							anchorHref = a.Value
							break
						}
					}
				}
			}
		case xml.CharData:
			if inTocNav && inAnchor {
				anchorText.Write(t)
			}
		case xml.EndElement:
			local := strings.ToLower(t.Name.Local)
			if !inTocNav {
				continue
			}
			switch local {
			case "nav":
				navDepth--
				if navDepth <= 0 {
					inTocNav = false
				}
			case "ol":
				if olDepth > 0 {
					olDepth--
				}
			case "a":
				if inAnchor {
					label := sanitizeTitle(anchorText.String())
					if len(liStack) > 0 && label != "" {
						liStack[len(liStack)-1] = label
					}
					src := resolveRelativeHref(baseDir, anchorHref)
					if src != "" && label != "" {
						vol := ""
						if olDepth >= 2 && len(liStack) >= 2 {
							vol = liStack[len(liStack)-2]
						}
						key := strings.ToLower(src)
						if _, exists := out[key]; !exists {
							out[key] = epubTOCEntry{Volume: vol, Title: label}
						}
					}
					inAnchor = false
				}
			case "li":
				if len(liStack) > 0 {
					liStack = liStack[:len(liStack)-1]
				}
			}
		}
	}
}

// extractXHTMLHeadingAndText extracts the first <h1>/<h2> heading (if any) and plain paragraphs from XHTML.
func extractXHTMLHeadingAndText(raw []byte) (string, string) {
	dec := newSafeHTMLXMLDecoder(raw)

	var body strings.Builder
	var curPara strings.Builder
	var headingBuf strings.Builder
	var firstHeading string

	skipDepth := 0
	headingDepth := 0

	flushPara := func() {
		line := strings.TrimSpace(cleanControlChars(curPara.String()))
		curPara.Reset()
		if line == "" {
			return
		}
		if body.Len() > 0 {
			body.WriteString("\n\n")
		}
		body.WriteString(line)
	}

	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			name := strings.ToLower(t.Name.Local)
			if name == "script" || name == "style" || name == "head" || name == "title" {
				skipDepth++
				continue
			}
			if skipDepth > 0 {
				continue
			}
			if (name == "h1" || name == "h2") && firstHeading == "" {
				headingDepth++
				headingBuf.Reset()
			}
			switch name {
			case "p", "div", "li", "blockquote", "section", "h1", "h2", "h3", "h4", "h5", "h6":
				flushPara()
			case "br":
				curPara.WriteByte('\n')
			}
		case xml.EndElement:
			name := strings.ToLower(t.Name.Local)
			if name == "script" || name == "style" || name == "head" || name == "title" {
				if skipDepth > 0 {
					skipDepth--
				}
				continue
			}
			if skipDepth > 0 {
				continue
			}
			if (name == "h1" || name == "h2") && headingDepth > 0 {
				headingDepth--
				if headingDepth == 0 && firstHeading == "" {
					firstHeading = sanitizeTitle(headingBuf.String())
				}
			}
			switch name {
			case "p", "div", "li", "blockquote", "section", "h1", "h2", "h3", "h4", "h5", "h6":
				flushPara()
			}
		case xml.CharData:
			if skipDepth > 0 {
				continue
			}
			txt := string(t)
			if headingDepth > 0 {
				headingBuf.WriteString(txt)
			}
			curPara.WriteString(txt)
		}
	}
	flushPara()
	return firstHeading, normalizeLineEndings(body.String())
}

func stripDuplicateLeadingTitle(body, title string) string {
	trimmed := strings.TrimSpace(body)
	if trimmed == "" || title == "" {
		return trimmed
	}
	firstLine, rest, hasRest := strings.Cut(trimmed, "\n")
	if strings.EqualFold(strings.TrimSpace(firstLine), strings.TrimSpace(title)) {
		if !hasRest {
			return ""
		}
		return strings.TrimSpace(rest)
	}
	return trimmed
}

func newSafeXMLDecoder(raw []byte) *xml.Decoder {
	dec := xml.NewDecoder(bytes.NewReader(raw))
	dec.Strict = false
	dec.Entity = xml.HTMLEntity
	return dec
}

func newSafeHTMLXMLDecoder(raw []byte) *xml.Decoder {
	dec := xml.NewDecoder(bytes.NewReader(raw))
	dec.Strict = false
	dec.AutoClose = xml.HTMLAutoClose
	dec.Entity = xml.HTMLEntity
	return dec
}

func resolveRelativeHref(baseDir, href string) string {
	clean := stripHrefFragment(href)
	if clean == "" {
		return ""
	}
	if unesc, err := url.PathUnescape(clean); err == nil {
		clean = unesc
	}
	if baseDir == "" || baseDir == "." {
		return normalizeZipPath(clean)
	}
	return normalizeZipPath(path.Join(baseDir, clean))
}

func stripHrefFragment(href string) string {
	href = strings.TrimSpace(href)
	if idx := strings.IndexByte(href, '#'); idx >= 0 {
		href = href[:idx]
	}
	if idx := strings.IndexByte(href, '?'); idx >= 0 {
		href = href[:idx]
	}
	return href
}

func hasWord(list, target string) bool {
	for _, field := range strings.Fields(list) {
		if field == target {
			return true
		}
	}
	return false
}
