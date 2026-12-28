package server_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/server"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

type scriptedToolLLM struct {
	replies []string
	idx     int
	prompts []string
}

func (m *scriptedToolLLM) StreamChat(_ context.Context, opts llm.RequestOptions, _ func(string) error) (string, error) {
	if len(opts.Messages) > 0 {
		m.prompts = append(m.prompts, opts.Messages[len(opts.Messages)-1].Content)
	}
	if m.idx >= len(m.replies) {
		return `{"answer":"兜底回答","edits":[]}`, nil
	}
	out := m.replies[m.idx]
	m.idx++
	return out, nil
}

func TestWorkspaceToolsReActPatchAndMCP(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, _ := st.SaveNovel(model.NovelProject{Title: "长篇测试"})
	ch1, _ := st.SaveChapter(model.NovelChapter{
		ProjectID: p.ID,
		ChapterNo: 1,
		Title:     "雨夜来客",
		ContentMD: "第一行：雨夜海港风声呼啸。\n第二行：主角拾起了一枚银色怀表。",
	})

	// WS-TOOL-01 & WS-TOOL-02: ReAct tool_call (read_chapter) -> local patch_text (old_text + value)
	mock := &scriptedToolLLM{
		replies: []string{
			`{"tool_call":{"name":"read_chapter","args":{"chapter":"1","start_line":1,"end_line":10}}}`,
			`{"answer":"已读取第1章原文，将雨夜改为雪夜。","edits":[{"target_kind":"novel_chapter","target_id":"` + ch1.ID + `","field":"content_md","old_text":"雨夜海港","value":"雪夜海港"}]}`,
		},
	}
	h := server.New(service.New(st, mock), server.Options{}).Handler()

	sBytes := doJSON(t, h, "POST", "/api/assistant/sessions", `{"title":"工具测试","context":{"novel_id":"`+p.ID+`"}}`, 200)
	var sess store.AssistantSession
	_ = json.Unmarshal(sBytes, &sess)

	mBytes := doJSON(t, h, "POST", "/api/assistant/sessions/"+sess.ID+"/messages",
		`{"message":"把第1章的雨夜海港改成雪夜海港","context":{"novel_id":"`+p.ID+`"}}`, 200)
	if len(mock.prompts) != 2 || !strings.Contains(mock.prompts[1], "银色怀表") {
		t.Fatalf("expected 2nd prompt to contain read_chapter result, prompts=%d", len(mock.prompts))
	}

	var mResp struct {
		Reply store.AssistantMessage `json:"reply"`
	}
	_ = json.Unmarshal(mBytes, &mResp)
	if len(mResp.Reply.Changes) != 1 || !strings.Contains(mResp.Reply.Changes[0].After, "雪夜海港") || !strings.Contains(mResp.Reply.Changes[0].After, "银色怀表") {
		t.Fatalf("expected local patch preserving other lines, got %+v", mResp.Reply.Changes)
	}

	// MCP Endpoint: tools/list, tools/call (grep_novel), and WS-TOOL-06 path traversal block
	listBytes := doJSON(t, h, "POST", "/mcp", `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`, 200)
	if !strings.Contains(string(listBytes), "read_chapter") || !strings.Contains(string(listBytes), "grep_novel") {
		t.Fatalf("MCP tools/list missing core tools: %s", string(listBytes))
	}
	grepBytes := doJSON(t, h, "POST", "/mcp",
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"grep_novel","arguments":{"novel_id":"`+p.ID+`","query":"怀表"}}}`, 200)
	if !strings.Contains(string(grepBytes), "银色怀表") {
		t.Fatalf("MCP grep_novel failed: %s", string(grepBytes))
	}
	badBytes := doJSON(t, h, "POST", "/mcp",
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"read_chapter","arguments":{"novel_id":"../etc","chapter":"1"}}}`, 200)
	if !strings.Contains(string(badBytes), `"isError":true`) {
		t.Fatalf("expected path traversal rejection, got: %s", string(badBytes))
	}
}
