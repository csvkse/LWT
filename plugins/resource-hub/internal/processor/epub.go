package processor

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"fmt"
	"io"
	"sort"
	"strings"

	"linuxwebtool.local/resource-hub/internal/domain"
)

const MaxUncompressedBytes = 50 * 1024 * 1024 // 50 MiB zip-bomb guard

// ExtractEPUBText extracts readable plain text from an EPUB archive using stdlib zip+xml
// with a strict total uncompressed byte limit.
func ExtractEPUBText(epubPath string) (string, error) {
	zr, err := zip.OpenReader(epubPath)
	if err != nil {
		return "", domain.ErrBadRequest("INVALID_EPUB", "无法打开 EPUB 归档文件")
	}
	defer zr.Close()

	var textEntries []*zip.File
	for _, f := range zr.File {
		lower := strings.ToLower(f.Name)
		if strings.HasSuffix(lower, ".xhtml") || strings.HasSuffix(lower, ".html") || strings.HasSuffix(lower, ".htm") || strings.HasSuffix(lower, ".xml") {
			if strings.Contains(lower, "meta-inf/") || strings.HasSuffix(lower, ".opf") || strings.HasSuffix(lower, ".ncx") {
				continue
			}
			textEntries = append(textEntries, f)
		}
	}
	sort.Slice(textEntries, func(i, j int) bool {
		return textEntries[i].Name < textEntries[j].Name
	})

	var totalRead int64
	var out strings.Builder
	for _, f := range textEntries {
		rc, err := f.Open()
		if err != nil {
			return "", err
		}
		remaining := MaxUncompressedBytes - totalRead
		if remaining <= 0 {
			_ = rc.Close()
			return "", domain.ErrBadRequest("DECOMPRESSION_LIMIT_EXCEEDED", "EPUB 解压体积超过安全上限")
		}
		raw, err := io.ReadAll(io.LimitReader(rc, remaining+1))
		_ = rc.Close()
		if err != nil {
			return "", err
		}
		totalRead += int64(len(raw))
		if totalRead > MaxUncompressedBytes {
			return "", domain.ErrBadRequest("DECOMPRESSION_LIMIT_EXCEEDED", "EPUB 解压体积超过安全上限")
		}
		extracted := ExtractXMLText(raw)
		if strings.TrimSpace(extracted) != "" {
			if out.Len() > 0 {
				out.WriteString("\n\n")
			}
			out.WriteString(extracted)
		}
	}
	return out.String(), nil
}

// ExtractXMLText strips XML/XHTML markup while preserving paragraph/line breaks.
func ExtractXMLText(raw []byte) string {
	dec := xml.NewDecoder(bytes.NewReader(raw))
	dec.Strict = false
	dec.AutoClose = xml.HTMLAutoClose
	dec.Entity = xml.HTMLEntity

	var b strings.Builder
	skipDepth := 0
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			name := strings.ToLower(t.Name.Local)
			if name == "script" || name == "style" {
				skipDepth++
			}
			if skipDepth == 0 && (name == "p" || name == "div" || name == "br" || name == "li" || strings.HasPrefix(name, "h")) {
				if b.Len() > 0 && !strings.HasSuffix(b.String(), "\n") {
					b.WriteByte('\n')
				}
			}
		case xml.EndElement:
			name := strings.ToLower(t.Name.Local)
			if (name == "script" || name == "style") && skipDepth > 0 {
				skipDepth--
			}
		case xml.CharData:
			if skipDepth > 0 {
				continue
			}
			txt := strings.TrimSpace(string(t))
			if txt != "" {
				b.WriteString(txt)
				b.WriteByte('\n')
			}
		}
	}
	return strings.TrimSpace(b.String()) + "\n"
}

// FormatByteSize formats byte sizes for logs/messages.
func FormatByteSize(n int64) string {
	if n < 1024 {
		return fmt.Sprintf("%d B", n)
	}
	if n < 1024*1024 {
		return fmt.Sprintf("%.1f KiB", float64(n)/1024)
	}
	return fmt.Sprintf("%.2f MiB", float64(n)/(1024*1024))
}
