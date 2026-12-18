package provider

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestStreamSanitizesDottedToolNamesOnWireAndRestoresThem(t *testing.T) {
	var gotName string
	var gotHistory string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var req struct {
			Tools []struct {
				Function struct {
					Name string `json:"name"`
				} `json:"function"`
			} `json:"tools"`
			Messages []struct {
				ToolCalls []struct {
					Function struct {
						Name string `json:"name"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"messages"`
		}
		_ = json.Unmarshal(raw, &req)
		if len(req.Tools) > 0 {
			gotName = req.Tools[0].Function.Name
		}
		for _, m := range req.Messages {
			for _, tc := range m.ToolCalls {
				gotHistory = tc.Function.Name
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"","tool_calls":[{"id":"call_1","type":"function","function":{"name":"ui_get_route","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}`))
	}))
	defer srv.Close()

	client, err := NewOpenAI(Options{BaseURL: srv.URL, AllowLoopback: true})
	if err != nil {
		t.Fatalf("NewOpenAI: %v", err)
	}
	resp, err := client.Stream(context.Background(), ChatRequest{
		Model: "m",
		Messages: []Message{
			{Role: "user", Content: "hi"},
			{Role: "assistant", ToolCalls: []ToolCall{{ID: "prev", Type: "function", Function: FunctionCall{Name: "ui.get_route"}}}},
		},
		Tools: []map[string]any{{
			"type":     "function",
			"function": map[string]any{"name": "ui.get_route", "description": "r", "parameters": map[string]any{"type": "object"}},
		}},
	}, nil)
	if err != nil {
		t.Fatalf("Stream: %v", err)
	}
	if gotName != "ui_get_route" {
		t.Fatalf("outbound tool name = %q, want ui_get_route", gotName)
	}
	if gotHistory != "ui_get_route" {
		t.Fatalf("outbound history tool name = %q, want ui_get_route", gotHistory)
	}
	if len(resp.ToolCalls) != 1 || resp.ToolCalls[0].Function.Name != "ui.get_route" {
		t.Fatalf("restored tool calls = %+v, want ui.get_route", resp.ToolCalls)
	}
}

func TestStreamEventsParsesReasoningThinkTagsAndUsage(t *testing.T) {
	var wire map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &wire)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte(
			"data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"plan \"}}]}\n\n" +
				"data: {\"choices\":[{\"delta\":{\"content\":\"<thi\"}}]}\n\n" +
				"data: {\"choices\":[{\"delta\":{\"content\":\"nk>secret thought</think>Hello \"}}]}\n\n" +
				"data: {\"choices\":[{\"delta\":{\"content\":\"world\"}}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":4,\"total_tokens\":7}}\n\n" +
				"data: [DONE]\n\n"))
	}))
	defer srv.Close()

	client, err := NewOpenAI(Options{BaseURL: srv.URL, AllowLoopback: true})
	if err != nil {
		t.Fatalf("NewOpenAI: %v", err)
	}
	var deltas []string
	var reasonings []string
	resp, err := client.StreamEvents(context.Background(), ChatRequest{
		Model:    "m",
		Messages: []Message{{Role: "user", Content: "hi"}},
	}, StreamCallbacks{
		OnDelta:     func(s string) { deltas = append(deltas, s) },
		OnReasoning: func(s string) { reasonings = append(reasonings, s) },
	})
	if err != nil {
		t.Fatalf("StreamEvents: %v", err)
	}
	if got := strings.Join(reasonings, ""); got != "plan secret thought" {
		t.Fatalf("reasoning = %q", got)
	}
	if got := strings.Join(deltas, ""); got != "Hello world" {
		t.Fatalf("content = %q", got)
	}
	if resp.Content != "Hello world" || resp.Reasoning != "plan secret thought" {
		t.Fatalf("resp = %+v", resp)
	}
	if resp.Usage.PromptTokens != 3 || resp.Usage.CompletionTokens != 4 || resp.Usage.TotalTokens != 7 {
		t.Fatalf("usage = %+v", resp.Usage)
	}
	so, _ := wire["stream_options"].(map[string]any)
	if so == nil || so["include_usage"] != true {
		t.Fatalf("stream_options.include_usage missing: %v", wire["stream_options"])
	}
}

func TestNonStreamJSONParsesReasoningAndUsage(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"<think>hmm</think>done","reasoning_content":"pre"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}`))
	}))
	defer srv.Close()
	client, err := NewOpenAI(Options{BaseURL: srv.URL, AllowLoopback: true})
	if err != nil {
		t.Fatalf("NewOpenAI: %v", err)
	}
	resp, err := client.Stream(context.Background(), ChatRequest{Model: "m", Messages: []Message{{Role: "user", Content: "hi"}}}, nil)
	if err != nil {
		t.Fatalf("Stream: %v", err)
	}
	if resp.Content != "done" || resp.Reasoning != "prehmm" || resp.Usage.TotalTokens != 3 {
		t.Fatalf("resp = %+v", resp)
	}
}

const testPNGDataURL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

func TestBuildPayloadTextOnlyStaysString(t *testing.T) {
	body, err := BuildPayload(ChatRequest{
		Model:    "m",
		Messages: []Message{{Role: "user", Content: "hello"}},
	}, "sk-secret-key-value")
	if err != nil {
		t.Fatalf("BuildPayload: %v", err)
	}
	var wire struct {
		Messages []struct {
			Content any `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(body, &wire); err != nil {
		t.Fatal(err)
	}
	if len(wire.Messages) != 1 {
		t.Fatalf("messages = %d", len(wire.Messages))
	}
	if s, ok := wire.Messages[0].Content.(string); !ok || s != "hello" {
		t.Fatalf("content = %#v, want string \"hello\"", wire.Messages[0].Content)
	}
}

func TestBuildPayloadMultimodalContentArray(t *testing.T) {
	body, err := BuildPayload(ChatRequest{
		Model: "m",
		Messages: []Message{{
			Role:    "user",
			Content: "look at this",
			Parts: []ContentPart{
				{Type: "text", Text: "look at this"},
				{Type: "image_url", ImageURL: &ImageURL{URL: testPNGDataURL}},
			},
		}},
	}, "")
	if err != nil {
		t.Fatalf("BuildPayload: %v", err)
	}
	var wire struct {
		Messages []struct {
			Content []struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				ImageURL *struct {
					URL string `json:"url"`
				} `json:"image_url"`
			} `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(body, &wire); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(wire.Messages) != 1 || len(wire.Messages[0].Content) != 2 {
		t.Fatalf("wire = %+v", wire)
	}
	parts := wire.Messages[0].Content
	if parts[0].Type != "text" || parts[0].Text != "look at this" {
		t.Fatalf("text part = %+v", parts[0])
	}
	if parts[1].Type != "image_url" || parts[1].ImageURL == nil || parts[1].ImageURL.URL != testPNGDataURL {
		t.Fatalf("image part = %+v", parts[1])
	}
}

func TestBuildPayloadRejectsUnsafeImageParts(t *testing.T) {
	bad := []Message{
		{Role: "user", Content: "x", Parts: []ContentPart{{Type: "image_url", ImageURL: &ImageURL{URL: "https://example.com/a.png"}}}},
		{Role: "user", Content: "x", Parts: []ContentPart{{Type: "image_url", ImageURL: &ImageURL{URL: "file:///etc/passwd"}}}},
		{Role: "user", Content: "x", Parts: []ContentPart{{Type: "image_url", ImageURL: &ImageURL{URL: "data:image/svg+xml;base64,PHN2Zy8+"}}}},
		{Role: "user", Content: "x", Parts: []ContentPart{{Type: "image_url", ImageURL: &ImageURL{URL: "data:image/png;base64,@@@"}}}},
		{Role: "user", Content: "x", Parts: []ContentPart{{Type: "image_url", ImageURL: &ImageURL{URL: "data:image/jpeg;base64," + strings.TrimPrefix(testPNGDataURL, "data:image/png;base64,")}}}},
		{Role: "assistant", Content: "x", Parts: []ContentPart{{Type: "image_url", ImageURL: &ImageURL{URL: testPNGDataURL}}}},
	}
	for i, m := range bad {
		if _, err := BuildPayload(ChatRequest{Model: "m", Messages: []Message{m}}, ""); err == nil {
			t.Fatalf("case %d: expected rejection", i)
		}
	}
}
