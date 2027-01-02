package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"lwt/obsidian-vault/internal/auth"
	"lwt/obsidian-vault/internal/model"
	"lwt/obsidian-vault/internal/security"
	"lwt/obsidian-vault/internal/service"
)

const (
	rpcCodeUnauthorized = -32001
	rpcCodeForbidden    = -32003
	rpcCodeRateLimited  = -32029
)

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	JSONRPC string    `json:"jsonrpc"`
	ID      any       `json:"id,omitempty"`
	Result  any       `json:"result,omitempty"`
	Error   *rpcError `json:"error,omitempty"`
}

type toolDef struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	InputSchema any    `json:"inputSchema"`
}

type toolMeta struct {
	Def        toolDef
	Capability string
	IsWrite    bool
}

type toolContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type toolCallResult struct {
	Content []toolContent `json:"content"`
	IsError bool          `json:"isError"`
}

// TokenContext 保存通过外部 Bearer Token 认证后注入请求上下文的调用方凭据上下文。
type TokenContext struct {
	Record   *auth.ApiKeyRecord
	ClientIP string
}

type tokenContextKey struct{}

// WithTokenContext 将 TokenContext 注入标准 context.Context。
func WithTokenContext(ctx context.Context, tc TokenContext) context.Context {
	return context.WithValue(ctx, tokenContextKey{}, tc)
}

// TokenContextFromContext 从 context.Context 中提取 TokenContext。
func TokenContextFromContext(ctx context.Context) (TokenContext, bool) {
	tc, ok := ctx.Value(tokenContextKey{}).(TokenContext)
	return tc, ok
}

type mcpCaller struct {
	rec      *auth.ApiKeyRecord // nil 表示 LWT 宿主内部特权调用
	clientIP string
}

// Handler 提供无状态 Streamable HTTP JSON-RPC 2.0 MCP 端点（支持 Tools + Resources + 外部 Bearer Token 细粒度鉴权与动态裁剪）。
type Handler struct {
	svc         *service.VaultService
	tokens      *auth.TokenStore
	authorizer  *auth.Authorizer
	rateLimiter *auth.RateLimiter
	audit       *auth.AuditLogger
}

func NewHandler(svc *service.VaultService) *Handler {
	return &Handler{svc: svc}
}

// NewHandlerWithAuth 创建接入外部 API Key 认证、RBAC 授权、限流与审计的 MCP 处理器。
func NewHandlerWithAuth(
	svc *service.VaultService,
	tokens *auth.TokenStore,
	authorizer *auth.Authorizer,
	rateLimiter *auth.RateLimiter,
	audit *auth.AuditLogger,
) *Handler {
	return &Handler{
		svc:         svc,
		tokens:      tokens,
		authorizer:  authorizer,
		rateLimiter: rateLimiter,
		audit:       audit,
	}
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		writeJSON(w, http.StatusOK, map[string]any{
			"name":      "obsidian-vault-mcp",
			"transport": "streamable_http",
			"protocol":  "2024-11-05",
		})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32600, Message: "Method not allowed"}})
		return
	}

	start := time.Now()
	clientIP := extractClientIP(r)
	caller, authStatus, authErr := h.authenticate(r, clientIP)
	if authErr != nil {
		writeJSON(w, authStatus, rpcResponse{JSONRPC: "2.0", Error: authErr})
		return
	}
	if caller.rec != nil {
		r = r.WithContext(WithTokenContext(r.Context(), TokenContext{
			Record:   caller.rec,
			ClientIP: caller.clientIP,
		}))
	}

	maxPayload := int64(4 * 1024 * 1024)
	if caller.rec != nil && caller.rec.RateLimit.MaxPayloadBytes > 0 {
		maxPayload = caller.rec.RateLimit.MaxPayloadBytes
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxPayload+1))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "Failed to read body"}})
		return
	}
	if int64(len(body)) > maxPayload {
		writeJSON(w, http.StatusRequestEntityTooLarge, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32600, Message: "Payload exceeds token limit"}})
		return
	}
	var req rpcRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "Invalid JSON"}})
		return
	}

	// 针对外部 Token 执行限流检查
	if caller.rec != nil && h.rateLimiter != nil {
		isWrite := false
		if req.Method == "tools/call" {
			var p struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			}
			if _ = json.Unmarshal(req.Params, &p); p.Name != "" {
				if meta, ok := toolMetaByName(p.Name); ok {
					isWrite = meta.IsWrite
				}
				if p.Name == "obsidian_batch_notes" {
					isWrite = batchHasWriteOp(p.Arguments)
				}
			}
		}
		if allowed, retryAfter := h.rateLimiter.Allow(caller.rec.ID, caller.rec.RateLimit, isWrite); !allowed {
			secs := int(retryAfter.Seconds())
			if secs < 1 {
				secs = 1
			}
			w.Header().Set("Retry-After", strconv.Itoa(secs))
			h.logAudit(caller, "mcp."+req.Method, "", "", "deny", "rate_limited", http.StatusTooManyRequests, start)
			writeJSON(w, http.StatusTooManyRequests, rpcResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &rpcError{Code: rpcCodeRateLimited, Message: "Rate limit exceeded"},
			})
			return
		}
	}

	switch req.Method {
	case "initialize":
		writeJSON(w, http.StatusOK, rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": "2024-11-05",
				"capabilities": map[string]any{
					"tools": map[string]any{},
					"resources": map[string]any{
						"subscribe":   false,
						"listChanged": true,
					},
				},
				"serverInfo": map[string]any{"name": "obsidian-vault-mcp", "version": "0.2.0"},
			},
		})
	case "notifications/initialized", "ping":
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}})
	case "tools/list":
		tools := h.visibleTools(caller.rec)
		h.logAudit(caller, "mcp.tools/list", "", "", "allow", fmt.Sprintf("count=%d", len(tools)), http.StatusOK, start)
		writeJSON(w, http.StatusOK, rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{"tools": tools},
		})
	case "tools/call":
		var params struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil || params.Name == "" {
			writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: -32602, Message: "Missing tool name"}})
			return
		}
		res, rpcErr := h.dispatchWithAuth(caller, params.Name, params.Arguments, start)
		if rpcErr != nil {
			writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: rpcErr})
			return
		}
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: res})
	case "resources/templates/list":
		h.handleResourceTemplatesList(w, req, caller, start)
	case "resources/list":
		h.handleResourcesList(w, req, caller, start)
	case "resources/read":
		h.handleResourcesRead(w, req, caller, start)
	default:
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: -32601, Message: "Method not found: " + req.Method}})
	}
}

func (h *Handler) authenticate(r *http.Request, clientIP string) (mcpCaller, int, *rpcError) {
	rawToken, hasToken := extractMCPToken(r)
	authMode := strings.ToLower(strings.TrimSpace(r.Header.Get("X-LWT-Auth-Mode")))

	if !hasToken {
		if authMode == "plugin_bearer" {
			return mcpCaller{}, http.StatusUnauthorized, &rpcError{Code: rpcCodeUnauthorized, Message: "Missing Bearer API key"}
		}
		// 宿主内部调用（DynamicPluginMcpToolProvider / 本地直连无外部 Token）保持特权兼容
		return mcpCaller{rec: nil, clientIP: clientIP}, http.StatusOK, nil
	}

	if h.tokens == nil || h.authorizer == nil {
		return mcpCaller{}, http.StatusServiceUnavailable, &rpcError{Code: rpcCodeUnauthorized, Message: "Token authentication is not configured"}
	}

	rec, err := h.tokens.Verify(rawToken)
	if err != nil {
		h.logAudit(mcpCaller{rec: &rec, clientIP: clientIP}, "mcp.auth", "", "", "deny", err.Error(), http.StatusUnauthorized, time.Now())
		return mcpCaller{}, http.StatusUnauthorized, &rpcError{Code: rpcCodeUnauthorized, Message: err.Error()}
	}

	// 基础通道 + mcp:invoke + IP 白名单校验
	dec := h.authorizer.Authorize(&rec, auth.AuthRequest{
		Channel:    auth.ChannelMCP,
		ClientIP:   clientIP,
		Capability: auth.CapMcpInvoke,
	})
	if !dec.Allowed {
		h.logAudit(mcpCaller{rec: &rec, clientIP: clientIP}, "mcp.auth", "", "", "deny", dec.Code+": "+dec.Reason, http.StatusForbidden, time.Now())
		return mcpCaller{}, http.StatusOK, &rpcError{Code: rpcCodeForbidden, Message: "Forbidden: " + dec.Reason}
	}

	return mcpCaller{rec: &rec, clientIP: clientIP}, http.StatusOK, nil
}

func (h *Handler) visibleTools(rec *auth.ApiKeyRecord) []toolDef {
	all := allToolMetas()
	if rec == nil || h.authorizer == nil {
		defs := make([]toolDef, len(all))
		for i, m := range all {
			defs[i] = m.Def
		}
		return defs
	}
	defs := make([]toolDef, 0, len(all))
	for _, m := range all {
		if h.authorizer.CanInvokeTool(rec, m.Def.Name, m.Capability) {
			defs = append(defs, m.Def)
		}
	}
	return defs
}

// ToolDefinitions 返回全部 14 个与 plugin.json 对齐的工具契约定义。
func ToolDefinitions() []toolDef {
	all := allToolMetas()
	defs := make([]toolDef, len(all))
	for i, m := range all {
		defs[i] = m.Def
	}
	return defs
}

func toolMetaByName(name string) (toolMeta, bool) {
	for _, m := range allToolMetas() {
		if m.Def.Name == name {
			return m, true
		}
	}
	return toolMeta{}, false
}

func allToolMetas() []toolMeta {
	return []toolMeta{
		{
			Capability: auth.CapVaultRead,
			Def: toolDef{
				Name:        "obsidian_list_vaults",
				Description: "列出当前授权范围内的 Obsidian Vault 笔记库及其有效前缀摘要（外部调用自动隐藏宿主机绝对路径）",
				InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
			},
		},
		{
			Capability: auth.CapVaultRead,
			Def: toolDef{
				Name:        "obsidian_list_tree",
				Description: "获取按前缀边界裁剪后的 Vault 目录树（支持 prefix/depth/includeFiles）",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"vault":        map[string]any{"type": "string", "description": "Vault ID"},
						"prefix":       map[string]any{"type": "string", "description": "可选相对目录前缀"},
						"depth":        map[string]any{"type": "integer", "description": "展开最大深度（默认 3，上限 10）"},
						"includeFiles": map[string]any{"type": "boolean", "description": "是否包含文件节点（默认 true）"},
					},
					"required": []string{"vault"},
				},
			},
		},
		{
			Capability: auth.CapVaultRead,
			Def: toolDef{
				Name:        "obsidian_list_folder",
				Description: "查询指定 Vault 文件夹的仪表盘总览（含绑定的 Folder Note、子文件夹与子笔记列表）",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"vault": map[string]any{"type": "string", "description": "Vault ID"},
						"path":  map[string]any{"type": "string", "description": "相对路径（空表示根目录）"},
					},
					"required": []string{"vault"},
				},
			},
		},
		{
			Capability: auth.CapNoteSearch,
			Def: toolDef{
				Name:        "obsidian_search",
				Description: "在 Obsidian Vault 中搜索笔记（支持关键词、标签、前缀、Frontmatter 过滤与高亮摘要）",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"vault":             map[string]any{"type": "string", "description": "Vault ID"},
						"q":                 map[string]any{"type": "string", "description": "搜索关键词"},
						"tag":               map[string]any{"type": "string", "description": "可选标签过滤"},
						"prefix":            map[string]any{"type": "string", "description": "可选目录前缀过滤"},
						"frontmatterFilter": map[string]any{"type": "object", "description": "可选 Frontmatter 键值精确匹配"},
						"limit":             map[string]any{"type": "integer", "description": "最大返回条数（默认 20，上限 200）"},
					},
					"required": []string{"vault"},
				},
			},
		},
		{
			Capability: auth.CapNoteRead,
			Def: toolDef{
				Name:        "obsidian_read_note",
				Description: "读取指定笔记原文、Frontmatter、标题大纲、正反向链接与 ETag（默认不含 html 节省 Token）",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"vault":       map[string]any{"type": "string", "description": "Vault ID"},
						"path":        map[string]any{"type": "string", "description": "笔记相对路径"},
						"includeHtml": map[string]any{"type": "boolean", "description": "是否包含渲染后的 HTML（默认 false）"},
					},
					"required": []string{"vault", "path"},
				},
			},
		},
		{
			Capability: auth.CapGraphRead,
			Def: toolDef{
				Name:        "obsidian_get_links",
				Description: "查询指定笔记的正向双链、反向链接与未解析断链",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"vault": map[string]any{"type": "string", "description": "Vault ID"},
						"path":  map[string]any{"type": "string", "description": "笔记相对路径"},
					},
					"required": []string{"vault", "path"},
				},
			},
		},
		{
			Capability: auth.CapGraphRead,
			Def: toolDef{
				Name:        "obsidian_query_graph",
				Description: "查询局部 BFS（指定 center）或全局 Top-N 知识图谱节点与边",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"vault":  map[string]any{"type": "string", "description": "Vault ID"},
						"center": map[string]any{"type": "string", "description": "可选中心笔记相对路径"},
						"depth":  map[string]any{"type": "integer", "description": "BFS 深度（1..3，默认 2）"},
						"limit":  map[string]any{"type": "integer", "description": "最大节点数（默认 100）"},
					},
					"required": []string{"vault"},
				},
			},
		},
		{
			Capability: auth.CapNoteSearch,
			Def: toolDef{
				Name:        "obsidian_list_tags",
				Description: "按授权前缀聚合 Vault 中的标签频次",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"vault":  map[string]any{"type": "string", "description": "Vault ID"},
						"prefix": map[string]any{"type": "string", "description": "可选目录前缀"},
					},
					"required": []string{"vault"},
				},
			},
		},
		{
			Capability: auth.CapNoteWrite,
			IsWrite:    true,
			Def: toolDef{
				Name:        "obsidian_create_note",
				Description: "在 Vault 中新建笔记（禁止覆盖已存在文件，支持 frontmatter 与 dryRun 预览）",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"vault":       map[string]any{"type": "string", "description": "Vault ID"},
						"path":        map[string]any{"type": "string", "description": "新建笔记相对路径"},
						"content":     map[string]any{"type": "string", "description": "Markdown 内容"},
						"frontmatter": map[string]any{"type": "object", "description": "可选初始 YAML Frontmatter"},
						"dryRun":      map[string]any{"type": "boolean", "description": "为 true 时仅校验不写盘"},
					},
					"required": []string{"vault", "path", "content"},
				},
			},
		},
		{
			Capability: auth.CapNoteWrite,
			IsWrite:    true,
			Def: toolDef{
				Name:        "obsidian_update_note",
				Description: "安全更新或追加笔记内容（强制要求 expectedEtag 或 append=true，支持 dryRun，禁止写受保护路径）",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"vault":        map[string]any{"type": "string", "description": "Vault ID"},
						"path":         map[string]any{"type": "string", "description": "笔记相对路径"},
						"content":      map[string]any{"type": "string", "description": "新内容或追加内容"},
						"expectedEtag": map[string]any{"type": "string", "description": "覆盖写必填：读取时拿到的 ETag"},
						"append":       map[string]any{"type": "boolean", "description": "为 true 时在文末追加内容"},
						"dryRun":       map[string]any{"type": "boolean", "description": "为 true 时仅校验不写盘"},
					},
					"required": []string{"vault", "path", "content"},
				},
			},
		},
		{
			Capability: auth.CapNoteWrite,
			IsWrite:    true,
			Def: toolDef{
				Name:        "obsidian_patch_note",
				Description: "结构化局部修改笔记（支持 append/prepend/replace_heading/replace_text/merge_frontmatter 与 dryRun）",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"vault":        map[string]any{"type": "string", "description": "Vault ID"},
						"path":         map[string]any{"type": "string", "description": "笔记相对路径"},
						"op":           map[string]any{"type": "string", "description": "操作类型：append | prepend | replace_heading | replace_text | merge_frontmatter"},
						"content":      map[string]any{"type": "string", "description": "用于 append/prepend/replace_heading 的内容"},
						"heading":      map[string]any{"type": "string", "description": "用于 replace_heading 的目标标题"},
						"oldText":      map[string]any{"type": "string", "description": "用于 replace_text 的待替换文本"},
						"newText":      map[string]any{"type": "string", "description": "用于 replace_text 的新文本"},
						"replaceAll":   map[string]any{"type": "boolean", "description": "是否全部替换"},
						"frontmatter":  map[string]any{"type": "object", "description": "用于 merge_frontmatter 的键值映射"},
						"expectedEtag": map[string]any{"type": "string", "description": "可选乐观锁 ETag"},
						"dryRun":       map[string]any{"type": "boolean", "description": "为 true 时仅预览不落盘"},
					},
					"required": []string{"vault", "path", "op"},
				},
			},
		},
		{
			Capability: auth.CapNoteWrite,
			IsWrite:    true,
			Def: toolDef{
				Name:        "obsidian_move_note",
				Description: "安全移动或重命名笔记/目录（双向校验源与目标路径前缀边界，支持 dryRun）",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"vault":  map[string]any{"type": "string", "description": "Vault ID"},
						"from":   map[string]any{"type": "string", "description": "源相对路径"},
						"to":     map[string]any{"type": "string", "description": "目标相对路径"},
						"dryRun": map[string]any{"type": "boolean", "description": "为 true 时仅校验不移动"},
					},
					"required": []string{"vault", "from", "to"},
				},
			},
		},
		{
			Capability: auth.CapNoteDelete,
			IsWrite:    true,
			Def: toolDef{
				Name:        "obsidian_trash_note",
				Description: "安全删除笔记（仅软删移入 .trash/，MCP 通道永不暴露物理删除，支持 expectedEtag 与 dryRun）",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"vault":        map[string]any{"type": "string", "description": "Vault ID"},
						"path":         map[string]any{"type": "string", "description": "笔记相对路径"},
						"expectedEtag": map[string]any{"type": "string", "description": "可选乐观锁 ETag"},
						"dryRun":       map[string]any{"type": "boolean", "description": "为 true 时仅校验不移动"},
					},
					"required": []string{"vault", "path"},
				},
			},
		},
		{
			Capability: auth.CapBatchExec,
			IsWrite:    false,
			Def: toolDef{
				Name:        "obsidian_batch_notes",
				Description: "单次批量执行最多 20 条 read/create/patch 操作（逐条校验子权限与路径边界）",
				InputSchema: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"vault":      map[string]any{"type": "string", "description": "Vault ID"},
						"operations": map[string]any{"type": "array", "description": "批量操作数组（最多 20 条）"},
						"dryRun":     map[string]any{"type": "boolean", "description": "为 true 时对写操作仅做预览"},
					},
					"required": []string{"vault", "operations"},
				},
			},
		},
	}
}

func (h *Handler) authorizeTool(caller mcpCaller, toolName, capability, vaultID, relPath string, isWrite bool) *rpcError {
	if caller.rec == nil || h.authorizer == nil {
		return nil
	}
	dec := h.authorizer.Authorize(caller.rec, auth.AuthRequest{
		Channel:    auth.ChannelMCP,
		ClientIP:   caller.clientIP,
		Capability: capability,
		VaultID:    vaultID,
		Path:       relPath,
		ToolName:   toolName,
		IsWrite:    isWrite,
	})
	if !dec.Allowed {
		return &rpcError{Code: rpcCodeForbidden, Message: "Forbidden (" + dec.Code + "): " + dec.Reason}
	}
	// 第五步补充：Realpath 软链逃逸防线校验
	if vaultID != "" && dec.NormalizedPath != "" && h.svc != nil {
		if v, err := h.svc.GetVault(vaultID); err == nil {
			if _, _, err := security.ResolveInsideVault(v.RootPath, dec.NormalizedPath); err != nil {
				if isForbiddenPathErr(err) {
					return &rpcError{Code: rpcCodeForbidden, Message: "Forbidden (realpath_denied): " + err.Error()}
				}
			}
		}
	}
	return nil
}

func isForbiddenPathErr(err error) bool {
	return errors.Is(err, security.ErrPathEscape) ||
		errors.Is(err, security.ErrSymlinkTarget) ||
		errors.Is(err, security.ErrObsidianProtected) ||
		errors.Is(err, security.ErrSystemProtected)
}

func batchHasWriteOp(args map[string]any) bool {
	if args == nil {
		return false
	}
	rawOps, ok := args["operations"].([]any)
	if !ok {
		return false
	}
	for _, rawItem := range rawOps {
		item, ok := rawItem.(map[string]any)
		if !ok {
			continue
		}
		opKind, _ := item["op"].(string)
		opKind = strings.ToLower(strings.TrimSpace(opKind))
		if opKind == "create" || opKind == "patch" {
			return true
		}
	}
	return false
}

func (h *Handler) allowPathFunc(caller mcpCaller, vaultID string) func(string) bool {
	if caller.rec == nil || h.authorizer == nil {
		return nil
	}
	return func(p string) bool {
		return h.authorizer.FilterPath(caller.rec, vaultID, p)
	}
}

func (h *Handler) dispatchWithAuth(caller mcpCaller, name string, args map[string]any, start time.Time) (toolCallResult, *rpcError) {
	meta, ok := toolMetaByName(name)
	if !ok {
		return errResult("Unknown tool: " + name), nil
	}
	if args == nil {
		args = map[string]any{}
	}
	str := func(k string) string {
		if v, ok := args[k].(string); ok {
			return v
		}
		return ""
	}
	boolArg := func(k string, def bool) bool {
		if v, ok := args[k].(bool); ok {
			return v
		}
		return def
	}
	intArg := func(k string, def int) int {
		if v, ok := args[k].(float64); ok {
			return int(v)
		}
		return def
	}
	mapArg := func(k string) map[string]any {
		if v, ok := args[k].(map[string]any); ok {
			return v
		}
		return nil
	}

	vaultID := str("vault")
	relPath := str("path")

	// 五步二次鉴权（移动工具需额外双向校验 from/to）
	if name == "obsidian_move_note" {
		if rpcErr := h.authorizeTool(caller, name, meta.Capability, vaultID, str("from"), true); rpcErr != nil {
			h.logAudit(caller, "mcp."+name, vaultID, str("from"), "deny", rpcErr.Message, http.StatusForbidden, start)
			return toolCallResult{}, rpcErr
		}
		if rpcErr := h.authorizeTool(caller, name, meta.Capability, vaultID, str("to"), true); rpcErr != nil {
			h.logAudit(caller, "mcp."+name, vaultID, str("to"), "deny", rpcErr.Message, http.StatusForbidden, start)
			return toolCallResult{}, rpcErr
		}
	} else {
		authPath := relPath
		if name == "obsidian_query_graph" {
			authPath = str("center")
		}
		if name == "obsidian_list_vaults" || name == "obsidian_list_tree" || name == "obsidian_search" || name == "obsidian_list_tags" || name == "obsidian_batch_notes" {
			authPath = ""
		}
		if rpcErr := h.authorizeTool(caller, name, meta.Capability, vaultID, authPath, meta.IsWrite); rpcErr != nil {
			h.logAudit(caller, "mcp."+name, vaultID, authPath, "deny", rpcErr.Message, http.StatusForbidden, start)
			return toolCallResult{}, rpcErr
		}
	}

	allowPath := h.allowPathFunc(caller, vaultID)

	var res toolCallResult
	switch name {
	case "obsidian_list_vaults":
		vaults := h.svc.ListVaults()
		if caller.rec == nil || h.authorizer == nil {
			res = okJSON(vaults)
		} else {
			canManage := slices.Contains(caller.rec.Capabilities, auth.CapVaultManage)
			filtered := make([]map[string]any, 0, len(vaults))
			for _, v := range vaults {
				if !h.authorizer.CanAccessVault(caller.rec, v.ID) {
					continue
				}
				allowed, _, roOverride := h.authorizer.VaultEffectivePrefixes(caller.rec, v.ID)
				item := map[string]any{
					"id":                v.ID,
					"name":              v.Name,
					"readOnly":          v.ReadOnly || roOverride,
					"noteCount":         v.NoteCount,
					"folderCount":       v.FolderCount,
					"available":         v.Available,
					"effectivePrefixes": allowed,
				}
				if canManage {
					item["rootPath"] = v.RootPath
				}
				filtered = append(filtered, item)
			}
			res = okJSON(filtered)
		}

	case "obsidian_list_tree":
		depth := intArg("depth", 3)
		if depth < 1 {
			depth = 1
		}
		if depth > 10 {
			depth = 10
		}
		includeFiles := boolArg("includeFiles", true)
		prefix := strings.Trim(strings.ReplaceAll(strings.TrimSpace(str("prefix")), "\\", "/"), "/")
		tree, err := h.svc.GetTree(vaultID, true)
		if err != nil {
			res = errResult(err.Error())
		} else {
			res = okJSON(filterMCPTree(tree, prefix, depth, includeFiles, allowPath))
		}

	case "obsidian_list_folder":
		ov, err := h.svc.GetFolderOverview(vaultID, relPath)
		if err != nil {
			res = errResult(err.Error())
		} else {
			if allowPath != nil {
				if ov.FolderNote != nil && !allowPath(ov.FolderNote.Path) {
					ov.FolderNote = nil
				}
				subfolders := make([]model.FolderChildCard, 0, len(ov.Subfolders))
				for _, sf := range ov.Subfolders {
					if allowPath(sf.Path) {
						subfolders = append(subfolders, sf)
					}
				}
				ov.Subfolders = subfolders
				notes := make([]model.NoteSummary, 0, len(ov.Notes))
				for _, n := range ov.Notes {
					if allowPath(n.Path) {
						notes = append(notes, n)
					}
				}
				ov.Notes = notes
				ov.TotalNotes = len(notes)
			}
			res = okJSON(ov)
		}

	case "obsidian_search":
		fmFilter := make(map[string]string)
		for k, v := range mapArg("frontmatterFilter") {
			fmFilter[k] = fmt.Sprintf("%v", v)
		}
		results, total, err := h.svc.SearchFiltered(vaultID, str("q"), str("tag"), str("prefix"), fmFilter, intArg("limit", 20), 0, allowPath)
		if err != nil {
			res = errResult(err.Error())
		} else {
			res = okJSON(map[string]any{"results": results, "total": total})
		}

	case "obsidian_read_note":
		note, err := h.svc.GetNote(vaultID, relPath)
		if err != nil {
			res = errResult(err.Error())
		} else {
			if !boolArg("includeHtml", false) {
				note.HTML = ""
			}
			if allowPath != nil {
				note.Outlinks = filterMCPLinks(note.Outlinks, allowPath)
				note.Backlinks = filterMCPLinks(note.Backlinks, allowPath)
			}
			res = okJSON(note)
		}

	case "obsidian_get_links":
		links, err := h.svc.GetLinks(vaultID, relPath)
		if err != nil {
			res = errResult(err.Error())
		} else {
			if allowPath != nil {
				links.Outlinks = filterMCPLinks(links.Outlinks, allowPath)
				links.Backlinks = filterMCPLinks(links.Backlinks, allowPath)
			}
			res = okJSON(links)
		}

	case "obsidian_query_graph":
		g, err := h.svc.GetGraph(vaultID, str("center"), intArg("depth", 2), intArg("limit", 100))
		if err != nil {
			res = errResult(err.Error())
		} else {
			if allowPath != nil {
				g = filterMCPGraph(g, allowPath)
			}
			res = okJSON(g)
		}

	case "obsidian_list_tags":
		tags, err := h.svc.GetTagsFiltered(vaultID, str("prefix"), allowPath)
		if err != nil {
			res = errResult(err.Error())
		} else {
			res = okJSON(map[string]any{"tags": tags})
		}

	case "obsidian_create_note":
		content := str("content")
		fm := mapArg("frontmatter")
		if boolArg("dryRun", false) {
			res = okJSON(map[string]any{"dryRun": true, "vault": vaultID, "path": relPath, "bytes": len(content), "hasFrontmatter": len(fm) > 0})
		} else {
			note, err := h.svc.CreateNoteWithFrontmatter(vaultID, relPath, content, fm)
			if err != nil {
				res = errResult(err.Error())
			} else {
				res = okJSON(map[string]any{"ok": true, "path": note.Path, "etag": note.ETag})
			}
		}

	case "obsidian_update_note":
		content := str("content")
		expected := str("expectedEtag")
		appendMode := boolArg("append", false)
		if !appendMode && expected == "" {
			res = errResult("覆盖写入必须提供 expectedEtag，或设置 append=true 进行追加")
		} else if boolArg("dryRun", false) {
			res = okJSON(map[string]any{"dryRun": true, "vault": vaultID, "path": relPath, "append": appendMode, "bytes": len(content)})
		} else if appendMode {
			patchRes, err := h.svc.PatchNote(vaultID, relPath, service.PatchNoteOp{
				Op:           "append",
				Content:      content,
				ExpectedETag: expected,
			})
			if err != nil {
				res = errResult(err.Error())
			} else {
				res = okJSON(map[string]any{"ok": true, "path": patchRes.Path, "etag": patchRes.ETagAfter})
			}
		} else {
			note, err := h.svc.SaveNote(vaultID, relPath, content, expected)
			if err != nil {
				if ce, ok := err.(*model.ConflictError); ok {
					res = errResult(fmt.Sprintf("ETag 并发冲突: 当前磁盘 etag=%s（请重新读取后重试）", ce.CurrentETag))
				} else {
					res = errResult(err.Error())
				}
			} else {
				res = okJSON(map[string]any{"ok": true, "path": note.Path, "etag": note.ETag})
			}
		}

	case "obsidian_patch_note":
		op := service.PatchNoteOp{
			Op:           str("op"),
			Content:      str("content"),
			Heading:      str("heading"),
			OldText:      str("oldText"),
			NewText:      str("newText"),
			ReplaceAll:   boolArg("replaceAll", false),
			Frontmatter:  mapArg("frontmatter"),
			ExpectedETag: str("expectedEtag"),
			DryRun:       boolArg("dryRun", false),
		}
		patchRes, err := h.svc.PatchNote(vaultID, relPath, op)
		if err != nil {
			res = errResult(err.Error())
		} else {
			res = okJSON(patchRes)
		}

	case "obsidian_move_note":
		from, to := str("from"), str("to")
		if boolArg("dryRun", false) {
			res = okJSON(map[string]any{"dryRun": true, "vault": vaultID, "from": from, "to": to})
		} else {
			dst, err := h.svc.MoveEntry(vaultID, from, to)
			if err != nil {
				res = errResult(err.Error())
			} else {
				res = okJSON(map[string]any{"ok": true, "from": from, "path": dst})
			}
		}

	case "obsidian_trash_note":
		if boolArg("dryRun", false) {
			res = okJSON(map[string]any{"dryRun": true, "vault": vaultID, "path": relPath, "action": "move_to_trash"})
		} else {
			trashPath, err := h.svc.DeleteNoteWithETag(vaultID, relPath, false, str("expectedEtag"))
			if err != nil {
				res = errResult(err.Error())
			} else {
				res = okJSON(map[string]any{"ok": true, "trashPath": trashPath})
			}
		}

	case "obsidian_batch_notes":
		rawOps, ok := args["operations"].([]any)
		if !ok || len(rawOps) == 0 || len(rawOps) > 20 {
			res = errResult("operations must be a non-empty array with at most 20 items")
		} else {
			dryRun := boolArg("dryRun", false)
			out := make([]map[string]any, 0, len(rawOps))
			for i, rawItem := range rawOps {
				item, ok := rawItem.(map[string]any)
				if !ok {
					out = append(out, map[string]any{"index": i, "ok": false, "error": "invalid operation object"})
					continue
				}
				opKind, _ := item["op"].(string)
				itemPath, _ := item["path"].(string)
				opKind = strings.ToLower(strings.TrimSpace(opKind))
				var subCap string
				var isW bool
				switch opKind {
				case "read":
					subCap, isW = auth.CapNoteRead, false
				case "create", "patch":
					subCap, isW = auth.CapNoteWrite, true
				default:
					out = append(out, map[string]any{"index": i, "ok": false, "error": "unsupported batch op: " + opKind})
					continue
				}
				if subErr := h.authorizeTool(caller, name, subCap, vaultID, itemPath, isW); subErr != nil {
					h.logAudit(caller, "mcp."+name+"."+opKind, vaultID, itemPath, "deny", subErr.Message, http.StatusForbidden, start)
					out = append(out, map[string]any{"index": i, "ok": false, "path": itemPath, "error": subErr.Message})
					continue
				}
				switch opKind {
				case "read":
					note, err := h.svc.GetNote(vaultID, itemPath)
					if err != nil {
						out = append(out, map[string]any{"index": i, "ok": false, "path": itemPath, "error": err.Error()})
					} else {
						out = append(out, map[string]any{"index": i, "ok": true, "path": note.Path, "etag": note.ETag, "raw": note.Raw})
					}
				case "create":
					content, _ := item["content"].(string)
					fm, _ := item["frontmatter"].(map[string]any)
					if dryRun {
						out = append(out, map[string]any{"index": i, "ok": true, "dryRun": true, "path": itemPath, "bytes": len(content)})
						continue
					}
					note, err := h.svc.CreateNoteWithFrontmatter(vaultID, itemPath, content, fm)
					if err != nil {
						out = append(out, map[string]any{"index": i, "ok": false, "path": itemPath, "error": err.Error()})
					} else {
						out = append(out, map[string]any{"index": i, "ok": true, "path": note.Path, "etag": note.ETag})
					}
				case "patch":
					rawBytes, _ := json.Marshal(item)
					var pop service.PatchNoteOp
					_ = json.Unmarshal(rawBytes, &pop)
					if pOp, ok := item["patchOp"].(string); ok && pOp != "" {
						pop.Op = pOp
					} else if sub, ok := item["patch"].(map[string]any); ok {
						sb, _ := json.Marshal(sub)
						_ = json.Unmarshal(sb, &pop)
					}
					if dryRun {
						pop.DryRun = true
					}
					patchRes, err := h.svc.PatchNote(vaultID, itemPath, pop)
					if err != nil {
						out = append(out, map[string]any{"index": i, "ok": false, "path": itemPath, "error": err.Error()})
					} else {
						out = append(out, map[string]any{"index": i, "ok": true, "path": patchRes.Path, "etag": patchRes.ETagAfter, "diffSummary": patchRes.DiffSummary})
					}
				}
			}
			res = okJSON(map[string]any{"results": out})
		}
	}

	outcome := "allow"
	if res.IsError {
		outcome = "error"
	}
	h.logAudit(caller, "mcp."+name, vaultID, relPath, outcome, "", http.StatusOK, start)
	return res, nil
}

func (h *Handler) handleResourceTemplatesList(w http.ResponseWriter, req rpcRequest, caller mcpCaller, start time.Time) {
	h.logAudit(caller, "mcp.resources/templates/list", "", "", "allow", "", http.StatusOK, start)
	writeJSON(w, http.StatusOK, rpcResponse{
		JSONRPC: "2.0",
		ID:      req.ID,
		Result: map[string]any{
			"resourceTemplates": []map[string]any{
				{
					"uriTemplate": "obsidian://vault/{vaultId}/note/{path}",
					"name":        "Obsidian Note",
					"description": "Read a Markdown note by vaultId and relative path",
					"mimeType":    "text/markdown",
				},
			},
		},
	})
}

func (h *Handler) handleResourcesList(w http.ResponseWriter, req rpcRequest, caller mcpCaller, start time.Time) {
	if caller.rec != nil && h.authorizer != nil {
		dec := h.authorizer.Authorize(caller.rec, auth.AuthRequest{
			Channel:    auth.ChannelMCP,
			ClientIP:   caller.clientIP,
			Capability: auth.CapVaultRead,
		})
		if !dec.Allowed {
			h.logAudit(caller, "mcp.resources/list", "", "", "deny", dec.Code+": "+dec.Reason, http.StatusForbidden, start)
			writeJSON(w, http.StatusOK, rpcResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &rpcError{Code: rpcCodeForbidden, Message: "Forbidden: " + dec.Reason},
			})
			return
		}
	}

	resources := []map[string]any{
		{
			"uri":         "obsidian://vaults",
			"name":        "Obsidian Vaults",
			"description": "List of authorized Obsidian vaults",
			"mimeType":    "application/json",
		},
	}

	canReadNotes := caller.rec == nil || slices.Contains(caller.rec.Capabilities, auth.CapNoteRead)
	for _, v := range h.svc.ListVaults() {
		if caller.rec != nil && h.authorizer != nil && !h.authorizer.CanAccessVault(caller.rec, v.ID) {
			continue
		}
		resources = append(resources, map[string]any{
			"uri":         fmt.Sprintf("obsidian://vault/%s/tree", v.ID),
			"name":        v.Name + " (Tree)",
			"description": "Directory tree of vault " + v.Name,
			"mimeType":    "application/json",
		})
		if canReadNotes {
			recent, err := h.svc.ListRecentNotes(v.ID, 50, h.allowPathFunc(caller, v.ID))
			if err == nil {
				for _, n := range recent {
					resources = append(resources, map[string]any{
						"uri":         fmt.Sprintf("obsidian://vault/%s/note/%s", v.ID, n.Path),
						"name":        n.Title,
						"description": n.Path,
						"mimeType":    "text/markdown",
					})
				}
			}
		}
	}

	h.logAudit(caller, "mcp.resources/list", "", "", "allow", fmt.Sprintf("count=%d", len(resources)), http.StatusOK, start)
	writeJSON(w, http.StatusOK, rpcResponse{
		JSONRPC: "2.0",
		ID:      req.ID,
		Result:  map[string]any{"resources": resources},
	})
}

func (h *Handler) handleResourcesRead(w http.ResponseWriter, req rpcRequest, caller mcpCaller, start time.Time) {
	var params struct {
		URI string `json:"uri"`
	}
	if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.URI) == "" {
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: -32602, Message: "Missing resource uri"}})
		return
	}
	uri := strings.TrimSpace(params.URI)

	if uri == "obsidian://vaults" {
		if caller.rec != nil && h.authorizer != nil {
			dec := h.authorizer.Authorize(caller.rec, auth.AuthRequest{
				Channel:    auth.ChannelMCP,
				ClientIP:   caller.clientIP,
				Capability: auth.CapVaultRead,
			})
			if !dec.Allowed {
				h.logAudit(caller, "mcp.resources/read", "", uri, "deny", dec.Reason, http.StatusForbidden, start)
				writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: rpcCodeForbidden, Message: "Forbidden: " + dec.Reason}})
				return
			}
		}
		vaults := h.svc.ListVaults()
		var payload any = vaults
		if caller.rec != nil && h.authorizer != nil {
			canManage := slices.Contains(caller.rec.Capabilities, auth.CapVaultManage)
			filtered := make([]map[string]any, 0, len(vaults))
			for _, v := range vaults {
				if !h.authorizer.CanAccessVault(caller.rec, v.ID) {
					continue
				}
				item := map[string]any{"id": v.ID, "name": v.Name, "noteCount": v.NoteCount}
				if canManage {
					item["rootPath"] = v.RootPath
				}
				filtered = append(filtered, item)
			}
			payload = filtered
		}
		b, _ := json.MarshalIndent(payload, "", "  ")
		h.logAudit(caller, "mcp.resources/read", "", uri, "allow", "", http.StatusOK, start)
		writeJSON(w, http.StatusOK, rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"contents": []map[string]any{
					{"uri": uri, "mimeType": "application/json", "text": string(b)},
				},
			},
		})
		return
	}

	if !strings.HasPrefix(uri, "obsidian://vault/") {
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: -32602, Message: "Unsupported resource URI scheme"}})
		return
	}
	rest := strings.TrimPrefix(uri, "obsidian://vault/")
	slash := strings.IndexByte(rest, '/')
	if slash <= 0 {
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: -32602, Message: "Invalid vault resource URI"}})
		return
	}
	vaultID := rest[:slash]
	tail := rest[slash+1:]

	if tail == "tree" {
		if caller.rec != nil && h.authorizer != nil {
			dec := h.authorizer.Authorize(caller.rec, auth.AuthRequest{
				Channel:    auth.ChannelMCP,
				ClientIP:   caller.clientIP,
				Capability: auth.CapVaultRead,
				VaultID:    vaultID,
			})
			if !dec.Allowed {
				h.logAudit(caller, "mcp.resources/read", vaultID, "tree", "deny", dec.Reason, http.StatusForbidden, start)
				writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: rpcCodeForbidden, Message: "Forbidden: " + dec.Reason}})
				return
			}
		}
		tree, err := h.svc.GetTree(vaultID, true)
		if err != nil {
			writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: -32002, Message: err.Error()}})
			return
		}
		filtered := filterMCPTree(tree, "", 10, true, h.allowPathFunc(caller, vaultID))
		b, _ := json.MarshalIndent(filtered, "", "  ")
		h.logAudit(caller, "mcp.resources/read", vaultID, "tree", "allow", "", http.StatusOK, start)
		writeJSON(w, http.StatusOK, rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"contents": []map[string]any{
					{"uri": uri, "mimeType": "application/json", "text": string(b)},
				},
			},
		})
		return
	}

	if !strings.HasPrefix(tail, "note/") {
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: -32602, Message: "Unsupported resource path"}})
		return
	}
	rawNotePath := strings.TrimPrefix(tail, "note/")
	if err := security.CheckEncodedTraversal(rawNotePath); err != nil {
		h.logAudit(caller, "mcp.resources/read", vaultID, rawNotePath, "deny", err.Error(), http.StatusForbidden, start)
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: rpcCodeForbidden, Message: "Forbidden: " + err.Error()}})
		return
	}
	notePath, err := url.PathUnescape(rawNotePath)
	if err != nil {
		notePath = rawNotePath
	}

	if caller.rec != nil && h.authorizer != nil {
		dec := h.authorizer.Authorize(caller.rec, auth.AuthRequest{
			Channel:    auth.ChannelMCP,
			ClientIP:   caller.clientIP,
			Capability: auth.CapNoteRead,
			VaultID:    vaultID,
			Path:       notePath,
		})
		if !dec.Allowed {
			h.logAudit(caller, "mcp.resources/read", vaultID, notePath, "deny", dec.Code+": "+dec.Reason, http.StatusForbidden, start)
			writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: rpcCodeForbidden, Message: "Forbidden: " + dec.Reason}})
			return
		}
		notePath = dec.NormalizedPath
	}

	note, err := h.svc.GetNote(vaultID, notePath)
	if err != nil {
		if isForbiddenPathErr(err) {
			h.logAudit(caller, "mcp.resources/read", vaultID, notePath, "deny", err.Error(), http.StatusForbidden, start)
			writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: rpcCodeForbidden, Message: "Forbidden: " + err.Error()}})
			return
		}
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: -32002, Message: err.Error()}})
		return
	}
	h.logAudit(caller, "mcp.resources/read", vaultID, note.Path, "allow", "", http.StatusOK, start)
	writeJSON(w, http.StatusOK, rpcResponse{
		JSONRPC: "2.0",
		ID:      req.ID,
		Result: map[string]any{
			"contents": []map[string]any{
				{"uri": uri, "mimeType": "text/markdown", "text": note.Raw},
			},
		},
	})
}

func (h *Handler) logAudit(caller mcpCaller, action, vaultID, relPath, outcome, reason string, status int, start time.Time) {
	if h.audit == nil {
		return
	}
	tokenID := "internal"
	if caller.rec != nil {
		tokenID = caller.rec.ID
	}
	_ = h.audit.Log(auth.AuditEntry{
		Channel:    auth.ChannelMCP,
		TokenID:    tokenID,
		ClientIP:   caller.clientIP,
		Action:     action,
		VaultID:    vaultID,
		Path:       relPath,
		Outcome:    outcome,
		Reason:     reason,
		HTTPStatus: status,
		LatencyMs:  time.Since(start).Milliseconds(),
	})
}

func extractMCPToken(r *http.Request) (string, bool) {
	if hdr := strings.TrimSpace(r.Header.Get("X-Obsidian-Api-Key")); hdr != "" {
		return hdr, true
	}
	authHdr := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(authHdr) >= 7 && strings.EqualFold(authHdr[:7], "Bearer ") {
		tok := strings.TrimSpace(authHdr[7:])
		if tok != "" {
			return tok, true
		}
	}
	return "", false
}

func extractClientIP(r *http.Request) string {
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		if idx := strings.IndexByte(xff, ','); idx >= 0 {
			xff = strings.TrimSpace(xff[:idx])
		}
		if xff != "" {
			return xff
		}
	}
	if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
		return xri
	}
	return r.RemoteAddr
}

func filterMCPLinks(links []model.LinkItem, allowPath func(string) bool) []model.LinkItem {
	if allowPath == nil || len(links) == 0 {
		return links
	}
	out := make([]model.LinkItem, 0, len(links))
	for _, l := range links {
		if l.IsResolved && l.Resolved != "" && !allowPath(l.Resolved) {
			continue
		}
		out = append(out, l)
	}
	return out
}

func filterMCPGraph(g model.GraphResponse, allowPath func(string) bool) model.GraphResponse {
	allowed := make(map[string]bool, len(g.Nodes))
	nodes := make([]model.GraphNode, 0, len(g.Nodes))
	for _, n := range g.Nodes {
		if allowPath(n.ID) {
			allowed[n.ID] = true
			nodes = append(nodes, n)
		}
	}
	edges := make([]model.GraphEdge, 0, len(g.Edges))
	for _, e := range g.Edges {
		if allowed[e.Source] && allowed[e.Target] {
			edges = append(edges, e)
		}
	}
	g.Nodes = nodes
	g.Edges = edges
	g.TotalAll = len(nodes)
	return g
}

func filterMCPTree(nodes []*model.TreeNode, prefix string, maxDepth int, includeFiles bool, allowPath func(string) bool) []*model.TreeNode {
	var walk func(list []*model.TreeNode, curDepth int) []*model.TreeNode
	walk = func(list []*model.TreeNode, curDepth int) []*model.TreeNode {
		var out []*model.TreeNode
		for _, n := range list {
			if prefix != "" {
				isAncestor := strings.HasPrefix(prefix, n.Path+"/")
				isMatch := n.Path == prefix || strings.HasPrefix(n.Path, prefix+"/")
				if !isAncestor && !isMatch {
					continue
				}
				if isAncestor && n.IsDir {
					children := walk(n.Children, curDepth)
					out = append(out, children...)
					continue
				}
			}
			if !n.IsDir {
				if !includeFiles {
					continue
				}
				if allowPath != nil && !allowPath(n.Path) {
					continue
				}
				cp := *n
				out = append(out, &cp)
				continue
			}
			var children []*model.TreeNode
			if curDepth < maxDepth {
				children = walk(n.Children, curDepth+1)
			}
			dirAllowed := allowPath == nil || allowPath(n.Path)
			if !dirAllowed && len(children) == 0 {
				continue
			}
			cp := *n
			cp.Children = children
			if cp.FolderNotePath != "" && allowPath != nil && !allowPath(cp.FolderNotePath) {
				cp.FolderNotePath = ""
				cp.FolderNoteKind = ""
			}
			out = append(out, &cp)
		}
		return out
	}
	res := walk(nodes, 1)
	if res == nil {
		return []*model.TreeNode{}
	}
	return res
}

func okJSON(v any) toolCallResult {
	b, _ := json.MarshalIndent(v, "", "  ")
	return toolCallResult{Content: []toolContent{{Type: "text", Text: string(b)}}, IsError: false}
}

func errResult(msg string) toolCallResult {
	return toolCallResult{Content: []toolContent{{Type: "text", Text: msg}}, IsError: true}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
