package importer

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
	encunicode "golang.org/x/text/encoding/unicode"
	"golang.org/x/text/transform"
)

const (
	// EncodingSampleSize is the maximum prefix sampled for O(1)-memory encoding detection.
	EncodingSampleSize = 64 * 1024
	// EncodingPreviewSize is the byte window used to render multi-encoding previews when confirmation is needed.
	EncodingPreviewSize = 2 * 1024
)

// EncodingDetection captures the result of sampling-based encoding detection.
type EncodingDetection struct {
	Encoding     string            // utf-8 | utf-8-bom | utf-16le | utf-16be | gb18030 | gbk | big5 | unknown
	Confidence   string            // high | medium | uncertain
	NeedsConfirm bool              // true when decoding cannot be guaranteed without user confirmation
	BOMLength    int               // byte length of BOM prefix to skip before streaming decode
	Previews     map[string]string // optional 2 KiB trial decodings when NeedsConfirm is true
}

// TrimTruncatedTrailingBytes trims an incomplete trailing multi-byte sequence caused by
// fixed-size prefix sampling (e.g. 64 KiB read cutting mid-character in UTF-8/UTF-16/GB18030/GBK/Big5).
func TrimTruncatedTrailingBytes(raw []byte, declaredCharset string) []byte {
	if len(raw) == 0 {
		return raw
	}
	decl := NormalizeCharset(declaredCharset)

	// UTF-16: trim trailing odd byte and dangling high surrogate if sliced mid-surrogate-pair.
	if decl == "utf-16le" || decl == "utf-16be" ||
		bytes.HasPrefix(raw, []byte{0xFF, 0xFE}) || bytes.HasPrefix(raw, []byte{0xFE, 0xFF}) {
		end := len(raw)
		if end%2 == 1 {
			end--
		}
		if end >= 4 {
			var order binary.ByteOrder = binary.LittleEndian
			if decl == "utf-16be" || bytes.HasPrefix(raw, []byte{0xFE, 0xFF}) {
				order = binary.BigEndian
			}
			lastUnit := order.Uint16(raw[end-2 : end])
			if lastUnit >= 0xD800 && lastUnit <= 0xDBFF {
				end -= 2
			}
		}
		return raw[:end]
	}

	// UTF-8: trim up to 3 trailing bytes if that makes the slice valid UTF-8.
	if !utf8.Valid(raw) {
		for cut := 1; cut <= 3 && cut < len(raw); cut++ {
			if utf8.Valid(raw[:len(raw)-cut]) {
				return raw[:len(raw)-cut]
			}
		}
	}

	// GB18030/GBK (2-byte and 4-byte) or Big5 (2-byte): trim trailing incomplete sequence.
	if !utf8.Valid(raw) && len(raw) >= 2 {
		if !looksLikeGB18030(raw) {
			for cut := 1; cut <= 3 && cut < len(raw); cut++ {
				if looksLikeGB18030(raw[:len(raw)-cut]) {
					return raw[:len(raw)-cut]
				}
			}
		}
		if !looksLikeBig5(raw) && looksLikeBig5(raw[:len(raw)-1]) {
			return raw[:len(raw)-1]
		}
	}
	return raw
}

// DetectEncodingSample detects character encoding on a raw byte sample following the strict priority:
// BOM -> explicit declaration -> UTF-8 -> strict GB18030/GBK -> Big5 -> NeedsConfirm.
// If truncated is true, trailing incomplete multi-byte sequences are trimmed prior to validation.
func DetectEncodingSample(raw []byte, declaredCharset string, truncated bool) (EncodingDetection, error) {
	if len(raw) == 0 {
		return EncodingDetection{Encoding: "utf-8", Confidence: "high"}, nil
	}

	sample := raw
	if truncated {
		sample = TrimTruncatedTrailingBytes(raw, declaredCharset)
	}

	// 1. BOM detection takes highest priority.
	if bytes.HasPrefix(sample, []byte{0xEF, 0xBB, 0xBF}) {
		body := sample[3:]
		if containsNUL(body) {
			return EncodingDetection{}, newImportError(ErrBinaryFile, 400, "BINARY_FILE", "文件包含 NUL 字节，疑似二进制伪装文件")
		}
		if utf8.Valid(body) {
			return EncodingDetection{Encoding: "utf-8-bom", Confidence: "high", BOMLength: 3}, nil
		}
		return uncertainDetection(sample), nil
	}
	if bytes.HasPrefix(sample, []byte{0xFF, 0xFE}) {
		if len(sample) >= 4 && sample[2] == 0x00 && sample[3] == 0x00 {
			// UTF-32LE BOM is unsupported; reject as binary/uncertain.
			return EncodingDetection{}, newImportError(ErrBinaryFile, 400, "BINARY_FILE", "不支持 UTF-32 或二进制文件")
		}
		return EncodingDetection{Encoding: "utf-16le", Confidence: "high", BOMLength: 2}, nil
	}
	if bytes.HasPrefix(sample, []byte{0xFE, 0xFF}) {
		return EncodingDetection{Encoding: "utf-16be", Confidence: "high", BOMLength: 2}, nil
	}

	// 2. Explicit declared encoding.
	decl := NormalizeCharset(declaredCharset)
	if decl != "" && decl != "auto" {
		if decl != "utf-16le" && decl != "utf-16be" && containsNUL(sample) {
			return EncodingDetection{}, newImportError(ErrBinaryFile, 400, "BINARY_FILE", "文件包含 NUL 字节，疑似二进制伪装文件")
		}
		switch decl {
		case "utf-8":
			if utf8.Valid(sample) {
				return EncodingDetection{Encoding: "utf-8", Confidence: "high"}, nil
			}
			return uncertainDetectionWithHint(sample, "utf-8"), nil
		case "utf-16le":
			if len(sample)%2 == 0 {
				return EncodingDetection{Encoding: "utf-16le", Confidence: "high"}, nil
			}
			return uncertainDetectionWithHint(sample, "utf-16le"), nil
		case "utf-16be":
			if len(sample)%2 == 0 {
				return EncodingDetection{Encoding: "utf-16be", Confidence: "high"}, nil
			}
			return uncertainDetectionWithHint(sample, "utf-16be"), nil
		case "gb18030":
			if _, ok := strictDecode(sample, simplifiedchinese.GB18030); ok {
				return EncodingDetection{Encoding: "gb18030", Confidence: "high"}, nil
			}
			return uncertainDetectionWithHint(sample, "gb18030"), nil
		case "gbk":
			if _, ok := strictDecode(sample, simplifiedchinese.GBK); ok {
				return EncodingDetection{Encoding: "gbk", Confidence: "high"}, nil
			}
			return uncertainDetectionWithHint(sample, "gbk"), nil
		case "big5":
			if _, ok := strictDecode(sample, traditionalchinese.Big5); ok {
				return EncodingDetection{Encoding: "big5", Confidence: "high"}, nil
			}
			return uncertainDetectionWithHint(sample, "big5"), nil
		default:
			return uncertainDetectionWithHint(sample, decl), nil
		}
	}

	// Reject binary/NUL bytes when not UTF-16.
	if containsNUL(sample) {
		return EncodingDetection{}, newImportError(ErrBinaryFile, 400, "BINARY_FILE", "文件包含 NUL 字节，疑似二进制伪装文件")
	}

	// 3. Valid UTF-8 without BOM.
	if utf8.Valid(sample) {
		return EncodingDetection{Encoding: "utf-8", Confidence: "high"}, nil
	}

	// 4. Strict GB18030 / GBK vs Big5 heuristic detection (zero silent RuneError).
	var gbTxt, big5Txt string
	var gbOK, big5OK bool
	if looksLikeGB18030(sample) {
		gbTxt, gbOK = strictDecode(sample, simplifiedchinese.GB18030)
	}
	if looksLikeBig5(sample) {
		big5Txt, big5OK = strictDecode(sample, traditionalchinese.Big5)
	}

	// Guard against mixed encodings (e.g. some UTF-8 Chinese lines mixed with GBK/garbled bytes).
	// Only trigger if the sample is not a clean single-encoding Big5/GB18030 document.
	if hasMixedUTF8AndLegacy(sample) && !big5OK {
		return uncertainDetection(sample), nil
	}

	if gbOK && big5OK {
		gbScore := scoreChineseText(gbTxt)
		big5Score := scoreChineseText(big5Txt)
		if big5Score > gbScore {
			return EncodingDetection{Encoding: "big5", Confidence: "medium"}, nil
		}
		return EncodingDetection{Encoding: "gb18030", Confidence: "medium"}, nil
	}
	if gbOK {
		return EncodingDetection{Encoding: "gb18030", Confidence: "medium"}, nil
	}
	if big5OK {
		return EncodingDetection{Encoding: "big5", Confidence: "medium"}, nil
	}

	// 5. Uncertain encoding: refuse silent lossy replacement.
	return uncertainDetection(sample), nil
}

// DetectEncodingFromReadSeeker samples up to 64 KiB from rs, rewinds to offset 0, and detects encoding.
func DetectEncodingFromReadSeeker(rs io.ReadSeeker, declaredCharset string) (EncodingDetection, error) {
	if _, err := rs.Seek(0, io.SeekStart); err != nil {
		return EncodingDetection{}, err
	}
	buf := make([]byte, EncodingSampleSize+1)
	n, err := io.ReadFull(rs, buf)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return EncodingDetection{}, err
	}
	truncated := n > EncodingSampleSize
	if truncated {
		n = EncodingSampleSize
	}
	if _, err := rs.Seek(0, io.SeekStart); err != nil {
		return EncodingDetection{}, err
	}
	return DetectEncodingSample(buf[:n], declaredCharset, truncated)
}

// NewDecodingReader wraps r in a streaming UTF-8 decoder for the detected encoding.
// It skips bomLen bytes before decoding and keeps memory usage O(1).
func NewDecodingReader(r io.Reader, encName string, bomLen int) (io.Reader, error) {
	if bomLen > 0 {
		if _, err := io.CopyN(io.Discard, r, int64(bomLen)); err != nil && !errors.Is(err, io.EOF) {
			return nil, err
		}
	}
	switch NormalizeCharset(encName) {
	case "utf-8", "utf-8-bom", "":
		return r, nil
	case "utf-16le":
		dec := encunicode.UTF16(encunicode.LittleEndian, encunicode.IgnoreBOM).NewDecoder()
		return transform.NewReader(r, dec), nil
	case "utf-16be":
		dec := encunicode.UTF16(encunicode.BigEndian, encunicode.IgnoreBOM).NewDecoder()
		return transform.NewReader(r, dec), nil
	case "gb18030":
		return transform.NewReader(r, simplifiedchinese.GB18030.NewDecoder()), nil
	case "gbk":
		return transform.NewReader(r, simplifiedchinese.GBK.NewDecoder()), nil
	case "big5":
		return transform.NewReader(r, traditionalchinese.Big5.NewDecoder()), nil
	default:
		return nil, newImportError(ErrEncodingConfirm, 400, "UNSUPPORTED_ENCODING", fmt.Sprintf("不支持的编码: %s", encName))
	}
}

// StreamDecodedLines streams decoded UTF-8 lines (normalized to LF, without trailing '\n') from r
// in O(1) memory, rejecting invalid UTF-8, NUL bytes, or replacement RuneError encountered past the 64 KiB sample.
func StreamDecodedLines(r io.Reader, det EncodingDetection, onLine func(line string) error) error {
	decReader, err := NewDecodingReader(r, det.Encoding, det.BOMLength)
	if err != nil {
		return err
	}
	isUTF8 := det.Encoding == "utf-8" || det.Encoding == "utf-8-bom"
	isUTF16 := det.Encoding == "utf-16le" || det.Encoding == "utf-16be"

	br := bufio.NewReaderSize(decReader, 32*1024)
	firstLine := true
	for {
		line, readErr := br.ReadString('\n')
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return readErr
		}
		if len(line) == 0 && errors.Is(readErr, io.EOF) {
			break
		}

		// Validate encoding fidelity on streamed chunks beyond the initial 64 KiB sample.
		if isUTF8 {
			if !utf8.ValidString(line) {
				return newImportError(ErrEncodingConfirm, 400, "ENCODING_CONFIRM", "正文后段包含非法 UTF-8 字节，请手动确认编码")
			}
		} else if !isUTF16 {
			if strings.ContainsRune(line, utf8.RuneError) {
				return newImportError(ErrEncodingConfirm, 400, "ENCODING_CONFIRM", "正文后段存在无法无损解码的字节，请手动确认编码")
			}
		}
		if !isUTF16 && strings.IndexByte(line, 0x00) >= 0 {
			return newImportError(ErrBinaryFile, 400, "BINARY_FILE", "文件包含 NUL 字节，疑似二进制伪装文件")
		}

		line = strings.TrimSuffix(line, "\n")
		line = strings.TrimSuffix(line, "\r")
		if firstLine {
			line = strings.TrimPrefix(line, "\uFEFF")
			firstLine = false
		}
		line = cleanControlChars(line)

		if err := onLine(line); err != nil {
			return err
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
	}
	return nil
}

// NormalizeCharset canonicalizes user-provided or header charset names.
func NormalizeCharset(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if idx := strings.Index(s, "charset="); idx >= 0 {
		s = strings.TrimSpace(s[idx+len("charset="):])
		if semi := strings.IndexByte(s, ';'); semi >= 0 {
			s = strings.TrimSpace(s[:semi])
		}
	}
	s = strings.Trim(s, `"'`)
	switch s {
	case "", "auto":
		return s
	case "utf8", "utf-8", "us-ascii", "ascii":
		return "utf-8"
	case "utf-8-bom", "utf8-bom":
		return "utf-8-bom"
	case "utf-16le", "utf16le":
		return "utf-16le"
	case "utf-16be", "utf16be":
		return "utf-16be"
	case "gb2312", "gbk", "cp936":
		return "gbk"
	case "gb18030":
		return "gb18030"
	case "big5", "cp950":
		return "big5"
	default:
		return s
	}
}

func containsNUL(b []byte) bool {
	return bytes.IndexByte(b, 0x00) >= 0
}

func strictDecode(raw []byte, enc encoding.Encoding) (string, bool) {
	decoded, err := enc.NewDecoder().Bytes(raw)
	if err != nil {
		return "", false
	}
	if bytes.ContainsRune(decoded, utf8.RuneError) {
		return "", false
	}
	if !utf8.Valid(decoded) {
		return "", false
	}
	return string(decoded), true
}

func uncertainDetection(sample []byte) EncodingDetection {
	return uncertainDetectionWithHint(sample, "unknown")
}

func uncertainDetectionWithHint(sample []byte, hint string) EncodingDetection {
	return EncodingDetection{
		Encoding:     hint,
		Confidence:   "uncertain",
		NeedsConfirm: true,
		Previews:     buildEncodingPreviews(sample),
	}
}

func buildEncodingPreviews(sample []byte) map[string]string {
	win := sample
	if len(win) > EncodingPreviewSize {
		win = win[:EncodingPreviewSize]
	}
	previews := make(map[string]string, 4)

	utf8Win := TrimTruncatedTrailingBytes(win, "utf-8")
	previews["utf-8"] = normalizeLineEndings(string(bytes.ToValidUTF8(utf8Win, []byte(""))))

	for name, enc := range map[string]encoding.Encoding{
		"gb18030": simplifiedchinese.GB18030,
		"gbk":     simplifiedchinese.GBK,
		"big5":    traditionalchinese.Big5,
	} {
		trimmed := TrimTruncatedTrailingBytes(win, name)
		if dec, err := enc.NewDecoder().Bytes(trimmed); err == nil {
			previews[name] = normalizeLineEndings(string(dec))
		}
	}
	return previews
}

// looksLikeGB18030 validates both 2-byte GBK/GB18030 pairs and 4-byte GB18030 sequences.
func looksLikeGB18030(b []byte) bool {
	seqs := 0
	for i := 0; i < len(b); {
		c := b[i]
		if c < 0x80 {
			if c == 0x00 {
				return false
			}
			i++
			continue
		}
		if c < 0x81 || c > 0xFE || i+1 >= len(b) {
			return false
		}
		c2 := b[i+1]
		if (c2 >= 0x40 && c2 <= 0x7E) || (c2 >= 0x80 && c2 <= 0xFE) {
			seqs++
			i += 2
			continue
		}
		// 4-byte GB18030: [0x81..0xFE][0x30..0x39][0x81..0xFE][0x30..0x39]
		if c2 >= 0x30 && c2 <= 0x39 {
			if i+3 >= len(b) {
				return false
			}
			c3, c4 := b[i+2], b[i+3]
			if c3 >= 0x81 && c3 <= 0xFE && c4 >= 0x30 && c4 <= 0x39 {
				seqs++
				i += 4
				continue
			}
		}
		return false
	}
	return seqs > 0
}

func looksLikeBig5(b []byte) bool {
	pairs := 0
	for i := 0; i < len(b); {
		c := b[i]
		if c < 0x80 {
			if c == 0x00 {
				return false
			}
			i++
			continue
		}
		if i+1 >= len(b) {
			return false
		}
		c2 := b[i+1]
		if c >= 0x81 && c <= 0xFE && ((c2 >= 0x40 && c2 <= 0x7E) || (c2 >= 0xA1 && c2 <= 0xFE)) {
			pairs++
			i += 2
			continue
		}
		return false
	}
	return pairs > 0
}

// hasMixedUTF8AndLegacy detects files that mix valid multi-byte UTF-8 CJK lines with
// non-UTF-8 lines so they are flagged as uncertain instead of silently misdecoded as GB18030.
func hasMixedUTF8AndLegacy(b []byte) bool {
	lines := bytes.Split(b, []byte{'\n'})
	utf8CJKLines := 0
	invalidUTF8Lines := 0
	for _, line := range lines {
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		hasHigh := false
		for _, c := range line {
			if c >= 0x80 {
				hasHigh = true
				break
			}
		}
		if !hasHigh {
			continue
		}
		if utf8.Valid(line) {
			cjkCount := 0
			for _, r := range string(line) {
				if isCommonCJKOrPunct(r) {
					cjkCount++
				}
			}
			if cjkCount >= 2 {
				utf8CJKLines++
			}
		} else {
			invalidUTF8Lines++
		}
		if utf8CJKLines > 0 && invalidUTF8Lines > 0 {
			return true
		}
	}
	return false
}

// scoreChineseText scores decoded text to disambiguate GB18030 vs Big5 when byte ranges overlap.
func scoreChineseText(s string) int {
	score := 0
	for _, r := range s {
		if r < 0x80 {
			continue
		}
		if isHighFreqChinese(r) {
			score += 5
		} else if isChinesePunct(r) {
			score += 4
		} else if r >= 0x4E00 && r <= 0x9FFF {
			score += 1
		} else if (r >= 0x3400 && r <= 0x4DBF) || (r >= 0xE000 && r <= 0xF8FF) || (r >= 0x3040 && r <= 0x30FF) {
			score -= 4
		} else {
			score -= 2
		}
	}
	return score
}

func isCommonCJKOrPunct(r rune) bool {
	return (r >= 0x4E00 && r <= 0x9FFF) || isChinesePunct(r)
}

func isChinesePunct(r rune) bool {
	switch r {
	case '，', '。', '！', '？', '：', '；', '、', '“', '”', '‘', '’',
		'「', '」', '『', '』', '（', '）', '《', '》', '【', '】', '…', '—':
		return true
	}
	return false
}

func isHighFreqChinese(r rune) bool {
	switch r {
	case '的', '一', '是', '不', '了', '在', '人', '有', '我', '他', '她', '它',
		'这', '這', '个', '個', '们', '們', '中', '来', '來', '上', '大', '为', '為',
		'和', '国', '國', '地', '到', '以', '说', '說', '时', '時', '要', '就', '出',
		'会', '會', '可', '也', '你', '对', '對', '生', '能', '而', '子', '那', '得',
		'于', '於', '着', '著', '下', '自', '之', '年', '过', '過', '发', '發', '后', '後',
		'作', '里', '裡', '第', '章', '卷', '回', '节', '節', '道', '看', '去', '手',
		'眼', '天', '心', '头', '頭', '面', '前', '无', '無', '开', '開', '起', '因':
		return true
	}
	return false
}

func decodeUTF16Bytes(b []byte, order binary.ByteOrder) string {
	n := len(b) / 2
	u16 := make([]uint16, n)
	for i := 0; i < n; i++ {
		u16[i] = order.Uint16(b[2*i : 2*i+2])
	}
	return string(utf16.Decode(u16))
}

func normalizeLineEndings(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return s
}

// cleanControlChars strips invisible ASCII/Unicode control characters except '\n' and '\t'.
func cleanControlChars(s string) string {
	hasBad := false
	for _, r := range s {
		if r == '\n' || r == '\t' {
			continue
		}
		if r < 0x20 || r == 0x7F || r == '\uFEFF' || (unicode.IsControl(r) && !unicode.IsSpace(r)) {
			hasBad = true
			break
		}
	}
	if !hasBad {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r == '\n' || r == '\t' {
			b.WriteRune(r)
			continue
		}
		if r < 0x20 || r == 0x7F || r == '\uFEFF' || (unicode.IsControl(r) && !unicode.IsSpace(r)) {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}
