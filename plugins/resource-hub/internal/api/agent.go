package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
	"linuxwebtool.local/resource-hub/internal/storage"
)

type agentCaps struct {
	Specialists []string `json:"specialists,omitempty"`
	Collector   bool     `json:"collector"`
	Available   bool     `json:"available"`
	Reason      string   `json:"reason"`
	Profiles    []string `json:"profiles"`
	Skills      []string `json:"skills"`
	Templates   []string `json:"templates"`
	Revision    string   `json:"revision"`
}
type agentSource struct {
	ReviewProfile string   `json:"reviewProfile,omitempty"`
	Specialists   []string `json:"specialists,omitempty"`
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Revision      int      `json:"revision"`
	Enabled       bool     `json:"enabled"`
	Profile       string   `json:"profile"`
	Skills        []string `json:"skills"`
	Template      string   `json:"promptTemplate"`
	Vars          struct {
		Language  string `json:"language,omitempty"`
		MaxPoints int    `json:"maxPoints,omitempty"`
	} `json:"promptVars"`
}
type agentRequest struct {
	RepeatHours int    `json:"repeatHours,omitempty"`
	RepeatCount int    `json:"repeatCount,omitempty"`
	RagKbID     string `json:"ragKbId,omitempty"`
	RunAt       string `json:"runAt,omitempty"`
	Pin         string `json:"snapshot,omitempty"`
	SourceID    string `json:"sourceId"`
	Revision    int    `json:"sourceRevision"`
	Input       struct {
		Kind    string   `json:"kind"`
		FileIDs []string `json:"fileIds,omitempty"`
		Title   string   `json:"title,omitempty"`
		FileID  string   `json:"fileId"`
	} `json:"input"`
	Key string `json:"idempotencyKey"`
}
type agentUsage struct {
	InputTokens  *int64   `json:"inputTokens,omitempty"`
	OutputTokens *int64   `json:"outputTokens,omitempty"`
	CostUSD      *float64 `json:"costUsd,omitempty"`
}
type agentJob struct {
	Previous    string      `json:"previous,omitempty"`
	Usage       *agentUsage `json:"usage,omitempty"`
	ReviewRunID string      `json:"reviewRunId,omitempty"`
	agentRequest
	ID       string            `json:"id"`
	State    string            `json:"state"`
	Error    string            `json:"error,omitempty"`
	Created  time.Time         `json:"createdAt"`
	Files    []string          `json:"fileIds,omitempty"`
	Snapshot agentSource       `json:"source"`
	Assets   string            `json:"assets"`
	Digest   string            `json:"digest"`
	RetryOf  string            `json:"retryOf,omitempty"`
	Pending  map[string][]byte `json:"pending,omitempty"`
}
type agentHub struct {
	skillConfig       agentSkillConfig
	skillReview       agentSkillReview
	wake              *time.Timer
	db                *storage.Store
	client, collector *http.Client
	admin, secret     string
	mu                sync.Mutex
	sources           map[string]agentSource
	jobs              []*agentJob
	active            bool
}

func (s *Server) registerAgents() {
	a := &agentHub{db: s.store, secret: os.Getenv("LWT_INTERNAL_SECRET"), sources: map[string]agentSource{}}
	for _, path := range []string{"agent-skills", "agent-skills/", "agent-collect", "agent-capabilities", "agent-sources", "agent-sources/", "agent-jobs", "agent-jobs/"} {
		s.mux.HandleFunc("/api/v1/"+path, a.handle)
	}
	var cfg struct {
		Admin, Socket, CollectorSocket string
		Skills                         agentSkillConfig
	}
	raw, err := os.ReadFile(filepath.Join(s.store.Layout().Root, "agent.json"))
	if err != nil || json.Unmarshal(raw, &cfg) != nil || !filepath.IsAbs(cfg.Socket) || cfg.Admin == "" || strings.EqualFold(cfg.Admin, "anonymous") || a.secret == "" {
		return
	}
	for _, kind := range []string{"sources", "jobs"} {
		rows, e := s.store.AgentList(kind)
		if e != nil {
			return
		}
		for _, row := range rows {
			if kind == "sources" {
				var src agentSource
				if json.Unmarshal(row, &src) != nil {
					return
				}
				a.sources[src.ID] = src
				continue
			}
			var j agentJob
			if json.Unmarshal(row, &j) != nil {
				return
			}
			switch j.State {
			case "running", "cancelling":
				j.State = "needs_review"
				j.Error = "执行中断，请核对执行器记录"
				if a.save(&j) != nil {
					return
				}
			case "committing":
				a.commit(&j)
			}
			a.jobs = append(a.jobs, &j)
		}
	}
	slices.SortFunc(a.jobs, func(x, y *agentJob) int { return x.Created.Compare(y.Created) })
	a.admin = cfg.Admin
	a.skillConfig = cfg.Skills
	for _, j := range a.jobs {
		a.scheduleNext(j)
	}
	a.client = socketClient(cfg.Socket)
	if filepath.IsAbs(cfg.CollectorSocket) {
		a.collector = socketClient(cfg.CollectorSocket)
	}
	a.start()
}
func socketClient(socket string) *http.Client {
	return &http.Client{Timeout: 3700 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}}
}

func (a *agentHub) rpc(path string, in, out any, timeout time.Duration) (int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	method := "POST"
	if in == nil {
		method = "GET"
	}
	body, e := json.Marshal(in)
	if e != nil {
		return 0, e
	}
	req, e := http.NewRequestWithContext(ctx, method, "http://worker/"+path, bytes.NewReader(body))
	if e != nil {
		return 0, e
	}
	req.Header.Set("Content-Type", "application/json")
	client := a.client
	if path == "collect" {
		client = a.collector
	}
	res, e := client.Do(req)
	if e != nil {
		return 0, e
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return res.StatusCode, fmt.Errorf("worker status %d", res.StatusCode)
	}
	if out == nil {
		return 200, nil
	}
	b, e := io.ReadAll(io.LimitReader(res.Body, 8<<20+1))
	if e != nil || len(b) > 8<<20 || !utf8.Valid(b) {
		return 200, fmt.Errorf("invalid output")
	}
	return 200, json.Unmarshal(b, out)
}
func (a *agentHub) caps() agentCaps {
	var c agentCaps
	if _, e := a.rpc("capabilities", nil, &c, 3*time.Second); e != nil || c.Revision == "" {
		return agentCaps{Reason: "执行器不可用或未提供资产版本"}
	}
	c.Available = true
	c.Collector = a.collector != nil
	return c
}

var agentLanguage = regexp.MustCompile("^[a-zA-Z]{2,8}(-[A-Za-z0-9]{1,8})*$")
var sourceID = regexp.MustCompile("^[a-zA-Z0-9_-]{1,64}$")

func (src agentSource) valid(c agentCaps) bool {
	if !c.Available || !sourceID.MatchString(src.ID) || strings.TrimSpace(src.Name) == "" || len(src.Name) > 200 || !slices.Contains(c.Profiles, src.Profile) || !slices.Contains(c.Templates, src.Template) || len(src.Skills) == 0 || len(src.Skills) > 8 || src.Vars.MaxPoints < 0 || src.Vars.MaxPoints > 50 || len(src.Vars.Language) > 32 || src.Vars.Language != "" && !agentLanguage.MatchString(src.Vars.Language) {
		return false
	}
	if src.ReviewProfile != "" && !slices.Contains(c.Profiles, src.ReviewProfile) || len(src.Specialists) > 8 {
		return false
	}
	for i, id := range src.Specialists {
		if !slices.Contains(c.Specialists, id) || slices.Contains(src.Specialists[:i], id) {
			return false
		}
	}
	for i, id := range src.Skills {
		if !slices.Contains(c.Skills, id) || slices.Contains(src.Skills[:i], id) {
			return false
		}
	}
	return true
}
func (a *agentHub) readText(id string) (string, string) {
	f, ok := a.db.GetFile(id)
	if !ok || !(strings.HasPrefix(f.MIME, "text/") || strings.HasSuffix(f.Filename, ".txt")) {
		return "", ""
	}
	path, e := security.SafeJoin(a.db.Layout().Root, f.RelativePath)
	if e != nil {
		return "", ""
	}
	file, e := os.Open(path)
	if e != nil {
		return "", ""
	}
	defer file.Close()
	b, e := io.ReadAll(io.LimitReader(file, agentTextLimit+1))
	if e != nil || len(b) > agentTextLimit || !utf8.Valid(b) || len(bytes.TrimSpace(b)) == 0 || bytes.IndexByte(b, 0) >= 0 {
		return "", ""
	}
	return string(b), fmt.Sprintf("%x", sha256.Sum256(b))
}
func agentErr(w http.ResponseWriter, status int, msg string) {
	writeError(w, domain.NewError("AGENT_REQUEST", status, false, msg, nil))
}
func (a *agentHub) handle(w http.ResponseWriter, r *http.Request) {
	p := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/v1/"), "/")
	get := r.Method == "GET"
	post := r.Method == "POST"
	if a.client == nil || r.Header.Get("X-LWT-Auth-User") != a.admin || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-LWT-Internal-Secret")), []byte(a.secret)) != 1 {
		if get && p[0] == "agent-capabilities" {
			writeJSON(w, 200, agentCaps{Reason: "智能归档未配置或当前用户无权限"})
			return
		}
		agentErr(w, 403, "需要已授权的宿主管理员会话")
		return
	}
	if p[0] == "agent-skills" {
		a.skillsAPI(w, r)
		return
	}
	if p[0] == "agent-collect" && post {
		a.collect(w, r)
		return
	}
	if p[0] == "agent-capabilities" && get {
		writeJSON(w, 200, a.caps())
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if get {
		if p[0] == "agent-sources" {
			list := []agentSource{}
			for _, src := range a.sources {
				list = append(list, src)
			}
			slices.SortFunc(list, func(x, y agentSource) int { return strings.Compare(x.ID, y.ID) })
			writeJSON(w, 200, map[string]any{"sources": list})
			return
		}
		if p[0] == "agent-jobs" {
			list := []agentJob{}
			for i := len(a.jobs) - 1; i >= 0; i-- {
				j := *a.jobs[i]
				j.Pending = nil
				if len(p) == 2 && p[1] == j.ID {
					writeJSON(w, 200, j)
					return
				}
				list = append(list, j)
			}
			if len(p) == 1 {
				writeJSON(w, 200, map[string]any{"jobs": list})
				return
			}
		}
		agentErr(w, 404, "记录不存在")
		return
	}
	if p[0] == "agent-sources" && ((post && len(p) == 1) || (r.Method == "PUT" && len(p) == 2)) {
		var src agentSource
		if decodeStrictJSON(r.Body, &src) != nil {
			agentErr(w, 400, "来源配置无效")
			return
		}
		old, exists := a.sources[src.ID]
		if post == exists || !post && (src.ID != p[1] || src.Revision != old.Revision) {
			agentErr(w, 409, "来源版本冲突，请刷新")
			return
		}
		if exists && !src.Enabled {
			src = old
			src.Enabled = false
		} else if !src.valid(a.caps()) {
			agentErr(w, 400, "执行器不可用或所选配置未获批准")
			return
		}
		src.Revision = old.Revision + 1
		b, _ := json.Marshal(src)
		if a.db.AgentPut("sources", src.ID, b) != nil {
			agentErr(w, 500, "保存来源失败")
			return
		}
		a.sources[src.ID] = src
		writeJSON(w, 200, src)
		return
	}
	if !post {
		writeMethodNotAllowed(w)
		return
	}
	var req agentRequest
	retry := ""
	preview := p[0] == "agent-sources" && len(p) == 3 && p[2] == "preview"
	switch {
	case preview || p[0] == "agent-jobs" && len(p) == 1:
		if decodeStrictJSON(r.Body, &req) != nil || preview && req.SourceID != p[1] {
			agentErr(w, 400, "归档请求无效")
			return
		}
	case p[0] == "agent-jobs" && len(p) == 3:
		for _, j := range a.jobs {
			if j.ID != p[1] {
				continue
			}
			if p[2] == "resolve" && j.State == "needs_review" {
				var confirmation struct {
					Checked bool `json:"checked"`
				}
				if decodeStrictJSON(r.Body, &confirmation) != nil || !confirmation.Checked {
					agentErr(w, 400, "请先核对执行器状态")
					return
				}
				if !a.transition(j, "cancelled", "已人工核对并关闭记录") {
					agentErr(w, 500, "关闭记录失败")
					return
				}
				writeJSON(w, 200, map[string]string{"state": j.State})
				return
			}
			if p[2] == "cancel" {
				a.cancel(w, j)
				return
			}
			if p[2] == "retry" && j.State == "failed" {
				if j.Pending != nil {
					a.commit(j)
					writeJSON(w, 200, map[string]string{"state": j.State})
					return
				}
				req = j.agentRequest
				retry = j.ID
				req.Key = "retry:" + j.ID
			}
			break
		}
		if retry == "" {
			agentErr(w, 409, "该任务不可重试")
			return
		}
	default:
		agentErr(w, 404, "未知操作")
		return
	}
	if !preview {
		if strings.TrimSpace(req.Key) == "" || len(req.Key) > 128 {
			agentErr(w, 400, "缺少幂等键")
			return
		}
		for _, j := range a.jobs {
			if j.Key == req.Key {
				if !reflect.DeepEqual(req, j.agentRequest) {
					agentErr(w, 409, "幂等键已用于其他请求")
					return
				}
				writeJSON(w, 202, map[string]string{"jobId": j.ID})
				return
			}
		}
	}
	if !req.validSeries() || len(req.RagKbID) > 160 {
		agentErr(w, 400, "周期参数或知识库标识无效")
		return
	}
	if req.RunAt != "" {
		due, e := time.Parse(time.RFC3339, req.RunAt)
		if e != nil || time.Until(due) > 30*24*time.Hour || retry == "" && time.Since(due) > time.Minute {
			agentErr(w, 400, "预约时间须在未来 30 天内")
			return
		}
	}
	src := a.sources[req.SourceID]
	if !src.Enabled || src.Revision != req.Revision {
		agentErr(w, 409, "来源已变更或停用")
		return
	}
	text, digest := a.input(req)
	if digest == "" {
		agentErr(w, 400, "请选择不超过 1 MiB 的 UTF-8 本地文本")
		return
	}
	c := a.caps()
	if !src.valid(c) {
		agentErr(w, 503, "执行器不可用或资产已撤销")
		return
	}
	fingerprint, _ := json.Marshal([]any{digest, c.Revision, src, req.Input, req.RunAt, req.RepeatHours, req.RepeatCount, req.RagKbID})
	pin := fmt.Sprintf("%x", sha256.Sum256(fingerprint))
	if !preview && req.Pin != pin {
		agentErr(w, 409, "材料或执行配置变化，请重新预览")
		return
	}
	if preview {
		writeJSON(w, 200, map[string]any{"snapshot": pin, "bytes": len(text), "profile": src.Profile, "skills": src.Skills, "promptTemplate": src.Template, "revision": c.Revision})
		return
	}
	for _, old := range a.jobs {
		if reflect.DeepEqual(old.Input, req.Input) && old.RagKbID == req.RagKbID && old.RunAt == req.RunAt && old.RepeatHours == req.RepeatHours && old.RepeatCount == req.RepeatCount && old.SourceID == src.ID && old.Revision == src.Revision && old.Digest == digest && old.Assets == c.Revision && slices.Contains([]string{"queued", "running", "succeeded", "needs_review"}, old.State) {
			writeJSON(w, 202, map[string]string{"jobId": old.ID})
			return
		}
	}
	pending := 0
	for _, job := range a.jobs {
		if job.State == "queued" {
			pending++
		}
	}
	if pending >= 50 {
		agentErr(w, 429, "待执行任务已达 50 个")
		return
	}
	j := &agentJob{agentRequest: req, ID: "agent-" + rand.Text(), Created: time.Now().UTC(), State: "queued", Snapshot: src, Digest: digest, Assets: c.Revision, RetryOf: retry}
	if a.save(j) != nil {
		agentErr(w, 500, "任务写入失败")
		return
	}
	a.jobs = append(a.jobs, j)
	a.start()
	writeJSON(w, 202, map[string]string{"jobId": j.ID})
}
