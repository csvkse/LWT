package importer

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"strings"
)

// ParseTextFile streams a TXT, Markdown, or pasted text file from sourcePath using O(1) memory,
// detecting encoding via a 64 KiB sample and feeding decoded lines into the selected SplitStrategy.
func ParseTextFile(ctx context.Context, sourcePath string, opts ParseOptions, sink ChapterSink) (ParseMeta, error) {
	f, err := os.Open(sourcePath)
	if err != nil {
		return ParseMeta{}, err
	}
	defer f.Close()

	det, err := DetectEncodingFromReadSeeker(f, opts.Encoding)
	if err != nil {
		return ParseMeta{}, err
	}

	meta := ParseMeta{
		DetectedEncoding: det.Encoding,
		EncodingConf:     det.Confidence,
		EncodingPreviews: det.Previews,
		NeedsConfirm:     det.NeedsConfirm,
	}
	if det.NeedsConfirm {
		return meta, nil
	}

	// Probe decoded sample for auto split-strategy selection without buffering the whole file.
	effectiveSplit := normalizeSplitStrategy(opts.SplitStrategy)
	if effectiveSplit == "" || effectiveSplit == "auto" {
		sampleText, sampleErr := readDecodedSample(f, det, EncodingSampleSize)
		if sampleErr != nil {
			if errors.Is(sampleErr, ErrEncodingConfirm) {
				meta.NeedsConfirm = true
				meta.EncodingConf = "uncertain"
				meta.EncodingPreviews = buildEncodingPreviewsFromFile(f)
				return meta, nil
			}
			return meta, sampleErr
		}
		effectiveSplit = ChooseTextSplitStrategy(opts.Format, sampleText)
	}
	meta.EffectiveSplit = effectiveSplit

	runPass := func(strategy string) (int, error) {
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return 0, err
		}
		splitter, err := NewLineSplitter(strategy, opts.CustomRegex, opts.MaxChunkWords, sink)
		if err != nil {
			return 0, err
		}

		// Markdown YAML Frontmatter parser (only active for .md files at start of stream).
		isMD := opts.Format == "md"
		fmState := 0 // 0=start, 1=in_frontmatter, 2=done
		var fmLines []string

		lineNo := 0
		streamErr := StreamDecodedLines(f, det, func(line string) error {
			if ctx != nil && lineNo%256 == 0 {
				if err := ctx.Err(); err != nil {
					return err
				}
			}
			lineNo++

			if isMD && fmState < 2 {
				trimmed := strings.TrimSpace(line)
				if fmState == 0 {
					if trimmed == "---" {
						fmState = 1
						return nil
					}
					fmState = 2
				} else if fmState == 1 {
					if trimmed == "---" || trimmed == "..." {
						applyYAMLFrontmatter(fmLines, &meta)
						fmState = 2
						return nil
					}
					if len(fmLines) < 64 {
						fmLines = append(fmLines, line)
						return nil
					}
					// Unterminated frontmatter: flush buffered lines to content.
					fmState = 2
					if err := splitter.FeedLine("---"); err != nil {
						return err
					}
					for _, prev := range fmLines {
						if err := splitter.FeedLine(prev); err != nil {
							return err
						}
					}
				}
			}

			return splitter.FeedLine(line)
		})
		if streamErr != nil {
			return 0, streamErr
		}
		// If file ended while still inside an unclosed frontmatter block, emit as body.
		if isMD && fmState == 1 {
			if err := splitter.FeedLine("---"); err != nil {
				return 0, err
			}
			for _, prev := range fmLines {
				if err := splitter.FeedLine(prev); err != nil {
					return 0, err
				}
			}
		}

		if err := splitter.Finish(); err != nil {
			return 0, err
		}
		return splitter.MatchedHeadings(), nil
	}

	// If strategy is auto and first regex pass finds 0 headings, we handle fallback cleanly.
	requestedAuto := normalizeSplitStrategy(opts.SplitStrategy) == "" || normalizeSplitStrategy(opts.SplitStrategy) == "auto"
	if requestedAuto && effectiveSplit != "length" {
		// Use a counting sink wrapper; if 0 headings matched and content is long, fallback to length split.
		matched, err := runPass(effectiveSplit)
		if err != nil {
			if errors.Is(err, ErrEncodingConfirm) {
				meta.NeedsConfirm = true
				meta.EncodingConf = "uncertain"
				meta.EncodingPreviews = buildEncodingPreviewsFromFile(f)
				return meta, nil
			}
			return meta, err
		}
		if matched == 0 && sinkResettable(sink) {
			// Try en_chapter if we tried zh_standard or markdown.
			if effectiveSplit != "en_chapter" {
				if resetErr := resetSink(sink); resetErr == nil {
					enMatched, enErr := runPass("en_chapter")
					if enErr == nil && enMatched > 0 {
						meta.EffectiveSplit = "en_chapter"
						return meta, nil
					}
				}
			}
			// Fallback to length-based splitting.
			if resetErr := resetSink(sink); resetErr == nil {
				if _, lenErr := runPass("length"); lenErr == nil {
					meta.EffectiveSplit = "length"
					return meta, nil
				}
			}
		}
		return meta, nil
	}

	if _, err := runPass(effectiveSplit); err != nil {
		if errors.Is(err, ErrEncodingConfirm) {
			meta.NeedsConfirm = true
			meta.EncodingConf = "uncertain"
			meta.EncodingPreviews = buildEncodingPreviewsFromFile(f)
			return meta, nil
		}
		return meta, err
	}
	return meta, nil
}

func readDecodedSample(rs io.ReadSeeker, det EncodingDetection, maxBytes int) (string, error) {
	if _, err := rs.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	buf := make([]byte, maxBytes+1)
	n, err := io.ReadFull(rs, buf)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return "", err
	}
	truncated := n > maxBytes
	if truncated {
		n = maxBytes
	}
	sample := buf[:n]
	if truncated {
		sample = TrimTruncatedTrailingBytes(sample, det.Encoding)
	}
	if _, err := rs.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	var out strings.Builder
	err = StreamDecodedLines(bytes.NewReader(sample), det, func(line string) error {
		if out.Len() > 0 {
			out.WriteByte('\n')
		}
		out.WriteString(line)
		return nil
	})
	return out.String(), err
}

func buildEncodingPreviewsFromFile(rs io.ReadSeeker) map[string]string {
	if _, err := rs.Seek(0, io.SeekStart); err != nil {
		return nil
	}
	buf := make([]byte, EncodingPreviewSize)
	n, _ := io.ReadFull(rs, buf)
	_, _ = rs.Seek(0, io.SeekStart)
	return buildEncodingPreviews(buf[:n])
}

// applyYAMLFrontmatter extracts title, author, tags, and premise from simple YAML frontmatter.
func applyYAMLFrontmatter(lines []string, meta *ParseMeta) {
	inTagsList := false
	for _, raw := range lines {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if inTagsList && strings.HasPrefix(trimmed, "- ") {
			tag := trimYAMLQuotes(strings.TrimSpace(trimmed[2:]))
			if tag != "" {
				meta.Tags = append(meta.Tags, tag)
			}
			continue
		}
		inTagsList = false
		k, v, ok := strings.Cut(trimmed, ":")
		if !ok {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(k))
		val := trimYAMLQuotes(strings.TrimSpace(v))
		switch key {
		case "title", "书名":
			if val != "" && meta.Title == "" {
				meta.Title = sanitizeTitle(val)
			}
		case "author", "作者":
			if val != "" && meta.Author == "" {
				meta.Author = sanitizeTitle(val)
			}
		case "premise", "description", "summary", "简介":
			if val != "" && meta.Premise == "" {
				meta.Premise = val
			}
		case "tags", "标签":
			if val == "" {
				inTagsList = true
			} else {
				val = strings.TrimPrefix(val, "[")
				val = strings.TrimSuffix(val, "]")
				for _, part := range strings.Split(val, ",") {
					t := trimYAMLQuotes(strings.TrimSpace(part))
					if t != "" {
						meta.Tags = append(meta.Tags, t)
					}
				}
			}
		}
	}
}

func trimYAMLQuotes(s string) string {
	if len(s) >= 2 {
		if (s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'') {
			return s[1 : len(s)-1]
		}
	}
	return s
}

type resettableSink interface {
	Reset() error
}

func sinkResettable(s ChapterSink) bool {
	_, ok := s.(resettableSink)
	return ok
}

func resetSink(s ChapterSink) error {
	if rs, ok := s.(resettableSink); ok {
		return rs.Reset()
	}
	return nil
}
