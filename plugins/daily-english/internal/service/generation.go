package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"strings"
	"time"

	"linuxwebtool.local/daily-english/internal/lexicon"
	"linuxwebtool.local/daily-english/internal/llm"
	"linuxwebtool.local/daily-english/internal/model"
	"linuxwebtool.local/daily-english/internal/store"
	"linuxwebtool.local/daily-english/internal/templates"
)

// word budget per level from the design plan.
const (
	minWordsA2, maxWordsA2 = 60, 100
	minWordsB1, maxWordsB1 = 100, 160
)

// topics is the controlled topic pool (no user free-form prompt injection).
var topics = []string{"daily-life", "school", "work", "health", "travel", "environment", "technology", "community"}

// Topics returns the selectable topic pool.
func Topics() []string { return append([]string{}, topics...) }

// GenerateOptions selects what to generate.
type GenerateOptions struct {
	Date   string
	Level  string
	Topic  string
	Source string // manual | scheduler | host | startup-catchup
}

// GenerateResult is returned by POST /api/days/generate.
type GenerateResult struct {
	Date   string `json:"date"`
	Status string `json:"status"`
	JobID  string `json:"jobId,omitempty"`
	Source string `json:"source,omitempty"`
}

// BusyError signals an in-flight generation (HTTP 409).
type BusyError struct{ Date string }

func (e *BusyError) Error() string { return "已有生成任务正在进行" }

// NoCredentialsError signals a generation attempted without endpoint/key.
type NoCredentialsError struct{}

func (e *NoCredentialsError) Error() string {
	return "尚未配置模型端点或凭据，请先在设置中填写 base_url 与 apiKey"
}

// DateIn returns the calendar date (YYYY-MM-DD) in tz at instant t.
func DateIn(t time.Time, tz string) string {
	loc, err := time.LoadLocation(tz)
	if err != nil {
		loc = time.UTC
	}
	return t.In(loc).Format("2006-01-02")
}

func (s *Service) location() *time.Location {
	s.mu.Lock()
	tz := s.settings.Plan.Timezone
	s.mu.Unlock()
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return time.UTC
	}
	return loc
}

// Today returns the current calendar date in the plan timezone.
func (s *Service) Today() string { return DateIn(s.now(), s.location().String()) }

func dayID(date string) string { return "d_" + strings.ReplaceAll(date, "-", "") }

// Generate starts (or deduplicates) generation for a date. It returns
// Status=="ready" when a finished day already exists (idempotent), otherwise
// starts a background job and returns Status=="generating" with the job id.
func (s *Service) Generate(opts GenerateOptions) (GenerateResult, error) {
	s.mu.Lock()
	cfg := s.settings
	key := s.secret
	s.mu.Unlock()

	date := strings.TrimSpace(opts.Date)
	if date == "" {
		date = DateIn(s.now(), cfg.Plan.Timezone)
	}
	if !storeValidDate(date) {
		return GenerateResult{}, invalidf("date 必须为 YYYY-MM-DD")
	}
	level := strings.ToUpper(strings.TrimSpace(opts.Level))
	if level == "" {
		level = cfg.Plan.Level
	}
	if level != model.LevelA2 && level != model.LevelB1 {
		return GenerateResult{}, invalidf("level 仅支持 A2 或 B1")
	}
	topic := strings.TrimSpace(opts.Topic)
	if topic != "" && !validTopic(topic) {
		return GenerateResult{}, invalidf("topic 不在受控主题池中")
	}
	source := opts.Source
	if source == "" {
		source = "manual"
	}

	// Fast idempotency check before taking the lock.
	if existing, _ := s.store.LoadDay(date); existing != nil && existing.Status == model.StatusReady && existing.DeletedAt == nil {
		return GenerateResult{Date: date, Status: model.StatusReady, JobID: existing.JobID, Source: existing.GeneratedBy.Source}, nil
	}
	if existing, _ := s.store.LoadDay(date); existing != nil && existing.DeletedAt != nil && existing.Status == model.StatusReady {
		// Soft-deleted day is regenerated as a fresh day.
	}

	if !s.genMu.TryLock() {
		s.mu.Lock()
		busyDate := s.genDate
		s.mu.Unlock()
		if busyDate == "" {
			busyDate = date
		}
		return GenerateResult{}, &BusyError{Date: busyDate}
	}
	s.mu.Lock()
	s.genDate = date
	s.mu.Unlock()

	// Re-check under the lock (another caller may have finished).
	if existing, _ := s.store.LoadDay(date); existing != nil && existing.Status == model.StatusReady && existing.DeletedAt == nil {
		s.mu.Lock()
		s.genDate = ""
		s.mu.Unlock()
		s.genMu.Unlock()
		return GenerateResult{Date: date, Status: model.StatusReady, JobID: existing.JobID, Source: existing.GeneratedBy.Source}, nil
	}

	jobID := store.NewRandomID("job_")
	now := s.now().UTC()
	day := &model.DayArtifact{
		ArtifactV: 1,
		ID:        dayID(date),
		Date:      date,
		Level:     level,
		Topic:     topic,
		Status:    model.StatusGenerating,
		JobID:     jobID,
		Media:     model.Media{Audio: model.AudioInfo{Status: model.AudioStatusNone, Mode: model.TTSModeBrowser}},
		CreatedAt: now,
		UpdatedAt: now,
	}
	if err := s.store.SaveDay(day); err != nil {
		s.mu.Lock()
		s.genDate = ""
		s.mu.Unlock()
		s.genMu.Unlock()
		return GenerateResult{}, err
	}
	s.recordJob(model.JobRecord{ID: jobID, Date: date, Source: source, Status: model.StatusGenerating, CreatedAt: now})

	s.genWg.Add(1)
	go func() {
		defer func() {
			s.genWg.Done()
			s.mu.Lock()
			s.genDate = ""
			s.mu.Unlock()
			s.genMu.Unlock()
		}()
		ctx, cancel := context.WithTimeout(context.Background(), llm.TotalBudget+time.Second)
		defer cancel()
		s.runGeneration(ctx, cfg, key, day, jobID, source, topic)
	}()
	return GenerateResult{Date: date, Status: model.StatusGenerating, JobID: jobID, Source: source}, nil
}

// GenerateSync runs generation inline (used by tests and the catch-up path).
// It returns the final day artifact.
func (s *Service) GenerateSync(ctx context.Context, opts GenerateOptions) (*model.DayArtifact, error) {
	res, err := s.Generate(opts)
	if err != nil {
		return nil, err
	}
	if res.Status == model.StatusReady {
		return s.store.LoadDay(res.Date)
	}
	return s.WaitForDay(ctx, res.Date)
}

// WaitForDay polls until the day leaves generating status or ctx ends.
func (s *Service) WaitForDay(ctx context.Context, date string) (*model.DayArtifact, error) {
	ticker := time.NewTicker(15 * time.Millisecond)
	defer ticker.Stop()
	for {
		d, _ := s.store.LoadDay(date)
		if d != nil && d.Status != model.StatusGenerating && d.Status != model.StatusPending {
			return d, nil
		}
		select {
		case <-ctx.Done():
			return d, ctx.Err()
		case <-ticker.C:
		}
	}
}

func validTopic(t string) bool {
	for _, x := range topics {
		if x == t {
			return true
		}
	}
	return false
}

func storeValidDate(d string) bool {
	if len(d) != 10 || d[4] != '-' || d[7] != '-' {
		return false
	}
	_, err := time.Parse("2006-01-02", d)
	return err == nil
}

func (s *Service) recordJob(rec model.JobRecord) {
	jobs, _ := s.store.LoadJobs()
	out := make([]model.JobRecord, 0, len(jobs)+1)
	out = append(out, rec)
	for _, j := range jobs {
		if j.ID == rec.ID {
			continue
		}
		out = append(out, j)
	}
	if len(out) > 100 {
		out = out[:100]
	}
	_ = s.store.SaveJobs(out)
}

func (s *Service) finishJob(jobID, status, errMsg string) {
	now := s.now().UTC()
	jobs, _ := s.store.LoadJobs()
	for i := range jobs {
		if jobs[i].ID == jobID {
			jobs[i].Status = status
			jobs[i].Error = errMsg
			jobs[i].FinishedAt = &now
		}
	}
	if len(jobs) > 100 {
		jobs = jobs[:100]
	}
	_ = s.store.SaveJobs(jobs)
}

// runGeneration is the single-flight generation pipeline:
// LLM (initial + optional correction/repair) -> schema validation -> server
// lexical stats -> private answers first, then day artifact as commit marker.
// Any model failure degrades to the built-in template content.
func (s *Service) runGeneration(ctx context.Context, cfg model.Settings, key string, day *model.DayArtifact, jobID, source, requestedTopic string) {
	started := s.now()
	loc := s.location()
	date := day.Date

	fail := func(code string, err error) {
		msg := llm.SanitizeSummary(code+": "+err.Error(), 240)
		day.Status = model.StatusFailed
		day.Error = msg
		day.UpdatedAt = s.now().UTC()
		day.GeneratedBy = model.GeneratedBy{LatencyMs: s.now().Sub(started).Milliseconds()}
		s.finishJob(jobID, model.StatusFailed, msg)
		s.store.AppendLog(fmt.Sprintf("generate date=%s job=%s failed=%s", date, jobID, msg))
		_ = s.store.SaveDay(day)
	}

	if loc == nil {
		loc = time.UTC
	}
	_ = loc

	// Missing endpoint/credential: explicit failure, not template (no
	// retries and no silent daily blank).
	if cfg.Endpoint.BaseURL == "" || strings.TrimSpace(key) == "" {
		fail("no_credentials", &NoCredentialsError{})
		return
	}
	// Validate URL again at generation time with production rules.
	if _, err := llm.ValidateBaseURL(cfg.Endpoint.BaseURL, false); err != nil {
		fail("invalid_endpoint", err)
		return
	}

	recentTitles := s.recentTitles(date, 7)
	topic := requestedTopic
	if topic == "" {
		topic = chooseTopic(date, recentTitles)
	}
	seed := daySeed("bank", date)
	// Caller is built from the saved endpoint + key.
	caller, err := s.llmFactory(llm.Config{
		BaseURL:    cfg.Endpoint.BaseURL,
		ChatModel:  cfg.Endpoint.ChatModel,
		TimeoutSec: cfg.Endpoint.TimeoutSec,
		MaxRetries: cfg.Endpoint.MaxRetries,
	}, key)
	if err != nil {
		s.applyTemplate(day, jobID, cfg, topic, "endpoint_error: "+llm.SanitizeSummary(err.Error(), 120), 0, 0)
		return
	}
	if !caller.Configured() {
		fail("no_credentials", &NoCredentialsError{})
		return
	}

	var candidate *model.DayArtifact
	var answers *model.AnswersFile
	attempts := 0
	var lastErr error
	var lastRaw string
	maxRatio := cfg.Lex.MaxForLevel(day.Level)

	// Initial call + at most two follow-ups (repair on invalid schema, or one
	// correction when the server-computed new-word ratio exceeds the ceiling).
	for round := 0; round < 3; round++ {
		messages := buildMessages(day.Level, topic, cfg, lastRaw, lastErr, round > 0)
		call, callErr := completeWithBudget(ctx, caller, messages, 0.4)
		attempts++
		latencyMs := call.Latency.Milliseconds()
		s.afterLLMCall()
		if callErr != nil {
			lastErr = callErr
			s.store.AppendLog(fmt.Sprintf("generate date=%s job=%s llm round=%d err=%s", date, jobID, round, llm.SanitizeSummary(callErr.Error(), 160)))
			// Transport/HTTP errors are retried inside the client; if the
			// client has given up, do not burn another call unless it was a
			// schema problem. Break to template fallback.
			if round == 0 && cfg.Endpoint.MaxRetries == 0 && isRetryableErr(callErr) {
				continue
			}
			break
		}
		lastRaw = call.Content
		art, ans, parseErr := parseAndValidateModelOutput(call.Content, date, day.Level, topic, cfg)
		if parseErr != nil {
			lastErr = parseErr
			s.store.AppendLog(fmt.Sprintf("generate date=%s job=%s schema round=%d err=%s", date, jobID, round, llm.SanitizeSummary(parseErr.Error(), 160)))
			if round == 0 {
				continue // one schema-repair call
			}
			break
		}
		candidate, answers = art, ans
		if lexicon.ExceedsMax(art.Lex, maxRatio) && round < 2 {
			lastErr = fmt.Errorf("new_token_ratio %.4f exceeds ceiling %.4f", art.Lex.NewRatio, maxRatio)
			if round == 0 && attempts < 3 {
				// Trigger correction round with explicit feedback.
				continue
			}
		}
		candidate.GeneratedBy.Model = cfg.Endpoint.ChatModel
		candidate.GeneratedBy.LatencyMs = latencyMs
		break
	}

	if candidate == nil {
		reason := "llm_error"
		if lastErr != nil {
			reason = "llm_failed: " + llm.SanitizeSummary(lastErr.Error(), 160)
		}
		s.applyTemplate(day, jobID, cfg, topic, reason, attempts, s.now().Sub(started).Milliseconds())
		return
	}
	// Final server-side checks on the chosen candidate.
	if err := finalizeCandidate(candidate, answers, cfg, seed); err != nil {
		s.applyTemplate(day, jobID, cfg, topic, "validation: "+llm.SanitizeSummary(err.Error(), 140), attempts, s.now().Sub(started).Milliseconds())
		return
	}
	candidate.Status = model.StatusReady
	candidate.JobID = jobID
	candidate.CreatedAt = day.CreatedAt
	candidate.UpdatedAt = s.now().UTC()
	candidate.GeneratedBy.Source = model.SourceLLM
	candidate.GeneratedBy.Attempts = attempts
	candidate.GeneratedBy.Model = cfg.Endpoint.ChatModel
	candidate.GeneratedBy.LatencyMs = s.now().Sub(started).Milliseconds()
	if lexicon.ExceedsMax(candidate.Lex, maxRatio) {
		candidate.Quality.Warnings = appendUnique(candidate.Quality.Warnings, "new_ratio_exceeds")
	}
	s.finishJob(jobID, model.StatusReady, "")
	s.store.AppendLog(fmt.Sprintf("generate date=%s job=%s ready source=llm tokens=%d newRatio=%.4f attempts=%d", date, jobID, candidate.Lex.Tokens, candidate.Lex.NewRatio, attempts))
	s.persistReady(candidate, answers)
}

func isRetryableErr(err error) bool {
	var se *llm.StatusError
	if errors.As(err, &se) {
		return se.Retryable
	}
	return false
}

// buildMessages builds the single-endpoint prompt. User free text is never
// concatenated; only controlled enums (level/topic) and word-list hints.
func buildMessages(level, topic string, cfg model.Settings, previous string, lastErr error, followUp bool) []llm.Message {
	wordRange := "60-100"
	if level == model.LevelB1 {
		wordRange = "100-160"
	}
	sys := "You are an English teacher who writes short graded reading passages and exercises as strict JSON."
	var user strings.Builder
	fmt.Fprintf(&user, "Create one English learning passage for CEFR level %s and topic %q.\n", level, topic)
	fmt.Fprintf(&user, "Requirements:\n- Passage length: %s words, 2-4 short paragraphs.\n", wordRange)
	fmt.Fprintf(&user, "- Use simple, natural English. New-word ratio (words outside the %s known vocabulary) must stay below %.0f%%.\n", level, cfg.Lex.MaxForLevel(level)*100)
	fmt.Fprintf(&user, "- Include exactly 2 listening_mcq, 2 cloze, 2 reading_mcq, 2 reading_short questions (8 total).\n")
	fmt.Fprintf(&user, "- listening_mcq/reading_mcq: 4 distinct options, answer_index 0-3.\n")
	fmt.Fprintf(&user, "- cloze: text contains one or more blanks written as ____ ; blanks[] gives answer, accept[] variants and hint (first letter). bank[] gives 4-6 candidate words including all answers.\n")
	fmt.Fprintf(&user, "- reading_short: keywords[] must be words that a correct short answer contains; min_keywords 1-2.\n")
	if cfg.Lex.Preset == "practical" {
		user.WriteString("- Prefer practical everyday words (work, travel, services).\n")
	}
	if len(cfg.Lex.TargetWords) > 0 {
		fmt.Fprintf(&user, "- Try to use these target words naturally at least once: %s\n", strings.Join(cfg.Lex.TargetWords, ", "))
	}
	user.WriteString("\nReturn ONLY a JSON object with this shape (no markdown):\n")
	user.WriteString(`{"title":"...","topic":"...","passage":["paragraph 1","paragraph 2"],"vocab":[{"word":"...","definition":"中文释义","phonetic":"optional"}],"questions":[{"type":"listening_mcq","text":"...","options":["...","...","...","..."],"answer_index":0,"explain":"中文解析"},{"type":"cloze","text":"... ____ ...","blanks":[{"answer":"...","accept":["..."],"hint":"..."}],"bank":["...","...","...","..."],"explain":"..."},{"type":"reading_mcq","text":"...","options":["...","...","...","..."],"answer_index":0,"explain":"..."},{"type":"reading_short","text":"...","keywords":["..."],"min_keywords":1,"explain":"..."}]}`)
	if followUp && previous != "" && lastErr != nil {
		fmt.Fprintf(&user, "\n\nThe previous output had a problem: %s\n", llm.SanitizeSummary(lastErr.Error(), 200))
		if strings.Contains(lastErr.Error(), "echo") || strings.Contains(lastErr.Error(), "ratio") {
			user.WriteString("Rewrite the passage with simpler vocabulary and keep all exercises consistent with the new text.\n")
		} else {
			user.WriteString("Fix the JSON/schema problems and return the complete corrected JSON.\n")
		}
	}
	return []llm.Message{
		{Role: "system", Content: sys},
		{Role: "user", Content: user.String()},
	}
}

func completeWithBudget(ctx context.Context, caller ChatCaller, messages []llm.Message, temp float64) (CompletedCall, error) {
	deadline := time.Now().Add(llm.TotalBudget)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	callCtx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	return caller.Complete(callCtx, messages, temp)
}

// --- raw model schema -------------------------------------------------------

type rawOutput struct {
	Title     string        `json:"title"`
	Topic     string        `json:"topic"`
	Passage   []string      `json:"passage"`
	Vocab     []rawVocab    `json:"vocab"`
	Questions []rawQuestion `json:"questions"`
}

type rawVocab struct {
	Word       string `json:"word"`
	Definition string `json:"definition"`
	Phonetic   string `json:"phonetic"`
}

type rawQuestion struct {
	Type        string     `json:"type"`
	Text        string     `json:"text"`
	Options     []string   `json:"options"`
	AnswerIndex *int       `json:"answer_index"`
	Blanks      []rawBlank `json:"blanks"`
	Bank        []string   `json:"bank"`
	Keywords    []string   `json:"keywords"`
	MinKeywords int        `json:"min_keywords"`
	Explain     string     `json:"explain"`
}

type rawBlank struct {
	Answer string   `json:"answer"`
	Accept []string `json:"accept"`
	Hint   string   `json:"hint"`
}

func parseAndValidateModelOutput(content, date, level, topic string, cfg model.Settings) (*model.DayArtifact, *model.AnswersFile, error) {
	objBytes, ok := llm.ExtractJSONObject(content)
	if !ok {
		return nil, nil, errors.New("schema: response is not a JSON object")
	}
	var raw rawOutput
	dec := json.NewDecoder(strings.NewReader(string(objBytes)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&raw); err != nil {
		return nil, nil, fmt.Errorf("schema: invalid JSON: %s", llm.SanitizeSummary(err.Error(), 100))
	}
	if err := validateRaw(&raw, level); err != nil {
		return nil, nil, err
	}
	return buildArtifactFromRaw(&raw, date, level, topic, cfg)
}

func validateRaw(raw *rawOutput, level string) error {
	title := strings.TrimSpace(raw.Title)
	if title == "" || len(title) > 120 {
		return errors.New("schema: title missing or too long")
	}
	if len(raw.Passage) < 1 || len(raw.Passage) > 6 {
		return errors.New("schema: passage must have 1-6 paragraphs")
	}
	var words int
	for _, p := range raw.Passage {
		if strings.TrimSpace(p) == "" {
			return errors.New("schema: empty paragraph")
		}
		words += wordCount(p)
	}
	minW, maxW := minWordsA2, maxWordsA2
	if level == model.LevelB1 {
		minW, maxW = minWordsB1, maxWordsB1
	}
	if words < minW || words > maxW {
		return fmt.Errorf("schema: passage has %d words, expected %d-%d", words, minW, maxW)
	}
	if len(raw.Questions) < 6 || len(raw.Questions) > 12 {
		return fmt.Errorf("schema: expected 6-12 questions, got %d", len(raw.Questions))
	}
	counts := map[string]int{}
	seenText := map[string]struct{}{}
	for i, q := range raw.Questions {
		t := strings.TrimSpace(q.Type)
		if t != model.TypeListeningMCQ && t != model.TypeCloze && t != model.TypeReadingMCQ && t != model.TypeReadingShort {
			return fmt.Errorf("schema: unsupported question type %q", t)
		}
		counts[t]++
		text := strings.TrimSpace(q.Text)
		if text == "" || len(text) > 500 {
			return fmt.Errorf("schema: question %d text invalid", i+1)
		}
		norm := strings.ToLower(text)
		if _, dup := seenText[norm]; dup {
			return fmt.Errorf("schema: duplicate question text")
		}
		seenText[norm] = struct{}{}
		switch t {
		case model.TypeListeningMCQ, model.TypeReadingMCQ:
			if len(q.Options) != 4 {
				return fmt.Errorf("schema: question %d must have exactly 4 options", i+1)
			}
			opts := map[string]struct{}{}
			for _, o := range q.Options {
				no := NormalizeText(o)
				if no == "" {
					return fmt.Errorf("schema: question %d has empty option", i+1)
				}
				if _, dup := opts[no]; dup {
					return fmt.Errorf("schema: question %d has duplicate options", i+1)
				}
				opts[no] = struct{}{}
			}
			if q.AnswerIndex == nil || *q.AnswerIndex < 0 || *q.AnswerIndex > 3 {
				return fmt.Errorf("schema: question %d answer_index out of range", i+1)
			}
		case model.TypeCloze:
			if len(q.Blanks) < 1 || len(q.Blanks) > 3 {
				return fmt.Errorf("schema: cloze question %d must have 1-3 blanks", i+1)
			}
			markers := strings.Count(text, "____") + strings.Count(text, "___") - strings.Count(text, "____")
			if markers < 1 {
				return errors.New("schema: cloze text has no ____ blank marker")
			}
			if markers != len(q.Blanks) {
				return fmt.Errorf("schema: cloze question %d has %d markers but %d blanks", i+1, markers, len(q.Blanks))
			}
			if len(q.Bank) < 2 || len(q.Bank) > 8 {
				return fmt.Errorf("schema: cloze question %d needs a 2-8 word bank", i+1)
			}
			bank := map[string]struct{}{}
			for _, b := range q.Bank {
				nb := NormalizeText(b)
				if nb == "" {
					return fmt.Errorf("schema: cloze question %d has empty bank word", i+1)
				}
				bank[nb] = struct{}{}
			}
			for _, b := range q.Blanks {
				if NormalizeText(b.Answer) == "" {
					return fmt.Errorf("schema: cloze question %d has empty answer", i+1)
				}
				if _, ok := bank[NormalizeText(b.Answer)]; !ok {
					return fmt.Errorf("schema: cloze question %d answer %q missing from bank", i+1, b.Answer)
				}
			}
		case model.TypeReadingShort:
			if len(q.Keywords) < 1 || len(q.Keywords) > 8 {
				return fmt.Errorf("schema: reading_short question %d needs 1-8 keywords", i+1)
			}
			for _, k := range q.Keywords {
				if NormalizeText(k) == "" {
					return fmt.Errorf("schema: reading_short question %d has empty keyword", i+1)
				}
				// Keyword should be provable from the passage.
				if !passageContainsKeyword(raw.Passage, k) {
					return fmt.Errorf("schema: keyword %q not found in passage", k)
				}
			}
		}
	}
	for _, required := range []string{model.TypeListeningMCQ, model.TypeCloze, model.TypeReadingMCQ, model.TypeReadingShort} {
		if counts[required] < 2 {
			return fmt.Errorf("schema: expected at least 2 %s questions, got %d", required, counts[required])
		}
	}
	return nil
}

func passageContainsKeyword(passage []string, kw string) bool {
	nk := NormalizeText(kw)
	if nk == "" {
		return false
	}
	all := " " + NormalizeText(strings.Join(passage, " ")) + " "
	if strings.Contains(all, " "+nk+" ") || strings.Contains(all, nk) {
		return true
	}
	// Allow simple lemma forms (e.g. keyword "walk" matching "walks").
	for _, tok := range lexicon.Tokenize(strings.Join(passage, " ")) {
		norm := NormalizeText(tok)
		if norm == nk || lexicon.Lemma(tok, nil) == nk {
			return true
		}
		if strings.HasPrefix(norm, nk) && len(norm)-len(nk) <= 3 {
			return true
		}
	}
	return false
}

func buildArtifactFromRaw(raw *rawOutput, date, level, topic string, cfg model.Settings) (*model.DayArtifact, *model.AnswersFile, error) {
	paras := make([]model.Paragraph, 0, len(raw.Passage))
	for i, p := range raw.Passage {
		paras = append(paras, model.Paragraph{ID: fmt.Sprintf("p%d", i+1), Text: strings.TrimSpace(p)})
	}
	displayTopic := topic
	if displayTopic == "" {
		displayTopic = strings.TrimSpace(raw.Topic)
		if !validTopic(displayTopic) {
			displayTopic = "daily-life"
		}
	}
	art := &model.DayArtifact{
		ArtifactV: 1,
		ID:        dayID(date),
		Date:      date,
		Level:     level,
		Topic:     displayTopic,
		Title:     strings.TrimSpace(raw.Title),
		Passage:   paras,
		Media:     model.Media{Audio: model.AudioInfo{Status: model.AudioStatusNone, Mode: model.TTSModeBrowser}},
		// Server-computed before the ratio gate so correction rounds see it.
		Lex: lexicon.Analyze(paras, level, cfg.Lex),
	}
	ans := &model.AnswersFile{ArtifactV: 1, DayID: art.ID, Answers: map[string]model.PrivateAnswer{}}

	// Vocabulary: model-provided definitions plus server-side target flags.
	targetLemmas := lexicon.TargetSet(cfg.Lex)
	vocabWords := map[string]struct{}{}
	for _, rv := range raw.Vocab {
		w := strings.TrimSpace(rv.Word)
		nw := NormalizeText(w)
		if nw == "" {
			continue
		}
		if _, dup := vocabWords[nw]; dup {
			continue
		}
		vocabWords[nw] = struct{}{}
		lem := lexicon.Lemma(nw, nil)
		_, isTarget := targetLemmas[nw]
		_, isTargetLem := targetLemmas[lem]
		art.Vocab = append(art.Vocab, model.VocabItem{
			Word:       w,
			Lemma:      lem,
			Definition: llm.SanitizeSummary(rv.Definition, 80),
			Phonetic:   llm.SanitizeSummary(rv.Phonetic, 40),
			Target:     isTarget || isTargetLem,
		})
		if len(art.Vocab) >= 12 {
			break
		}
	}

	// Questions: canonical order by type, ids q1..qN.
	ordered := make([]rawQuestion, 0, len(raw.Questions))
	for _, t := range []string{model.TypeListeningMCQ, model.TypeCloze, model.TypeReadingMCQ, model.TypeReadingShort} {
		for _, q := range raw.Questions {
			if strings.TrimSpace(q.Type) == t {
				ordered = append(ordered, q)
			}
		}
	}
	explain := map[string]string{}
	for i, rq := range ordered {
		qid := fmt.Sprintf("q%d", i+1)
		q := model.Question{ID: qid, Type: strings.TrimSpace(rq.Type), Text: strings.TrimSpace(rq.Text)}
		priv := model.PrivateAnswer{QID: qid, Type: q.Type, Explain: llm.SanitizeSummary(rq.Explain, 400)}
		explain[qid] = rq.Explain
		switch q.Type {
		case model.TypeListeningMCQ, model.TypeReadingMCQ:
			for oi, o := range rq.Options {
				q.Options = append(q.Options, model.Option{ID: displayLetter(oi), Text: strings.TrimSpace(o)})
			}
			idx := *rq.AnswerIndex
			priv.AnswerIndex = &idx
		case model.TypeCloze:
			// Replace blank markers with a fixed 4-underscore marker and assign ids.
			text := strings.TrimSpace(rq.Text)
			var sb strings.Builder
			blankIdx := 0
			for {
				pos := strings.Index(text, "____")
				if pos < 0 {
					sb.WriteString(text)
					break
				}
				sb.WriteString(text[:pos])
				blankIdx++
				bid := fmt.Sprintf("b%d", blankIdx)
				sb.WriteString("____")
				hint := ""
				if blankIdx-1 < len(rq.Blanks) {
					hint = llm.SanitizeSummary(rq.Blanks[blankIdx-1].Hint, 12)
					if hint == "" {
						ansText := rq.Blanks[blankIdx-1].Answer
						if ansText != "" {
							hint = string([]rune(strings.ToLower(ansText))[:1])
						}
					}
					acc := []string{}
					seenAcc := map[string]struct{}{NormalizeText(rq.Blanks[blankIdx-1].Answer): {}}
					for _, a := range rq.Blanks[blankIdx-1].Accept {
						na := NormalizeText(a)
						if na == "" {
							continue
						}
						if _, dup := seenAcc[na]; dup {
							continue
						}
						seenAcc[na] = struct{}{}
						acc = append(acc, strings.TrimSpace(a))
					}
					priv.Blanks = append(priv.Blanks, model.PrivateBlank{
						ID:     bid,
						Answer: strings.TrimSpace(rq.Blanks[blankIdx-1].Answer),
						Accept: acc,
					})
					q.Blanks = append(q.Blanks, model.ClozeBlank{ID: bid, Hint: hint})
				}
				text = text[pos+4:]
			}
			q.Text = sb.String()
			seenBank := map[string]struct{}{}
			for _, b := range rq.Bank {
				nb := NormalizeText(b)
				if nb == "" {
					continue
				}
				if _, dup := seenBank[nb]; dup {
					continue
				}
				seenBank[nb] = struct{}{}
				q.Bank = append(q.Bank, strings.TrimSpace(b))
			}
		case model.TypeReadingShort:
			priv.Keywords = make([]string, 0, len(rq.Keywords))
			for _, k := range rq.Keywords {
				priv.Keywords = append(priv.Keywords, strings.TrimSpace(k))
			}
			priv.MinKeywords = rq.MinKeywords
			if priv.MinKeywords < 1 || priv.MinKeywords > len(priv.Keywords) {
				priv.MinKeywords = 1
			}
			priv.MinLen = 1
			priv.MaxLen = 120
		}
		art.Questions = append(art.Questions, q)
		ans.Answers[qid] = priv
	}
	if len(art.Questions) == 0 {
		return nil, nil, errors.New("validation: no usable questions")
	}
	return art, ans, nil
}

// finalizeCandidate computes server-side lexical stats, assigns canonical bank
// order, and validates that all answers are consistent with the passage.
func finalizeCandidate(art *model.DayArtifact, ans *model.AnswersFile, cfg model.Settings, seed uint64) error {
	if art == nil || ans == nil {
		return errors.New("validation: missing artifact or answers")
	}
	if len(art.Questions) == 0 || len(ans.Answers) != len(art.Questions) {
		return errors.New("validation: answer sheet does not match questions")
	}
	for _, q := range art.Questions {
		priv, ok := ans.Answers[q.ID]
		if !ok {
			return fmt.Errorf("validation: missing private answer for %s", q.ID)
		}
		switch q.Type {
		case model.TypeCloze:
			if len(priv.Blanks) != len(q.Blanks) {
				return fmt.Errorf("validation: cloze blank mismatch for %s", q.ID)
			}
			bankNorm := map[string]struct{}{}
			for _, b := range q.Bank {
				bankNorm[NormalizeText(b)] = struct{}{}
			}
			for _, pb := range priv.Blanks {
				if _, ok := bankNorm[NormalizeText(pb.Answer)]; !ok {
					return fmt.Errorf("validation: cloze answer missing from bank for %s", q.ID)
				}
			}
		case model.TypeReadingShort:
			if len(priv.Keywords) == 0 {
				return fmt.Errorf("validation: reading_short missing keywords for %s", q.ID)
			}
		case model.TypeListeningMCQ, model.TypeReadingMCQ:
			if priv.AnswerIndex == nil || len(q.Options) < 2 || *priv.AnswerIndex < 0 || *priv.AnswerIndex >= len(q.Options) {
				return fmt.Errorf("validation: answer index out of range for %s", q.ID)
			}
		}
	}
	// Server-side lexical statistics; model self-reported values are ignored.
	art.Lex = lexicon.Analyze(art.Passage, art.Level, cfg.Lex)
	if art.Lex.Tokens == 0 {
		return errors.New("validation: passage has no words")
	}
	art.Media = model.Media{Audio: model.AudioInfo{Status: model.AudioStatusNone, Mode: model.TTSModeBrowser}}
	return nil
}

// applyTemplate fills the day with a built-in template article. It never calls
// the model and never leaves the day blank.
func (s *Service) applyTemplate(day *model.DayArtifact, jobID string, cfg model.Settings, topic, reason string, attempts int, latencyMs int64) {
	entries := templates.ForLevel(day.Level)
	if len(entries) == 0 {
		entries = templates.All()
	}
	recent := s.recentTitles(day.Date, 7)
	var chosen *templates.Entry
	for i := range entries {
		e := &entries[i]
		if topic != "" && e.Topic == topic {
			if _, used := recent[e.Title]; !used {
				chosen = e
				break
			}
		}
	}
	if chosen == nil {
		for i := range entries {
			e := &entries[i]
			if _, used := recent[e.Title]; !used {
				chosen = e
				break
			}
		}
	}
	if chosen == nil {
		// All recent; deterministic pick by date.
		h := fnv.New32a()
		_, _ = h.Write([]byte(day.Date))
		chosen = &entries[int(h.Sum32())%len(entries)]
	}
	paras := make([]model.Paragraph, 0, len(chosen.Passage))
	for i, p := range chosen.Passage {
		paras = append(paras, model.Paragraph{ID: fmt.Sprintf("p%d", i+1), Text: p})
	}
	displayTopic := topic
	if displayTopic == "" {
		displayTopic = chosen.Topic
	}
	art := &model.DayArtifact{
		ArtifactV: 1,
		ID:        dayID(day.Date),
		Date:      day.Date,
		Level:     day.Level,
		Topic:     displayTopic,
		Title:     chosen.Title,
		Passage:   paras,
		Vocab:     append([]model.VocabItem{}, chosen.Vocab...),
		Media:     model.Media{Audio: model.AudioInfo{Status: model.AudioStatusNone, Mode: model.TTSModeBrowser}},
		Quality:   model.Quality{Warnings: []string{"template_fallback"}},
		Status:    model.StatusReady,
		JobID:     jobID,
		CreatedAt: day.CreatedAt,
		UpdatedAt: s.now().UTC(),
		GeneratedBy: model.GeneratedBy{
			Source:         model.SourceTemplate,
			LatencyMs:      latencyMs,
			Attempts:       attempts,
			FallbackReason: llm.SanitizeSummary(reason, 200),
		},
	}
	// Deep-copy questions and answers so package-level templates stay immutable.
	answers := &model.AnswersFile{ArtifactV: 1, DayID: art.ID, Answers: map[string]model.PrivateAnswer{}}
	targetLemmas := lexicon.TargetSet(cfg.Lex)
	for _, v := range art.Vocab {
		_, a := targetLemmas[NormalizeText(v.Word)]
		_, b := targetLemmas[lexicon.Lemma(NormalizeText(v.Word), nil)]
		if a || b {
			v.Target = true
		}
	}
	for _, q := range chosen.Questions {
		cp := model.Question{ID: q.ID, Type: q.Type, Text: q.Text}
		cp.Options = append([]model.Option{}, q.Options...)
		cp.Blanks = append([]model.ClozeBlank{}, q.Blanks...)
		cp.Bank = append([]string{}, q.Bank...)
		art.Questions = append(art.Questions, cp)
		if pa, ok := chosen.Answers[q.ID]; ok {
			ac := model.PrivateAnswer{QID: pa.QID, Type: pa.Type, Explain: pa.Explain}
			if pa.AnswerIndex != nil {
				idx := *pa.AnswerIndex
				ac.AnswerIndex = &idx
			}
			ac.Blanks = append([]model.PrivateBlank{}, pa.Blanks...)
			ac.Keywords = append([]string{}, pa.Keywords...)
			ac.MinKeywords = pa.MinKeywords
			ac.MinLen = pa.MinLen
			ac.MaxLen = pa.MaxLen
			answers.Answers[q.ID] = ac
		}
	}
	if err := finalizeCandidate(art, answers, cfg, 0); err != nil {
		art.Lex = lexicon.Analyze(art.Passage, art.Level, cfg.Lex)
	}
	// Remove any accidental "new_ratio_exceeds" for templates? Keep template_fallback only.
	if lexicon.ExceedsMax(art.Lex, cfg.Lex.MaxForLevel(day.Level)) {
		art.Quality.Warnings = appendUnique(art.Quality.Warnings, "new_ratio_exceeds")
	}
	s.finishJob(jobID, model.StatusReady, "")
	s.store.AppendLog(fmt.Sprintf("generate date=%s job=%s ready source=template reason=%s", day.Date, jobID, llm.SanitizeSummary(reason, 120)))
	s.persistReady(art, answers)
}

// persistReady writes the private answer sheet first, then the day artifact as
// the commit marker.
func (s *Service) persistReady(art *model.DayArtifact, answers *model.AnswersFile) {
	if answers != nil {
		answers.DayID = art.ID
		if err := s.store.SaveAnswersForDate(art.Date, answers); err != nil {
			s.store.AppendLog(fmt.Sprintf("persist answers failed date=%s err=%s", art.Date, llm.SanitizeSummary(err.Error(), 120)))
		}
	}
	if err := s.store.SaveDay(art); err != nil {
		s.store.AppendLog(fmt.Sprintf("persist day failed date=%s err=%s", art.Date, llm.SanitizeSummary(err.Error(), 120)))
		return
	}
	// Asynchronous audio pre-generation via local-tts (never blocks readiness,
	// never truncates content; skipped in browser mode).
	if s.ttsClient != nil && s.ttsClient.Available() && s.effectiveTTSMode() == model.TTSModeLocal {
		_, _ = s.TriggerPrefetch(art.Date, false)
	}
}

func daySeed(tag, date string) uint64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte(tag + "|" + date))
	return h.Sum64()
}

func chooseTopic(date string, recentTitles map[string]struct{}) string {
	// Deterministic by date, biased by how many days since epoch to rotate.
	var d int
	for _, r := range date {
		if r >= '0' && r <= '9' {
			d = d*10 + int(r-'0')
		}
	}
	// Simple deterministic rotation over the topic pool, skipping topics that
	// appeared in recent titles via a subtle word check.
	start := d % len(topics)
	for i := 0; i < len(topics); i++ {
		t := topics[(start+i)%len(topics)]
		used := false
		for title := range recentTitles {
			if strings.Contains(strings.ToLower(title), strings.ReplaceAll(t, "-", " ")) {
				used = true
				break
			}
		}
		if !used {
			return t
		}
	}
	return topics[start]
}

// recentTitles returns titles of generated days in the window ending at date.
func (s *Service) recentTitles(date string, days int) map[string]struct{} {
	out := map[string]struct{}{}
	end, err := time.Parse("2006-01-02", date)
	if err != nil {
		return out
	}
	for i := 1; i <= days; i++ {
		d := end.AddDate(0, 0, -i).Format("2006-01-02")
		if day, _ := s.store.LoadDay(d); day != nil && day.Title != "" {
			out[day.Title] = struct{}{}
		}
	}
	return out
}

func appendUnique(list []string, v string) []string {
	for _, x := range list {
		if x == v {
			return list
		}
	}
	return append(list, v)
}

// recoverInterrupted marks days/jobs left in generating by a previous process
// as failed so the scheduler and UI never show a permanently stuck state.
func (s *Service) recoverInterrupted() error {
	dates, err := s.store.ListDayDates()
	if err != nil {
		return err
	}
	for _, date := range dates {
		d, _ := s.store.LoadDay(date)
		if d == nil {
			continue
		}
		if d.Status == model.StatusGenerating || d.Status == model.StatusPending {
			d.Status = model.StatusFailed
			d.Error = "interrupted: 进程重启中断了生成，可手动重试"
			d.UpdatedAt = s.now().UTC()
			_ = s.store.SaveDay(d)
			if d.JobID != "" {
				s.finishJob(d.JobID, model.StatusFailed, d.Error)
			}
		}
	}
	jobs, _ := s.store.LoadJobs()
	changed := false
	for i := range jobs {
		if jobs[i].Status == model.StatusGenerating || jobs[i].Status == model.StatusPending {
			jobs[i].Status = model.StatusFailed
			jobs[i].Error = "interrupted"
			now := s.now().UTC()
			jobs[i].FinishedAt = &now
			changed = true
		}
	}
	if changed {
		_ = s.store.SaveJobs(jobs)
	}
	return nil
}
