package dedup

import (
	"crypto/sha256"
	"encoding/hex"
	"hash/fnv"
	"math/bits"
	"net/url"
	"sort"
	"strings"
	"unicode"
)

var trackingQueryPrefixes = []string{
	"utm_",
	"fbclid",
	"gclid",
	"yclid",
	"mc_cid",
	"mc_eid",
	"spm",
	"from",
}

var trackingQueryExact = map[string]bool{
	"ref":        true,
	"ref_src":    true,
	"ref_url":    true,
	"source":     true,
	"fbclid":     true,
	"gclid":      true,
	"igshid":     true,
	"si":         true,
	"feature":    true,
	"s":          true,
	"t":          true,
}

// NormalizeURL strips tracking params, lowercases scheme/host, removes default ports and trailing slash, and sorts query parameters.
func NormalizeURL(raw string) (canonicalURL string, domain string) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", ""
	}
	u, err := url.Parse(raw)
	if err != nil {
		return raw, ""
	}
	u.Scheme = strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if (u.Scheme == "http" && port == "80") || (u.Scheme == "https" && port == "443") {
		port = ""
	}
	if port != "" {
		u.Host = host + ":" + port
	} else {
		u.Host = host
	}
	u.Fragment = ""

	if u.Path != "/" {
		u.Path = strings.TrimRight(u.Path, "/")
	}
	if u.Path == "" {
		u.Path = "/"
	}

	q := u.Query()
	clean := url.Values{}
	keys := make([]string, 0, len(q))
	for k := range q {
		lk := strings.ToLower(k)
		if isTrackingParam(lk) {
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		vals := append([]string(nil), q[k]...)
		sort.Strings(vals)
		clean[k] = vals
	}
	u.RawQuery = clean.Encode()
	return u.String(), host
}

func isTrackingParam(lk string) bool {
	if trackingQueryExact[lk] {
		return true
	}
	for _, p := range trackingQueryPrefixes {
		if strings.HasPrefix(lk, p) {
			return true
		}
	}
	return false
}

// CanonicalKey builds the L1 deduplication key from source_id and external_uid or canonical URL.
func CanonicalKey(sourceID, externalUID, canonicalURL string) string {
	uid := strings.TrimSpace(externalUID)
	if uid == "" {
		uid = strings.TrimSpace(canonicalURL)
	}
	return strings.ToLower(strings.TrimSpace(sourceID)) + "::" + uid
}

// NormalizeText normalizes whitespace and case for L2/L3 hashing.
func NormalizeText(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	lastSpace := true
	for _, r := range strings.ToLower(s) {
		if unicode.IsSpace(r) {
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
			continue
		}
		b.WriteRune(r)
		lastSpace = false
	}
	return strings.TrimSpace(b.String())
}

// ContentSHA256 computes the L2 exact content fingerprint over normalized title + "\n" + body.
func ContentSHA256(title, body string) string {
	norm := NormalizeText(title) + "\n" + NormalizeText(body)
	sum := sha256.Sum256([]byte(norm))
	return hex.EncodeToString(sum[:])
}

// SimHash64 computes a 64-bit SimHash using English words/3-grams and CJK 2-grams.
func SimHash64(title, body string) uint64 {
	features := extractFeatures(title, 3) // title carries higher weight
	bodyFeatures := extractFeatures(body, 1)
	for k, w := range bodyFeatures {
		features[k] += w
	}
	if len(features) == 0 {
		return 0
	}

	var weights [64]int64
	for feat, w := range features {
		h := fnv64a(feat)
		for i := 0; i < 64; i++ {
			if (h>>uint(i))&1 == 1 {
				weights[i] += int64(w)
			} else {
				weights[i] -= int64(w)
			}
		}
	}

	var out uint64
	for i := 0; i < 64; i++ {
		if weights[i] > 0 {
			out |= 1 << uint(i)
		}
	}
	return out
}

func extractFeatures(text string, baseWeight int) map[string]int {
	out := make(map[string]int)
	norm := NormalizeText(text)
	if norm == "" {
		return out
	}

	// Tokenize Latin words and CJK runs.
	var latinTokens []string
	var curWord []rune
	var cjkRun []rune

	flushWord := func() {
		if len(curWord) > 0 {
			w := string(curWord)
			latinTokens = append(latinTokens, w)
			out["w:"+w] += baseWeight
			curWord = curWord[:0]
		}
	}
	flushCJK := func() {
		if len(cjkRun) == 1 {
			out["c:"+string(cjkRun)] += baseWeight
		} else if len(cjkRun) > 1 {
			for i := 0; i < len(cjkRun)-1; i++ {
				out["c:"+string(cjkRun[i:i+2])] += baseWeight
			}
		}
		cjkRun = cjkRun[:0]
	}

	for _, r := range norm {
		if unicode.Is(unicode.Han, r) || unicode.Is(unicode.Hiragana, r) || unicode.Is(unicode.Katakana, r) {
			flushWord()
			cjkRun = append(cjkRun, r)
		} else if unicode.IsLetter(r) || unicode.IsDigit(r) {
			flushCJK()
			curWord = append(curWord, r)
		} else {
			flushWord()
			flushCJK()
		}
	}
	flushWord()
	flushCJK()

	// English 3-gram shingles for near-duplicate phrase matching.
	for i := 0; i+2 < len(latinTokens); i++ {
		shingle := "g3:" + latinTokens[i] + "_" + latinTokens[i+1] + "_" + latinTokens[i+2]
		out[shingle] += baseWeight
	}
	return out
}

func fnv64a(s string) uint64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte(s))
	return h.Sum64()
}

// HammingDistance returns the bit Hamming distance between two 64-bit SimHash values.
func HammingDistance(a, b uint64) int {
	return bits.OnesCount64(a ^ b)
}

// SimHashBands splits a 64-bit SimHash into four 16-bit bands for fast inverted-index lookup (Hamming <= 3 guarantees >=1 exact band match by pigeonhole principle).
func SimHashBands(h uint64) [4]uint16 {
	return [4]uint16{
		uint16(h & 0xFFFF),
		uint16((h >> 16) & 0xFFFF),
		uint16((h >> 32) & 0xFFFF),
		uint16((h >> 48) & 0xFFFF),
	}
}

// DetectLang performs lightweight script-based language detection ("zh", "ja", "en", "other").
func DetectLang(text string) string {
	var han, kana, latin int
	for _, r := range text {
		switch {
		case unicode.Is(unicode.Hiragana, r) || unicode.Is(unicode.Katakana, r):
			kana++
		case unicode.Is(unicode.Han, r):
			han++
		case unicode.Is(unicode.Latin, r):
			latin++
		}
	}
	if kana > 3 {
		return "ja"
	}
	if han > 3 && han*3 >= latin {
		return "zh"
	}
	if latin > 0 {
		return "en"
	}
	return "other"
}
