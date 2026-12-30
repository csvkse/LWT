package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

const (
	defaultOOPTimeoutSec     = 10
	maxOOPTimeoutSec         = 30
	defaultOOPMaxOutputBytes = 1 * 1024 * 1024 // 1 MiB
	maxOOPMaxOutputBytes     = 4 * 1024 * 1024 // 4 MiB
	oopMaxStderrBytes        = 4096
)

// OutOfProcessAllowlist is the local-admin-only manifest stored at
// stateDir/adapters/allowlist.json. Web clients can NEVER write or edit this file.
type OutOfProcessAllowlist struct {
	SchemaVersion int                               `json:"schemaVersion"`
	Adapters      map[string]OutOfProcessAllowEntry `json:"adapters"`
}

// OutOfProcessAllowEntry binds a logical adapterId to a fixed absolute executable path.
type OutOfProcessAllowEntry struct {
	Executable     string   `json:"executable"`
	Args           []string `json:"args,omitempty"`
	TimeoutSec     int      `json:"timeoutSec,omitempty"`
	MaxOutputBytes int64    `json:"maxOutputBytes,omitempty"`
	AllowedHosts   []string `json:"allowedHosts,omitempty"`
}

// LoadOutOfProcessAllowlist reads stateDir/adapters/allowlist.json.
// Missing file returns an empty allowlist (all out-of-process adapters disabled).
func LoadOutOfProcessAllowlist(adaptersDir string) (OutOfProcessAllowlist, error) {
	empty := OutOfProcessAllowlist{
		SchemaVersion: 1,
		Adapters:      map[string]OutOfProcessAllowEntry{},
	}
	if strings.TrimSpace(adaptersDir) == "" {
		return empty, nil
	}
	p, err := security.SafeJoin(adaptersDir, "allowlist.json")
	if err != nil {
		return empty, err
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		if os.IsNotExist(err) {
			return empty, nil
		}
		return empty, err
	}
	var list OutOfProcessAllowlist
	if err := json.Unmarshal(raw, &list); err != nil {
		return empty, domain.ErrBadRequest("INVALID_ADAPTER_ALLOWLIST", "本地管理员进程外适配器白名单 allowlist.json 格式非法")
	}
	if list.SchemaVersion != 1 {
		return empty, domain.ErrBadRequest("INVALID_ADAPTER_ALLOWLIST", "allowlist.json 仅支持 schemaVersion=1")
	}
	if list.Adapters == nil {
		list.Adapters = map[string]OutOfProcessAllowEntry{}
	}
	return list, nil
}

// ListAllowedOutOfProcessAdapters returns only sorted adapter IDs (never exposing filesystem paths).
func ListAllowedOutOfProcessAdapters(adaptersDir string) []string {
	list, err := LoadOutOfProcessAllowlist(adaptersDir)
	if err != nil || len(list.Adapters) == 0 {
		return nil
	}
	ids := make([]string, 0, len(list.Adapters))
	for id := range list.Adapters {
		if validSourceIDRe.MatchString(id) {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	return ids
}

type oopRequest struct {
	Op         string              `json:"op"` // health, search, detail, resolve
	SourceID   string              `json:"sourceId"`
	Query      *domain.SearchQuery `json:"query,omitempty"`
	Cursor     string              `json:"cursor,omitempty"`
	ExternalID string              `json:"externalId,omitempty"`
	FormatID   string              `json:"formatId,omitempty"`
}

type oopResponse struct {
	OK     bool                 `json:"ok"`
	Error  string               `json:"error,omitempty"`
	Health *domain.HealthStatus `json:"health,omitempty"`
	Search *domain.SearchPage   `json:"search,omitempty"`
	Detail *domain.Resource     `json:"detail,omitempty"`
	Plan   *domain.DownloadPlan `json:"plan,omitempty"`
}

// OutOfProcessProvider invokes a local-admin-preconfigured fixed executable
// over stdin/stdout JSON with strict timeout, output caps, and download policy enforcement.
type OutOfProcessProvider struct {
	cfg       domain.SourceConfig
	rc        RuntimeContext
	adapterID string
}

func NewOutOfProcessProvider(cfg domain.SourceConfig, rc RuntimeContext) (Provider, error) {
	adapterID := strings.TrimSpace(cfg.Options["adapterId"])
	if !validSourceIDRe.MatchString(adapterID) {
		return nil, domain.ErrBadRequest("INVALID_ADAPTER_ID", "缺少合法的 options.adapterId")
	}
	return &OutOfProcessProvider{
		cfg:       cfg,
		rc:        rc,
		adapterID: adapterID,
	}, nil
}

func (p *OutOfProcessProvider) Info() domain.ProviderInfo {
	return domain.ProviderInfo{
		ID:            p.cfg.ID,
		Name:          p.cfg.Name,
		Description:   p.cfg.Description,
		Adapter:       p.cfg.Adapter,
		Enabled:       p.cfg.Enabled,
		Builtin:       p.cfg.Builtin,
		ResourceTypes: p.cfg.ResourceTypes,
		Capabilities:  p.cfg.Capabilities,
		RightsStatus:  p.cfg.RightsStatus,
		License:       p.cfg.License,
		Limits:        p.cfg.Limits.WithDefaults(),
		AllowedHosts:  p.cfg.AllowedHosts,
	}
}

func (p *OutOfProcessProvider) resolveAllowEntry() (OutOfProcessAllowEntry, string, error) {
	list, err := LoadOutOfProcessAllowlist(p.rc.Layout.Adapters)
	if err != nil {
		return OutOfProcessAllowEntry{}, "", err
	}
	entry, ok := list.Adapters[p.adapterID]
	if !ok {
		return OutOfProcessAllowEntry{}, "", domain.ErrForbidden("OUT_OF_PROCESS_NOT_ALLOWED",
			fmt.Sprintf("进程外适配器 %q 未在本地管理员 allowlist.json 中预配置，拒绝执行", p.adapterID))
	}
	execPath := strings.TrimSpace(entry.Executable)
	if execPath == "" || !filepath.IsAbs(execPath) {
		return OutOfProcessAllowEntry{}, "", domain.ErrForbidden("INVALID_ADAPTER_EXECUTABLE",
			"进程外适配器可执行文件必须为本地管理员预配置的绝对路径")
	}
	resolved, err := filepath.EvalSymlinks(execPath)
	if err != nil {
		return OutOfProcessAllowEntry{}, "", domain.ErrForbidden("INVALID_ADAPTER_EXECUTABLE",
			"进程外适配器可执行文件不存在或符号链接不可解析")
	}
	info, err := os.Stat(resolved)
	if err != nil || info.IsDir() {
		return OutOfProcessAllowEntry{}, "", domain.ErrForbidden("INVALID_ADAPTER_EXECUTABLE",
			"进程外适配器目标不是可执行文件")
	}
	return entry, resolved, nil
}

type boundedBuffer struct {
	buf      bytes.Buffer
	limit    int64
	exceeded bool
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	rem := b.limit - int64(b.buf.Len())
	if rem <= 0 {
		b.exceeded = true
		return 0, errors.New("output limit exceeded")
	}
	if int64(len(p)) > rem {
		_, _ = b.buf.Write(p[:rem])
		b.exceeded = true
		return int(rem), errors.New("output limit exceeded")
	}
	return b.buf.Write(p)
}

func (p *OutOfProcessProvider) invoke(ctx context.Context, req oopRequest) (oopResponse, OutOfProcessAllowEntry, error) {
	entry, resolvedExec, err := p.resolveAllowEntry()
	if err != nil {
		return oopResponse{}, OutOfProcessAllowEntry{}, err
	}

	timeoutSec := entry.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = defaultOOPTimeoutSec
	}
	if timeoutSec > maxOOPTimeoutSec {
		timeoutSec = maxOOPTimeoutSec
	}
	if p.cfg.Limits.TimeoutSec > 0 && p.cfg.Limits.TimeoutSec < timeoutSec {
		timeoutSec = p.cfg.Limits.TimeoutSec
	}

	maxOut := entry.MaxOutputBytes
	if maxOut <= 0 {
		maxOut = defaultOOPMaxOutputBytes
	}
	if maxOut > maxOOPMaxOutputBytes {
		maxOut = maxOOPMaxOutputBytes
	}

	req.SourceID = p.cfg.ID
	inBytes, err := json.Marshal(req)
	if err != nil {
		return oopResponse{}, entry, err
	}

	tCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
	defer cancel()

	// Execute fixed binary directly without any shell interpolation.
	cmd := exec.CommandContext(tCtx, resolvedExec, entry.Args...)
	cmd.Stdin = bytes.NewReader(inBytes)
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"LANG=C.UTF-8",
		"LC_ALL=C.UTF-8",
	}

	stdout := &boundedBuffer{limit: maxOut}
	stderr := &boundedBuffer{limit: oopMaxStderrBytes}
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	runErr := cmd.Run()
	if stdout.exceeded {
		return oopResponse{}, entry, domain.ErrUpstream("ADAPTER_OUTPUT_TOO_LARGE",
			fmt.Sprintf("进程外适配器输出超过 %d 字节上限", maxOut), false, nil)
	}
	if errors.Is(tCtx.Err(), context.DeadlineExceeded) {
		return oopResponse{}, entry, domain.ErrUpstream("ADAPTER_TIMEOUT",
			fmt.Sprintf("进程外适配器执行超时（%d 秒）", timeoutSec), true, tCtx.Err())
	}
	if runErr != nil {
		msg := strings.TrimSpace(security.RedactText(stderr.buf.String()))
		if msg == "" {
			msg = "进程外适配器非零退出"
		}
		return oopResponse{}, entry, domain.ErrUpstream("ADAPTER_EXEC_FAILED", msg, true, runErr)
	}

	var resp oopResponse
	if err := json.Unmarshal(stdout.buf.Bytes(), &resp); err != nil {
		return oopResponse{}, entry, domain.ErrUpstream("ADAPTER_INVALID_JSON", "进程外适配器返回非合法 JSON", false, err)
	}
	if !resp.OK {
		msg := strings.TrimSpace(security.RedactText(resp.Error))
		if msg == "" {
			msg = "进程外适配器返回失败"
		}
		return oopResponse{}, entry, domain.ErrUpstream("ADAPTER_ERROR", msg, false, nil)
	}
	return resp, entry, nil
}

func (p *OutOfProcessProvider) normalizeResource(r domain.Resource) domain.Resource {
	r.SourceID = p.cfg.ID
	if r.ExternalID == "" {
		r.ExternalID = r.ID
	}
	r.ID = MakeResourceID(p.cfg.ID, r.ExternalID)
	if r.Type == "" && len(p.cfg.ResourceTypes) > 0 {
		r.Type = p.cfg.ResourceTypes[0]
	}
	if r.RightsStatus == "" {
		r.RightsStatus = p.cfg.RightsStatus
		if r.RightsStatus == "" {
			r.RightsStatus = domain.RightsUnknown
		}
	}
	if len(r.Capabilities) == 0 {
		r.Capabilities = p.cfg.Capabilities
	}
	if r.GroupKey == "" {
		r.GroupKey = MakeGroupKey(r.Title, r.Authors, r.Edition)
	}
	return r
}

func (p *OutOfProcessProvider) Search(ctx context.Context, query domain.SearchQuery, cursor string) (domain.SearchPage, error) {
	resp, _, err := p.invoke(ctx, oopRequest{
		Op:     "search",
		Query:  &query,
		Cursor: cursor,
	})
	if err != nil {
		return domain.SearchPage{}, err
	}
	if resp.Search == nil {
		return domain.SearchPage{Items: []domain.Resource{}}, nil
	}
	out := *resp.Search
	for i := range out.Items {
		out.Items[i] = p.normalizeResource(out.Items[i])
	}
	return out, nil
}

func (p *OutOfProcessProvider) Detail(ctx context.Context, externalID string) (domain.Resource, error) {
	resp, _, err := p.invoke(ctx, oopRequest{
		Op:         "detail",
		ExternalID: externalID,
	})
	if err != nil {
		return domain.Resource{}, err
	}
	if resp.Detail == nil {
		return domain.Resource{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "进程外适配器未返回资源详情")
	}
	return p.normalizeResource(*resp.Detail), nil
}

func (p *OutOfProcessProvider) Resolve(ctx context.Context, externalID string, formatID string) (domain.DownloadPlan, error) {
	resp, entry, err := p.invoke(ctx, oopRequest{
		Op:         "resolve",
		ExternalID: externalID,
		FormatID:   formatID,
	})
	if err != nil {
		return domain.DownloadPlan{}, err
	}
	if resp.Plan == nil {
		return domain.DownloadPlan{}, domain.ErrNotFound("PLAN_NOT_FOUND", "进程外适配器未返回下载计划")
	}
	plan := *resp.Plan
	plan.Filename = security.SanitizeFilename(plan.Filename)
	if plan.Filename == "" {
		plan.Filename = security.SanitizeFilename(externalID + ".txt")
	}
	maxFile := p.cfg.Limits.WithDefaults().MaxFileBytes
	if plan.MaxBytes <= 0 || plan.MaxBytes > maxFile {
		plan.MaxBytes = maxFile
	}

	// Enforce network & path download security policies strictly.
	switch plan.Kind {
	case "local-file":
		return domain.DownloadPlan{}, domain.ErrForbidden("OUT_OF_PROCESS_LOCAL_PATH_FORBIDDEN",
			"进程外适配器禁止返回本地文件路径下载计划")
	case "http":
		allowed := effectiveOOPAllowedHosts(p.cfg.AllowedHosts, entry.AllowedHosts)
		if len(allowed) == 0 {
			return domain.DownloadPlan{}, domain.ErrForbidden("MISSING_ALLOWED_HOSTS",
				"进程外适配器 HTTP 下载计划必须声明显式 allowedHosts")
		}
		policy := security.NetworkPolicy{
			AllowedHosts:          allowed,
			AllowHTTPForTest:      p.rc.AllowHTTPForTest,
			AllowPrivateIPForTest: p.rc.AllowPrivateIPForTest,
		}
		if _, err := security.ValidateURL(plan.URL, policy); err != nil {
			return domain.DownloadPlan{}, err
		}
		plan.AllowedHosts = allowed
	case "inline-text":
		maxOut := entry.MaxOutputBytes
		if maxOut <= 0 {
			maxOut = defaultOOPMaxOutputBytes
		}
		if int64(len(plan.InlineText)) > maxOut {
			return domain.DownloadPlan{}, domain.ErrUpstream("ADAPTER_OUTPUT_TOO_LARGE", "内联文本超出适配器输出上限", false, nil)
		}
	default:
		return domain.DownloadPlan{}, domain.ErrBadRequest("UNSUPPORTED_PLAN", "进程外适配器返回了不支持的下载计划类型")
	}
	return plan, nil
}

func (p *OutOfProcessProvider) HealthCheck(ctx context.Context) domain.HealthStatus {
	start := time.Now()
	resp, _, err := p.invoke(ctx, oopRequest{Op: "health"})
	if err != nil {
		return domain.HealthStatus{
			Healthy:   false,
			Status:    "error",
			Message:   err.Error(),
			LatencyMs: time.Since(start).Milliseconds(),
			CheckedAt: time.Now().UTC(),
		}
	}
	if resp.Health != nil {
		hc := *resp.Health
		hc.LatencyMs = time.Since(start).Milliseconds()
		if hc.CheckedAt.IsZero() {
			hc.CheckedAt = time.Now().UTC()
		}
		return hc
	}
	return domain.HealthStatus{
		Healthy:   true,
		Status:    "ok",
		Message:   "进程外适配器就绪",
		LatencyMs: time.Since(start).Milliseconds(),
		CheckedAt: time.Now().UTC(),
	}
}

func effectiveOOPAllowedHosts(cfgHosts, entryHosts []string) []string {
	if len(entryHosts) == 0 {
		return cfgHosts
	}
	if len(cfgHosts) == 0 {
		return entryHosts
	}
	set := make(map[string]bool, len(entryHosts))
	for _, h := range entryHosts {
		set[strings.ToLower(strings.TrimSpace(h))] = true
	}
	var out []string
	for _, h := range cfgHosts {
		lh := strings.ToLower(strings.TrimSpace(h))
		if set[lh] {
			out = append(out, lh)
		}
	}
	return out
}
