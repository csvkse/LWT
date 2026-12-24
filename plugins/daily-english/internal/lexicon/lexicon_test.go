package lexicon

import (
	"testing"

	"linuxwebtool.local/daily-english/internal/model"
)

func TestTokenizeAndLemma(t *testing.T) {
	toks := Tokenize("Don't stop! The teachers' books are well-known in 2026.")
	if len(toks) < 8 {
		t.Fatalf("unexpected tokens: %v", toks)
	}
	if toks[0] != "don't" {
		t.Fatalf("contraction should stay one token, got %q", toks[0])
	}
	if Lemma("studies", setA2) != "study" {
		t.Fatalf("studies -> %q", Lemma("studies", setA2))
	}
	if Lemma("went", nil) != "go" {
		t.Fatalf("went -> %q", Lemma("went", nil))
	}
	if Lemma("borrowed", setA2) != "borrow" {
		t.Fatalf("borrowed -> %q", Lemma("borrowed", setA2))
	}
}

func TestRatioBoundaryAndFormula(t *testing.T) {
	cfg := model.LexConfig{Preset: "standard", NewRatioMaxA2: 0.08, NewRatioMaxB1: 0.12}
	// 100 known tokens is within limits.
	known := model.Paragraph{ID: "p1", Text: "The cat sat on the bed. The dog sat on the floor."}
	stats := Analyze([]model.Paragraph{known}, model.LevelA2, cfg)
	if stats.Tokens != 12 {
		t.Fatalf("tokens=%d", stats.Tokens)
	}
	if stats.NewTokens != 0 || stats.NewRatio != 0 {
		t.Fatalf("unexpected new words: %+v", stats)
	}
	if stats.Method != "lex-v1" || stats.Wordlist != WordlistVersion {
		t.Fatalf("method tracking missing: %+v", stats)
	}

	// A 100-token text with 8 unknown tokens is exactly at the 8% boundary: pass.
	eight := repeatKnown(92) + " zzzza zzzzb zzzzc zzzzd zzzze zzzzf zzzzg zzzzh"
	s8 := AnalyzeText(eight, model.LevelA2, cfg)
	if s8.Tokens != 100 || s8.NewTokens != 8 {
		t.Fatalf("fixture wrong: %+v", s8)
	}
	if ExceedsMax(s8, cfg.NewRatioMaxA2) {
		t.Fatalf("8/100 must not exceed 0.08")
	}
	nine := repeatKnown(91) + " zzzza zzzzb zzzzc zzzzd zzzze zzzzf zzzzg zzzzh zzzzi"
	s9 := AnalyzeText(nine, model.LevelA2, cfg)
	if s9.NewTokens != 9 {
		t.Fatalf("expected 9 new, got %+v", s9)
	}
	if !ExceedsMax(s9, cfg.NewRatioMaxA2) {
		t.Fatalf("9/100 must exceed 0.08")
	}
	// Model lower bound: unrounded comparison, 0.0801 > 0.08.
	if ExceedsMax(model.LexStats{Tokens: 10000, NewTokens: 801}, 0.08) == false {
		t.Fatalf("unrounded boundary failed")
	}
}

func repeatKnown(n int) string {
	words := []string{"the", "cat", "sat", "on", "bed"}
	out := ""
	for i := 0; i < n; i++ {
		if i > 0 {
			out += " "
		}
		out += words[i%len(words)]
	}
	return out
}

func TestPresetsAndTargetHits(t *testing.T) {
	base := AnalyzeText("The passenger showed a receipt and checked in.", model.LevelA2, model.LexConfig{Preset: "standard"})
	if base.NewTokens == 0 {
		t.Fatalf("expected some unknown words in standard A2")
	}
	practical := AnalyzeText("The passenger showed a receipt and checked in.", model.LevelA2, model.LexConfig{Preset: "practical"})
	if practical.NewTokens >= base.NewTokens {
		t.Fatalf("practical preset should know more service words: base=%d practical=%d", base.NewTokens, practical.NewTokens)
	}
	hits := AnalyzeText("Please maintain a regular routine and maintain it.", model.LevelB1, model.LexConfig{Preset: "standard", TargetWords: []string{"maintain", "routine"}})
	if len(hits.TargetHits) != 2 {
		t.Fatalf("target hits = %v", hits.TargetHits)
	}
	// B1 has more known words than A2.
	a2 := AnalyzeText("The volunteers encourage residents to maintain a routine.", model.LevelA2, model.LexConfig{Preset: "standard"})
	b1 := AnalyzeText("The volunteers encourage residents to maintain a routine.", model.LevelB1, model.LexConfig{Preset: "standard"})
	if b1.NewTokens > a2.NewTokens {
		t.Fatalf("B1 should not have more new words than A2: %d vs %d", b1.NewTokens, a2.NewTokens)
	}
	if b1.NewRatio != round4(float64(b1.NewTokens)/float64(b1.Tokens)) {
		t.Fatalf("ratio mismatch")
	}
}
