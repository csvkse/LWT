package integrations

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/processor"
	"linuxwebtool.local/resource-hub/internal/provider"
	"linuxwebtool.local/resource-hub/internal/search"
	"linuxwebtool.local/resource-hub/internal/security"
	"linuxwebtool.local/resource-hub/internal/storage"
)

// CapabilityEntry honestly describes local vs same-origin sibling-plugin P3 integration readiness.
type CapabilityEntry struct {
	ID                    string   `json:"id"`
	Name                  string   `json:"name"`
	Enabled               bool     `json:"enabled"`
	HostContractAvailable bool     `json:"hostContractAvailable"`
	Mode                  string   `json:"mode"` // "standard-interface", "same-origin-host-session", "local-admin-allowlist"
	Endpoint              string   `json:"endpoint,omitempty"`
	AllowedAdapters       []string `json:"allowedAdapters,omitempty"`
	Description           string   `json:"description"`
}

// ListCapabilities returns honest v0.3 integration status based on real sibling plugin contracts
// and local-admin-preconfigured out-of-process adapters.
func ListCapabilities(settings domain.AppSettings, adaptersDir string) []CapabilityEntry {
	oopIDs := provider.ListAllowedOutOfProcessAdapters(adaptersDir)
	oopDesc := "默认关闭；仅本地管理员在 stateDir/adapters/allowlist.json 预配置固定可执行文件后生效，禁止网页指定命令或任意路径。"
	if len(oopIDs) > 0 {
		oopDesc = fmt.Sprintf("已由本地管理员预配置 %d 个白名单进程外适配器（%s），限时限输出并强制执行网络下载策略。", len(oopIDs), strings.Join(oopIDs, ", "))
	}
	return []CapabilityEntry{
		{
			ID:                    "mcp-tools",
			Name:                  "MCP 标准工具接口（只读 JSON-RPC 2.0）",
			Enabled:               settings.Integrations.MCPEnabled,
			HostContractAvailable: true,
			Mode:                  "standard-interface",
			Endpoint:              "api/v1/integrations/mcp",
			Description:           "提供标准 MCP JSON-RPC 2.0 只读工具（resource_search、resource_preview、library_list、library_search），默认关闭且禁止未授权写入。",
		},
		{
			ID:                    "reference-rag",
			Name:                  "ReferenceRAG 直接导入 + JSONL 安全导出",
			Enabled:               true,
			HostContractAvailable: true,
			Mode:                  "same-origin-host-session",
			Endpoint:              "/plugins/reference-rag/api/knowledge-bases/{kbId}/documents",
			Description:           "用户显式选择知识库后经同源宿主会话直接导入文档至 ReferenceRAG，同时保留本地 JSONL 分块安全导出；默认不自动外发。",
		},
		{
			ID:                    "local-tts",
			Name:                  "local-tts 在线朗读 + 文本分段导出",
			Enabled:               true,
			HostContractAvailable: true,
			Mode:                  "same-origin-host-session",
			Endpoint:              "/plugins/local-tts/api/synthesize",
			Description:           "用户显式点击朗读后经同源宿主会话调用 local-tts 合成并播放音频，同时保留本地 TTS 分段 JSON 导出。",
		},
		{
			ID:                    "disk-explorer",
			Name:                  "disk-explorer 磁盘浏览定位 + 目录清单导出",
			Enabled:               true,
			HostContractAvailable: true,
			Mode:                  "same-origin-host-session",
			Endpoint:              "/plugins/disk-explorer/?path={dir}&target=container&auto=1",
			Description:           "用户显式点击定位后经同源宿主会话调用 disk-explorer 扫描并打开已登记文件所在目录，同时保留相对路径清单导出。",
		},
		{
			ID:                    "notify-center",
			Name:                  "notify-center 显式通知推送",
			Enabled:               true,
			HostContractAvailable: true,
			Mode:                  "same-origin-host-session",
			Endpoint:              "/plugins/notify-center/api/v1/notify",
			Description:           "默认不自动外发任何通知；仅在用户显式点击发送通知时经同源宿主会话投递至 notify-center 并反馈结果。",
		},
		{
			ID:                    "out-of-process-adapter",
			Name:                  "安全进程外资源适配器（本地管理员白名单）",
			Enabled:               len(oopIDs) > 0,
			HostContractAvailable: len(oopIDs) > 0,
			Mode:                  "local-admin-allowlist",
			AllowedAdapters:       oopIDs,
			Description:           oopDesc,
		},
	}
}

// ExportRequest specifies a safe local P3 bundle export inside stateDir/exports.
type ExportRequest struct {
	Format  string   `json:"format"` // "rag-jsonl", "tts-segments", "catalog-manifest"
	FileIDs []string `json:"fileIds,omitempty"`
	Title   string   `json:"title,omitempty"`
}

// BuildSafeExport writes a structured export bundle strictly inside stateDir/exports
// and registers it in SQLite. It never performs external writes.
func BuildSafeExport(ctx context.Context, store *storage.Store, req ExportRequest) (*domain.StoredFile, error) {
	settings := store.GetSettings()
	if !settings.Integrations.SafeExportEnabled {
		return nil, domain.ErrForbidden("SAFE_EXPORT_DISABLED", "安全导出功能已禁用")
	}

	format := strings.ToLower(strings.TrimSpace(req.Format))
	var files []domain.StoredFile
	if len(req.FileIDs) > 0 {
		for _, id := range req.FileIDs {
			f, ok := store.GetFile(id)
			if !ok {
				return nil, domain.ErrNotFound("FILE_NOT_FOUND", fmt.Sprintf("文件 %s 不存在", id))
			}
			files = append(files, *f)
		}
	} else {
		files = store.ListFiles()
	}

	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = "resource-hub-" + format
	}

	var data []byte
	var ext, mime string

	switch format {
	case "rag-jsonl":
		if len(files) == 0 {
			return nil, domain.ErrBadRequest("NO_FILES_SELECTED", "没有可导出的本地文件")
		}
		var buf bytes.Buffer
		chunkCount := 0
		const maxChunks = 2000
		for _, f := range files {
			if chunkCount >= maxChunks {
				break
			}
			text, ok := readRegisteredText(ctx, store.Layout().Root, f)
			if !ok {
				continue
			}
			chunks := chunkRunes(text, 800, 80)
			for idx, ch := range chunks {
				if chunkCount >= maxChunks {
					break
				}
				rec := map[string]any{
					"fileId":     f.ID,
					"resourceId": f.ResourceID,
					"sourceId":   f.SourceID,
					"title":      f.Title,
					"authors":    f.Authors,
					"edition":    f.Edition,
					"license":    f.License,
					"detailUrl":  f.DetailURL,
					"sha256":     f.SHA256,
					"chunkIndex": idx,
					"text":       ch,
				}
				line, err := json.Marshal(rec)
				if err != nil {
					return nil, err
				}
				buf.Write(line)
				buf.WriteByte('\n')
				chunkCount++
			}
		}
		if chunkCount == 0 {
			return nil, domain.ErrBadRequest("NO_TEXT_CONTENT", "所选文件中没有可导出的纯文本内容")
		}
		data = buf.Bytes()
		ext = ".jsonl"
		mime = "application/x-ndjson; charset=utf-8"

	case "tts-segments":
		if len(files) == 0 {
			return nil, domain.ErrBadRequest("NO_FILES_SELECTED", "没有可导出的本地文件")
		}
		type ttsSegment struct {
			Index  int    `json:"index"`
			FileID string `json:"fileId"`
			Title  string `json:"title"`
			Text   string `json:"text"`
		}
		segments := make([]ttsSegment, 0, 64)
		const maxSegments = 5000
		for _, f := range files {
			if len(segments) >= maxSegments {
				break
			}
			text, ok := readRegisteredText(ctx, store.Layout().Root, f)
			if !ok {
				continue
			}
			for _, para := range splitTTSSegments(text, 240) {
				if len(segments) >= maxSegments {
					break
				}
				segments = append(segments, ttsSegment{
					Index:  len(segments),
					FileID: f.ID,
					Title:  f.Title,
					Text:   para,
				})
			}
		}
		if len(segments) == 0 {
			return nil, domain.ErrBadRequest("NO_TEXT_CONTENT", "所选文件中没有可分段的纯文本内容")
		}
		payload := map[string]any{
			"schema":        "lwt.resource-hub.tts-segments.v1",
			"title":         title,
			"generatedAt":   time.Now().UTC(),
			"totalSegments": len(segments),
			"segments":      segments,
		}
		var err error
		data, err = json.MarshalIndent(payload, "", "  ")
		if err != nil {
			return nil, err
		}
		ext = ".tts.json"
		mime = "application/json; charset=utf-8"

	case "catalog-manifest":
		entries := make([]map[string]any, 0, len(files))
		for _, f := range files {
			entries = append(entries, map[string]any{
				"id":           f.ID,
				"title":        f.Title,
				"authors":      f.Authors,
				"sourceId":     f.SourceID,
				"kind":         f.Kind,
				"filename":     f.Filename,
				"relativePath": f.RelativePath,
				"mime":         f.MIME,
				"encoding":     f.Encoding,
				"size":         f.Size,
				"sha256":       f.SHA256,
				"license":      f.License,
				"detailUrl":    f.DetailURL,
				"createdAt":    f.CreatedAt,
			})
		}
		payload := map[string]any{
			"schema":      "lwt.resource-hub.catalog-manifest.v1",
			"title":       title,
			"generatedAt": time.Now().UTC(),
			"count":       len(entries),
			"files":       entries,
		}
		var err error
		data, err = json.MarshalIndent(payload, "", "  ")
		if err != nil {
			return nil, err
		}
		ext = ".manifest.json"
		mime = "application/json; charset=utf-8"

	default:
		return nil, domain.ErrBadRequest("INVALID_EXPORT_FORMAT", "不支持的导出格式（支持: rag-jsonl, tts-segments, catalog-manifest）")
	}

	targetName, outAbs, err := processor.AllocateUniquePath(store.Layout().Exports, security.SanitizeFilename(title)+ext)
	if err != nil {
		return nil, err
	}
	tmp := outAbs + ".tmp"
	if err := os.WriteFile(tmp, data, 0o640); err != nil {
		return nil, err
	}
	if err := os.Rename(tmp, outAbs); err != nil {
		_ = os.Remove(tmp)
		return nil, err
	}
	sum := sha256.Sum256(data)
	relPath, _ := filepath.Rel(store.Layout().Root, outAbs)
	return store.SaveFile(domain.StoredFile{
		ID:           fmt.Sprintf("file-int-%d", time.Now().UnixNano()),
		Title:        title,
		Kind:         "export",
		Filename:     targetName,
		RelativePath: filepath.ToSlash(relPath),
		MIME:         mime,
		Encoding:     "utf-8",
		Size:         int64(len(data)),
		SHA256:       hex.EncodeToString(sum[:]),
	})
}

func readRegisteredText(ctx context.Context, stateRoot string, f domain.StoredFile) (string, bool) {
	if f.MIME != "application/pdf" && !strings.HasPrefix(strings.ToLower(f.MIME), "text/") && !strings.HasSuffix(strings.ToLower(f.Filename), ".txt") {
		return "", false
	}
	absPath, err := security.SafeJoin(stateRoot, filepath.FromSlash(f.RelativePath))
	if err != nil {
		return "", false
	}
	info, err := os.Stat(absPath)
	if err != nil || info.Size() > 20*1024*1024 {
		return "", false
	}
	if f.MIME == "application/pdf" {
		text, err := processor.ExtractPDFText(absPath)
		return text, err == nil && strings.TrimSpace(text) != ""
	}
	raw, err := os.ReadFile(absPath)
	if err != nil {
		return "", false
	}
	dec := processor.DecodeToUTF8(ctx, raw, f.Encoding)
	if dec.NeedsConfirm || strings.TrimSpace(dec.Text) == "" {
		return "", false
	}
	return dec.Text, true
}

func chunkRunes(text string, size, overlap int) []string {
	r := []rune(strings.TrimSpace(text))
	if len(r) == 0 {
		return nil
	}
	if size <= 0 {
		size = 800
	}
	if overlap < 0 || overlap >= size {
		overlap = 0
	}
	var out []string
	for start := 0; start < len(r); {
		end := start + size
		if end > len(r) {
			end = len(r)
		}
		out = append(out, string(r[start:end]))
		if end == len(r) {
			break
		}
		start = end - overlap
	}
	return out
}

func splitTTSSegments(text string, maxRunes int) []string {
	var out []string
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		r := []rune(line)
		for len(r) > maxRunes {
			out = append(out, string(r[:maxRunes]))
			r = r[maxRunes:]
		}
		if len(r) > 0 {
			out = append(out, string(r))
		}
	}
	return out
}

// MCPRequest is a standard JSON-RPC 2.0 request envelope for MCP tool invocation.
type MCPRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// MCPResponse is a standard JSON-RPC 2.0 response envelope.
type MCPResponse struct {
	JSONRPC string    `json:"jsonrpc"`
	ID      any       `json:"id"`
	Result  any       `json:"result,omitempty"`
	Error   *MCPError `json:"error,omitempty"`
}

type MCPError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

// HandleMCP serves standard read-only MCP JSON-RPC 2.0 tools when explicitly enabled.
// Unauthorized write tools are always rejected.
func HandleMCP(ctx context.Context, settings domain.AppSettings, store *storage.Store, searchSvc *search.Service, req MCPRequest) (MCPResponse, error) {
	if !settings.Integrations.MCPEnabled {
		return MCPResponse{}, domain.ErrForbidden("MCP_DISABLED", "MCP 标准工具接口默认关闭，请先在设置中显式启用")
	}
	if req.JSONRPC != "2.0" {
		return MCPResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   &MCPError{Code: -32600, Message: "jsonrpc must be 2.0"},
		}, nil
	}

	switch req.Method {
	case "initialize":
		return MCPResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": "2024-11-05",
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": "lwt-resource-hub", "version": "0.3.2"},
			},
		}, nil

	case "tools/list":
		tools := []map[string]any{
			{
				"name":        "resource_search",
				"description": "只读检索公开或已授权来源中的古籍、电子书、诗词与本地目录",
				"inputSchema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"keyword": map[string]any{"type": "string"},
						"type":    map[string]any{"type": "string"},
					},
					"required": []string{"keyword"},
				},
			},
			{
				"name":        "resource_preview",
				"description": "只读获取指定资源的限长纯文本预览（最多 16 KiB）",
				"inputSchema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"resourceId": map[string]any{"type": "string"},
						"formatId":   map[string]any{"type": "string"},
					},
					"required": []string{"resourceId"},
				},
			},
			{
				"name":        "library_list",
				"description": "只读列出本地已登记成品文件元数据",
				"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
			},
			{
				"name":        "library_search",
				"description": "只读在本地已登记纯文本库中执行全文子串检索",
				"inputSchema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"keyword": map[string]any{"type": "string"},
					},
					"required": []string{"keyword"},
				},
			},
		}
		return MCPResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{"tools": tools},
		}, nil

	case "tools/call":
		var params struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return MCPResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &MCPError{Code: -32602, Message: "invalid tools/call params"},
			}, nil
		}
		return executeMCPTool(ctx, store, searchSvc, req.ID, params.Name, params.Arguments), nil

	default:
		return MCPResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   &MCPError{Code: -32601, Message: fmt.Sprintf("method %q not supported", req.Method)},
		}, nil
	}
}

func executeMCPTool(ctx context.Context, store *storage.Store, searchSvc *search.Service, id any, name string, args map[string]any) MCPResponse {
	strArg := func(k string) string {
		if args == nil {
			return ""
		}
		if s, ok := args[k].(string); ok {
			return strings.TrimSpace(s)
		}
		return ""
	}

	wrapText := func(v any) MCPResponse {
		raw, _ := json.Marshal(v)
		return MCPResponse{
			JSONRPC: "2.0",
			ID:      id,
			Result: map[string]any{
				"content": []map[string]any{
					{"type": "text", "text": string(raw)},
				},
			},
		}
	}

	switch name {
	case "library_list":
		return wrapText(map[string]any{"files": store.ListFiles(), "totalBytes": store.TotalStoredBytes()})

	case "library_search":
		kw := strArg("keyword")
		hits := processor.SearchLocalLibrary(store, kw, 50)
		return wrapText(map[string]any{"keyword": kw, "hits": hits})

	case "resource_preview":
		rid := strArg("resourceId")
		fid := strArg("formatId")
		prev, err := searchSvc.Preview(ctx, rid, fid)
		if err != nil {
			return MCPResponse{JSONRPC: "2.0", ID: id, Error: &MCPError{Code: -32000, Message: security.RedactText(err.Error())}}
		}
		return wrapText(prev)

	case "resource_search":
		q := domain.SearchQuery{
			Keyword: strArg("keyword"),
			Type:    strArg("type"),
			Limit:   20,
		}
		sess, err := searchSvc.StartSearch(ctx, q)
		if err != nil {
			return MCPResponse{JSONRPC: "2.0", ID: id, Error: &MCPError{Code: -32000, Message: security.RedactText(err.Error())}}
		}
		deadline := time.Now().Add(5 * time.Second)
		for sess.Status == "running" && time.Now().Before(deadline) {
			select {
			case <-ctx.Done():
				return wrapText(sess)
			case <-time.After(50 * time.Millisecond):
			}
			if snap, err := searchSvc.GetSession(sess.ID); err == nil {
				sess = snap
			}
		}
		return wrapText(sess)

	default:
		// Strictly reject any unknown or write tool call.
		return MCPResponse{
			JSONRPC: "2.0",
			ID:      id,
			Error:   &MCPError{Code: -32601, Message: fmt.Sprintf("tool %q is not permitted (read-only MCP interface)", name)},
		}
	}
}
