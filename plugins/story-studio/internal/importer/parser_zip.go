package importer

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// ParseZIPFile extracts .txt/.md entries from a ZIP archive with strict security guards:
// - ZipSlip rejection (no "..", no absolute paths, no drive letters)
// - Symlink rejection
// - Max 2000 entries and 50 MiB total uncompressed size (header check + streaming LimitReader)
// - Skips __MACOSX/ and hidden files
// - Natural numeric sorting (1.txt < 2.txt < 10.txt)
// - Supports both "one_file_per_chapter" (default) and merged regex splitting.
func ParseZIPFile(ctx context.Context, sourcePath string, opts ParseOptions, sink ChapterSink) (ParseMeta, error) {
	zr, err := zip.OpenReader(sourcePath)
	if err != nil {
		return ParseMeta{}, newImportError(ErrInvalidArchive, 400, "INVALID_ZIP", "无法打开 ZIP 归档文件")
	}
	defer zr.Close()

	if err := validateZipArchiveEntries(zr.File); err != nil {
		return ParseMeta{}, err
	}

	var textFiles []*zip.File
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		norm := normalizeZipPath(f.Name)
		if isIgnoredArchiveEntry(norm) {
			continue
		}
		ext := strings.ToLower(path.Ext(norm))
		if ext != ".txt" && ext != ".md" && ext != ".markdown" {
			continue
		}
		textFiles = append(textFiles, f)
	}
	if len(textFiles) == 0 {
		return ParseMeta{}, newImportError(ErrInvalidArchive, 400, "EMPTY_ARCHIVE", "ZIP 包内未找到可导入的 .txt 或 .md 文件")
	}

	// Natural numeric sort on normalized paths (e.g. 1.txt -> 2.txt -> 10.txt).
	sort.Slice(textFiles, func(i, j int) bool {
		return naturalPathLess(normalizeZipPath(textFiles[i].Name), normalizeZipPath(textFiles[j].Name))
	})

	strategy := normalizeSplitStrategy(opts.SplitStrategy)
	oneFilePerChapter := strategy == "" || strategy == "auto" || strategy == "native" || strategy == "one_file_per_chapter"

	meta := ParseMeta{
		DetectedEncoding: "utf-8",
		EncodingConf:     "high",
	}

	var totalRead int64

	// Detect common single top-level root folder (e.g. "my-novel/1.txt") so we don't treat it as a Volume.
	commonRoot := detectCommonRootDir(textFiles)

	if oneFilePerChapter {
		meta.EffectiveSplit = "one_file_per_chapter"
		for idx, f := range textFiles {
			if ctx != nil {
				if err := ctx.Err(); err != nil {
					return meta, err
				}
			}
			raw, rerr := readZipEntryBounded(f, &totalRead, MaxUncompressedBytes)
			if rerr != nil {
				return meta, rerr
			}

			det, derr := DetectEncodingSample(raw, opts.Encoding, false)
			if derr != nil {
				return meta, derr
			}
			if det.NeedsConfirm {
				meta.DetectedEncoding = det.Encoding
				meta.EncodingConf = det.Confidence
				meta.EncodingPreviews = det.Previews
				meta.NeedsConfirm = true
				return meta, nil
			}
			if idx == 0 {
				meta.DetectedEncoding = det.Encoding
				meta.EncodingConf = det.Confidence
			}

			var body strings.Builder
			if err := StreamDecodedLines(bytes.NewReader(raw), det, func(line string) error {
				if body.Len() > 0 {
					body.WriteByte('\n')
				}
				body.WriteString(line)
				return nil
			}); err != nil {
				if errors.Is(err, ErrEncodingConfirm) {
					meta.DetectedEncoding = "unknown"
					meta.EncodingConf = "uncertain"
					meta.EncodingPreviews = buildEncodingPreviews(raw)
					meta.NeedsConfirm = true
					return meta, nil
				}
				return meta, err
			}

			norm := normalizeZipPath(f.Name)
			base := path.Base(norm)
			ext := path.Ext(base)
			title := sanitizeTitle(strings.TrimSuffix(base, ext))
			if title == "" {
				title = fmt.Sprintf("第 %d 章", idx+1)
			}

			// Optional volume from relative subdirectory (ignoring common single root folder).
			vol := extractZipEntryVolume(norm, commonRoot)

			if err := sink.Emit(RawChapter{
				Volume:  vol,
				Title:   title,
				Content: strings.TrimSpace(body.String()),
			}); err != nil {
				return meta, err
			}
		}
		return meta, nil
	}

	// Merged regex/length splitting mode across all naturally ordered text entries.
	meta.EffectiveSplit = strategy
	splitter, err := NewLineSplitter(strategy, opts.CustomRegex, opts.MaxChunkWords, sink)
	if err != nil {
		return meta, err
	}

	for idx, f := range textFiles {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return meta, err
			}
		}
		raw, rerr := readZipEntryBounded(f, &totalRead, MaxUncompressedBytes)
		if rerr != nil {
			return meta, rerr
		}
		det, derr := DetectEncodingSample(raw, opts.Encoding, false)
		if derr != nil {
			return meta, derr
		}
		if det.NeedsConfirm {
			meta.DetectedEncoding = det.Encoding
			meta.EncodingConf = det.Confidence
			meta.EncodingPreviews = det.Previews
			meta.NeedsConfirm = true
			return meta, nil
		}
		if idx == 0 {
			meta.DetectedEncoding = det.Encoding
			meta.EncodingConf = det.Confidence
		}
		if err := StreamDecodedLines(bytes.NewReader(raw), det, func(line string) error {
			return splitter.FeedLine(line)
		}); err != nil {
			if errors.Is(err, ErrEncodingConfirm) {
				meta.DetectedEncoding = "unknown"
				meta.EncodingConf = "uncertain"
				meta.EncodingPreviews = buildEncodingPreviews(raw)
				meta.NeedsConfirm = true
				return meta, nil
			}
			return meta, err
		}
	}
	if err := splitter.Finish(); err != nil {
		return meta, err
	}
	return meta, nil
}

// validateZipArchiveEntries enforces ZipSlip, symlink, max entry count, and declared uncompressed size guards.
func validateZipArchiveEntries(files []*zip.File) error {
	if len(files) > MaxArchiveEntries {
		return newImportError(ErrTooManyEntries, 400, "TOO_MANY_ENTRIES", fmt.Sprintf("压缩包文件条目数 (%d) 超过安全上限 (%d)", len(files), MaxArchiveEntries))
	}
	var declaredTotal uint64
	for _, f := range files {
		if f.Mode()&os.ModeSymlink != 0 {
			return newImportError(ErrZipSlip, 400, "ZIP_SYMLINK", fmt.Sprintf("压缩包包含禁止的符号链接条目: %s", f.Name))
		}
		if err := checkZipSlipPath(f.Name); err != nil {
			return err
		}
		if f.UncompressedSize64 > uint64(MaxUncompressedBytes) {
			return newImportError(ErrZipBomb, 413, "ZIP_BOMB", "压缩包单文件解压体积超过 50 MiB 安全上限")
		}
		declaredTotal += f.UncompressedSize64
		if declaredTotal > uint64(MaxUncompressedBytes) {
			return newImportError(ErrZipBomb, 413, "ZIP_BOMB", "压缩包总解压体积超过 50 MiB 安全上限")
		}
	}
	return nil
}

func checkZipSlipPath(name string) error {
	if name == "" {
		return newImportError(ErrZipSlip, 400, "ZIP_SLIP", "压缩包包含空路径条目")
	}
	if strings.ContainsRune(name, '\x00') {
		return newImportError(ErrZipSlip, 400, "ZIP_SLIP", "压缩包路径包含非法空字节")
	}
	slashed := strings.ReplaceAll(name, "\\", "/")
	if strings.HasPrefix(slashed, "/") || filepath.IsAbs(name) {
		return newImportError(ErrZipSlip, 400, "ZIP_SLIP", fmt.Sprintf("压缩包包含非法绝对路径: %s", name))
	}
	// Reject Windows drive letters like C:\foo
	if len(slashed) >= 2 && slashed[1] == ':' && ((slashed[0] >= 'a' && slashed[0] <= 'z') || (slashed[0] >= 'A' && slashed[0] <= 'Z')) {
		return newImportError(ErrZipSlip, 400, "ZIP_SLIP", fmt.Sprintf("压缩包包含非法盘符路径: %s", name))
	}
	for _, seg := range strings.Split(slashed, "/") {
		if seg == ".." {
			return newImportError(ErrZipSlip, 400, "ZIP_SLIP", fmt.Sprintf("压缩包包含路径穿越条目: %s", name))
		}
	}
	cleaned := path.Clean(slashed)
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return newImportError(ErrZipSlip, 400, "ZIP_SLIP", fmt.Sprintf("压缩包包含路径穿越条目: %s", name))
	}
	return nil
}

func normalizeZipPath(name string) string {
	slashed := strings.ReplaceAll(name, "\\", "/")
	cleaned := path.Clean(slashed)
	return strings.TrimPrefix(cleaned, "./")
}

func isIgnoredArchiveEntry(normPath string) bool {
	for _, seg := range strings.Split(normPath, "/") {
		if seg == "__MACOSX" || strings.HasPrefix(seg, ".") {
			return true
		}
	}
	return false
}

// readZipEntryBounded reads a single zip entry while strictly enforcing the cumulative MaxUncompressedBytes guard
// (protects against zip bombs with forged UncompressedSize64 headers).
func readZipEntryBounded(f *zip.File, totalRead *int64, limit int64) ([]byte, error) {
	rc, err := f.Open()
	if err != nil {
		return nil, newImportError(ErrInvalidArchive, 400, "INVALID_ARCHIVE", fmt.Sprintf("无法读取压缩包条目 %s", f.Name))
	}
	defer rc.Close()

	remaining := limit - *totalRead
	if remaining < 0 {
		return nil, newImportError(ErrZipBomb, 413, "ZIP_BOMB", "压缩包总解压体积超过 50 MiB 安全上限")
	}
	raw, err := io.ReadAll(io.LimitReader(rc, remaining+1))
	if err != nil {
		return nil, newImportError(ErrInvalidArchive, 400, "INVALID_ARCHIVE", fmt.Sprintf("读取压缩包条目失败: %s", f.Name))
	}
	*totalRead += int64(len(raw))
	if *totalRead > limit {
		return nil, newImportError(ErrZipBomb, 413, "ZIP_BOMB", "压缩包总解压体积超过 50 MiB 安全上限")
	}
	return raw, nil
}

func detectCommonRootDir(files []*zip.File) string {
	var root string
	for i, f := range files {
		norm := normalizeZipPath(f.Name)
		parts := strings.Split(norm, "/")
		if len(parts) < 2 {
			return ""
		}
		if i == 0 {
			root = parts[0]
		} else if parts[0] != root {
			return ""
		}
	}
	return root
}

func extractZipEntryVolume(normPath, commonRoot string) string {
	rel := normPath
	if commonRoot != "" && strings.HasPrefix(rel, commonRoot+"/") {
		rel = strings.TrimPrefix(rel, commonRoot+"/")
	}
	dir := path.Dir(rel)
	if dir == "." || dir == "" {
		return ""
	}
	parts := strings.Split(dir, "/")
	return sanitizeTitle(parts[len(parts)-1])
}

// naturalPathLess compares two slash-separated paths segment by segment using natural numeric ordering.
func naturalPathLess(a, b string) bool {
	pa := strings.Split(a, "/")
	pb := strings.Split(b, "/")
	minLen := len(pa)
	if len(pb) < minLen {
		minLen = len(pb)
	}
	for i := 0; i < minLen; i++ {
		if pa[i] != pb[i] {
			return naturalLess(pa[i], pb[i])
		}
	}
	return len(pa) < len(pb)
}

// naturalLess compares strings so numeric runs sort by numeric value ("2.txt" < "10.txt").
func naturalLess(a, b string) bool {
	ia, ib := 0, 0
	for ia < len(a) && ib < len(b) {
		ca, cb := a[ia], b[ib]
		da := ca >= '0' && ca <= '9'
		db := cb >= '0' && cb <= '9'
		if da && db {
			ja := ia
			for ja < len(a) && a[ja] >= '0' && a[ja] <= '9' {
				ja++
			}
			jb := ib
			for jb < len(b) && b[jb] >= '0' && b[jb] <= '9' {
				jb++
			}
			na, ea := strconv.ParseUint(a[ia:ja], 10, 64)
			nb, eb := strconv.ParseUint(b[ib:jb], 10, 64)
			if ea == nil && eb == nil {
				if na != nb {
					return na < nb
				}
			} else if a[ia:ja] != b[ib:jb] {
				return a[ia:ja] < b[ib:jb]
			}
			// Tie-breaker on leading zeros: shorter numeric token first.
			if (ja - ia) != (jb - ib) {
				return (ja - ia) < (jb - ib)
			}
			ia, ib = ja, jb
			continue
		}
		if ca != cb {
			return ca < cb
		}
		ia++
		ib++
	}
	return len(a) < len(b)
}
