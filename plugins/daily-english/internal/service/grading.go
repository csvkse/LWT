package service

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
	"unicode"

	"linuxwebtool.local/daily-english/internal/model"
)

// NormalizeText lowercases, strips surrounding punctuation and collapses
// whitespace for answer comparison. It deliberately does NOT apply lemma
// rules: only the answer and its explicit accept list are compared.
func NormalizeText(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = strings.ReplaceAll(s, "’", "'")
	var b strings.Builder
	lastSpace := false
	for _, r := range s {
		switch {
		case unicode.IsLetter(r) || unicode.IsDigit(r) || r == '\'' || r == '-':
			b.WriteRune(r)
			lastSpace = false
		default:
			if !lastSpace && b.Len() > 0 {
				b.WriteRune(' ')
				lastSpace = true
			}
		}
	}
	return strings.TrimSpace(b.String())
}

func displayLetter(i int) string {
	if i >= 0 && i < 26 {
		return string(rune('A' + i))
	}
	return fmt.Sprintf("O%d", i+1)
}

// optionOrderFor returns the permutation mapping displayed index -> original
// index. shuffle=false yields the identity permutation.
func optionOrderFor(count int, shuffle bool, rng *rngSource) []int {
	order := make([]int, count)
	for i := range order {
		order[i] = i
	}
	if !shuffle || count < 2 || rng == nil {
		return order
	}
	for attempts := 0; attempts < 8; attempts++ {
		rng.ShuffleInts(order)
		if !isIdentity(order) {
			return order
		}
	}
	// Deterministic fallback: rotate by one.
	rot := append([]int{}, order[1:]...)
	rot = append(rot, order[0])
	return rot
}

func questionOrderFor(count int, shuffle bool, rng *rngSource) []int {
	return optionOrderFor(count, shuffle, rng)
}

func isIdentity(order []int) bool {
	for i, v := range order {
		if i != v {
			return false
		}
	}
	return true
}

// resolveChoice interprets a submitted MCQ answer: either a displayed option
// letter ("B"), a zero-based displayed index (1), or a numeric string.
func resolveChoice(v any, displayedCount int) (displayedIdx int, ok bool) {
	switch t := v.(type) {
	case float64:
		i := int(t)
		if float64(i) == t && i >= 0 && i < displayedCount {
			return i, true
		}
	case int:
		if t >= 0 && t < displayedCount {
			return t, true
		}
	case json.Number:
		if i, err := t.Int64(); err == nil && i >= 0 && int(i) < displayedCount {
			return int(i), true
		}
	case string:
		s := strings.TrimSpace(strings.ToUpper(t))
		if len(s) == 1 && s[0] >= 'A' && s[0] <= 'Z' {
			i := int(s[0] - 'A')
			if i >= 0 && i < displayedCount {
				return i, true
			}
		}
		// Also accept the option text itself.
		return -1, false
	}
	return -1, false
}

func resolveChoiceByText(v any, displayedTexts []string) (int, bool) {
	s, ok := v.(string)
	if !ok {
		return -1, false
	}
	norm := NormalizeText(s)
	for i, text := range displayedTexts {
		if norm != "" && NormalizeText(text) == norm {
			return i, true
		}
	}
	return -1, false
}

func clozeSubmittedValues(v any, blankIDs []string) ([]string, bool) {
	switch t := v.(type) {
	case map[string]any:
		out := make([]string, len(blankIDs))
		for i, id := range blankIDs {
			if raw, ok := t[id]; ok {
				if s, ok := raw.(string); ok {
					out[i] = s
				}
			}
		}
		return out, true
	case []any:
		out := make([]string, len(blankIDs))
		for i := range blankIDs {
			if i < len(t) {
				if s, ok := t[i].(string); ok {
					out[i] = s
				}
			}
		}
		return out, true
	case string:
		if len(blankIDs) == 1 {
			return []string{t}, true
		}
		return nil, false
	}
	return nil, false
}

func wordCount(s string) int {
	return len(strings.Fields(strings.TrimSpace(s)))
}

// keywordMatch counts how many answer keywords appear in the response.
func keywordMatch(response string, keywords []string) (int, []string) {
	normResp := " " + NormalizeText(response) + " "
	matched := 0
	hit := []string{}
	seen := map[string]struct{}{}
	for _, kw := range keywords {
		nk := NormalizeText(kw)
		if nk == "" {
			continue
		}
		if _, dup := seen[nk]; dup {
			continue
		}
		seen[nk] = struct{}{}
		if strings.Contains(" "+normResp+" ", " "+nk+" ") || strings.Contains(normResp, nk) {
			matched++
			hit = append(hit, kw)
		}
	}
	return matched, hit
}

// GradeAttempt grades the submitted answers against the private answer sheet
// using the attempt's fixed question/option/bank permutations.
//
// Listening questions are only counted when the attempt's server-persisted
// playback state says the audio actually played (PlaybackKnown=true). Unplayed
// or failed listening items are excluded even if the learner filled an answer;
// CountedQuestions/TotalQuestions then express completion separately. Legacy
// attempts without playback state (PlaybackKnown=false) keep their original
// scoring and are explicitly flagged as unknown instead of fabricated.
func GradeAttempt(day *model.DayArtifact, answers *model.AnswersFile, attempt *model.Attempt, submitted map[string]any) model.AttemptResult {
	qByID := make(map[string]model.Question, len(day.Questions))
	for _, q := range day.Questions {
		qByID[q.ID] = q
	}
	res := model.AttemptResult{PlaybackKnown: attempt.PlaybackKnown}
	total := 0
	for _, qid := range attempt.QuestionOrder {
		q, ok := qByID[qid]
		if !ok {
			continue
		}
		priv, ok := answers.Answers[qid]
		if !ok {
			continue
		}
		item := gradeOne(q, priv, attempt, submitted[qid])
		item.Counted = true
		if q.Type == model.TypeListeningMCQ && attempt.PlaybackKnown {
			ps := attempt.Playback[qid]
			played := ps.Played && ps.Status == model.PlaybackPlayed
			item.Played = &played
			if !played {
				item.Counted = false
				item.Earned = 0
				item.MaxScore = 0
				if ps.Status == model.PlaybackFailed {
					item.ExcludedReason = "playback_failed"
				} else {
					item.ExcludedReason = "not_played"
				}
				res.ExcludedListening++
			}
		}
		total++
		if item.Counted {
			res.CountedQuestions++
			res.MaxScore += 1
			res.Earned += item.Earned
		}
		if item.NeedsReview {
			res.NeedsReview = true
		}
		res.Items = append(res.Items, item)
	}
	res.TotalQuestions = total
	res.Earned = math.Round(res.Earned*1000) / 1000
	if res.MaxScore > 0 {
		res.Percent = math.Round((res.Earned/res.MaxScore)*1000) / 10
	}
	if total > 0 {
		res.CompletionPercent = math.Round((float64(res.CountedQuestions)/float64(total))*1000) / 10
	}
	return res
}

func gradeOne(q model.Question, priv model.PrivateAnswer, attempt *model.Attempt, value any) model.ItemResult {
	item := model.ItemResult{QID: q.ID, Type: q.Type, MaxScore: 1, Explanation: priv.Explain}
	switch q.Type {
	case model.TypeListeningMCQ, model.TypeReadingMCQ:
		order := attempt.OptionOrders[q.ID]
		if len(order) == 0 {
			order = identity(len(q.Options))
		}
		displayedTexts := make([]string, len(order))
		for di, oi := range order {
			if oi >= 0 && oi < len(q.Options) {
				displayedTexts[di] = q.Options[oi].Text
			}
		}
		chosen, ok := resolveChoice(value, len(order))
		if !ok {
			if byText, ok2 := resolveChoiceByText(value, displayedTexts); ok2 {
				chosen, ok = byText, true
			}
		}
		correctDisplayed := -1
		correctOrig := -1
		if priv.AnswerIndex != nil {
			correctOrig = *priv.AnswerIndex
		}
		for di, oi := range order {
			if oi == correctOrig {
				correctDisplayed = di
				break
			}
		}
		if correctDisplayed >= 0 {
			ci := correctDisplayed
			item.CorrectIndex = &ci
			item.CorrectOption = displayLetter(correctDisplayed)
			if correctDisplayed < len(displayedTexts) {
				item.Feedback = "正确答案：" + displayLetter(correctDisplayed) + ". " + displayedTexts[correctDisplayed]
			}
		}
		if ok && chosen == correctDisplayed && correctDisplayed >= 0 {
			item.Correct = true
			item.Earned = 1
		} else if !ok {
			item.Feedback = strings.TrimSpace(item.Feedback + " （未作答或选项无效）")
		} else {
			item.Feedback = strings.TrimSpace(item.Feedback + " · 你的选择：" + displayLetter(chosen))
		}
	case model.TypeCloze:
		// Blank IDs are stable across attempts (only question order, MCQ option
		// order and the word bank display order are shuffled on retest).
		displayBlankIDs := make([]string, len(q.Blanks))
		for i, b := range q.Blanks {
			displayBlankIDs[i] = b.ID
		}
		values, _ := clozeSubmittedValues(value, displayBlankIDs)
		privByID := map[string]model.PrivateBlank{}
		for _, pb := range priv.Blanks {
			privByID[pb.ID] = pb
		}
		total := 0
		correct := 0
		correctAnswers := make([]string, 0, len(q.Blanks))
		variants := make([][]string, 0, len(q.Blanks))
		for i, orig := range q.Blanks {
			pb, has := privByID[orig.ID]
			if !has {
				continue
			}
			total++
			correctAnswers = append(correctAnswers, pb.Answer)
			accepts := append([]string{pb.Answer}, pb.Accept...)
			variants = append(variants, accepts)
			var got string
			if i < len(values) {
				got = values[i]
			}
			if blankMatches(got, accepts) {
				correct++
			}
		}
		item.CorrectBlanks = correctAnswers
		item.Variants = variants
		if total > 0 {
			item.Earned = math.Round((float64(correct)/float64(total))*1000) / 1000
			item.Correct = correct == total
		}
		item.Feedback = fmt.Sprintf("答对 %d/%d 空", correct, total)
	case model.TypeReadingShort:
		text, _ := value.(string)
		matched, hits := keywordMatch(text, priv.Keywords)
		required := priv.MinKeywords
		if required <= 0 {
			required = 1
		}
		wc := wordCount(text)
		minLen := priv.MinLen
		if minLen <= 0 {
			minLen = 1
		}
		maxLen := priv.MaxLen
		if maxLen <= 0 {
			maxLen = 120
		}
		item.Keywords = priv.Keywords
		item.NeedsReview = true
		item.Correct = matched >= required && wc >= minLen && wc <= maxLen
		if item.Correct {
			item.Earned = 1
		}
		item.Feedback = fmt.Sprintf("命中关键词 %d/%d（需 %d 个），词数 %d（要求 %d–%d）", matched, len(priv.Keywords), required, wc, minLen, maxLen)
		if len(hits) > 0 {
			item.Feedback += "；命中：" + strings.Join(hits, ", ")
		}
	default:
		item.Feedback = "不支持的题型"
	}
	return item
}

func blankMatches(got string, accepts []string) bool {
	ng := NormalizeText(got)
	if ng == "" {
		return false
	}
	for _, a := range accepts {
		if ng == NormalizeText(a) {
			return true
		}
	}
	return false
}

func identity(n int) []int {
	out := make([]int, n)
	for i := range out {
		out[i] = i
	}
	return out
}

// AnswersHash returns a stable hash of the submitted payload for idempotent
// submit detection.
func AnswersHash(answers map[string]any) string {
	if answers == nil {
		answers = map[string]any{}
	}
	keys := make([]string, 0, len(answers))
	for k := range answers {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, k := range keys {
		raw, _ := json.Marshal(answers[k])
		b.WriteString(k)
		b.WriteByte('=')
		b.Write(raw)
		b.WriteByte(';')
	}
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:])
}
