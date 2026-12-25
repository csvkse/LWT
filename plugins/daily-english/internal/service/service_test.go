package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"linuxwebtool.local/daily-english/internal/llm"
	"linuxwebtool.local/daily-english/internal/model"
	"linuxwebtool.local/daily-english/internal/store"
)

// fakeModel is a scripted ChatCaller: it returns scripted outputs in order and
// counts calls. Each call may block on a gate to exercise concurrency.
type fakeModel struct {
	mu       sync.Mutex
	calls    int
	outputs  []func(ctx context.Context) (string, error)
	lastMsgs []llm.Message
	delay    chan struct{}
}

func (f *fakeModel) Configured() bool { return true }

func (f *fakeModel) Complete(ctx context.Context, msgs []llm.Message, _ float64) (CompletedCall, error) {
	f.mu.Lock()
	f.calls++
	idx := f.calls - 1
	f.lastMsgs = msgs
	gate := f.delay
	var fn func(context.Context) (string, error)
	if idx < len(f.outputs) {
		fn = f.outputs[idx]
	} else if len(f.outputs) > 0 {
		fn = f.outputs[len(f.outputs)-1]
	}
	f.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return CompletedCall{}, ctx.Err()
		}
	}
	if fn == nil {
		return CompletedCall{}, errors.New("no scripted output")
	}
	out, err := fn(ctx)
	return CompletedCall{Content: out, Latency: 10 * time.Millisecond}, err
}

func (f *fakeModel) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

func newTestService(t *testing.T, opts ...Option) (*Service, *store.Store, string) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.New(dir)
	if err != nil {
		t.Fatal(err)
	}
	svc, err := New(st, append([]Option{WithTTSClient(nil)}, opts...)...)
	if err != nil {
		t.Fatal(err)
	}
	return svc, st, dir
}

func configureModel(t *testing.T, svc *Service, fake ChatCaller) {
	t.Helper()
	modelFlag := "https://api.example.com/v1"
	cfgName := "test-model"
	if _, err := svc.UpdateSettings(SettingsPayload{Endpoint: &EndpointPayload{
		BaseURL: &modelFlag, ChatModel: &cfgName, TimeoutSec: intPtr(10), MaxRetries: intPtr(0), TTSMode: strPtr("browser-speech"),
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SetCredential("sk-test-secret-key-1234567890"); err != nil {
		t.Fatal(err)
	}
}

func intPtr(i int) *int       { return &i }
func strPtr(s string) *string { return &s }

func validModelJSON(level string, extraNewWords string) string {
	passages := []string{
		"The cat and the dog sat on the bed. They had a good day at home. The girl and the boy read a book near the window. It was a happy and quiet morning for the family. Everyone could see the sun and hear a bird sing in the garden.",
		"After lunch, the children went to the park with their mother. They played a game with a ball and then drank some water. A small bird sat on a high branch and sang a song. The family went home and ate a warm dinner together before night came. " + extraNewWords,
	}
	words := 0
	for _, p := range passages {
		words += len(strings.Fields(p))
	}
	_ = words
	opts := []string{"At six.", "On the bed.", "In the park.", "At night."}
	q := func(typ, text string, idx int, explain string) map[string]any {
		return map[string]any{"type": typ, "text": text, "options": opts, "answer_index": idx, "explain": explain}
	}
	_ = q
	q1 := map[string]any{"type": "listening_mcq", "text": "Where did the cat and the dog sit?", "options": opts, "answer_index": 1, "explain": "原文：sat on the bed。"}
	q2 := map[string]any{"type": "listening_mcq", "text": "Who went to the park?", "options": []string{"The cat.", "The children.", "The bird.", "The teacher."}, "answer_index": 1, "explain": "原文：the children went to the park。"}
	q3 := map[string]any{"type": "cloze", "text": "The family went ____ and ate a warm dinner.", "blanks": []map[string]any{{"answer": "home", "accept": []string{"home"}, "hint": "h"}}, "bank": []string{"home", "park", "bed", "sun"}, "explain": "go home 表示回家。"}
	q4 := map[string]any{"type": "cloze", "text": "A small bird sat on a high ____.", "blanks": []map[string]any{{"answer": "branch", "accept": []string{"branch"}, "hint": "b"}}, "bank": []string{"branch", "window", "book", "ball"}, "explain": "branch 表示树枝。"}
	q5 := map[string]any{"type": "reading_mcq", "text": "What did the children play with?", "options": []string{"A book.", "A ball.", "A bird.", "A cat."}, "answer_index": 1, "explain": "原文：played a game with a ball。"}
	q6 := map[string]any{"type": "reading_mcq", "text": "What did the family eat before night came?", "options": []string{"A warm dinner.", "A cold lunch.", "Some water.", "Some fruit."}, "answer_index": 0, "explain": "原文：ate a warm dinner。"}
	q7 := map[string]any{"type": "reading_short", "text": "Who did the children go to the park with?", "keywords": []string{"mother"}, "min_keywords": 1, "explain": "原文：with their mother。"}
	q8 := map[string]any{"type": "reading_short", "text": "What could everyone hear in the garden?", "keywords": []string{"bird"}, "min_keywords": 1, "explain": "原文：hear a bird sing。"}
	out := map[string]any{
		"title":   "A Good Day",
		"topic":   "daily-life",
		"passage": passages,
		"vocab": []map[string]any{
			{"word": "branch", "definition": "树枝", "phonetic": "/brɑːntʃ/"},
			{"word": "quiet", "definition": "安静的"},
		},
		"questions": []any{q1, q2, q3, q4, q5, q6, q7, q8},
	}
	raw, _ := json.Marshal(out)
	return string(raw)
}

// validModelJSONWithCount builds a passage with exactly total tokens and
// newTokens unknown tokens so ratio tests are exact.
func validModelJSONWithCount(mainTokens, newTokens int) string {
	known := []string{"the", "cat", "sat", "on", "bed", "and", "a", "good", "day", "at", "home", "she", "read", "book", "it", "was", "happy", "for", "family", "branch", "morning"}
	parts := make([]string, 0, mainTokens+newTokens)
	for i := 0; i < mainTokens; i++ {
		parts = append(parts, known[i%len(known)])
	}
	news := make([]string, 0, newTokens)
	for i := 0; i < newTokens; i++ {
		news = append(news, fmt.Sprintf("zzqx%d", i))
	}
	all := append(parts, news...)
	split := len(all) / 2
	p1 := strings.Join(all[:split], " ") + "."
	p2 := strings.Join(all[split:], " ") + "."
	// Build questions that reference passage words so validation passes.
	out := map[string]any{
		"title":   "Counted Story",
		"topic":   "daily-life",
		"passage": []string{p1, p2},
		"vocab":   []map[string]any{{"word": "bed", "definition": "床"}},
		"questions": []any{
			map[string]any{"type": "listening_mcq", "text": "What is the topic?", "options": []string{"A", "B", "C", "D"}, "answer_index": 0, "explain": "x"},
			map[string]any{"type": "listening_mcq", "text": "What does the first word say?", "options": []string{"the", "sat", "cat", "bed"}, "answer_index": 0, "explain": "x"},
			map[string]any{"type": "cloze", "text": "The ____ sat on the bed.", "blanks": []map[string]any{{"answer": "cat", "accept": []string{"cat"}, "hint": "c"}}, "bank": []string{"cat", "dog", "sun", "book"}, "explain": "x"},
			map[string]any{"type": "cloze", "text": "It was a good ____.", "blanks": []map[string]any{{"answer": "day", "accept": []string{"day"}, "hint": "d"}}, "bank": []string{"day", "cat", "home", "book"}, "explain": "x"},
			map[string]any{"type": "reading_mcq", "text": "Which word appears?", "options": []string{"the", "sat", "bed", "cat"}, "answer_index": 0, "explain": "x"},
			map[string]any{"type": "reading_mcq", "text": "Which word is in the text?", "options": []string{"book", "good", "day", "the"}, "answer_index": 0, "explain": "x"},
			map[string]any{"type": "reading_short", "text": "Name a word from the text.", "keywords": []string{"cat"}, "min_keywords": 1, "explain": "x"},
			map[string]any{"type": "reading_short", "text": "What animal sat on the bed?", "keywords": []string{"cat"}, "min_keywords": 1, "explain": "x"},
		},
	}
	raw, _ := json.Marshal(out)
	return string(raw)
}

func fixedClock(t time.Time) Option {
	return WithClock(func() time.Time { return t })
}

func factoryFor(fake *fakeModel) LLMFactory {
	return func(cfg llm.Config, apiKey string) (ChatCaller, error) {
		// Validate the saved endpoint with production rules to make sure the
		// service never calls out with an invalid URL.
		if _, err := llm.ValidateBaseURL(cfg.BaseURL, false); err != nil {
			return nil, err
		}
		if strings.TrimSpace(apiKey) == "" {
			return nil, errors.New("empty key")
		}
		return fake, nil
	}
}

func TestGenerateCompleteFlowGradingAndNoAnswerLeak(t *testing.T) {
	fake := &fakeModel{outputs: []func(context.Context) (string, error){
		func(context.Context) (string, error) { return validModelJSON("A2", ""), nil },
	}}
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	svc, st, _ := newTestService(t, fixedClock(now), WithLLMFactory(factoryFor(fake)))
	configureModel(t, svc, fake)

	day, err := svc.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24", Source: "manual"})
	if err != nil {
		t.Fatal(err)
	}
	if day.Status != model.StatusReady || day.GeneratedBy.Source != model.SourceLLM {
		t.Fatalf("status=%s source=%s err=%q", day.Status, day.GeneratedBy.Source, day.Error)
	}
	if day.GeneratedBy.Model != "test-model" || day.GeneratedBy.Attempts != 1 {
		t.Fatalf("generatedBy = %+v", day.GeneratedBy)
	}
	if len(day.Questions) != 8 {
		t.Fatalf("questions = %d", len(day.Questions))
	}
	if day.Lex.Tokens == 0 || day.Lex.Method != "lex-v1" {
		t.Fatalf("lex = %+v", day.Lex)
	}
	// Answer sheet stored separately and NOT in the public day file.
	dayRaw, _ := os.ReadFile(filepath.Join(st.Dir(), "days", "2026-12-24.json"))
	for _, forbidden := range []string{"answer_index", "answerIndex", "\"accept\"", "\"answers\""} {
		if strings.Contains(string(dayRaw), forbidden) {
			t.Fatalf("public day file leaks %q", forbidden)
		}
	}
	ansRaw, err := os.ReadFile(filepath.Join(st.Dir(), "answers", "2026-12-24.private.json"))
	if err != nil || !strings.Contains(string(ansRaw), "answerIndex") {
		t.Fatalf("private answers not persisted: %v", err)
	}
	info, _ := os.Stat(filepath.Join(st.Dir(), "answers", "2026-12-24.private.json"))
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("answers perm = %v", info.Mode().Perm())
	}

	// GetDay view never contains answers.
	view, err := svc.GetDay("2026-12-24", "")
	if err != nil {
		t.Fatal(err)
	}
	viewJSON, _ := json.Marshal(view)
	for _, forbidden := range []string{"answer_index", "answerIndex", "\"accept\"", "\"keywords\""} {
		if strings.Contains(string(viewJSON), forbidden) {
			t.Fatalf("public view leaks %q: %s", forbidden, viewJSON)
		}
	}
	att, err := svc.CreateAttempt("2026-12-24", false, false, false, 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(att.Questions) != 8 {
		t.Fatalf("attempt questions = %d", len(att.Questions))
	}
	attJSON, _ := json.Marshal(att)
	for _, forbidden := range []string{"answer_index", "answerIndex", "\"accept\"", "\"keywords\""} {
		if strings.Contains(string(attJSON), forbidden) {
			t.Fatalf("public attempt leaks %q", forbidden)
		}
	}
	// Listening playback must be reported as actually played to be counted.
	for _, qid := range []string{"q1", "q2"} {
		if _, err := svc.ReportPlayback("2026-12-24", PlaybackRequest{AttemptID: att.AttemptID, QID: qid, Status: model.PlaybackPlayed, Method: model.TTSModeLocal}); err != nil {
			t.Fatal(err)
		}
	}
	answers := map[string]any{
		"q1": "B", "q2": "B",
		"q3": map[string]any{"b1": "Home"}, "q4": map[string]any{"b1": "branch"},
		"q5": "B", "q6": "A",
		"q7": "Their mother.", "q8": "A bird singing.",
	}
	res, err := svc.Submit("2026-12-24", SubmitRequest{AttemptID: att.AttemptID, Answers: answers})
	if err != nil {
		t.Fatal(err)
	}
	if res.Result == nil || res.Result.Earned != 8 || res.Result.Percent != 100 {
		t.Fatalf("result = %+v", res.Result)
	}
	if !res.Result.NeedsReview {
		t.Fatalf("short answers should flag needsReview")
	}
	// Idempotent resubmit of same answers returns identical result.
	res2, err := svc.Submit("2026-12-24", SubmitRequest{AttemptID: att.AttemptID, Answers: answers})
	if err != nil || res2.Result.Earned != 8 {
		t.Fatalf("idempotent resubmit failed: %v %+v", err, res2)
	}
	// Different answers on submitted attempt -> conflict.
	_, err = svc.Submit("2026-12-24", SubmitRequest{AttemptID: att.AttemptID, Answers: map[string]any{"q1": "A"}})
	if !IsConflict(err) {
		t.Fatalf("expected conflict, got %v", err)
	}
	// Result contains explanations after submit.
	if res.Result.Items[0].Explanation == "" || res.Result.Items[0].CorrectOption == "" {
		t.Fatalf("post-submit reveal missing: %+v", res.Result.Items[0])
	}
}

func TestWrongAnswersAndPartialClozeAndShort(t *testing.T) {
	fake := &fakeModel{outputs: []func(context.Context) (string, error){
		func(context.Context) (string, error) { return validModelJSON("A2", ""), nil },
	}}
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	svc, _, _ := newTestService(t, fixedClock(now), WithLLMFactory(factoryFor(fake)))
	configureModel(t, svc, fake)
	day, err := svc.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24"})
	if err != nil || day.Status != model.StatusReady {
		t.Fatalf("generate: %v %+v", err, day)
	}
	att, err := svc.CreateAttempt("2026-12-24", false, false, false, 1)
	if err != nil {
		t.Fatal(err)
	}
	for _, qid := range []string{"q1", "q2"} {
		if _, err := svc.ReportPlayback("2026-12-24", PlaybackRequest{AttemptID: att.AttemptID, QID: qid, Status: model.PlaybackPlayed, Method: model.TTSModeBrowser}); err != nil {
			t.Fatal(err)
		}
	}
	answers := map[string]any{
		"q1": "A",                               // wrong
		"q2": "B",                               // right
		"q3": map[string]any{"b1": "  HOME!! "}, // normalisation accepts case/punct
		"q4": map[string]any{"b1": "branch"},    // right
		"q5": "A", "q6": "B", "q7": "My mother", // short: keyword mother
		"q8": "I do not know", // wrong (keyword missing)
	}
	res, err := svc.Submit("2026-12-24", SubmitRequest{AttemptID: att.AttemptID, Answers: answers})
	if err != nil {
		t.Fatal(err)
	}
	// q1 wrong, q2 right, q3 right, q4 right, q5 wrong, q6 wrong, q7 right, q8 wrong = 4/8
	if res.Result.Earned != 4 {
		t.Fatalf("earned = %v items=%+v", res.Result.Earned, res.Result.Items)
	}
	byID := map[string]model.ItemResult{}
	for _, it := range res.Result.Items {
		byID[it.QID] = it
	}
	if byID["q7"].Correct != true || byID["q7"].NeedsReview != true {
		t.Fatalf("short q7 = %+v", byID["q7"])
	}
	if byID["q8"].Correct != false {
		t.Fatalf("short q8 = %+v", byID["q8"])
	}
	if byID["q3"].Correct != true {
		t.Fatalf("cloze normalisation failed: %+v", byID["q3"])
	}
}

func TestRetestReshufflesAndDoesNotCallModel(t *testing.T) {
	fake := &fakeModel{outputs: []func(context.Context) (string, error){
		func(context.Context) (string, error) { return validModelJSON("A2", ""), nil },
	}}
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	svc, _, _ := newTestService(t, fixedClock(now), WithLLMFactory(factoryFor(fake)))
	configureModel(t, svc, fake)
	if _, err := svc.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24"}); err != nil {
		t.Fatal(err)
	}
	callsAfterGen := fake.callCount()
	att, err := svc.CreateAttempt("2026-12-24", false, false, false, 1)
	if err != nil {
		t.Fatal(err)
	}
	firstOrder := append([]string{}, att.QuestionOrder...)
	firstOpt := map[string][]string{}
	for _, q := range att.Questions {
		if len(q.Options) > 0 {
			var texts []string
			for _, o := range q.Options {
				texts = append(texts, o.Text)
			}
			firstOpt[q.ID] = texts
		}
	}
	// Submit first attempt 4/8 (q1 right, q2 wrong, q3 right, q4 wrong, q5 right, q6 wrong, q7 right, q8 wrong).
	for _, qid := range []string{"q1", "q2"} {
		if _, err := svc.ReportPlayback("2026-12-24", PlaybackRequest{AttemptID: att.AttemptID, QID: qid, Status: model.PlaybackPlayed, Method: model.TTSModeLocal}); err != nil {
			t.Fatal(err)
		}
	}
	_, err = svc.Submit("2026-12-24", SubmitRequest{AttemptID: att.AttemptID, Answers: map[string]any{
		"q1": "B", "q2": "A", "q3": map[string]any{"b1": "home"}, "q4": map[string]any{"b1": "park"},
		"q5": "B", "q6": "B", "q7": "mother", "q8": "nothing",
	}})
	if err != nil {
		t.Fatal(err)
	}
	// Retest: shuffled, zero model calls.
	retest, err := svc.CreateAttempt("2026-12-24", true, true, true, 42)
	if err != nil {
		t.Fatal(err)
	}
	if fake.callCount() != callsAfterGen {
		t.Fatalf("retest called the model: %d -> %d", callsAfterGen, fake.callCount())
	}
	if !retest.Retest || retest.Submitted || retest.Result != nil {
		t.Fatalf("retest should be fresh: %+v", retest)
	}
	sameOrder := len(retest.QuestionOrder) == len(firstOrder)
	for i := range firstOrder {
		if sameOrder && retest.QuestionOrder[i] != firstOrder[i] {
			sameOrder = false
		}
	}
	if sameOrder {
		t.Fatalf("question order was not reshuffled: %v", retest.QuestionOrder)
	}
	// At least one MCQ option order must differ from the original text order.
	changedOpt := false
	for _, q := range retest.Questions {
		if len(q.Options) == 0 {
			continue
		}
		var texts []string
		for _, o := range q.Options {
			texts = append(texts, o.Text)
		}
		if strings.Join(texts, "|") != strings.Join(firstOpt[q.ID], "|") {
			changedOpt = true
		}
	}
	if !changedOpt {
		t.Fatalf("option order was not reshuffled on retest")
	}
	// Hidden previous results: no result before submit.
	if retest.Result != nil {
		t.Fatalf("previous result leaked into retest")
	}
	// All-correct on retest using displayed letters: derive the correct letter
	// from the option text to prove the permutation is graded properly.
	for _, qid := range []string{"q1", "q2"} {
		if _, err := svc.ReportPlayback("2026-12-24", PlaybackRequest{AttemptID: retest.AttemptID, QID: qid, Status: model.PlaybackPlayed, Method: model.TTSModeLocal}); err != nil {
			t.Fatal(err)
		}
	}
	correctText := map[string]string{"q1": "On the bed.", "q2": "The children.", "q5": "A ball.", "q6": "A warm dinner."}
	answers := map[string]any{}
	for _, q := range retest.Questions {
		if want, ok := correctText[q.ID]; ok {
			for _, o := range q.Options {
				if o.Text == want {
					answers[q.ID] = o.ID
				}
			}
		}
	}
	answers["q3"] = map[string]any{"b1": "home"}
	answers["q4"] = map[string]any{"b1": "branch"}
	answers["q7"] = "their mother"
	answers["q8"] = "a bird"
	res, err := svc.Submit("2026-12-24", SubmitRequest{AttemptID: retest.AttemptID, Answers: answers})
	if err != nil {
		t.Fatal(err)
	}
	if res.Result.Earned != 8 {
		t.Fatalf("retest grading after shuffle = %+v", res.Result.Items)
	}
	// History keeps both attempts and best=100.
	hist, _ := svc.AttemptHistory("2026-12-24")
	if len(hist) != 2 {
		t.Fatalf("history len = %d", len(hist))
	}
	sum := svc.AttemptSummaryPublic("2026-12-24")
	if sum == nil || sum.Count != 2 || sum.Best != 100 || sum.Last != 100 {
		t.Fatalf("summary = %+v", sum)
	}
}

func TestConcurrentGenerateSingleUpstreamCallAndRestartPersistence(t *testing.T) {
	gate := make(chan struct{})
	fake := &fakeModel{
		delay: gate,
		outputs: []func(context.Context) (string, error){
			func(context.Context) (string, error) { return validModelJSON("A2", ""), nil },
		},
	}
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	svc, _, dir := newTestService(t, fixedClock(now), WithLLMFactory(factoryFor(fake)))
	configureModel(t, svc, fake)

	const N = 10
	var wg sync.WaitGroup
	var accepted, busy int32
	var errs []error
	var mu sync.Mutex
	start := make(chan struct{})
	for i := 0; i < N; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			_, err := svc.Generate(GenerateOptions{Date: "2026-12-24"})
			if err != nil {
				var be *BusyError
				if errors.As(err, &be) {
					atomic.AddInt32(&busy, 1)
					return
				}
				mu.Lock()
				errs = append(errs, err)
				mu.Unlock()
				return
			}
			atomic.AddInt32(&accepted, 1)
		}()
	}
	close(start)
	time.Sleep(40 * time.Millisecond)
	close(gate)
	wg.Wait()
	if len(errs) > 0 {
		t.Fatalf("unexpected errors: %v", errs)
	}
	if accepted != 1 || busy != N-1 {
		t.Fatalf("accepted=%d busy=%d, want 1 and %d", accepted, busy, N-1)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	day, err := svc.WaitForDay(ctx, "2026-12-24")
	if err != nil || day.Status != model.StatusReady {
		t.Fatalf("wait: %v %+v", err, day)
	}
	if fake.callCount() != 1 {
		t.Fatalf("upstream calls = %d, want 1", fake.callCount())
	}

	// "Restart": new Service over the same state dir preserves day + history.
	att0, _ := svc.CreateAttempt("2026-12-24", false, false, false, 1)
	if _, err := svc.Submit("2026-12-24", SubmitRequest{AttemptID: att0.AttemptID, Answers: map[string]any{"q1": "B"}}); err != nil {
		t.Fatal(err)
	}
	st2, err := store.New(dir)
	if err != nil {
		t.Fatal(err)
	}
	fake2 := &fakeModel{}
	svc2, err := New(st2, fixedClock(now.Add(time.Hour)), WithLLMFactory(factoryFor(fake2)))
	if err != nil {
		t.Fatal(err)
	}
	view2, err := svc2.GetDay("2026-12-24", "")
	if err != nil || view2.Day.Status != model.StatusReady || view2.Attempt == nil || view2.Attempt.Count != 1 {
		t.Fatalf("restart lost state: %v %+v", err, view2.Attempt)
	}
	// Repeated generate after restart is idempotent: no upstream call.
	res, err := svc2.Generate(GenerateOptions{Date: "2026-12-24"})
	if err != nil || res.Status != model.StatusReady {
		t.Fatalf("idempotent generate: %v %+v", err, res)
	}
	if fake2.callCount() != 0 {
		t.Fatalf("idempotent generate called model: %d", fake2.callCount())
	}
}

func TestInterruptedGenerationRecoveredOnRestart(t *testing.T) {
	dir := t.TempDir()
	st, err := store.New(dir)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	// Simulate a crash mid-generation: day left in "generating".
	stuck := &model.DayArtifact{ArtifactV: 1, ID: "d_20261224", Date: "2026-12-24", Level: "A2", Status: model.StatusGenerating, JobID: "job_x", CreatedAt: now, UpdatedAt: now}
	if err := st.SaveDay(stuck); err != nil {
		t.Fatal(err)
	}
	_ = st.SaveJobs([]model.JobRecord{{ID: "job_x", Date: "2026-12-24", Status: model.StatusGenerating, CreatedAt: now}})
	svc, err := New(st, fixedClock(now.Add(time.Minute)))
	if err != nil {
		t.Fatal(err)
	}
	day, _ := svc.GetDay("2026-12-24", "")
	if day.Day.Status != model.StatusFailed || !strings.Contains(day.Day.Error, "interrupted") {
		t.Fatalf("stuck day not recovered: %+v", day.Day)
	}
	// Manual retry can regenerate.
	fake := &fakeModel{outputs: []func(context.Context) (string, error){
		func(context.Context) (string, error) { return validModelJSON("A2", ""), nil },
	}}
	svc2, _ := New(st, fixedClock(now.Add(2*time.Minute)), WithLLMFactory(factoryFor(fake)))
	configureModel(t, svc2, fake)
	got, err := svc2.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24"})
	if err != nil || got.Status != model.StatusReady {
		t.Fatalf("retry after recovery: %v %+v", err, got)
	}
}
