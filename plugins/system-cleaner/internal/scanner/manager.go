package scanner

import (
	"context"
	"fmt"
	"sync"
	"time"

	"linuxwebtool.local/system-cleaner/internal/model"
)

const maxRetainedScans = 10

type scanTask struct {
	id          string
	progress    model.ScanProgress
	report      *model.ScanReport
	cancel      context.CancelFunc
	subscribers map[chan model.ScanProgress]struct{}
	done        bool
}

// TaskManager runs asynchronous scans with SSE progress fan-out and cancellation.
type TaskManager struct {
	mu      sync.Mutex
	engine  *Engine
	onDone  func(model.ScanReport)
	active  string
	order   []string
	tasks   map[string]*scanTask
}

// NewTaskManager constructs a TaskManager.
func NewTaskManager(eng *Engine, onDone func(model.ScanReport)) *TaskManager {
	return &TaskManager{
		engine: eng,
		onDone: onDone,
		tasks:  make(map[string]*scanTask),
	}
}

// Start launches a new asynchronous scan task. Returns error if another scan is currently running.
func (m *TaskManager) Start(parent context.Context, ruleList []model.Rule) (model.ScanProgress, error) {
	m.mu.Lock()
	if m.active != "" {
		if t, ok := m.tasks[m.active]; ok && !t.done {
			m.mu.Unlock()
			return t.progress, fmt.Errorf("已有扫描任务正在运行: %s", m.active)
		}
	}
	now := time.Now()
	id := fmt.Sprintf("scan-%d", now.UnixNano())
	ctx, cancel := context.WithTimeout(parent, 120*time.Second)
	prog := model.ScanProgress{
		ScanID:  id,
		Status:  "queued",
		Percent: 0,
		Message: "扫描任务已创建",
	}
	t := &scanTask{
		id:          id,
		progress:    prog,
		cancel:      cancel,
		subscribers: make(map[chan model.ScanProgress]struct{}),
	}
	m.tasks[id] = t
	m.order = append(m.order, id)
	m.active = id
	m.pruneLocked()
	m.mu.Unlock()

	go func() {
		defer cancel()
		rep := m.engine.RunWithProgress(ctx, id, ruleList, func(p model.ScanProgress) {
			m.publish(id, p)
		})
		m.mu.Lock()
		cp := rep
		if cur, ok := m.tasks[id]; ok {
			cur.report = &cp
			cur.done = true
			if rep.Status == "cancelled" {
				cur.progress.Status = "cancelled"
				cur.progress.Message = "扫描已取消"
			} else if rep.Status == "failed" {
				cur.progress.Status = "failed"
			} else {
				cur.progress.Status = "completed"
				cur.progress.Percent = 100
				cur.progress.FindingsSoFar = len(rep.Findings)
			}
			cur.progress.ElapsedMs = rep.DurationMs
			finalProg := cur.progress
			for ch := range cur.subscribers {
				select {
				case ch <- finalProg:
				default:
				}
				close(ch)
			}
			cur.subscribers = make(map[chan model.ScanProgress]struct{})
		}
		if m.active == id {
			m.active = ""
		}
		m.mu.Unlock()

		if rep.Status == "completed" && m.onDone != nil {
			m.onDone(rep)
		}
	}()

	return prog, nil
}

// Get returns a snapshot of a scan task by ID.
func (m *TaskManager) Get(id string) (model.ScanTaskView, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.tasks[id]
	if !ok {
		return model.ScanTaskView{}, false
	}
	view := model.ScanTaskView{Progress: t.progress}
	if t.report != nil {
		cp := *t.report
		view.Report = &cp
	}
	return view, true
}

// Cancel requests cancellation of a running scan task.
func (m *TaskManager) Cancel(id string) (bool, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.tasks[id]
	if !ok {
		return false, false
	}
	if t.done {
		return true, false
	}
	if t.cancel != nil {
		t.cancel()
	}
	return true, true
}

// Subscribe returns a channel receiving live ScanProgress updates until task completion.
func (m *TaskManager) Subscribe(id string) (<-chan model.ScanProgress, model.ScanProgress, bool, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.tasks[id]
	if !ok {
		return nil, model.ScanProgress{}, false, false
	}
	ch := make(chan model.ScanProgress, 16)
	if t.done {
		close(ch)
		return ch, t.progress, true, true
	}
	t.subscribers[ch] = struct{}{}
	return ch, t.progress, true, false
}

// Unsubscribe removes a subscriber channel if still open.
func (m *TaskManager) Unsubscribe(id string, ch <-chan model.ScanProgress) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.tasks[id]
	if !ok {
		return
	}
	for sub := range t.subscribers {
		if sub == ch {
			delete(t.subscribers, sub)
			close(sub)
			break
		}
	}
}

func (m *TaskManager) publish(id string, p model.ScanProgress) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.tasks[id]
	if !ok || t.done {
		return
	}
	t.progress = p
	for ch := range t.subscribers {
		select {
		case ch <- p:
		default:
		}
	}
}

func (m *TaskManager) pruneLocked() {
	for len(m.order) > maxRetainedScans {
		oldest := m.order[0]
		if oldest == m.active {
			break
		}
		m.order = m.order[1:]
		delete(m.tasks, oldest)
	}
}
