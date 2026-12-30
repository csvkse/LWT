package processor

import (
	"bytes"
	"context"
	"encoding/binary"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
)

// DecodeResult captures UTF-8 decoding outcome and whether manual preview confirmation is required.
type DecodeResult struct {
	Text             string
	DetectedEncoding string
	Confidence       string // high, medium, uncertain
	NeedsConfirm     bool
	Error            error
}

// TrimTruncatedTrailingBytes trims an incomplete trailing multi-byte sequence caused by
// fixed-byte preview slicing (e.g., 16 KiB HTTP Range cut mid-character in Chinese UTF-8/GBK/Big5).
func TrimTruncatedTrailingBytes(raw []byte, declaredCharset string) []byte {
	if len(raw) == 0 {
		return raw
	}
	decl := normalizeCharset(declaredCharset)
	// UTF-16: trim trailing odd byte.
	if decl == "utf-16le" || decl == "utf-16be" ||
		bytes.HasPrefix(raw, []byte{0xFF, 0xFE}) || bytes.HasPrefix(raw, []byte{0xFE, 0xFF}) {
		if len(raw)%2 == 1 {
			return raw[:len(raw)-1]
		}
		return raw
	}
	// If trimming up to 3 trailing bytes yields valid UTF-8, do so.
	if !utf8.Valid(raw) {
		for cut := 1; cut <= 3 && cut < len(raw); cut++ {
			cand := raw[:len(raw)-cut]
			if utf8.Valid(cand) {
				return cand
			}
		}
	}
	// For GB18030/GBK/Big5: if last byte is a dangling lead byte, trim it.
	if !utf8.Valid(raw) && len(raw) >= 2 {
		if !looksLikeGBK(raw) && looksLikeGBK(raw[:len(raw)-1]) {
			return raw[:len(raw)-1]
		}
		if !looksLikeBig5(raw) && looksLikeBig5(raw[:len(raw)-1]) {
			return raw[:len(raw)-1]
		}
	}
	return raw
}

// DecodeToUTF8 detects encoding (BOM -> explicit declaration -> UTF-8 -> GB18030/GBK -> Big5)
// and decodes into UTF-8 using pure-Go decoders without silently dropping characters.
func DecodeToUTF8(ctx context.Context, raw []byte, declaredCharset string) DecodeResult {
	_ = ctx
	if len(raw) == 0 {
		return DecodeResult{Text: "", DetectedEncoding: "utf-8", Confidence: "high"}
	}

	// 1. BOM detection takes highest priority.
	if bytes.HasPrefix(raw, []byte{0xEF, 0xBB, 0xBF}) {
		body := raw[3:]
		if utf8.Valid(body) {
			return DecodeResult{Text: string(body), DetectedEncoding: "utf-8-bom", Confidence: "high"}
		}
	}
	if bytes.HasPrefix(raw, []byte{0xFF, 0xFE}) {
		return DecodeResult{Text: decodeUTF16(raw[2:], binary.LittleEndian), DetectedEncoding: "utf-16le", Confidence: "high"}
	}
	if bytes.HasPrefix(raw, []byte{0xFE, 0xFF}) {
		return DecodeResult{Text: decodeUTF16(raw[2:], binary.BigEndian), DetectedEncoding: "utf-16be", Confidence: "high"}
	}

	// 2. Explicit declared charset.
	decl := normalizeCharset(declaredCharset)
	switch decl {
	case "utf-8":
		if utf8.Valid(raw) {
			return DecodeResult{Text: string(raw), DetectedEncoding: "utf-8", Confidence: "high"}
		}
	case "utf-16le":
		return DecodeResult{Text: decodeUTF16(raw, binary.LittleEndian), DetectedEncoding: "utf-16le", Confidence: "high"}
	case "utf-16be":
		return DecodeResult{Text: decodeUTF16(raw, binary.BigEndian), DetectedEncoding: "utf-16be", Confidence: "high"}
	case "gb18030":
		if txt, ok := strictDecode(raw, simplifiedchinese.GB18030); ok {
			return DecodeResult{Text: txt, DetectedEncoding: "gb18030", Confidence: "high"}
		}
		return DecodeResult{Text: "", DetectedEncoding: "gb18030", Confidence: "uncertain", NeedsConfirm: true}
	case "gbk":
		if txt, ok := strictDecode(raw, simplifiedchinese.GBK); ok {
			return DecodeResult{Text: txt, DetectedEncoding: "gbk", Confidence: "high"}
		}
		return DecodeResult{Text: "", DetectedEncoding: "gbk", Confidence: "uncertain", NeedsConfirm: true}
	case "big5":
		if txt, ok := strictDecode(raw, traditionalchinese.Big5); ok {
			return DecodeResult{Text: txt, DetectedEncoding: "big5", Confidence: "high"}
		}
		return DecodeResult{Text: "", DetectedEncoding: "big5", Confidence: "uncertain", NeedsConfirm: true}
	}

	// 3. Valid UTF-8 without BOM.
	if utf8.Valid(raw) {
		return DecodeResult{Text: string(raw), DetectedEncoding: "utf-8", Confidence: "high"}
	}

	// 4. Heuristic detection for GB18030/GBK vs Big5 (strict: never silently drops characters).
	if looksLikeGBK(raw) {
		if txt, ok := strictDecode(raw, simplifiedchinese.GB18030); ok {
			return DecodeResult{Text: txt, DetectedEncoding: "gb18030", Confidence: "medium"}
		}
	}
	if looksLikeBig5(raw) {
		if txt, ok := strictDecode(raw, traditionalchinese.Big5); ok {
			return DecodeResult{Text: txt, DetectedEncoding: "big5", Confidence: "medium"}
		}
	}

	// 5. Uncertain encoding: refuse silent lossy replacement; flag for user preview confirmation.
	return DecodeResult{
		Text:             "",
		DetectedEncoding: "unknown",
		Confidence:       "uncertain",
		NeedsConfirm:     true,
	}
}

// strictDecode decodes raw using a pure-Go x/text encoding and rejects any replacement RuneError
// so invalid byte sequences never silently drop or corrupt characters.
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

func normalizeCharset(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if idx := strings.Index(s, "charset="); idx >= 0 {
		s = strings.TrimSpace(s[idx+len("charset="):])
		if semi := strings.IndexByte(s, ';'); semi >= 0 {
			s = strings.TrimSpace(s[:semi])
		}
	}
	s = strings.Trim(s, `"'`)
	switch s {
	case "utf8", "utf-8", "us-ascii", "ascii":
		return "utf-8"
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

func decodeUTF16(b []byte, order binary.ByteOrder) string {
	n := len(b) / 2
	u16 := make([]uint16, n)
	for i := 0; i < n; i++ {
		u16[i] = order.Uint16(b[2*i : 2*i+2])
	}
	return string(utf16.Decode(u16))
}

// looksLikeGBK checks whether non-ASCII bytes form valid GBK/GB18030 2-byte pairs.
func looksLikeGBK(b []byte) bool {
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
		if c >= 0x81 && c <= 0xFE && ((c2 >= 0x40 && c2 <= 0x7E) || (c2 >= 0x80 && c2 <= 0xFE)) {
			pairs++
			i += 2
			continue
		}
		return false
	}
	return pairs > 0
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
		if c >= 0xA1 && c <= 0xF9 && ((c2 >= 0x40 && c2 <= 0x7E) || (c2 >= 0xA1 && c2 <= 0xFE)) {
			pairs++
			i += 2
			continue
		}
		return false
	}
	return pairs > 0
}
