package mcp

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"

	"lwt/obsidian-vault/internal/model"
	"lwt/obsidian-vault/internal/service"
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

type toolContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type toolCallResult struct {
	Content []toolContent `json:"content"`
	IsError bool          `json:"isError"`
}

// Handler 提供无状态 Streamable HTTP JSON-RPC 2.0 MCP 端点（兼容 Go 1.24 零额外依赖）。
type Handler struct {
	svc *service.VaultService
}

func NewHandler(svc *service.VaultService) *Handler {
	return &Handler{svc: svc}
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
	body, err := io.ReadAll(io.LimitReader(r.Body, 4*1024*1024))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "Failed to read body"}})
		return
	}
	var req rpcRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "Invalid JSON"}})
		return
	}

	switch req.Method {
	case "initialize":
		writeJSON(w, http.StatusOK, rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": "2024-11-05",
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": "obsidian-vault-mcp", "version": "0.1.0"},
			},
		})
	case "notifications/initialized", "ping":
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}})
	case "tools/list":
		writeJSON(w, http.StatusOK, rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{"tools": ToolDefinitions()},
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
		res := h.dispatch(params.Name, params.Arguments)
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: res})
	default:
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: -32601, Message: "Method not found: " + req.Method}})
	}
}

// ToolDefinitions 返回与 plugin.json 对齐的工具契约定义。
func ToolDefinitions() []toolDef {
	return []toolDef{
		{
			Name:        "obsidian_list_vaults",
			Description: "列出已注册的 Obsidian Vault 笔记库及其路径、笔记数、Folder Notes 配置摘要",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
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
		{
			Name:        "obsidian_search",
			Description: "在 Obsidian Vault 中搜索笔记（支持中文、标题、正文、路径、别名与标签过滤）",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"vault": map[string]any{"type": "string", "description": "Vault ID"},
					"q":     map[string]any{"type": "string", "description": "搜索关键词"},
					"tag":   map[string]any{"type": "string", "description": "可选标签过滤"},
					"limit": map[string]any{"type": "integer", "description": "最大返回条数（默认 20）"},
				},
				"required": []string{"vault"},
			},
		},
		{
			Name:        "obsidian_read_note",
			Description: "读取指定笔记原文、Frontmatter、标题大纲、正反向链接与 ETag",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"vault": map[string]any{"type": "string", "description": "Vault ID"},
					"path":  map[string]any{"type": "string", "description": "笔记相对路径"},
				},
				"required": []string{"vault", "path"},
			},
		},
		{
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
		{
			Name:        "obsidian_create_note",
			Description: "在 Vault 中新建笔记（禁止覆盖已存在文件，支持 dryRun 预览）",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"vault":   map[string]any{"type": "string", "description": "Vault ID"},
					"path":    map[string]any{"type": "string", "description": "新建笔记相对路径"},
					"content": map[string]any{"type": "string", "description": "Markdown 内容"},
					"dryRun":  map[string]any{"type": "boolean", "description": "为 true 时仅校验不写盘"},
				},
				"required": []string{"vault", "path", "content"},
			},
		},
		{
			Name:        "obsidian_update_note",
			Description: "安全更新或追加笔记内容（强制要求 expectedEtag 或 append=true，支持 dryRun，禁止写 .obsidian/）",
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
		{
			Name:        "obsidian_trash_note",
			Description: "安全删除笔记（移入 .trash/ 回收站，禁止物理删除与操作 .obsidian/，支持 dryRun）",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"vault":  map[string]any{"type": "string", "description": "Vault ID"},
					"path":   map[string]any{"type": "string", "description": "笔记相对路径"},
					"dryRun": map[string]any{"type": "boolean", "description": "为 true 时仅校验不移动"},
				},
				"required": []string{"vault", "path"},
			},
		},
	}
}

func (h *Handler) dispatch(name string, args map[string]any) toolCallResult {
	str := func(k string) string {
		if v, ok := args[k].(string); ok {
			return v
		}
		return ""
	}
	boolArg := func(k string) bool {
		v, _ := args[k].(bool)
		return v
	}
	intArg := func(k string, def int) int {
		if v, ok := args[k].(float64); ok {
			return int(v)
		}
		return def
	}

	switch name {
	case "obsidian_list_vaults":
		return okJSON(h.svc.ListVaults())
	case "obsidian_list_folder":
		ov, err := h.svc.GetFolderOverview(str("vault"), str("path"))
		if err != nil {
			return errResult(err.Error())
		}
		return okJSON(ov)
	case "obsidian_search":
		res, err := h.svc.Search(str("vault"), str("q"), str("tag"), intArg("limit", 20))
		if err != nil {
			return errResult(err.Error())
		}
		return okJSON(res)
	case "obsidian_read_note":
		note, err := h.svc.GetNote(str("vault"), str("path"))
		if err != nil {
			return errResult(err.Error())
		}
		return okJSON(note)
	case "obsidian_get_links":
		links, err := h.svc.GetLinks(str("vault"), str("path"))
		if err != nil {
			return errResult(err.Error())
		}
		return okJSON(links)
	case "obsidian_create_note":
		vaultID, rel, content := str("vault"), str("path"), str("content")
		if boolArg("dryRun") {
			return okJSON(map[string]any{"dryRun": true, "vault": vaultID, "path": rel, "bytes": len(content)})
		}
		note, err := h.svc.CreateNote(vaultID, rel, content)
		if err != nil {
			return errResult(err.Error())
		}
		return okJSON(map[string]any{"ok": true, "path": note.Path, "etag": note.ETag})
	case "obsidian_update_note":
		vaultID, rel, content := str("vault"), str("path"), str("content")
		expected := str("expectedEtag")
		appendMode := boolArg("append")
		if !appendMode && expected == "" {
			return errResult("覆盖写入必须提供 expectedEtag，或设置 append=true 进行追加")
		}
		if boolArg("dryRun") {
			return okJSON(map[string]any{"dryRun": true, "vault": vaultID, "path": rel, "append": appendMode, "bytes": len(content)})
		}
		if appendMode {
			existing, err := h.svc.GetNote(vaultID, rel)
			if err != nil {
				return errResult(err.Error())
			}
			content = existing.Raw + "\n" + content
			expected = existing.ETag
		}
		note, err := h.svc.SaveNote(vaultID, rel, content, expected)
		if err != nil {
			if ce, ok := err.(*model.ConflictError); ok {
				return errResult(fmt.Sprintf("ETag 并发冲突: 当前磁盘 etag=%s（请重新读取后重试）", ce.CurrentETag))
			}
			return errResult(err.Error())
		}
		return okJSON(map[string]any{"ok": true, "path": note.Path, "etag": note.ETag})
	case "obsidian_trash_note":
		vaultID, rel := str("vault"), str("path")
		if boolArg("dryRun") {
			return okJSON(map[string]any{"dryRun": true, "vault": vaultID, "path": rel, "action": "move_to_trash"})
		}
		trashPath, err := h.svc.DeleteNote(vaultID, rel, false)
		if err != nil {
			return errResult(err.Error())
		}
		return okJSON(map[string]any{"ok": true, "trashPath": trashPath})
	default:
		return errResult("Unknown tool: " + name)
	}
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
