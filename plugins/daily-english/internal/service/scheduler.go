package service

import (
	"context"
	"errors"
	"fmt"
	"time"

	"linuxwebtool.local/daily-english/internal/model"
)

// DefaultTickInterval is how often the scheduler evaluates the plan while
// resident. Tests may shorten it via SetTickInterval.
const DefaultTickInterval = 30 * time.Second

// SetTickInterval changes the scheduler tick interval (tests only; call before
// StartScheduler).
func (s *Service) SetTickInterval(d time.Duration) {
	if d <= 0 {
		return
	}
	s.schedMu.Lock()
	s.tickInterval = d
	s.schedMu.Unlock()
}

// SchedulerView is the scheduler portion of /api/health and /api/settings.
type SchedulerView struct {
	Enabled     bool   `json:"enabled"`
	Running     bool   `json:"running"`
	NextRunAt   string `json:"next_run_at"`
	LastTrigger string `json:"lastTrigger,omitempty"`
	Timezone    string `json:"timezone"`
	Time        string `json:"time"`
	CatchUp     bool   `json:"catchUp"`
}

// StartScheduler launches the in-process ticker. It is idempotent.
func (s *Service) StartScheduler() {
	s.schedMu.Lock()
	if s.schedRunning {
		s.schedMu.Unlock()
		return
	}
	if s.tickInterval <= 0 {
		s.tickInterval = DefaultTickInterval
	}
	startNow := s.now()
	s.schedStart = startNow
	s.schedStop = make(chan struct{})
	s.schedDone = make(chan struct{})
	s.schedRunning = true
	stop := s.schedStop
	done := s.schedDone
	interval := s.tickInterval
	s.schedMu.Unlock()

	go func() {
		defer close(done)
		// One immediate evaluation performs startup catch-up before the first
		// ticker period elapses.
		s.evaluateSchedule(s.now())
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				s.evaluateSchedule(s.now())
			}
		}
	}()
}

// StopScheduler stops the ticker and waits for the loop to exit.
func (s *Service) StopScheduler() {
	s.schedMu.Lock()
	if !s.schedRunning {
		s.schedMu.Unlock()
		return
	}
	stop := s.schedStop
	done := s.schedDone
	s.schedRunning = false
	s.schedMu.Unlock()
	select {
	case <-stop:
	default:
		close(stop)
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
	}
}

// SchedulerStatus describes the next planned run.
func (s *Service) SchedulerStatus() SchedulerView {
	s.mu.Lock()
	cfg := s.settings
	s.mu.Unlock()
	s.schedMu.Lock()
	running := s.schedRunning
	start := s.schedStart
	last := s.schedLastTrigger
	s.schedMu.Unlock()
	view := SchedulerView{
		Enabled:     cfg.Plan.Enabled,
		Running:     running,
		Timezone:    cfg.Plan.Timezone,
		Time:        cfg.Plan.Time,
		CatchUp:     cfg.Plan.CatchUp,
		LastTrigger: last,
	}
	if cfg.Plan.Enabled {
		next := s.nextRunAfter(s.now(), start)
		if !next.IsZero() {
			view.NextRunAt = next.Format(time.RFC3339)
		}
	}
	return view
}

// nextRunAfter computes the next scheduled instant strictly after now for the
// current plan time/timezone. If the scheduler started after today's slot and
// catch-up is due (today not generated, catchUp enabled), returns the slot for
// display purposes as "now" is handled by evaluateSchedule; next_run_at shows
// the next calendar occurrence.
func (s *Service) nextRunAfter(now time.Time, _ time.Time) time.Time {
	s.mu.Lock()
	plan := s.settings.Plan
	s.mu.Unlock()
	loc, err := time.LoadLocation(plan.Timezone)
	if err != nil {
		loc = time.UTC
	}
	h, m := parseClock(plan.Time)
	local := now.In(loc)
	cand := time.Date(local.Year(), local.Month(), local.Day(), h, m, 0, 0, loc)
	if !cand.After(local) {
		cand = time.Date(local.Year(), local.Month(), local.Day()+1, h, m, 0, 0, loc)
	}
	// Guard against DST-normalised times that do not move forward.
	if !cand.After(local) {
		cand = cand.Add(24 * time.Hour)
	}
	return cand
}

func parseClock(t string) (int, int) {
	if len(t) != 5 || t[2] != ':' {
		return 7, 30
	}
	h := int(t[0]-'0')*10 + int(t[1]-'0')
	m := int(t[3]-'0')*10 + int(t[4]-'0')
	if h < 0 || h > 23 || m < 0 || m > 59 {
		return 7, 30
	}
	return h, m
}

// scheduledInstant returns today's scheduled instant in the plan timezone for
// the local calendar date of now.
func (s *Service) scheduledInstant(now time.Time, plan model.PlanConfig) (time.Time, time.Location) {
	loc, err := time.LoadLocation(plan.Timezone)
	if err != nil {
		loc = time.UTC
	}
	local := now.In(loc)
	h, m := parseClock(plan.Time)
	// Construct in loc; on DST gap days Go normalises to a valid local time.
	t := time.Date(local.Year(), local.Month(), local.Day(), h, m, 0, 0, loc)
	return t, *loc
}

// TickScheduler runs one scheduling evaluation at an explicit instant. It is
// the deterministic entry point used by tests; production uses the ticker.
// It returns the date triggered, or "" when nothing was due.
func (s *Service) TickScheduler(now time.Time) string {
	return s.evaluateSchedule(now)
}

func (s *Service) evaluateSchedule(now time.Time) string {
	s.mu.Lock()
	cfg := s.settings
	s.mu.Unlock()
	if !cfg.Plan.Enabled {
		return ""
	}
	s.schedMu.Lock()
	start := s.schedStart
	lastTriggerDate := s.schedLastTriggerDate
	s.schedMu.Unlock()
	if start.IsZero() {
		start = now
	}

	slot, loc := s.scheduledInstant(now, cfg.Plan)
	if now.Before(slot) {
		return ""
	}
	today := now.In(&loc).Format("2006-01-02")

	// Startup/missed-slot handling: if today's slot happened before this
	// scheduler instance started, this is a catch-up and requires catchUp=true.
	// A slot that occurs after start is a normal scheduled run.
	if !slot.After(start.In(&loc)) && !cfg.Plan.CatchUp {
		return ""
	}

	// Idempotency and stop-on-failure: inspect the persisted day.
	existing, _ := s.store.LoadDay(today)
	if existing != nil {
		switch existing.Status {
		case model.StatusReady, model.StatusGenerating, model.StatusPending, model.StatusFailed:
			return ""
		}
		if existing.DeletedAt != nil {
			return ""
		}
	}
	// Avoid a tight re-trigger loop within the same tick window when a busy
	// conflict prevented starting; the next tick re-checks persisted state.
	if lastTriggerDate == today {
		return ""
	}

	source := "scheduler"
	if !slot.After(start.In(&loc)) {
		source = "startup-catchup"
	}
	res, err := s.Generate(GenerateOptions{
		Date:   today,
		Level:  cfg.Plan.Level,
		Source: source,
	})
	if err != nil {
		var busy *BusyError
		if errors.As(err, &busy) {
			// Another generation (manual or other date) holds the lock. Do not
			// mark the day triggered; next tick retries.
			return ""
		}
		s.store.AppendLog(fmt.Sprintf("schedule date=%s error=%s", today, err.Error()))
		return ""
	}
	if res.Status != model.StatusGenerating {
		return ""
	}
	s.schedMu.Lock()
	s.schedLastTriggerDate = today
	s.schedLastTrigger = s.now().UTC().Format(time.RFC3339)
	s.schedMu.Unlock()
	s.store.AppendLog(fmt.Sprintf("schedule triggered date=%s source=%s job=%s", today, source, res.JobID))
	return today
}

// WaitForScheduler helper for tests: run a context-bounded wait for a date.
func (s *Service) waitForDate(ctx context.Context, date string) (*model.DayArtifact, error) {
	return s.WaitForDay(ctx, date)
}
