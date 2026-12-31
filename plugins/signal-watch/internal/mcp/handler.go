package mcp

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"

	"lwt/plugins/signal-watch/internal/archive"
	"lwt/plugins/signal-watch/internal/model"
	"lwt/plugins/signal-watch/internal/service"
)

const (
	MaxInboundBodyBytes  = 2 * 1024 * 1024 // Align with host McpEndpoints.MaxRpcBodyBytes
	MaxOutboundTextBytes = 256 * 1024      // Plugin outbound safety budget (R6)
	DefaultBodyPreview   = 4 * 1024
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

// Handler implements stateless Streamable HTTP JSON-RPC 2.0 MCP endpoint (/mcp).
type Handler struct {
	svc            *service.SignalService
	internalSecret string
}

func NewHandler(svc *service.SignalService, secretOverride string) *Handler {
	sec := secretOverride
	if sec == "" {
		sec = os.Getenv("LWT_INTERNAL_SECRET")
	}
	return &Handler{svc: svc, internalSecret: sec}
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		writeJSON(w, http.StatusOK, map[string]any{
			"name":      "signal-watch-mcp",
			"transport": "streamable_http",
			"protocol":  "2024-11-05",
			"version":   "0.1.0",
		})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, rpcResponse{
			JSONRPC: "2.0",
			Error:   &rpcError{Code: -32600, Message: "Method not allowed"},
		})
		return
	}

	// Enforce X-LWT-Internal-Secret via constant-time compare (R6).
	provided := r.Header.Get("X-LWT-Internal-Secret")
	expected := h.internalSecret
	if expected == "" {
		expected = os.Getenv("LWT_INTERNAL_SECRET")
	}
	if expected == "" || len(provided) != len(expected) || subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) != 1 {
		writeJSON(w, http.StatusUnauthorized, rpcResponse{
			JSONRPC: "2.0",
			Error:   &rpcError{Code: -32001, Message: "Unauthorized: invalid or missing X-LWT-Internal-Secret"},
		})
		return
	}

	body, err := io.ReadAll(io.LimitReader(r.Body, MaxInboundBodyBytes+1))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "Failed to read body"}})
		return
	}
	if len(body) > MaxInboundBodyBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32600, Message: "Request body exceeds 2 MiB limit"}})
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
				"serverInfo":      map[string]any{"name": "signal-watch-mcp", "version": "0.1.0"},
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
		res := h.dispatch(r.Context(), params.Name, params.Arguments)
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: res})
	default:
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: &rpcError{Code: -32601, Message: "Method not found: " + req.Method}})
	}
}

func ToolDefinitions() []toolDef {
	return []toolDef{
		{
			Name:        "signal_list_sources",
			Description: "列出已配置信源、健康状态与采集覆盖率",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
			Name:        "signal_search_items",
			Description: "按分类、日期范围、关键词与去重簇检索归档信息",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"category":  map[string]any{"type": "string", "description": "分类标识"},
					"from":      map[string]any{"type": "string", "description": "开始日期 YYYY-MM-DD 或 RFC3339"},
					"to":        map[string]any{"type": "string", "description": "结束日期 YYYY-MM-DD 或 RFC3339"},
					"q":         map[string]any{"type": "string", "description": "全文检索关键词"},
					"dedupMode": map[string]any{"type": "string", "enum": []string{"cluster", "raw"}, "description": "去重视图模式"},
					"limit":     map[string]any{"type": "integer", "description": "返回条数（默认 20，最大 100）"},
				},
			},
		},
		{
			Name:        "signal_get_item_detail",
			Description: "读取单条信息元数据、外置正文与相似簇成员",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"itemId":   map[string]any{"type": "string", "description": "信息项 item_id"},
					"offset":   map[string]any{"type": "integer", "description": "正文字符偏移量（默认 0）"},
					"maxChars": map[string]any{"type": "integer", "description": "单次读取正文最大字符数（默认 4096）"},
				},
				"required": []string{"itemId"},
			},
		},
		{
			Name:        "signal_get_daily_digest",
			Description: "读取指定分类与日期的本地 Markdown 归档摘要",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"category": map[string]any{"type": "string", "description": "分类标识"},
					"date":     map[string]any{"type": "string", "description": "UTC 日期 YYYY-MM-DD"},
				},
				"required": []string{"category", "date"},
			},
		},
		{
			Name:        "signal_get_trends",
			Description: "查询主题风向指标（有效声量、Z-score、共振度、收缩情绪与置信度）",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"window":   map[string]any{"type": "string", "enum": []string{"24h", "7d", "14d"}},
					"category": map[string]any{"type": "string"},
					"topicId":  map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "signal_trigger_fetch",
			Description: "异步触发指定或全部信源采集，立即返回 runId（不阻塞）",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"sourceId":  map[string]any{"type": "string", "description": "可选指定信源 ID，空表示全部启用信源"},
					"requestId": map[string]any{"type": "string", "description": "可选幂等请求 ID"},
				},
			},
		},
		{
			Name:        "signal_get_run_status",
			Description: "查询异步采集或索引重建任务进度与统计",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"runId": map[string]any{"type": "string", "description": "任务 runId / jobId"},
				},
				"required": []string{"runId"},
			},
		},
		{
			Name:        "signal_upsert_source",
			Description: "新增或更新信源及适配器配置（自动执行 SSRF 与 Schema 校验）",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"source": map[string]any{"type": "object", "description": "SourceConfig JSON 对象"},
				},
				"required": []string{"source"},
			},
		},
		{
			Name:        "signal_manage_topic",
			Description: "创建或更新风向追踪主题与告警阈值",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"topic": map[string]any{"type": "object", "description": "TopicConfig JSON 对象"},
				},
				"required": []string{"topic"},
			},
		},
		{
			Name:        "signal_delete_source",
			Description: "停用或删除指定信源（保留历史本地归档文本）",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"sourceId": map[string]any{"type": "string", "description": "信源 ID"},
				},
				"required": []string{"sourceId"},
			},
		},
	}
}

func (h *Handler) dispatch(ctx context.Context, name string, args map[string]any) toolCallResult {
	switch name {
	case "signal_list_sources":
		sources := h.svc.ListSources()
		stats := h.svc.Stats(ctx)
		return okJSON(map[string]any{"sources": sources, "coverageRatio": stats.CoverageRatio})

	case "signal_search_items":
		limit := intArg(args, "limit", 20)
		if limit > 100 {
			limit = 100
		}
		items, err := h.svc.Store().SearchItems(ctx, archive.SearchFilter{
			Category:  strArg(args, "category"),
			FromUnix:  parseTimeArg(strArg(args, "from"), false),
			ToUnix:    parseTimeArg(strArg(args, "to"), true),
			Query:     strArg(args, "q"),
			DedupMode: strArg(args, "dedupMode"),
			Limit:     limit,
		})
		if err != nil {
			return errResult(err.Error())
		}
		return okJSON(map[string]any{"items": items, "count": len(items)})

	case "signal_get_item_detail":
		itemID := strArg(args, "itemId")
		if itemID == "" {
			return errResult("itemId is required")
		}
		it, members, err := h.svc.Store().GetItemWithCluster(ctx, itemID)
		if err != nil {
			return errResult("item not found: " + err.Error())
		}
		offset := intArg(args, "offset", 0)
		maxChars := intArg(args, "maxChars", DefaultBodyPreview)
		if maxChars > 32768 {
			maxChars = 32768
		}
		body, truncated, _ := h.svc.Archive().ReadBody(it.BodyRef, offset, maxChars)
		return okJSON(map[string]any{
			"item":           it,
			"body":           body,
			"bodyTruncated":  truncated,
			"clusterMembers": members,
		})

	case "signal_get_daily_digest":
		cat := strArg(args, "category")
		date := strArg(args, "date")
		md, err := h.svc.Archive().ReadDailyDigest(cat, date)
		if err != nil {
			return errResult(err.Error())
		}
		return okText(md)

	case "signal_get_trends":
		win := strArg(args, "window")
		if tid := strArg(args, "topicId"); tid != "" {
			tm, err := h.svc.ComputeTrendByID(ctx, tid, win)
			if err != nil {
				return errResult(err.Error())
			}
			return okJSON(tm)
		}
		trends := h.svc.ComputeTrends(ctx, win, strArg(args, "category"))
		return okJSON(map[string]any{"trends": trends})

	case "signal_trigger_fetch":
		rec, err := h.svc.TriggerFetch(strArg(args, "sourceId"), strArg(args, "requestId"))
		if err != nil {
			return errResult(err.Error())
		}
		return okJSON(rec)

	case "signal_get_run_status":
		runID := strArg(args, "runId")
		rec, ok := h.svc.GetRun(runID)
		if !ok {
			return errResult("run not found: " + runID)
		}
		return okJSON(rec)

	case "signal_upsert_source":
		raw, err := json.Marshal(args["source"])
		if err != nil {
			return errResult("invalid source payload")
		}
		var src model.SourceConfig
		if err := json.Unmarshal(raw, &src); err != nil {
			return errResult("decode source: " + err.Error())
		}
		saved, err := h.svc.UpsertSource(src)
		if err != nil {
			return errResult(err.Error())
		}
		return okJSON(saved)

	case "signal_manage_topic":
		raw, err := json.Marshal(args["topic"])
		if err != nil {
			return errResult("invalid topic payload")
		}
		var t model.TopicConfig
		if err := json.Unmarshal(raw, &t); err != nil {
			return errResult("decode topic: " + err.Error())
		}
		saved, err := h.svc.UpsertTopic(t)
		if err != nil {
			return errResult(err.Error())
		}
		return okJSON(saved)

	case "signal_delete_source":
		sid := strArg(args, "sourceId")
		if sid == "" {
			return errResult("sourceId is required")
		}
		if err := h.svc.DeleteSource(sid); err != nil {
			return errResult(err.Error())
		}
		return okJSON(map[string]any{"deleted": sid, "archiveRetained": true})

	default:
		return errResult("unknown tool: " + name)
	}
}

func okJSON(v any) toolCallResult {
	b, _ := json.Marshal(v)
	return okText(string(b))
}

func okText(s string) toolCallResult {
	if len(s) > MaxOutboundTextBytes {
		s = s[:MaxOutboundTextBytes-64] + "\n...[truncated to 256 KiB MCP budget]"
	}
	return toolCallResult{
		Content: []toolContent{{Type: "text", Text: s}},
	}
}

func errResult(msg string) toolCallResult {
	return toolCallResult{
		Content: []toolContent{{Type: "text", Text: msg}},
		IsError: true,
	}
}

func strArg(args map[string]any, key string) string {
	if args == nil {
		return ""
	}
	if v, ok := args[key].(string); ok {
		return v
	}
	return ""
}

func intArg(args map[string]any, key string, def int) int {
	if args == nil {
		return def
	}
	if v, ok := args[key].(float64); ok && int(v) > 0 {
		return int(v)
	}
	return def
}

func parseTimeArg(raw string, endOfDay bool) int64 {
	if raw == "" {
		return 0
	}
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		return t.UTC().Unix()
	}
	if t, err := time.Parse("2006-01-02", raw); err == nil {
		if endOfDay {
			t = t.Add(24*time.Hour - time.Second)
		}
		return t.UTC().Unix()
	}
	return 0
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

var _ = fmt.Sprintf
