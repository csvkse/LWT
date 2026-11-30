package fsm

import (
	"context"
	"sync"
	"time"

	"lwt/disk-explorer/internal/model"
)

// Task 表示单个扫描任务的状态机实体
type Task struct {
	mu              sync.RWMutex
	ID              string
	Request         model.ScanRequest
	Status          model.TaskStatus
	CreatedAt       time.Time
	UpdatedAt       time.Time
	Progress        model.ScanProgress
	Result          *model.FolderNode
	EngineUsed      string
	Duration        time.Duration
	snapshotID      string
	source          string
	directories     map[string]directoryPage
	pageCost        int
	lastPublication time.Time
	cancelFunc      context.CancelFunc
	listeners       map[chan model.ScanProgress]struct{}
	listenersMu     sync.Mutex
	isTerminated    bool
}

// NewTask 初始化任务实体（初始状态：Idle）
func NewTask(id string, req model.ScanRequest, cancel context.CancelFunc) *Task {
	now := time.Now()
	t := &Task{
		ID:          id,
		snapshotID:  id,
		source:      "live",
		directories: make(map[string]directoryPage),
		Request:     req,
		Status:      model.StatusIdle,
		CreatedAt:   now,
		UpdatedAt:   now,
		cancelFunc:  cancel,
		listeners:   make(map[chan model.ScanProgress]struct{}),
		Progress: model.ScanProgress{
			TaskID:   id,
			Status:   model.StatusIdle,
			Target:   req.Target,
			RootPath: req.Path,
		},
	}
	return t
}

// Transition 状态机流转守卫
func (t *Task) Transition(newStatus model.TaskStatus, errMsg string) bool {
	t.mu.Lock()

	// 终止状态不可逆转
	if t.isTerminated {
		t.mu.Unlock()
		return false
	}
	defer t.mu.Unlock()
	if newStatus == model.StatusCompleted || newStatus == model.StatusCancelled || newStatus == model.StatusFailed || newStatus == model.StatusTimeout {
		t.finishLocked(newStatus, errMsg)
		return true
	}

	t.Status = newStatus
	t.UpdatedAt = time.Now()
	t.Progress.Status = newStatus
	if errMsg != "" {
		t.Progress.ErrorMessage = errMsg
	}

	t.broadcast(t.Progress)
	return true
}

// UpdateProgress 更新扫描进度并广播给订阅者
func (t *Task) UpdateProgress(p model.ScanProgress) {
	t.mu.Lock()
	if t.isTerminated || t.Status != model.StatusScanning {
		t.mu.Unlock()
		return
	}
	p.Revision = t.Progress.Revision
	p.Status = t.Status
	p.TaskID = t.ID
	p.Target = t.Request.Target
	p.RootPath = t.Request.Path
	p.ElapsedMs = time.Since(t.CreatedAt).Milliseconds()
	t.Progress = p
	t.UpdatedAt = time.Now()
	t.broadcast(p)
	t.mu.Unlock()
}

// Subscribe 注册进度监听器通道 (用于 SSE 流)
func (t *Task) Subscribe() (<-chan model.ScanProgress, func()) {
	t.mu.RLock()
	defer t.mu.RUnlock()

	t.listenersMu.Lock()
	defer t.listenersMu.Unlock()

	ch := make(chan model.ScanProgress, 1)
	t.listeners[ch] = struct{}{}
	ch <- t.Progress

	unsubscribe := func() {
		t.listenersMu.Lock()
		defer t.listenersMu.Unlock()
		if _, ok := t.listeners[ch]; ok {
			delete(t.listeners, ch)
			close(ch)
		}
	}

	return ch, unsubscribe
}

func (t *Task) broadcast(p model.ScanProgress) {
	t.listenersMu.Lock()
	defer t.listenersMu.Unlock()

	for ch := range t.listeners {
		select {
		case ch <- p:
		default:
			select {
			case <-ch:
			default:
			}
			ch <- p
		}
	}
}

// Cancel 触发任务取消
func (t *Task) Cancel() {
	if t.cancelFunc != nil {
		t.cancelFunc()
	}
	t.Transition(model.StatusCancelled, "扫描已被用户主动终止")
}

// Snapshot 获取任务当前安全快照
func (t *Task) Snapshot() model.TaskRecord {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.snapshotLocked()
}

func (t *Task) terminated() bool {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.isTerminated
}

func (t *Task) finishLocked(status model.TaskStatus, message string) {
	t.Status = status
	t.UpdatedAt = time.Now()
	t.Duration = t.UpdatedAt.Sub(t.CreatedAt)
	t.Progress.Status = status
	t.Progress.ErrorMessage = message
	t.Progress.ElapsedMs = t.Duration.Milliseconds()
	t.isTerminated = true
	t.broadcast(t.Progress)
}

func (t *Task) snapshotLocked() model.TaskRecord {
	return model.TaskRecord{
		SnapshotID: t.snapshotID,
		Source:     t.source,
		TaskID:     t.ID,
		Request:    t.Request,
		Status:     t.Status,
		CreatedAt:  t.CreatedAt,
		UpdatedAt:  t.UpdatedAt,
		Progress:   t.Progress,
		Result:     t.Result,
		Engine:     t.EngineUsed,
		Duration:   t.Duration,
	}
}
