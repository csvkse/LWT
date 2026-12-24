// Package lexicon implements deterministic English tokenisation, lemma
// reduction and the "new word ratio" calculation (method lex-v1).
//
// The ratio is always computed on the server from the static word lists in
// data.go plus the learner's configured known/target words. Model self-reported
// percentages are never trusted.
package lexicon

import (
	"math"
	"sort"
	"strings"
	"unicode"

	"linuxwebtool.local/daily-english/internal/model"
)

// Tokenize splits English text into lowercase word tokens. Hyphenated words
// and contractions (apostrophe between letters) stay one token; pure numeric
// tokens are ignored.
func Tokenize(text string) []string {
	var tokens []string
	runes := []rune(text)
	n := len(runes)
	for i := 0; i < n; {
		if !unicode.IsLetter(runes[i]) {
			i++
			continue
		}
		start := i
		for i < n {
			r := runes[i]
			if unicode.IsLetter(r) || unicode.IsDigit(r) {
				i++
				continue
			}
			// Keep hyphen or apostrophe when it sits between two letters.
			if (r == '-' || r == '\'' || r == '’') && i > start && i+1 < n && unicode.IsLetter(runes[i-1]) && unicode.IsLetter(runes[i+1]) {
				i++
				continue
			}
			break
		}
		raw := strings.ToLower(string(runes[start:i]))
		raw = strings.ReplaceAll(raw, "’", "'")
		if hasLetter(raw) {
			tokens = append(tokens, raw)
		}
	}
	return tokens
}

func hasLetter(s string) bool {
	for _, r := range s {
		if unicode.IsLetter(r) {
			return true
		}
	}
	return false
}

func normalizeWord(w string) string {
	return strings.ToLower(strings.TrimSpace(w))
}

// Lemma reduces a single lowercase token to its dictionary form using the
// irregular table plus conservative suffix rules. The known set is used to
// pick the first candidate that is a real dictionary word.
func Lemma(token string, known map[string]struct{}) string {
	w := normalizeWord(token)
	if w == "" {
		return ""
	}
	// Strip possessive.
	if strings.HasSuffix(w, "'s") && len(w) > 2 {
		w = strings.TrimSuffix(w, "'s")
	}
	if v, ok := irregular[w]; ok {
		return v
	}
	if known != nil {
		if _, ok := known[w]; ok {
			return w
		}
	}
	candidates := lemmaCandidates(w)
	if known != nil {
		for _, c := range candidates {
			if v, ok := irregular[c]; ok {
				c = v
			}
			if _, ok := known[c]; ok {
				return c
			}
		}
	}
	for _, c := range candidates {
		if v, ok := irregular[c]; ok {
			return v
		}
	}
	if len(candidates) > 0 {
		return candidates[len(candidates)-1]
	}
	return w
}

func lemmaCandidates(w string) []string {
	var out []string
	add := func(s string) {
		if len(s) >= 2 && s != w {
			for _, e := range out {
				if e == s {
					return
				}
			}
			out = append(out, s)
		}
	}
	switch {
	case strings.HasSuffix(w, "ies") && len(w) > 3:
		add(w[:len(w)-3] + "y")
	case strings.HasSuffix(w, "ves") && len(w) > 3:
		add(w[:len(w)-3] + "f")
		add(w[:len(w)-3] + "fe")
	case strings.HasSuffix(w, "es") && len(w) > 2:
		if strings.HasSuffix(w, "s") || strings.HasSuffix(w, "x") || strings.HasSuffix(w, "z") || strings.HasSuffix(w, "ch") || strings.HasSuffix(w, "sh") {
			add(w[:len(w)-2])
		}
	}
	if strings.HasSuffix(w, "s") && !strings.HasSuffix(w, "ss") && !strings.HasSuffix(w, "us") && !strings.HasSuffix(w, "is") && len(w) > 2 {
		add(w[:len(w)-1])
	}
	if strings.HasSuffix(w, "ing") && len(w) > 4 {
		stem := w[:len(w)-3]
		add(stem)
		add(stem + "e")
		if len(stem) >= 2 && stem[len(stem)-1] == stem[len(stem)-2] {
			add(stem[:len(stem)-1])
		}
	}
	if strings.HasSuffix(w, "ed") && len(w) > 3 {
		stem := w[:len(w)-2]
		add(stem)
		add(stem + "e")
		if len(stem) >= 2 && stem[len(stem)-1] == stem[len(stem)-2] {
			add(stem[:len(stem)-1])
		}
		if strings.HasSuffix(stem, "i") {
			add(stem[:len(stem)-1] + "y")
		}
	}
	if strings.HasSuffix(w, "est") && len(w) > 4 {
		add(w[:len(w)-3])
		add(w[:len(w)-2])
	}
	if strings.HasSuffix(w, "er") && len(w) > 3 {
		add(w[:len(w)-2])
		add(w[:len(w)-1])
	}
	if strings.HasSuffix(w, "ly") && len(w) > 3 {
		add(w[:len(w)-2])
	}
	return out
}

// KnownSet builds the set of lemmas considered known for a level and config.
func KnownSet(level string, cfg model.LexConfig) map[string]struct{} {
	known := make(map[string]struct{}, len(setA2)+len(setB1)+len(setPractical))
	for w := range setA2 {
		known[w] = struct{}{}
	}
	if level == model.LevelB1 {
		for w := range setB1 {
			known[w] = struct{}{}
		}
	}
	if cfg.Preset == "practical" {
		for w := range setPractical {
			known[w] = struct{}{}
		}
	}
	for _, w := range cfg.KnownWords {
		w = normalizeWord(w)
		if w != "" {
			known[w] = struct{}{}
			known[Lemma(w, nil)] = struct{}{}
		}
	}
	return known
}

// TargetSet builds the set of target lemmas from the user's list.
func TargetSet(cfg model.LexConfig) map[string]struct{} {
	targets := make(map[string]struct{}, len(cfg.TargetWords))
	for _, w := range cfg.TargetWords {
		w = normalizeWord(w)
		if w != "" {
			targets[w] = struct{}{}
			targets[Lemma(w, nil)] = struct{}{}
		}
	}
	return targets
}

// Analyze computes LexStats for a passage. cfg.Preset must be valid; an empty
// preset falls back to "standard".
func Analyze(paragraphs []model.Paragraph, level string, cfg model.LexConfig) model.LexStats {
	if !IsValidPreset(cfg.Preset) {
		cfg.Preset = "standard"
	}
	var sb strings.Builder
	for i, p := range paragraphs {
		if i > 0 {
			sb.WriteString("\n")
		}
		sb.WriteString(p.Text)
	}
	return AnalyzeText(sb.String(), level, cfg)
}

// AnalyzeText computes LexStats for raw text.
func AnalyzeText(text, level string, cfg model.LexConfig) model.LexStats {
	if !IsValidPreset(cfg.Preset) {
		cfg.Preset = "standard"
	}
	if level != model.LevelB1 {
		level = model.LevelA2
	}
	known := KnownSet(level, cfg)
	targets := TargetSet(cfg)
	tokens := Tokenize(text)

	lemmas := make([]string, len(tokens))
	uniqueAll := map[string]struct{}{}
	uniqueNew := map[string]struct{}{}
	newTokens := 0
	hitSet := map[string]struct{}{}
	for i, tok := range tokens {
		lem := Lemma(tok, known)
		lemmas[i] = lem
		uniqueAll[lem] = struct{}{}
		if _, ok := known[lem]; !ok {
			newTokens++
			uniqueNew[lem] = struct{}{}
		}
		if _, ok := targets[lem]; ok {
			hitSet[lem] = struct{}{}
		}
	}
	hits := make([]string, 0, len(hitSet))
	for h := range hitSet {
		hits = append(hits, h)
	}
	sort.Strings(hits)

	stats := model.LexStats{
		Tokens:     len(tokens),
		Unique:     len(uniqueAll),
		NewTokens:  newTokens,
		UniqueNew:  len(uniqueNew),
		TargetHits: hits,
		Method:     "lex-v1",
		Wordlist:   WordlistVersion,
		Preset:     cfg.Preset,
		Level:      level,
	}
	if len(tokens) > 0 {
		stats.NewRatio = round4(float64(newTokens) / float64(len(tokens)))
	}
	if len(uniqueAll) > 0 {
		stats.UniqueNewRatio = round4(float64(len(uniqueNew)) / float64(len(uniqueAll)))
	}
	return stats
}

// ExceedsMax reports whether the unrounded new-token ratio exceeds max.
// A boundary value equal to max does not exceed it.
func ExceedsMax(stats model.LexStats, max float64) bool {
	if stats.Tokens <= 0 || max < 0 {
		return false
	}
	raw := float64(stats.NewTokens) / float64(stats.Tokens)
	return raw > max+1e-12
}

func round4(v float64) float64 {
	return math.Round(v*10000) / 10000
}
