package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

type gitTreeIndex struct {
	TreeSHA   string             `json:"treeSha"`
	Truncated bool               `json:"truncated"`
	SyncedAt  time.Time          `json:"syncedAt"`
	Entries   []gitTreeIndexItem `json:"entries"`
}

type gitTreeIndexItem struct {
	Path     string `json:"path"`
	Title    string `json:"title"`
	Category string `json:"category"`
	Size     int64  `json:"size"`
	BlobSHA  string `json:"blobSha"`
}

type gitTreeNode struct {
	Path string `json:"path"`
	Type string `json:"type"`
	SHA  string `json:"sha"`
	Size int64  `json:"size"`
}

type gitTreePayload struct {
	SHA       string        `json:"sha"`
	Truncated bool          `json:"truncated"`
	Tree      []gitTreeNode `json:"tree"`
}

type GitTreeProvider struct {
	cfg    domain.SourceConfig
	rc     RuntimeContext
	client *http.Client

	mu    sync.RWMutex
	index *gitTreeIndex
}

func NewGitTreeProvider(cfg domain.SourceConfig, rc RuntimeContext) (Provider, error) {
	p := &GitTreeProvider{
		cfg:    cfg,
		rc:     rc,
		client: rc.NewHTTPClient(cfg),
	}
	_ = p.loadIndexFromDisk()
	return p, nil
}

func (p *GitTreeProvider) Info() domain.ProviderInfo {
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

func (p *GitTreeProvider) indexPath() (string, error) {
	if p.rc.Layout.Indexes == "" {
		return "", fmt.Errorf("indexes directory not configured")
	}
	return security.SafeJoin(p.rc.Layout.Indexes, p.cfg.ID+".index.json")
}

func (p *GitTreeProvider) loadIndexFromDisk() error {
	idxPath, err := p.indexPath()
	if err != nil {
		return err
	}
	raw, err := os.ReadFile(idxPath)
	if err != nil {
		return err
	}
	var idx gitTreeIndex
	if err := json.Unmarshal(raw, &idx); err != nil {
		return err
	}
	p.mu.Lock()
	p.index = &idx
	p.mu.Unlock()
	return nil
}

func (p *GitTreeProvider) fetchTree(ctx context.Context, reqURL string) (gitTreePayload, error) {
	limits := p.cfg.Limits.WithDefaults()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return gitTreePayload{}, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "LWT-ResourceHub/0.2")
	for k, v := range p.cfg.Headers {
		if strings.TrimSpace(k) != "" && strings.TrimSpace(v) != "" {
			req.Header.Set(k, v)
		}
	}
	if req.Header.Get("Authorization") == "" && req.URL != nil && strings.EqualFold(req.URL.Hostname(), "api.github.com") {
		if tok := strings.TrimSpace(os.Getenv("GITHUB_TOKEN")); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		} else if tok := strings.TrimSpace(os.Getenv("GH_TOKEN")); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}

	resp, err := p.client.Do(req)
	if err != nil {
		return gitTreePayload{}, domain.ErrUpstream("GIT_TREE_FETCH_FAILED", "拉取 Git 目录树失败", true, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusForbidden && (resp.Header.Get("X-RateLimit-Remaining") == "0" || resp.Header.Get("Retry-After") != "") {
			return gitTreePayload{}, domain.ErrUpstream("GIT_TREE_RATE_LIMITED",
				"GitHub API 匿名配额已耗尽（HTTP 403），请稍后重试或配置 GITHUB_TOKEN", true, nil)
		}
		return gitTreePayload{}, domain.ErrUpstream("GIT_TREE_HTTP_ERROR",
			fmt.Sprintf("Git 目录树接口返回 HTTP %d", resp.StatusCode), resp.StatusCode >= 500 || resp.StatusCode == 429, nil)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, limits.MaxResponseBytes+1))
	if err != nil {
		return gitTreePayload{}, domain.ErrUpstream("GIT_TREE_READ_FAILED", "读取 Git 目录树响应失败", true, err)
	}
	if int64(len(body)) > limits.MaxResponseBytes {
		return gitTreePayload{}, domain.ErrUpstream("RESPONSE_TOO_LARGE", "Git 目录树响应超出大小限制", false, nil)
	}

	var payload gitTreePayload
	if err := json.Unmarshal(body, &payload); err != nil {
		return gitTreePayload{}, domain.ErrUpstream("GIT_TREE_DECODE_FAILED", "解析 Git 目录树 JSON 失败", false, err)
	}
	return payload, nil
}

func (p *GitTreeProvider) subtreeBasePath() string {
	// Derive "/repos/{owner}/{repo}/git/trees" from cfg.Path like "/repos/{owner}/{repo}/git/trees/master".
	clean := strings.TrimRight(p.cfg.Path, "/")
	if idx := strings.LastIndex(clean, "/"); idx > 0 {
		return clean[:idx]
	}
	return clean
}

// walkSubtrees resolves a truncated recursive Git tree by fetching the non-recursive root tree
// and boundedly traversing subtrees so large repositories (like daizhige) do not silently lose entries.
func (p *GitTreeProvider) walkSubtrees(ctx context.Context, exts map[string]bool) ([]gitTreeIndexItem, bool, int, error) {
	maxSubtrees := 64
	if raw := p.cfg.Options["maxSubtrees"]; raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 && n <= 256 {
			maxSubtrees = n
		}
	}
	maxDepth := 4
	if raw := p.cfg.Options["maxDepth"]; raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 && n <= 8 {
			maxDepth = n
		}
	}

	rootURL, err := BuildEncodedQueryURL(p.cfg.BaseURL, p.cfg.Path, nil, nil)
	if err != nil {
		return nil, true, 0, err
	}
	rootTree, err := p.fetchTree(ctx, rootURL)
	if err != nil {
		return nil, true, 0, err
	}

	type queueItem struct {
		sha    string
		prefix string
		depth  int
	}
	seen := make(map[string]bool)
	items := make([]gitTreeIndexItem, 0, 256)
	appendBlob := func(fullPath string, node gitTreeNode) {
		if seen[fullPath] {
			return
		}
		if len(exts) > 0 && !hasAllowedExt(fullPath, exts) {
			return
		}
		seen[fullPath] = true
		base := path.Base(fullPath)
		title := strings.TrimSuffix(base, path.Ext(base))
		cat := path.Dir(fullPath)
		if cat == "." {
			cat = ""
		}
		items = append(items, gitTreeIndexItem{
			Path:     fullPath,
			Title:    title,
			Category: cat,
			Size:     node.Size,
			BlobSHA:  node.SHA,
		})
	}

	queue := make([]queueItem, 0, 32)
	for _, node := range rootTree.Tree {
		switch node.Type {
		case "blob":
			appendBlob(node.Path, node)
		case "tree":
			if node.SHA != "" {
				queue = append(queue, queueItem{sha: node.SHA, prefix: node.Path, depth: 1})
			}
		}
	}

	baseTreePath := p.subtreeBasePath()
	fetchedSubtrees := 0
	stillTruncated := false

	for len(queue) > 0 {
		if err := ctx.Err(); err != nil {
			return items, true, fetchedSubtrees, err
		}
		if fetchedSubtrees >= maxSubtrees {
			stillTruncated = true
			break
		}
		cur := queue[0]
		queue = queue[1:]
		fetchedSubtrees++

		subPath := baseTreePath + "/" + url.PathEscape(cur.sha)
		recURL, err := BuildEncodedQueryURL(p.cfg.BaseURL, subPath, map[string]string{"recursive": "1"}, nil)
		if err != nil {
			stillTruncated = true
			continue
		}
		subPayload, err := p.fetchTree(ctx, recURL)
		if err != nil {
			stillTruncated = true
			continue
		}

		if !subPayload.Truncated {
			for _, node := range subPayload.Tree {
				if node.Type != "blob" {
					continue
				}
				fullPath := cur.prefix + "/" + node.Path
				appendBlob(fullPath, node)
			}
			continue
		}

		// Subtree itself is truncated: if depth budget remains, fetch non-recursive children.
		if cur.depth >= maxDepth {
			stillTruncated = true
			for _, node := range subPayload.Tree {
				if node.Type == "blob" {
					appendBlob(cur.prefix+"/"+node.Path, node)
				}
			}
			continue
		}

		nonRecURL, err := BuildEncodedQueryURL(p.cfg.BaseURL, subPath, nil, nil)
		if err != nil {
			stillTruncated = true
			continue
		}
		flatPayload, err := p.fetchTree(ctx, nonRecURL)
		if err != nil {
			stillTruncated = true
			continue
		}
		for _, node := range flatPayload.Tree {
			fullPath := cur.prefix + "/" + node.Path
			switch node.Type {
			case "blob":
				appendBlob(fullPath, node)
			case "tree":
				if node.SHA != "" {
					queue = append(queue, queueItem{sha: node.SHA, prefix: fullPath, depth: cur.depth + 1})
				}
			}
		}
	}

	return items, stillTruncated, fetchedSubtrees, nil
}

func (p *GitTreeProvider) Sync(ctx context.Context) (domain.SyncResult, error) {
	reqURL, err := BuildEncodedQueryURL(p.cfg.BaseURL, p.cfg.Path, p.cfg.Query, nil)
	if err != nil {
		return domain.SyncResult{}, domain.ErrBadRequest("INVALID_SOURCE_URL", err.Error())
	}

	payload, err := p.fetchTree(ctx, reqURL)
	if err != nil {
		return domain.SyncResult{}, err
	}

	p.mu.RLock()
	prevSHA := ""
	prevTruncated := false
	if p.index != nil {
		prevSHA = p.index.TreeSHA
		prevTruncated = p.index.Truncated
	}
	p.mu.RUnlock()

	if prevSHA != "" && payload.SHA != "" && prevSHA == payload.SHA && !prevTruncated {
		p.mu.RLock()
		count := len(p.index.Entries)
		p.mu.RUnlock()
		return domain.SyncResult{
			ProviderID:  p.cfg.ID,
			TreeSHA:     payload.SHA,
			ItemCount:   count,
			Truncated:   false,
			Updated:     false,
			SyncedAt:    time.Now().UTC(),
			Description: "树 SHA 未变化，跳过全量重建",
		}, nil
	}

	exts := parseExtensions(p.cfg.Options["extensions"])
	var items []gitTreeIndexItem
	finalTruncated := payload.Truncated
	subtreeCount := 0

	if payload.Truncated {
		walked, stillTrunc, count, werr := p.walkSubtrees(ctx, exts)
		if werr == nil && len(walked) > 0 {
			items = walked
			finalTruncated = stillTrunc
			subtreeCount = count
		}
	}

	if len(items) == 0 {
		items = make([]gitTreeIndexItem, 0, len(payload.Tree))
		for _, node := range payload.Tree {
			if node.Type != "blob" {
				continue
			}
			if len(exts) > 0 && !hasAllowedExt(node.Path, exts) {
				continue
			}
			base := path.Base(node.Path)
			title := strings.TrimSuffix(base, path.Ext(base))
			cat := path.Dir(node.Path)
			if cat == "." {
				cat = ""
			}
			items = append(items, gitTreeIndexItem{
				Path:     node.Path,
				Title:    title,
				Category: cat,
				Size:     node.Size,
				BlobSHA:  node.SHA,
			})
		}
	}

	newIdx := &gitTreeIndex{
		TreeSHA:   payload.SHA,
		Truncated: finalTruncated,
		SyncedAt:  time.Now().UTC(),
		Entries:   items,
	}

	// Atomically write index to disk before swapping in memory.
	if idxPath, err := p.indexPath(); err == nil {
		encoded, err := json.Marshal(newIdx)
		if err != nil {
			return domain.SyncResult{}, err
		}
		tmp := idxPath + ".tmp"
		if err := os.WriteFile(tmp, encoded, 0o600); err != nil {
			return domain.SyncResult{}, err
		}
		if err := os.Rename(tmp, idxPath); err != nil {
			_ = os.Remove(tmp)
			return domain.SyncResult{}, err
		}
	}

	p.mu.Lock()
	p.index = newIdx
	p.mu.Unlock()

	desc := fmt.Sprintf("索引已更新，共 %d 条目", len(items))
	if subtreeCount > 0 {
		desc += fmt.Sprintf("（上游截断后已按子树分段补全 %d 个子树）", subtreeCount)
	}
	if finalTruncated {
		desc += "（注意：仍存在受限截断，目录可能不完整）"
	}
	return domain.SyncResult{
		ProviderID:  p.cfg.ID,
		TreeSHA:     payload.SHA,
		ItemCount:   len(items),
		Truncated:   finalTruncated,
		Updated:     true,
		SyncedAt:    newIdx.SyncedAt,
		Description: desc,
	}, nil
}

func (p *GitTreeProvider) Search(ctx context.Context, query domain.SearchQuery, cursor string) (domain.SearchPage, error) {
	p.mu.RLock()
	idx := p.index
	p.mu.RUnlock()

	if idx == nil {
		if _, err := p.Sync(ctx); err != nil {
			return domain.SearchPage{}, err
		}
		p.mu.RLock()
		idx = p.index
		p.mu.RUnlock()
	}
	if idx == nil {
		return domain.SearchPage{Items: []domain.Resource{}}, nil
	}

	kw := strings.ToLower(strings.TrimSpace(query.Keyword))
	offset, _ := strconv.Atoi(cursor)
	if offset < 0 {
		offset = 0
	}
	limit := query.Limit
	if limit <= 0 || limit > 100 {
		limit = 20
	}

	var matched []domain.Resource
	for _, entry := range idx.Entries {
		if kw != "" {
			haystack := strings.ToLower(entry.Title + " " + entry.Category + " " + entry.Path)
			if !strings.Contains(haystack, kw) {
				continue
			}
		}
		if query.Format != "" && !strings.EqualFold(query.Format, "txt") {
			ext := strings.TrimPrefix(strings.ToLower(path.Ext(entry.Path)), ".")
			if ext != strings.ToLower(query.Format) {
				continue
			}
		}
		matched = append(matched, p.toResource(entry))
	}

	total := len(matched)
	if offset >= total {
		return domain.SearchPage{Items: []domain.Resource{}, Total: total}, nil
	}
	end := offset + limit
	nextCursor := ""
	if end < total {
		nextCursor = strconv.Itoa(end)
	} else {
		end = total
	}
	return domain.SearchPage{
		Items:      matched[offset:end],
		NextCursor: nextCursor,
		Total:      total,
	}, nil
}

func (p *GitTreeProvider) Detail(ctx context.Context, externalID string) (domain.Resource, error) {
	p.mu.RLock()
	idx := p.index
	p.mu.RUnlock()
	if idx == nil {
		if _, err := p.Sync(ctx); err != nil {
			return domain.Resource{}, err
		}
		p.mu.RLock()
		idx = p.index
		p.mu.RUnlock()
	}
	for _, e := range idx.Entries {
		if e.Path == externalID {
			return p.toResource(e), nil
		}
	}
	return domain.Resource{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "在 Git 目录索引中未找到该条目")
}

func (p *GitTreeProvider) Resolve(ctx context.Context, externalID string, formatID string) (domain.DownloadPlan, error) {
	res, err := p.Detail(ctx, externalID)
	if err != nil {
		return domain.DownloadPlan{}, err
	}
	rawBase := strings.TrimRight(p.cfg.Options["rawBaseUrl"], "/")
	if rawBase == "" {
		rawBase = strings.TrimRight(p.cfg.BaseURL, "/")
	}
	rawURL := rawBase + "/" + encodeURLPathSegments(externalID)
	policy := security.NetworkPolicy{
		AllowedHosts:          p.cfg.AllowedHosts,
		AllowHTTPForTest:      p.rc.AllowHTTPForTest,
		AllowPrivateIPForTest: p.rc.AllowPrivateIPForTest,
	}
	if _, err := security.ValidateURL(rawURL, policy); err != nil {
		return domain.DownloadPlan{}, err
	}
	var expectedSize int64
	if len(res.Formats) > 0 {
		expectedSize = res.Formats[0].Size
	}
	filename := security.SanitizeFilename(path.Base(externalID))
	return domain.DownloadPlan{
		Kind:         "http",
		URL:          rawURL,
		Headers:      p.cfg.Headers,
		AllowedHosts: p.cfg.AllowedHosts,
		Filename:     filename,
		MIME:         "text/plain",
		ExpectedSize: expectedSize,
		MaxBytes:     p.cfg.Limits.WithDefaults().MaxFileBytes,
	}, nil
}

func (p *GitTreeProvider) HealthCheck(ctx context.Context) domain.HealthStatus {
	start := time.Now()
	p.mu.RLock()
	hasIdx := p.index != nil && len(p.index.Entries) > 0
	count := 0
	if p.index != nil {
		count = len(p.index.Entries)
	}
	p.mu.RUnlock()

	if hasIdx {
		return domain.HealthStatus{
			Healthy:   true,
			Status:    "ok",
			Message:   fmt.Sprintf("本地索引就绪（%d 条目）", count),
			LatencyMs: time.Since(start).Milliseconds(),
			CheckedAt: time.Now().UTC(),
		}
	}
	res, err := p.Sync(ctx)
	if err != nil {
		return domain.HealthStatus{
			Healthy:   false,
			Status:    "error",
			Message:   err.Error(),
			LatencyMs: time.Since(start).Milliseconds(),
			CheckedAt: time.Now().UTC(),
		}
	}
	return domain.HealthStatus{
		Healthy:   true,
		Status:    "ok",
		Message:   res.Description,
		LatencyMs: time.Since(start).Milliseconds(),
		CheckedAt: time.Now().UTC(),
	}
}

func (p *GitTreeProvider) toResource(e gitTreeIndexItem) domain.Resource {
	resType := "ancient-book"
	if len(p.cfg.ResourceTypes) > 0 {
		resType = p.cfg.ResourceTypes[0]
	}
	detailBase := strings.TrimRight(p.cfg.Options["detailBaseUrl"], "/")
	detailURL := ""
	if detailBase != "" {
		detailURL = detailBase + "/" + encodeURLPathSegments(e.Path)
	}
	lang := p.cfg.Options["language"]
	if lang == "" {
		lang = "zh"
	}
	return domain.Resource{
		ID:         MakeResourceID(p.cfg.ID, e.Path),
		SourceID:   p.cfg.ID,
		ExternalID: e.Path,
		Type:       resType,
		Title:      e.Title,
		Authors:    []string{},
		Language:   lang,
		Edition:    e.Category,
		GroupKey:   MakeGroupKey(e.Title, nil, e.Category),
		DetailURL:  detailURL,
		Formats: []domain.Format{
			{
				FormatID:     "txt",
				Label:        "TXT 原文",
				MIME:         "text/plain",
				Size:         e.Size,
				Downloadable: true,
				Previewable:  true,
			},
		},
		RightsStatus: p.cfg.RightsStatus,
		License:      p.cfg.License,
		Capabilities: p.cfg.Capabilities,
		Metadata: map[string]string{
			"path":     e.Path,
			"category": e.Category,
			"blobSha":  e.BlobSHA,
		},
	}
}

func parseExtensions(raw string) map[string]bool {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	out := make(map[string]bool)
	for _, part := range strings.Split(raw, ",") {
		ext := strings.ToLower(strings.TrimSpace(part))
		if ext == "" {
			continue
		}
		if !strings.HasPrefix(ext, ".") {
			ext = "." + ext
		}
		out[ext] = true
	}
	return out
}

func hasAllowedExt(p string, exts map[string]bool) bool {
	return exts[strings.ToLower(filepath.Ext(p))]
}

func encodeURLPathSegments(p string) string {
	parts := strings.Split(strings.TrimLeft(p, "/"), "/")
	for i, seg := range parts {
		parts[i] = url.PathEscape(seg)
	}
	return strings.Join(parts, "/")
}
