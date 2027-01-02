package api

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

type agentResult struct {
	Usage       *agentUsage `json:"usage,omitempty"`
	ReviewRunID string      `json:"reviewRunId,omitempty"`
	Summary     string      `json:"summary"`
	Chapters    []struct {
		Title     string `json:"title"`
		Evidence  string `json:"evidence"`
		Paragraph int    `json:"paragraph"`
		Start     *int64 `json:"startMs,omitempty"`
		End       *int64 `json:"endMs,omitempty"`
	} `json:"chapters"`
	RunID string `json:"runId"`
	Model string `json:"model"`
}

func (o agentResult) valid(text string) bool {
	if strings.TrimSpace(o.Summary) == "" || len(o.Chapters) == 0 || o.RunID == "" || strings.ContainsRune(o.Summary, 0) {
		return false
	}
	lines := []string{}
	for _, line := range strings.Split(text, "\n") {
		if strings.TrimSpace(line) != "" {
			lines = append(lines, line)
		}
	}
	var last int64
	for _, ch := range o.Chapters {
		if strings.TrimSpace(ch.Title) == "" || strings.TrimSpace(ch.Evidence) == "" || ch.Paragraph < 1 || ch.Paragraph > len(lines) || !strings.Contains(lines[ch.Paragraph-1], ch.Evidence) {
			return false
		}
		if (ch.Start == nil) != (ch.End == nil) {
			return false
		}
		if ch.Start != nil {
			if *ch.Start < last || *ch.End <= *ch.Start {
				return false
			}
			last = *ch.Start
		}
	}
	return true
}
func (a *agentHub) save(j *agentJob) error {
	raw, e := json.Marshal(j)
	if e != nil {
		return e
	}
	return a.db.AgentPut("jobs", j.ID, raw)
}
func (a *agentHub) transition(j *agentJob, state, msg string) bool {
	j.State = state
	j.Error = msg
	if a.save(j) != nil {
		j.State = "needs_review"
		j.Error = "无法持久化任务，请检查存储"
		return false
	}
	return true
}
func (a *agentHub) cancel(w http.ResponseWriter, j *agentJob) {
	switch j.State {
	case "queued":
		a.transition(j, "cancelled", "")
	case "running":
		if a.transition(j, "cancelling", "") {
			if _, e := a.rpc("cancel/"+j.ID, map[string]string{}, nil, 4*time.Second); e != nil {
				a.transition(j, "needs_review", "未能确认取消，请核对执行器记录")
			}
		}
	default:
		agentErr(w, 409, "该任务不可取消")
		return
	}
	writeJSON(w, 200, map[string]string{"state": j.State})
}

// One dispatcher per plugin instance. Persist running before crossing the
// process boundary. A lost reply must never cause automatic paid replay.
func (a *agentHub) start() {
	if a.active {
		return
	}
	if a.wake != nil {
		a.wake.Stop()
		a.wake = nil
	}
	a.active = true
	go func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		defer func() { a.active = false }()
		var next time.Time
		for i := 0; i < len(a.jobs); i++ {
			j := a.jobs[i]
			if j.State == "queued" {
				due, err := time.Parse(time.RFC3339, j.RunAt)
				if j.RunAt != "" && err != nil {
					a.transition(j, "failed", "预约时间异常")
					continue
				}
				if due.After(time.Now()) {
					if next.IsZero() || due.Before(next) {
						next = due
					}
					continue
				}
				a.run(j)
				a.scheduleNext(j)
			}
		}
		if !next.IsZero() {
			a.wake = time.AfterFunc(time.Until(next), func() { a.mu.Lock(); defer a.mu.Unlock(); a.start() })
		}
	}()
}
func (a *agentHub) run(j *agentJob) {
	src := a.sources[j.SourceID]
	text, digest := a.input(j.agentRequest)
	if !src.Enabled || src.Revision != j.Revision || digest == "" || j.Previous == "" && digest != j.Digest {
		a.transition(j, "failed", "来源或原稿已变化，请重新预览")
		return
	}
	if j.Previous != "" && j.Digest == digest {
		a.transition(j, "skipped", "原稿未变化，未调用模型")
		return
	}
	j.Digest = digest
	if !a.transition(j, "running", "") {
		return
	}
	payload := map[string]any{"id": j.ID, "profile": src.Profile, "skills": src.Skills, "promptTemplate": src.Template, "promptVars": src.Vars, "text": text, "timeoutSeconds": 600, "revision": j.Assets}
	if src.ReviewProfile != "" {
		payload["reviewProfile"] = src.ReviewProfile
	}
	if len(src.Specialists) > 0 {
		payload["specialists"] = src.Specialists
	}
	a.mu.Unlock()
	var result agentResult
	code, err := a.rpc("run", payload, &result, 615*time.Second)
	a.mu.Lock()
	if j.State == "cancelling" {
		a.transition(j, "cancelled", "")
		return
	}
	if j.State != "running" {
		return
	}
	if code == 0 || code == http.StatusGatewayTimeout {
		a.transition(j, "needs_review", "执行器连接中断，请核对执行结果")
		return
	}
	if err != nil {
		a.transition(j, "failed", fmt.Sprintf("执行器返回错误 (%d)，请检查模板版本与执行记录", code))
		return
	}
	j.Usage = result.Usage
	j.ReviewRunID = result.ReviewRunID
	if !result.valid(text) || src.ReviewProfile != "" && result.ReviewRunID == "" {
		a.transition(j, "failed", "输出无效，请检查摘要、时间范围与原文引用")
		return
	}
	chapters, _ := json.MarshalIndent(result.Chapters, "", "  ")
	var videoURL, videoTitle, videoMeta string
	if input, ok := a.db.GetFile(j.Input.FileID); ok && input.SourceID == "video" {
		videoURL = input.DetailURL
		videoTitle = input.Title
		videoMeta = input.Edition
	}
	summaryText := result.Summary
	if videoURL != "" {
		var hdr strings.Builder
		if videoTitle != "" && videoTitle != videoURL {
			hdr.WriteString("# " + videoTitle + "\n\n")
		}
		hdr.WriteString("- **视频地址**：" + videoURL + "\n")
		if videoMeta != "" {
			hdr.WriteString("- **视频信息**：" + videoMeta + "\n")
		}
		hdr.WriteString("- **生成模型**：" + result.Model + "\n")
		hdr.WriteString("- **归档时间**：" + j.Created.Format(time.RFC3339) + "\n\n---\n\n")
		summaryText = hdr.String() + summaryText
	}
	summaryBytes := []byte(summaryText)
	manifest, _ := json.MarshalIndent(map[string]any{"usage": j.Usage, "reviewRunId": j.ReviewRunID, "videoURL": videoURL, "videoTitle": videoTitle, "videoMeta": videoMeta, "jobId": j.ID, "input": j.Input, "inputSHA256": digest, "source": j.Snapshot, "assets": j.Assets, "runId": result.RunID, "model": result.Model, "createdAt": j.Created, "summarySHA256": fmt.Sprintf("%x", sha256.Sum256(summaryBytes)), "chaptersSHA256": fmt.Sprintf("%x", sha256.Sum256(chapters))}, "", "  ")
	j.Pending = map[string][]byte{"summary.md": summaryBytes, "chapters.json": chapters, "manifest.json": manifest}
	if a.transition(j, "committing", "") {
		a.commit(j)
	}
}

func (a *agentHub) commit(j *agentJob) {
	completed := *j
	completed.Pending = nil
	completed.State = "succeeded"
	completed.Error = ""
	completed.Files = []string{j.ID + "-summary.md", j.ID + "-chapters.json", j.ID + "-manifest.json"}
	raw, _ := json.Marshal(completed)
	title := j.Snapshot.Name
	if j.Input.Kind == "topic" {
		title += " · " + j.Input.Title
	}
	if f, ok := a.db.GetFile(j.Input.FileID); ok {
		title += " · " + f.Title
	}
	if a.db.CommitAgentArchive(j.ID, raw, title, j.Pending) != nil {
		a.transition(j, "failed", "归档提交失败，可重试入库")
		return
	}
	*j = completed
}
