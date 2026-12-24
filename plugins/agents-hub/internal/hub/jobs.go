package hub

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sort"
	"sync"
	"time"
)

// JobState mirrors the CloudCLI plugin's job lifecycle so operators see the
// same vocabulary in both consoles.
type JobState string

const (
	JobQueued      JobState = "queued"
	JobRunning     JobState = "running"
	JobSucceeded   JobState = "succeeded"
	JobFailed      JobState = "failed"
	JobCancelled   JobState = "cancelled"
	JobInterrupted JobState = "interrupted"
)

const maxJobs = 50

// PartialJobError lets a job fail while still exposing structured result data,
// for example a commit that succeeded before the push failed.
type PartialJobError struct {
	Result any
	Err    error
}

func (e *PartialJobError) Error() string { return e.Err.Error() }
func (e *PartialJobError) Unwrap() error { return e.Err }

// Job is one asynchronous operation.
type Job struct {
	ID         string   `json:"id"`
	Kind       string   `json:"kind"`
	State      JobState `json:"state"`
	Percent    int      `json:"percent"`
	Message    string   `json:"message"`
	Error      string   `json:"error,omitempty"`
	Result     any      `json:"result,omitempty"`
	StartedAt  string   `json:"startedAt"`
	FinishedAt string   `json:"finishedAt,omitempty"`
	logs       []string
	cancel     context.CancelFunc
}

// jobRegistry keeps jobs in memory. Persisting them would buy nothing: a job
// cannot survive the process that runs it, and a restart marks it interrupted.
type jobRegistry struct {
	mu   sync.RWMutex
	jobs map[string]*Job
	// order keeps insertion order so `recent` is stable.
	order []string
}

func newJobRegistry() *jobRegistry {
	return &jobRegistry{jobs: map[string]*Job{}, order: []string{}}
}

func randomID(prefix string) string {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return prefix + "-" + time.Now().UTC().Format("20060102150405")
	}
	return prefix + "-" + hex.EncodeToString(buf)
}

// start registers a job and runs fn in a goroutine. The progress callback is
// safe to call from any goroutine.
func (r *jobRegistry) start(kind string, fn func(ctx context.Context, report func(percent int, message string)) (any, error)) string {
	ctx, cancel := context.WithCancel(context.Background())
	id := randomID(kind)
	job := &Job{
		ID:        id,
		Kind:      kind,
		State:     JobQueued,
		StartedAt: time.Now().UTC().Format(time.RFC3339Nano),
		cancel:    cancel,
	}

	r.mu.Lock()
	r.jobs[id] = job
	r.order = append(r.order, id)
	// Drop the oldest finished jobs past the cap, never a running one.
	for len(r.order) > maxJobs*2 {
		oldest := r.order[0]
		if candidate, ok := r.jobs[oldest]; ok && (candidate.State == JobSucceeded || candidate.State == JobFailed || candidate.State == JobCancelled || candidate.State == JobInterrupted) {
			delete(r.jobs, oldest)
			r.order = r.order[1:]
			continue
		}
		break
	}
	r.mu.Unlock()

	report := func(percent int, message string) {
		r.mu.Lock()
		defer r.mu.Unlock()
		if current, ok := r.jobs[id]; ok {
			if percent > current.Percent {
				current.Percent = percent
			}
			current.Message = message
			if current.State == JobQueued {
				current.State = JobRunning
			}
		}
	}

	go func() {
		defer cancel()
		r.mu.Lock()
		if current, ok := r.jobs[id]; ok {
			current.State = JobRunning
		}
		r.mu.Unlock()

		result, err := fn(ctx, report)

		r.mu.Lock()
		defer r.mu.Unlock()
		current, ok := r.jobs[id]
		if !ok {
			return
		}
		current.FinishedAt = time.Now().UTC().Format(time.RFC3339Nano)
		switch {
		case errors.Is(ctx.Err(), context.Canceled):
			current.State = JobCancelled
			current.Message = "cancelled"
			if result != nil {
				current.Result = result
			}
		case err != nil:
			current.State = JobFailed
			current.Error = err.Error()
			var partial *PartialJobError
			if errors.As(err, &partial) {
				current.Result = partial.Result
			}
		default:
			current.State = JobSucceeded
			current.Percent = 100
			current.Message = "done"
			current.Result = result
		}
	}()

	return id
}

// get returns a snapshot of one job.
func (r *jobRegistry) get(id string) (Job, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	job, ok := r.jobs[id]
	if !ok {
		return Job{}, false
	}
	return *job, true
}

// recent returns the newest jobs, newest first.
func (r *jobRegistry) recent(limit int) []Job {
	if limit <= 0 || limit > maxJobs {
		limit = maxJobs
	}
	r.mu.RLock()
	defer r.mu.RUnlock()

	out := make([]Job, 0, len(r.jobs))
	for _, job := range r.jobs {
		out = append(out, *job)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StartedAt > out[j].StartedAt })
	if len(out) > limit {
		out = out[:limit]
	}
	return out
}

// cancel stops a running job.
func (r *jobRegistry) cancel(id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	job, ok := r.jobs[id]
	if !ok {
		return errors.New("unknown job")
	}
	if job.State == JobSucceeded || job.State == JobFailed || job.State == JobCancelled {
		return nil
	}
	job.cancel()
	return nil
}
