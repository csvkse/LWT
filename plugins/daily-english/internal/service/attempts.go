package service

import (
	"errors"
	"fmt"
	"sort"
	"strings"

	"linuxwebtool.local/daily-english/internal/model"
	"linuxwebtool.local/daily-english/internal/store"
)

// ListDays returns day summaries in [from, to], newest first. An empty range
// lists all non-deleted days. softDeleted days are included when withDeleted.
func (s *Service) ListDays(from, to string, withDeleted bool, limit int) ([]model.DaySummary, error) {
	if from != "" && !storeValidDate(from) {
		return nil, invalidf("from 必须为 YYYY-MM-DD")
	}
	if to != "" && !storeValidDate(to) {
		return nil, invalidf("to 必须为 YYYY-MM-DD")
	}
	if from != "" && to != "" && from > to {
		return nil, invalidf("from 不能晚于 to")
	}
	dates, err := s.store.ListDayDates()
	if err != nil {
		return nil, err
	}
	sort.Sort(sort.Reverse(sort.StringSlice(dates)))
	out := make([]model.DaySummary, 0, len(dates))
	for _, date := range dates {
		if from != "" && date < from {
			continue
		}
		if to != "" && date > to {
			continue
		}
		d, _ := s.store.LoadDay(date)
		if d == nil {
			continue
		}
		if d.DeletedAt != nil && !withDeleted {
			continue
		}
		sum := model.DaySummary{
			Date:      d.Date,
			Level:     d.Level,
			Status:    d.Status,
			Title:     d.Title,
			Topic:     d.Topic,
			NewRatio:  d.Lex.NewRatio,
			Source:    d.GeneratedBy.Source,
			Warnings:  d.Quality.Warnings,
			JobID:     d.JobID,
			Error:     d.Error,
			Deleted:   d.DeletedAt != nil,
			UpdatedAt: d.UpdatedAt,
		}
		sum.Attempt = s.attemptSummary(d.Date)
		out = append(out, sum)
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out, nil
}

// AttemptSummaryPublic exposes the per-day score summary.
func (s *Service) AttemptSummaryPublic(date string) *model.AttemptSummary {
	return s.attemptSummary(date)
}

func (s *Service) attemptSummary(date string) *model.AttemptSummary {
	af, err := s.store.LoadAttempts(date)
	if err != nil || af == nil {
		return nil
	}
	sum := &model.AttemptSummary{MaxScore: 8}
	submitted := 0
	for _, a := range af.Attempts {
		if !a.Submitted || a.Result == nil {
			continue
		}
		submitted++
		pct := a.Result.Percent
		if sum.Count == 0 || pct > sum.Best {
			sum.Best = pct
			sum.BestId = a.ID
		}
		if sum.Count == 0 {
			// first submitted in file order
		}
		sum.Last = pct
		sum.LastId = a.ID
		sum.LastCompletion = a.Result.CompletionPercent
		sum.PlaybackKnown = a.PlaybackKnown
		sum.ExcludedListening = a.Result.ExcludedListening
		sum.Count++
		if a.Result.MaxScore > 0 {
			sum.MaxScore = a.Result.MaxScore
		}
	}
	if submitted == 0 {
		return nil
	}
	return sum
}

// PublicQuestion returns the answer-free question with its displayed order and
// option/bank permutation applied.
func publicQuestions(day *model.DayArtifact, attempt *model.Attempt) []model.Question {
	byID := map[string]model.Question{}
	for _, q := range day.Questions {
		byID[q.ID] = q
	}
	out := make([]model.Question, 0, len(attempt.QuestionOrder))
	for _, qid := range attempt.QuestionOrder {
		q, ok := byID[qid]
		if !ok {
			continue
		}
		pq := model.Question{ID: q.ID, Type: q.Type, Text: q.Text}
		if len(q.Options) > 0 {
			order := attempt.OptionOrders[q.ID]
			if len(order) == 0 {
				order = identity(len(q.Options))
			}
			for di, oi := range order {
				if oi >= 0 && oi < len(q.Options) {
					pq.Options = append(pq.Options, model.Option{ID: displayLetter(di), Text: q.Options[oi].Text})
				}
			}
		}
		if len(q.Blanks) > 0 {
			pq.Blanks = append([]model.ClozeBlank{}, q.Blanks...)
		}
		if len(q.Bank) > 0 {
			order := attempt.BankOrders[q.ID]
			if len(order) == 0 {
				order = identity(len(q.Bank))
			}
			for _, bi := range order {
				if bi >= 0 && bi < len(q.Bank) {
					pq.Bank = append(pq.Bank, q.Bank[bi])
				}
			}
		}
		out = append(out, pq)
	}
	return out
}

func publicAttempt(day *model.DayArtifact, a *model.Attempt, includeQuestions bool) model.PublicAttempt {
	pa := model.PublicAttempt{
		AttemptID:     a.ID,
		DayID:         day.ID,
		Date:          day.Date,
		Retest:        a.Retest,
		Shuffle:       a.Shuffle,
		HidePrevious:  a.HidePrevious,
		Submitted:     a.Submitted,
		QuestionOrder: append([]string{}, a.QuestionOrder...),
		Playback:      copyPlayback(a.Playback),
		PlaybackKnown: a.PlaybackKnown,
		StartedAt:     a.StartedAt,
		SubmittedAt:   a.SubmittedAt,
	}
	if includeQuestions {
		pa.Questions = publicQuestions(day, a)
	}
	if a.Submitted && a.Result != nil {
		r := *a.Result
		pa.Result = &r
	}
	return pa
}

// GetDay returns the public day view plus attempt summary and active attempt.
// It never includes private answers.
func (s *Service) GetDay(date string, attemptID string) (*model.DayView, error) {
	if !storeValidDate(date) {
		return nil, invalidf("date 必须为 YYYY-MM-DD")
	}
	day, err := s.store.LoadDay(date)
	if err != nil {
		return nil, err
	}
	if day == nil {
		return nil, ErrNotFound
	}
	view := &model.DayView{
		Day:       day,
		Attempt:   s.attemptSummary(date),
		JobStatus: day.Status,
	}
	if day.Status == model.StatusReady && day.DeletedAt == nil {
		af, _ := s.store.LoadAttempts(date)
		var chosen *model.Attempt
		if attemptID != "" {
			for i := range af.Attempts {
				if af.Attempts[i].ID == attemptID {
					chosen = &af.Attempts[i]
					break
				}
			}
			if chosen == nil {
				return nil, ErrNotFound
			}
		} else {
			// Prefer an unsubmitted attempt, else the most recent one.
			for i := len(af.Attempts) - 1; i >= 0; i-- {
				if !af.Attempts[i].Submitted {
					chosen = &af.Attempts[i]
					break
				}
			}
			if chosen == nil && len(af.Attempts) > 0 {
				chosen = &af.Attempts[len(af.Attempts)-1]
			}
		}
		if chosen != nil {
			pa := publicAttempt(day, chosen, true)
			view.ActiveAttempt = &pa
		}
	}
	return view, nil
}

// DeleteDay soft-deletes a day. The underlying files are preserved.
func (s *Service) DeleteDay(date string) error {
	if !storeValidDate(date) {
		return invalidf("date 必须为 YYYY-MM-DD")
	}
	day, err := s.store.LoadDay(date)
	if err != nil {
		return err
	}
	if day == nil {
		return ErrNotFound
	}
	now := s.now().UTC()
	day.DeletedAt = &now
	day.UpdatedAt = now
	return s.store.SaveDay(day)
}

// CreateAttempt creates a fresh attempt (first test or retest). When
// retest=true, question order and MCQ option order (and cloze word bank) are
// reshuffled by default. It never calls the model and never returns answers.
func (s *Service) CreateAttempt(date string, retest, shuffle, hidePrevious bool, seed uint64) (model.PublicAttempt, error) {
	if !storeValidDate(date) {
		return model.PublicAttempt{}, invalidf("date 必须为 YYYY-MM-DD")
	}
	s.attemptMu.Lock()
	defer s.attemptMu.Unlock()
	day, err := s.store.LoadDay(date)
	if err != nil {
		return model.PublicAttempt{}, err
	}
	if day == nil {
		return model.PublicAttempt{}, ErrNotFound
	}
	if day.Status != model.StatusReady || day.DeletedAt != nil {
		return model.PublicAttempt{}, &ConflictError{Message: "该日期尚未生成完成或已删除"}
	}
	answers, _ := s.store.LoadAnswers(date)
	if answers == nil || len(answers.Answers) == 0 {
		return model.PublicAttempt{}, fmt.Errorf("answer sheet missing for %s", date)
	}
	af, err := s.store.LoadAttempts(date)
	if err != nil {
		return model.PublicAttempt{}, err
	}
	// Mix the caller/test seed with wall time so two retests in the same tick
	// do not collide.
	seed = seed ^ uint64(s.now().UnixNano())
	rng := newRNG(seed)

	n := len(day.Questions)
	qOrder := questionOrderFor(n, shuffle, rng)
	qIDs := make([]string, 0, n)
	for _, qi := range qOrder {
		if qi >= 0 && qi < n {
			qIDs = append(qIDs, day.Questions[qi].ID)
		}
	}
	optOrders := map[string][]int{}
	bankOrders := map[string][]int{}
	if shuffle {
		for _, q := range day.Questions {
			if len(q.Options) > 0 {
				optOrders[q.ID] = optionOrderFor(len(q.Options), true, rng)
			}
			if len(q.Bank) > 0 {
				bankOrders[q.ID] = optionOrderFor(len(q.Bank), true, rng)
			}
		}
	}
	attempt := model.Attempt{
		ArtifactV:     1,
		ID:            store.NewRandomID("att_"),
		DayID:         day.ID,
		Date:          date,
		Retest:        retest,
		Shuffle:       shuffle,
		HidePrevious:  hidePrevious,
		QuestionOrder: qIDs,
		OptionOrders:  optOrders,
		BankOrders:    bankOrders,
		Playback:      map[string]model.PlaybackState{},
		PlaybackKnown: true,
		StartedAt:     s.now().UTC(),
	}
	af.Attempts = append(af.Attempts, attempt)
	if err := s.store.SaveAttempts(date, af); err != nil {
		return model.PublicAttempt{}, err
	}
	return publicAttempt(day, &attempt, true), nil
}

// SubmitRequest is the body of POST /api/days/{date}/submit.
type SubmitRequest struct {
	AttemptID string         `json:"attemptId"`
	Answers   map[string]any `json:"answers"`
}

// Submit grades an attempt exactly once. Re-submitting the identical payload
// after success returns the original result (idempotent); a different payload
// on an already submitted attempt returns a ConflictError.
func (s *Service) Submit(date string, req SubmitRequest) (model.PublicAttempt, error) {
	if !storeValidDate(date) {
		return model.PublicAttempt{}, invalidf("date 必须为 YYYY-MM-DD")
	}
	if strings.TrimSpace(req.AttemptID) == "" {
		return model.PublicAttempt{}, invalidf("attemptId 不能为空")
	}
	if len(req.Answers) > 64 {
		return model.PublicAttempt{}, invalidf("answers 字段过多")
	}
	s.attemptMu.Lock()
	defer s.attemptMu.Unlock()
	day, err := s.store.LoadDay(date)
	if err != nil {
		return model.PublicAttempt{}, err
	}
	if day == nil {
		return model.PublicAttempt{}, ErrNotFound
	}
	if day.Status != model.StatusReady || day.DeletedAt != nil {
		return model.PublicAttempt{}, &ConflictError{Message: "该日期尚未生成完成或已删除"}
	}
	answers, err := s.store.LoadAnswers(date)
	if err != nil || answers == nil {
		return model.PublicAttempt{}, fmt.Errorf("answer sheet missing for %s", date)
	}
	af, err := s.store.LoadAttempts(date)
	if err != nil {
		return model.PublicAttempt{}, err
	}
	idx := -1
	for i := range af.Attempts {
		if af.Attempts[i].ID == req.AttemptID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return model.PublicAttempt{}, ErrNotFound
	}
	attempt := &af.Attempts[idx]
	hash := AnswersHash(req.Answers)
	if attempt.Submitted {
		if attempt.PayloadHash == hash {
			return publicAttempt(day, attempt, false), nil
		}
		return model.PublicAttempt{}, &ConflictError{Message: "该作答记录已提交，且本次答案与已保存答案不一致"}
	}
	result := GradeAttempt(day, answers, attempt, req.Answers)
	now := s.now().UTC()
	attempt.Submitted = true
	attempt.Answers = req.Answers
	attempt.PayloadHash = hash
	attempt.Result = &result
	attempt.SubmittedAt = &now
	attempt.ElapsedMs = now.Sub(attempt.StartedAt).Milliseconds()
	if attempt.ElapsedMs < 0 {
		attempt.ElapsedMs = 0
	}
	if err := s.store.SaveAttempts(date, af); err != nil {
		return model.PublicAttempt{}, err
	}
	s.store.AppendLog(fmt.Sprintf("submit date=%s attempt=%s percent=%.1f", date, attempt.ID, result.Percent))
	return publicAttempt(day, attempt, false), nil
}

// AttemptHistory returns score history without answer texts.
func (s *Service) AttemptHistory(date string) ([]model.HistoryAttempt, error) {
	if !storeValidDate(date) {
		return nil, invalidf("date 必须为 YYYY-MM-DD")
	}
	day, err := s.store.LoadDay(date)
	if err != nil {
		return nil, err
	}
	if day == nil {
		return nil, ErrNotFound
	}
	af, err := s.store.LoadAttempts(date)
	if err != nil {
		return nil, err
	}
	out := make([]model.HistoryAttempt, 0, len(af.Attempts))
	for i := len(af.Attempts) - 1; i >= 0; i-- {
		a := af.Attempts[i]
		h := model.HistoryAttempt{
			ID:            a.ID,
			Retest:        a.Retest,
			Submitted:     a.Submitted,
			Playback:      copyPlayback(a.Playback),
			PlaybackKnown: a.PlaybackKnown,
			StartedAt:     a.StartedAt,
			SubmittedAt:   a.SubmittedAt,
			ElapsedMs:     a.ElapsedMs,
		}
		if a.Submitted && a.Result != nil {
			r := *a.Result
			h.Result = &r
		}
		out = append(out, h)
	}
	return out, nil
}

func copyPlayback(in map[string]model.PlaybackState) map[string]model.PlaybackState {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]model.PlaybackState, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

// IsValidation reports whether err is a validation error.
func IsValidation(err error) bool {
	var ve *ValidationError
	return errors.As(err, &ve)
}

// IsConflict reports whether err is a conflict error.
func IsConflict(err error) bool {
	var ce *ConflictError
	return errors.As(err, &ce)
}
