package main

import (
	"encoding/json"
	"io"
	"os"
	"strings"
	"time"
)

// Sample out-of-process resource adapter for LWT Resource Hub.
// Protocol: reads a single JSON request from stdin and writes a single JSON response to stdout.
// Must be compiled and pre-registered by the local administrator in stateDir/adapters/allowlist.json.

type request struct {
	Op         string `json:"op"`
	SourceID   string `json:"sourceId"`
	Query      *query `json:"query,omitempty"`
	Cursor     string `json:"cursor,omitempty"`
	ExternalID string `json:"externalId,omitempty"`
	FormatID   string `json:"formatId,omitempty"`
}

type query struct {
	Keyword string `json:"keyword"`
	Limit   int    `json:"limit"`
}

type format struct {
	FormatID     string `json:"formatId"`
	Label        string `json:"label"`
	MIME         string `json:"mime"`
	Encoding     string `json:"encoding"`
	Downloadable bool   `json:"downloadable"`
	Previewable  bool   `json:"previewable"`
}

type resource struct {
	ExternalID   string   `json:"externalId"`
	Type         string   `json:"type"`
	Title        string   `json:"title"`
	Authors      []string `json:"authors"`
	Language     string   `json:"language"`
	Edition      string   `json:"edition"`
	RightsStatus string   `json:"rightsStatus"`
	License      string   `json:"license"`
	Formats      []format `json:"formats"`
}

type sampleItem struct {
	res  resource
	text string
}

var catalog = []sampleItem{
	{
		res: resource{
			ExternalID:   "oop-demo-1",
			Type:         "document",
			Title:        "进程外适配器样例文档",
			Authors:      []string{"LWT 示例"},
			Language:     "zh",
			Edition:      "sample-v1",
			RightsStatus: "public-domain",
			License:      "CC0-1.0",
			Formats: []format{{
				FormatID:     "txt-utf8",
				Label:        "TXT (UTF-8)",
				MIME:         "text/plain; charset=utf-8",
				Encoding:     "utf-8",
				Downloadable: true,
				Previewable:  true,
			}},
		},
		text: "进程外适配器样例文档\n\n本内容由本地管理员预配置的固定进程外适配器返回，仅通过标准输入输出 JSON 通信。\n",
	},
}

func handle(req request) map[string]any {
	switch req.Op {
	case "health":
		return map[string]any{
			"ok": true,
			"health": map[string]any{
				"healthy":   true,
				"status":    "ok",
				"message":   "sample-oop-adapter ready",
				"checkedAt": time.Now().UTC(),
			},
		}
	case "search":
		kw := ""
		if req.Query != nil {
			kw = strings.ToLower(strings.TrimSpace(req.Query.Keyword))
		}
		var items []resource
		for _, it := range catalog {
			if kw == "" || strings.Contains(strings.ToLower(it.res.Title+" "+it.text), kw) {
				items = append(items, it.res)
			}
		}
		return map[string]any{
			"ok": true,
			"search": map[string]any{
				"items": items,
				"total": len(items),
			},
		}
	case "detail":
		for _, it := range catalog {
			if it.res.ExternalID == req.ExternalID {
				return map[string]any{"ok": true, "detail": it.res}
			}
		}
		return map[string]any{"ok": false, "error": "resource not found"}
	case "resolve":
		for _, it := range catalog {
			if it.res.ExternalID == req.ExternalID {
				return map[string]any{
					"ok": true,
					"plan": map[string]any{
						"kind":         "inline-text",
						"inlineText":   it.text,
						"filename":     "sample-oop-doc.txt",
						"mime":         "text/plain; charset=utf-8",
						"encoding":     "utf-8",
						"expectedSize": len(it.text),
					},
				}
			}
		}
		return map[string]any{"ok": false, "error": "resource not found"}
	default:
		return map[string]any{"ok": false, "error": "unsupported op"}
	}
}

func main() {
	raw, err := io.ReadAll(io.LimitReader(os.Stdin, 256*1024))
	if err != nil {
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": false, "error": err.Error()})
		return
	}
	var req request
	if err := json.Unmarshal(raw, &req); err != nil {
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": false, "error": "invalid json request"})
		return
	}
	_ = json.NewEncoder(os.Stdout).Encode(handle(req))
}
