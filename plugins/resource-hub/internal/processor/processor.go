package processor

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
	"linuxwebtool.local/resource-hub/internal/storage"
)

// ExportOutput describes an exported UTF-8 artifact.
type ExportOutput struct {
	Filename         string
	RelativePath     string
	AbsPath          string
	Size             int64
	SHA256           string
	DetectedEncoding string
	NeedsConfirm     bool
}

// ExportUTF8 converts a downloaded original file (TXT, XML, EPUB, PDF) into a clean UTF-8 .txt
// saved separately in exportsDir without overwriting existing files.
func ExportUTF8(ctx context.Context, srcPath, exportsDir, stateRoot, baseFilename, declaredCharset, mime string) (ExportOutput, error) {
	return ExportUTF8WithOptions(ctx, srcPath, exportsDir, stateRoot, baseFilename, declaredCharset, mime, "")
}

// ExportUTF8WithOptions extends ExportUTF8 with optional OpenCC script conversion (e.g. s2t/t2s).
func ExportUTF8WithOptions(ctx context.Context, srcPath, exportsDir, stateRoot, baseFilename, declaredCharset, mime, scriptConvert string) (ExportOutput, error) {
	lowerMIME := strings.ToLower(mime)
	lowerExt := strings.ToLower(filepath.Ext(srcPath))

	var text string
	var detected string
	var needsConfirm bool

	switch {
	case strings.Contains(lowerMIME, "epub") || lowerExt == ".epub":
		extracted, err := ExtractEPUBText(srcPath)
		if err != nil {
			return ExportOutput{}, err
		}
		text = extracted
		detected = "epub-utf-8"
	case strings.Contains(lowerMIME, "pdf") || lowerExt == ".pdf":
		extracted, err := ExtractPDFText(srcPath)
		if err != nil {
			return ExportOutput{}, err
		}
		text = extracted
		detected = "pdf-text-utf-8"
	case strings.Contains(lowerMIME, "xml") || lowerExt == ".xml":
		raw, err := os.ReadFile(srcPath)
		if err != nil {
			return ExportOutput{}, err
		}
		dec := DecodeToUTF8(ctx, raw, declaredCharset)
		if dec.NeedsConfirm {
			return ExportOutput{DetectedEncoding: dec.DetectedEncoding, NeedsConfirm: true}, nil
		}
		text = ExtractXMLText([]byte(dec.Text))
		detected = dec.DetectedEncoding
	default:
		raw, err := os.ReadFile(srcPath)
		if err != nil {
			return ExportOutput{}, err
		}
		dec := DecodeToUTF8(ctx, raw, declaredCharset)
		if dec.NeedsConfirm {
			return ExportOutput{DetectedEncoding: dec.DetectedEncoding, NeedsConfirm: true}, nil
		}
		text = dec.Text
		detected = dec.DetectedEncoding
	}

	if strings.TrimSpace(scriptConvert) != "" {
		converted, err := ConvertScript(text, scriptConvert)
		if err != nil {
			return ExportOutput{}, err
		}
		text = converted
	}

	stem := strings.TrimSuffix(security.SanitizeFilename(baseFilename), filepath.Ext(baseFilename))
	if stem == "" {
		stem = "export"
	}
	targetName, absPath, err := AllocateUniquePath(exportsDir, stem+".utf8.txt")
	if err != nil {
		return ExportOutput{}, err
	}

	data := []byte(text)
	tmp := absPath + ".tmp"
	if err := os.WriteFile(tmp, data, 0o640); err != nil {
		return ExportOutput{}, err
	}
	if err := os.Rename(tmp, absPath); err != nil {
		_ = os.Remove(tmp)
		return ExportOutput{}, err
	}

	sum := sha256.Sum256(data)
	relPath, err := filepath.Rel(stateRoot, absPath)
	if err != nil {
		relPath = filepath.Join("exports", targetName)
	}
	return ExportOutput{
		Filename:         targetName,
		RelativePath:     filepath.ToSlash(relPath),
		AbsPath:          absPath,
		Size:             int64(len(data)),
		SHA256:           hex.EncodeToString(sum[:]),
		DetectedEncoding: detected,
		NeedsConfirm:     needsConfirm,
	}, nil
}

// MergeTextFiles combines multiple local UTF-8/text files into a single exported TXT
// with chapter headers (P2 independent feature).
func MergeTextFiles(ctx context.Context, files []domain.StoredFile, stateRoot, exportsDir, outputTitle string) (ExportOutput, error) {
	if len(files) < 2 {
		return ExportOutput{}, domain.ErrBadRequest("MERGE_TOO_FEW_FILES", "合并章节至少需要选择 2 个文件")
	}
	var merged strings.Builder
	for i, f := range files {
		absPath, err := security.SafeJoin(stateRoot, filepath.FromSlash(f.RelativePath))
		if err != nil {
			return ExportOutput{}, err
		}
		raw, err := os.ReadFile(absPath)
		if err != nil {
			return ExportOutput{}, err
		}
		dec := DecodeToUTF8(ctx, raw, f.Encoding)
		if dec.NeedsConfirm {
			return ExportOutput{}, domain.ErrBadRequest("ENCODING_UNCERTAIN",
				fmt.Sprintf("文件 %s 编码不确定，拒绝静默丢字合并", f.Filename))
		}
		if i > 0 {
			merged.WriteString("\n\n")
		}
		title := f.Title
		if title == "" {
			title = f.Filename
		}
		merged.WriteString(fmt.Sprintf("=== 第 %d 卷：%s ===\n\n", i+1, title))
		merged.WriteString(strings.TrimRight(dec.Text, "\n"))
		merged.WriteByte('\n')
	}

	name := security.SanitizeFilename(outputTitle)
	if !strings.HasSuffix(strings.ToLower(name), ".txt") {
		name += ".txt"
	}
	targetName, absPath, err := AllocateUniquePath(exportsDir, name)
	if err != nil {
		return ExportOutput{}, err
	}
	data := []byte(merged.String())
	tmp := absPath + ".tmp"
	if err := os.WriteFile(tmp, data, 0o640); err != nil {
		return ExportOutput{}, err
	}
	if err := os.Rename(tmp, absPath); err != nil {
		_ = os.Remove(tmp)
		return ExportOutput{}, err
	}
	sum := sha256.Sum256(data)
	relPath, _ := filepath.Rel(stateRoot, absPath)
	return ExportOutput{
		Filename:         targetName,
		RelativePath:     filepath.ToSlash(relPath),
		AbsPath:          absPath,
		Size:             int64(len(data)),
		SHA256:           hex.EncodeToString(sum[:]),
		DetectedEncoding: "utf-8",
	}, nil
}

// LibraryMatch represents a full-text search hit inside the local registered library.
type LibraryMatch struct {
	FileID   string `json:"fileId"`
	Title    string `json:"title"`
	Filename string `json:"filename"`
	Kind     string `json:"kind"`
	Line     int    `json:"line"`
	Snippet  string `json:"snippet"`
}

// SearchLocalLibrary scans local registered text files for substring matches (P2 independent).
func SearchLocalLibrary(store *storage.Store, keyword string, maxHits int) []LibraryMatch {
	kw := strings.ToLower(strings.TrimSpace(keyword))
	if kw == "" || store == nil {
		return []LibraryMatch{}
	}
	if maxHits <= 0 || maxHits > 200 {
		maxHits = 50
	}
	stateRoot := store.Layout().Root
	files := store.ListFiles()
	hits := make([]LibraryMatch, 0)

	for _, f := range files {
		if len(hits) >= maxHits {
			break
		}
		if !strings.HasPrefix(strings.ToLower(f.MIME), "text/") && !strings.HasSuffix(strings.ToLower(f.Filename), ".txt") {
			continue
		}
		absPath, err := security.SafeJoin(stateRoot, filepath.FromSlash(f.RelativePath))
		if err != nil {
			continue
		}
		fp, err := os.Open(absPath)
		if err != nil {
			continue
		}
		scanner := bufio.NewScanner(fp)
		scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		lineNo := 0
		for scanner.Scan() {
			lineNo++
			line := scanner.Text()
			if strings.Contains(strings.ToLower(line), kw) {
				hits = append(hits, LibraryMatch{
					FileID:   f.ID,
					Title:    f.Title,
					Filename: f.Filename,
					Kind:     f.Kind,
					Line:     lineNo,
					Snippet:  truncateRunes(strings.TrimSpace(line), 160),
				})
				if len(hits) >= maxHits {
					break
				}
			}
		}
		_ = fp.Close()
	}
	return hits
}

// AllocateUniquePath chooses a non-colliding filename inside dir so existing user files are never overwritten.
func AllocateUniquePath(dir, filename string) (string, string, error) {
	safe := security.SanitizeFilename(filename)
	ext := filepath.Ext(safe)
	stem := strings.TrimSuffix(safe, ext)
	for i := 0; i < 10000; i++ {
		candidate := safe
		if i > 0 {
			candidate = fmt.Sprintf("%s_%d%s", stem, i, ext)
		}
		full, err := security.SafeJoin(dir, candidate)
		if err != nil {
			return "", "", err
		}
		if _, err := os.Stat(full); os.IsNotExist(err) {
			return candidate, full, nil
		}
	}
	return "", "", domain.ErrConflict("FILENAME_EXHAUSTED", "无法分配不冲突的本地文件名")
}

func truncateRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max]) + "…"
}
