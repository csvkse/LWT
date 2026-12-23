package proxy

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/ai-gateway/internal/breaker"
	"linuxwebtool.local/ai-gateway/internal/config"
	"linuxwebtool.local/ai-gateway/internal/protocol"
	"linuxwebtool.local/ai-gateway/internal/store"
)

const (
	testSecretPrompt   = "SECRET_PROMPT_TEXT_42"
	testSecretResponse = "SECRET_RESPONSE_BODY_42"
	testSecretToolArg  = "SECRET_TOOL_ARG_42"
)

func expectedResponseID(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])[:16]
}

func setupUsageStore(t *testing.T, dir, upstreamProto, upstreamURL string) (*store.Store, string) {
	t.Helper()
	st, err := store.Load(dir, "admin-token-for-tests")
	if err != nil {
		t.Fatalf("store.Load: %v", err)
	}
	_, key, _, err := st.CreateClient("usage-client", nil, nil, 0)
	if err != nil {
		t.Fatalf("CreateClient: %v", err)
	}
	ch := store.Channel{
		ID:                "ch1",
		Name:              "usage-test",
		UpstreamProtocol:  upstreamProto,
		BaseURL:           upstreamURL,
		AuthStyle:         "bearer",
		Enabled:           true,
		AllowInsecureHTTP: true,
		AllowPrivate:      true,
	}
	if _, _, err := st.PutChannel(ch, "sk-proj-test-secret-key-1234567890", false); err != nil {
		t.Fatalf("PutChannel: %v", err)
	}
	if _, _, err := st.PutAlias(store.Alias{
		Alias:   "usage-alias",
		Enabled: true,
		Targets: []store.AliasTarget{{ChannelID: "ch1", UpstreamModel: "up-model"}},
	}); err != nil {
		t.Fatalf("PutAlias: %v", err)
	}
	if _, _, err := st.UpdateSettings(func(s *config.Settings) error {
		s.DataPlaneEnabled = true
		return nil
	}); err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}
	return st, key
}

func newUsageProxy(t *testing.T, upstreamProto, upstreamURL string) (*Proxy, *store.Store, string) {
	t.Helper()
	st, key := setupUsageStore(t, t.TempDir(), upstreamProto, upstreamURL)
	return New(st, breaker.New(3, 30*time.Second)), st, key
}

func fixedUsageUpstream(contentType, body string) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", contentType)
		_, _ = io.WriteString(w, body)
	}))
}

func postUsageRequest(t *testing.T, px *Proxy, key, path, body string) (int, string) {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)
	rec := httptest.NewRecorder()
	px.ServeHTTP(rec, req)
	res := rec.Result()
	defer res.Body.Close()
	out, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("read proxy response: %v", err)
	}
	return res.StatusCode, string(out)
}

func lastUsageLogEntry(t *testing.T, st *store.Store) store.LogEntry {
	t.Helper()
	logs := st.Logs(1)
	if len(logs) != 1 {
		t.Fatalf("logs len = %d, want 1", len(logs))
	}
	return logs[0]
}

func assertLogDoesNotLeak(t *testing.T, e store.LogEntry, forbidden ...string) {
	t.Helper()
	raw, err := json.Marshal(e)
	if err != nil {
		t.Fatalf("marshal log entry: %v", err)
	}
	for _, value := range forbidden {
		if value == "" {
			continue
		}
		if strings.Contains(string(raw), value) {
			t.Fatalf("log entry leaked %q: %s", value, raw)
		}
	}
}

func anthropicUsageFromSSE(t *testing.T, raw string) (startID string, startUsage, deltaUsage map[string]any) {
	t.Helper()
	parser := &protocol.IncrementalParser{}
	events := append(parser.Feed([]byte(raw)), parser.Flush()...)
	for _, ev := range events {
		obj, err := protocol.JSONObject([]byte(ev.Data))
		if err != nil {
			t.Fatalf("invalid SSE JSON %q: %v", ev.Data, err)
		}
		switch ev.Event {
		case "message_start":
			msg := objMap(obj["message"])
			startID = objString(msg["id"])
			startUsage = objMap(msg["usage"])
		case "message_delta":
			deltaUsage = objMap(obj["usage"])
		}
	}
	if startUsage == nil || deltaUsage == nil {
		t.Fatalf("missing message_start/message_delta usage in %q", raw)
	}
	return startID, startUsage, deltaUsage
}

func anthropicStreamRequest() string {
	return `{"model":"usage-alias","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"` + testSecretPrompt + `"}]}`
}

func anthropicNonStreamRequest() string {
	return `{"model":"usage-alias","max_tokens":64,"messages":[{"role":"user","content":"` + testSecretPrompt + `"}]}`
}

func openAIStreamRequest() string {
	return `{"model":"usage-alias","stream":true,"messages":[{"role":"user","content":"` + testSecretPrompt + `"}]}`
}

func openAINonStreamRequest() string {
	return `{"model":"usage-alias","messages":[{"role":"user","content":"` + testSecretPrompt + `"}]}`
}

func TestResponseIDHashContract(t *testing.T) {
	raw := "msg_关联-raw-response-id"
	want := expectedResponseID(raw)
	got := hashResponseID(raw)
	if got != want {
		t.Fatalf("hashResponseID(%q) = %q, want %q", raw, got, want)
	}
	if len(got) != 16 {
		t.Fatalf("responseId length = %d, want 16 hex chars", len(got))
	}
	if got != strings.ToLower(got) {
		t.Fatalf("responseId = %q, want lowercase hex", got)
	}
	if got == raw || strings.Contains(got, raw) {
		t.Fatalf("hashed responseId must not expose raw id")
	}
	if hashResponseID(raw) != got {
		t.Fatalf("responseId hash must be deterministic")
	}
	if hashResponseID(raw) == hashResponseID(raw+"-other") {
		t.Fatalf("distinct raw ids must hash differently")
	}
	if hashResponseID("") != "" {
		t.Fatalf("empty raw id must produce empty responseId, got %q", hashResponseID(""))
	}
}

func TestSetUsageSplitsCacheAndPreservesTotals(t *testing.T) {
	var e store.LogEntry
	setUsage(&e, protocol.Usage{
		PromptTokens:        120,
		CompletionTokens:    5,
		TotalTokens:         125,
		CachedTokens:        80,
		CacheCreationTokens: 10,
	})
	if e.PromptTokens != 120 || e.CompletionTokens != 5 || e.TotalTokens != 125 || e.CacheRead != 80 || e.CacheCreation != 10 {
		t.Fatalf("split usage fields mismatch: %+v", e)
	}
	setUsage(&e, protocol.Usage{CompletionTokens: 7})
	if e.PromptTokens != 120 || e.CompletionTokens != 7 || e.TotalTokens != 127 || e.CacheRead != 80 || e.CacheCreation != 10 {
		t.Fatalf("partial usage update mismatch: %+v", e)
	}
	setUsage(&e, protocol.Usage{TotalTokens: 200})
	if e.TotalTokens != 200 || e.PromptTokens != 120 || e.CompletionTokens != 7 || e.CacheRead != 80 || e.CacheCreation != 10 {
		t.Fatalf("explicit total/partial update mismatch: %+v", e)
	}
}

func TestStreamUsageObserverAllProtocols(t *testing.T) {
	t.Run("gemini_cache_and_response_id", func(t *testing.T) {
		var o streamUsageObserver
		o.observe(protocol.ProtoGemini, protocol.SSEEvent{Data: `{"responseId":"gem_resp_RAW","usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":4,"totalTokenCount":15,"cachedContentTokenCount":3,"thoughtsTokenCount":1}}`})
		var e store.LogEntry
		o.apply(&e)
		if e.PromptTokens != 10 || e.CompletionTokens != 4 || e.TotalTokens != 15 || e.CacheRead != 3 {
			t.Fatalf("gemini observer usage mismatch: %+v", e)
		}
		if e.ResponseID != expectedResponseID("gem_resp_RAW") || e.UsageSource != usageSourceUpstream {
			t.Fatalf("gemini observer identity/source mismatch: %+v", e)
		}
		assertLogDoesNotLeak(t, e, "gem_resp_RAW")
	})
	t.Run("responses_cache_and_response_id", func(t *testing.T) {
		var o streamUsageObserver
		o.observe(protocol.ProtoOpenAIResponses, protocol.SSEEvent{Data: `{"type":"response.completed","response":{"id":"resp_RAW","usage":{"input_tokens":20,"output_tokens":6,"total_tokens":26,"input_tokens_details":{"cached_tokens":10}}}}`})
		var e store.LogEntry
		o.apply(&e)
		if e.PromptTokens != 20 || e.CompletionTokens != 6 || e.TotalTokens != 26 || e.CacheRead != 10 {
			t.Fatalf("responses observer usage mismatch: %+v", e)
		}
		if e.ResponseID != expectedResponseID("resp_RAW") || e.UsageSource != usageSourceUpstream {
			t.Fatalf("responses observer identity/source mismatch: %+v", e)
		}
		assertLogDoesNotLeak(t, e, "resp_RAW")
	})
	t.Run("missing_usage_marks_source", func(t *testing.T) {
		var o streamUsageObserver
		o.observe(protocol.ProtoOpenAIChat, protocol.SSEEvent{Data: `{"id":"chatcmpl-no-usage-RAW","choices":[{"index":0,"delta":{"content":"` + testSecretResponse + `"},"finish_reason":"stop"}]}`})
		var e store.LogEntry
		o.apply(&e)
		if e.UsageSource != usageSourceMissing || e.ResponseID != expectedResponseID("chatcmpl-no-usage-RAW") {
			t.Fatalf("missing usage observer mismatch: %+v", e)
		}
		if e.PromptTokens != 0 || e.CompletionTokens != 0 || e.TotalTokens != 0 || e.CacheRead != 0 || e.CacheCreation != 0 {
			t.Fatalf("missing usage must leave token fields zero: %+v", e)
		}
		assertLogDoesNotLeak(t, e, "chatcmpl-no-usage-RAW", testSecretResponse)
	})
}

func TestCrossProtocolStreamUsageLogs(t *testing.T) {
	const rawID = "chatcmpl-cross-stream-RAW"
	usageChunk := `{"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":5,"total_tokens":125,"prompt_tokens_details":{"cached_tokens":80}}}`
	tailSSE := "data: {\"id\":\"" + rawID + "\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"" + testSecretResponse + "\"},\"finish_reason\":null}]}\n\n" +
		"data: {\"id\":\"" + rawID + "\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n" +
		"data: " + usageChunk + "\n\n" +
		"data: [DONE]\n\n"
	firstSSE := "data: {\"id\":\"" + rawID + "\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"" + testSecretResponse + "\"},\"finish_reason\":null}],\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":5,\"total_tokens\":125,\"prompt_tokens_details\":{\"cached_tokens\":80}}}\n\n" +
		"data: {\"id\":\"" + rawID + "\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n" +
		"data: [DONE]\n\n"
	missingSSE := "data: {\"id\":\"" + rawID + "\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"" + testSecretResponse + "\"},\"finish_reason\":null}]}\n\n" +
		"data: {\"id\":\"" + rawID + "\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n" +
		"data: [DONE]\n\n"

	cases := []struct {
		name       string
		sse        string
		wantUsage  bool
		wantPrompt int
		wantInput  int
		wantOutput int
	}{
		{name: "first_chunk", sse: firstSSE, wantUsage: true, wantPrompt: 120, wantInput: 40, wantOutput: 5},
		{name: "tail_chunk", sse: tailSSE, wantUsage: true, wantPrompt: 120, wantInput: 40, wantOutput: 5},
		{name: "missing_usage", sse: missingSSE, wantUsage: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			upstream := fixedUsageUpstream("text/event-stream", tc.sse)
			defer upstream.Close()
			px, st, key := newUsageProxy(t, protocol.ProtoOpenAIChat, upstream.URL)
			status, out := postUsageRequest(t, px, key, "/v1/messages", anthropicStreamRequest())
			if status != http.StatusOK {
				t.Fatalf("status = %d body=%s", status, out)
			}
			startID, startUsage, deltaUsage := anthropicUsageFromSSE(t, out)
			if startID != rawID {
				t.Fatalf("message_start id = %q, want raw upstream id for client correlation", startID)
			}
			if objInt(startUsage["input_tokens"]) != 0 || objInt(startUsage["output_tokens"]) != 0 {
				t.Fatalf("message_start usage must stay zero placeholder: %v", startUsage)
			}
			if objInt(deltaUsage["input_tokens"]) != tc.wantInput || objInt(deltaUsage["output_tokens"]) != tc.wantOutput {
				t.Fatalf("message_delta usage = %v, want input=%d output=%d", deltaUsage, tc.wantInput, tc.wantOutput)
			}
			e := lastUsageLogEntry(t, st)
			if e.ResponseID != expectedResponseID(rawID) {
				t.Fatalf("responseId = %q, want %q", e.ResponseID, expectedResponseID(rawID))
			}
			if tc.wantUsage {
				if e.PromptTokens != tc.wantPrompt || e.CompletionTokens != 5 || e.TotalTokens != 125 || e.CacheRead != 80 || e.CacheCreation != 0 {
					t.Fatalf("log usage mismatch: %+v", e)
				}
				if e.UsageSource != usageSourceUpstream || objInt(deltaUsage["cache_read_input_tokens"]) != 80 {
					t.Fatalf("log/delta cache source mismatch: entry=%+v delta=%v", e, deltaUsage)
				}
			} else {
				if e.PromptTokens != 0 || e.CompletionTokens != 0 || e.TotalTokens != 0 || e.CacheRead != 0 || e.CacheCreation != 0 {
					t.Fatalf("missing usage must log zero tokens: %+v", e)
				}
				if e.UsageSource != usageSourceMissing {
					t.Fatalf("usageSource = %q, want %q", e.UsageSource, usageSourceMissing)
				}
			}
			assertLogDoesNotLeak(t, e, rawID, testSecretPrompt, testSecretResponse)
		})
	}

	t.Run("tool_call_correlation_without_content_leak", func(t *testing.T) {
		const toolRawID = "chatcmpl-tool-RAW"
		const toolCallID = "call_tool_secret_42"
		sse := "data: {\"id\":\"" + toolRawID + "\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"" + toolCallID + "\",\"type\":\"function\",\"function\":{\"name\":\"secret_fn\",\"arguments\":\"{\\\"secret\\\":\\\"" + testSecretToolArg + "\\\"}\"}}]},\"finish_reason\":null}]}\n\n" +
			"data: {\"id\":\"" + toolRawID + "\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n" +
			"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":5,\"total_tokens\":125}}\n\n" +
			"data: [DONE]\n\n"
		upstream := fixedUsageUpstream("text/event-stream", sse)
		defer upstream.Close()
		px, st, key := newUsageProxy(t, protocol.ProtoOpenAIChat, upstream.URL)
		status, out := postUsageRequest(t, px, key, "/v1/messages", anthropicStreamRequest())
		if status != http.StatusOK {
			t.Fatalf("status = %d body=%s", status, out)
		}
		if !strings.Contains(out, toolCallID) {
			t.Fatalf("client stream should retain tool call id for correlation: %s", out)
		}
		e := lastUsageLogEntry(t, st)
		if e.ResponseID != expectedResponseID(toolRawID) || e.UsageSource != usageSourceUpstream {
			t.Fatalf("tool call correlation log mismatch: %+v", e)
		}
		if e.PromptTokens != 120 || e.CompletionTokens != 5 || e.TotalTokens != 125 {
			t.Fatalf("tool call request-level usage mismatch: %+v", e)
		}
		assertLogDoesNotLeak(t, e, toolRawID, toolCallID, testSecretToolArg, testSecretResponse, testSecretPrompt)
	})
}

func TestCrossProtocolNonStreamUsageLogs(t *testing.T) {
	const rawID = "chatcmpl-cross-json-RAW"
	withUsage := `{"id":"` + rawID + `","object":"chat.completion","model":"up-model","choices":[{"index":0,"message":{"role":"assistant","content":"` + testSecretResponse + `"},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":5,"total_tokens":125,"prompt_tokens_details":{"cached_tokens":80}}}`
	withoutUsage := `{"id":"` + rawID + `","object":"chat.completion","model":"up-model","choices":[{"index":0,"message":{"role":"assistant","content":"` + testSecretResponse + `"},"finish_reason":"stop"}]}`

	for _, tc := range []struct {
		name      string
		body      string
		wantUsage bool
	}{
		{name: "with_cache_usage", body: withUsage, wantUsage: true},
		{name: "missing_usage", body: withoutUsage, wantUsage: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream := fixedUsageUpstream("application/json", tc.body)
			defer upstream.Close()
			px, st, key := newUsageProxy(t, protocol.ProtoOpenAIChat, upstream.URL)
			status, out := postUsageRequest(t, px, key, "/v1/messages", anthropicNonStreamRequest())
			if status != http.StatusOK {
				t.Fatalf("status = %d body=%s", status, out)
			}
			obj, err := protocol.JSONObject([]byte(out))
			if err != nil {
				t.Fatalf("response JSON: %v", err)
			}
			usage := objMap(obj["usage"])
			e := lastUsageLogEntry(t, st)
			if e.ResponseID != expectedResponseID(rawID) {
				t.Fatalf("responseId = %q, want %q", e.ResponseID, expectedResponseID(rawID))
			}
			if tc.wantUsage {
				if objInt(usage["input_tokens"]) != 40 || objInt(usage["output_tokens"]) != 5 || objInt(usage["cache_read_input_tokens"]) != 80 {
					t.Fatalf("anthropic response usage mismatch: %v", usage)
				}
				if e.PromptTokens != 120 || e.CompletionTokens != 5 || e.TotalTokens != 125 || e.CacheRead != 80 || e.UsageSource != usageSourceUpstream {
					t.Fatalf("non-stream log usage mismatch: %+v", e)
				}
			} else {
				if objInt(usage["input_tokens"]) != 0 || objInt(usage["output_tokens"]) != 0 {
					t.Fatalf("missing-usage response should be zero: %v", usage)
				}
				if e.PromptTokens != 0 || e.CompletionTokens != 0 || e.TotalTokens != 0 || e.CacheRead != 0 || e.UsageSource != usageSourceMissing {
					t.Fatalf("missing-usage log mismatch: %+v", e)
				}
			}
			assertLogDoesNotLeak(t, e, rawID, testSecretPrompt, testSecretResponse)
		})
	}
}

func TestCrossProtocolAnthropicUpstreamCacheLogs(t *testing.T) {
	const rawID = "msg-cross-anthropic-RAW"
	sse := "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"" + rawID + "\",\"model\":\"claude\",\"usage\":{\"input_tokens\":12,\"output_tokens\":0,\"cache_read_input_tokens\":100,\"cache_creation_input_tokens\":40}}}\n\n" +
		"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n" +
		"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"" + testSecretResponse + "\"}}\n\n" +
		"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":5}}\n\n" +
		"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
	upstream := fixedUsageUpstream("text/event-stream", sse)
	defer upstream.Close()
	px, st, key := newUsageProxy(t, protocol.ProtoAnthropic, upstream.URL)
	reqBody := `{"model":"usage-alias","stream":true,"stream_options":{"include_usage":true},"messages":[{"role":"user","content":"` + testSecretPrompt + `"}]}`
	status, out := postUsageRequest(t, px, key, "/v1/chat/completions", reqBody)
	if status != http.StatusOK {
		t.Fatalf("status = %d body=%s", status, out)
	}
	e := lastUsageLogEntry(t, st)
	if e.ResponseID != expectedResponseID(rawID) {
		t.Fatalf("responseId = %q, want %q", e.ResponseID, expectedResponseID(rawID))
	}
	if e.PromptTokens != 152 || e.CompletionTokens != 5 || e.TotalTokens != 157 || e.CacheRead != 100 || e.CacheCreation != 40 || e.UsageSource != usageSourceUpstream {
		t.Fatalf("cross-protocol anthropic cache log mismatch: %+v", e)
	}
	if !strings.Contains(out, `"cached_tokens":100`) || !strings.Contains(out, `"prompt_tokens":152`) {
		t.Fatalf("openai output stream missing translated cache usage: %s", out)
	}
	assertLogDoesNotLeak(t, e, rawID, testSecretPrompt, testSecretResponse)
}

func TestSameProtocolStreamBypassUsageLogs(t *testing.T) {
	t.Run("openai_same_protocol_bytes_untouched", func(t *testing.T) {
		const rawID = "chatcmpl-same-stream-RAW"
		sse := "data: {\"id\":\"" + rawID + "\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"" + testSecretResponse + "\"},\"finish_reason\":null}]}\n\n" +
			"data: {\"id\":\"" + rawID + "\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n" +
			"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":5,\"total_tokens\":125,\"prompt_tokens_details\":{\"cached_tokens\":80}}}\n\n" +
			"data: [DONE]\n\n"
		upstream := fixedUsageUpstream("text/event-stream", sse)
		defer upstream.Close()
		px, st, key := newUsageProxy(t, protocol.ProtoOpenAIChat, upstream.URL)
		status, out := postUsageRequest(t, px, key, "/v1/chat/completions", openAIStreamRequest())
		if status != http.StatusOK {
			t.Fatalf("status = %d body=%s", status, out)
		}
		if out != sse {
			t.Fatalf("same-protocol stream bytes were modified:\n got=%q\nwant=%q", out, sse)
		}
		e := lastUsageLogEntry(t, st)
		if e.PromptTokens != 120 || e.CompletionTokens != 5 || e.TotalTokens != 125 || e.CacheRead != 80 || e.CacheCreation != 0 {
			t.Fatalf("same-protocol openai usage mismatch: %+v", e)
		}
		if e.ResponseID != expectedResponseID(rawID) || e.UsageSource != usageSourceUpstream {
			t.Fatalf("same-protocol openai identity/source mismatch: %+v", e)
		}
		assertLogDoesNotLeak(t, e, rawID, testSecretPrompt, testSecretResponse)
	})

	t.Run("anthropic_same_protocol_bytes_untouched_cache_rw", func(t *testing.T) {
		const rawID = "msg_same-stream-RAW"
		sse := "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"" + rawID + "\",\"model\":\"claude\",\"usage\":{\"input_tokens\":12,\"output_tokens\":0,\"cache_read_input_tokens\":100,\"cache_creation_input_tokens\":40}}}\n\n" +
			"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n" +
			"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"" + testSecretResponse + "\"}}\n\n" +
			"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":5}}\n\n" +
			"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
		upstream := fixedUsageUpstream("text/event-stream", sse)
		defer upstream.Close()
		px, st, key := newUsageProxy(t, protocol.ProtoAnthropic, upstream.URL)
		status, out := postUsageRequest(t, px, key, "/v1/messages", anthropicStreamRequest())
		if status != http.StatusOK {
			t.Fatalf("status = %d body=%s", status, out)
		}
		if out != sse {
			t.Fatalf("same-protocol anthropic stream bytes were modified:\n got=%q\nwant=%q", out, sse)
		}
		e := lastUsageLogEntry(t, st)
		if e.PromptTokens != 152 || e.CompletionTokens != 5 || e.TotalTokens != 157 || e.CacheRead != 100 || e.CacheCreation != 40 {
			t.Fatalf("same-protocol anthropic usage mismatch: %+v", e)
		}
		if e.ResponseID != expectedResponseID(rawID) || e.UsageSource != usageSourceUpstream {
			t.Fatalf("same-protocol anthropic identity/source mismatch: %+v", e)
		}
		assertLogDoesNotLeak(t, e, rawID, testSecretPrompt, testSecretResponse)
	})

	t.Run("missing_usage_same_protocol", func(t *testing.T) {
		const rawID = "chatcmpl-same-missing-RAW"
		sse := "data: {\"id\":\"" + rawID + "\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"" + testSecretResponse + "\"},\"finish_reason\":\"stop\"}]}\n\n" +
			"data: [DONE]\n\n"
		upstream := fixedUsageUpstream("text/event-stream", sse)
		defer upstream.Close()
		px, st, key := newUsageProxy(t, protocol.ProtoOpenAIChat, upstream.URL)
		status, out := postUsageRequest(t, px, key, "/v1/chat/completions", openAIStreamRequest())
		if status != http.StatusOK {
			t.Fatalf("status = %d body=%s", status, out)
		}
		e := lastUsageLogEntry(t, st)
		if e.UsageSource != usageSourceMissing || e.ResponseID != expectedResponseID(rawID) {
			t.Fatalf("same-protocol missing usage mismatch: %+v", e)
		}
		if e.PromptTokens != 0 || e.CompletionTokens != 0 || e.TotalTokens != 0 || e.CacheRead != 0 || e.CacheCreation != 0 {
			t.Fatalf("same-protocol missing usage tokens must be zero: %+v", e)
		}
		assertLogDoesNotLeak(t, e, rawID, testSecretResponse, testSecretPrompt)
	})
}

func TestSameProtocolNonStreamUsageLogs(t *testing.T) {
	const rawID = "msg_same-json-RAW"
	withUsage := `{"id":"` + rawID + `","type":"message","role":"assistant","model":"claude","content":[{"type":"text","text":"` + testSecretResponse + `"}],"stop_reason":"end_turn","usage":{"input_tokens":12,"output_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":40}}`
	withoutUsage := `{"id":"` + rawID + `","type":"message","role":"assistant","model":"claude","content":[{"type":"text","text":"` + testSecretResponse + `"}],"stop_reason":"end_turn"}`

	for _, tc := range []struct {
		name      string
		body      string
		wantUsage bool
	}{
		{name: "with_cache_usage", body: withUsage, wantUsage: true},
		{name: "missing_usage", body: withoutUsage, wantUsage: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream := fixedUsageUpstream("application/json", tc.body)
			defer upstream.Close()
			px, st, key := newUsageProxy(t, protocol.ProtoAnthropic, upstream.URL)
			status, out := postUsageRequest(t, px, key, "/v1/messages", anthropicNonStreamRequest())
			if status != http.StatusOK {
				t.Fatalf("status = %d body=%s", status, out)
			}
			if out != tc.body {
				t.Fatalf("same-protocol non-stream bytes were modified:\n got=%q\nwant=%q", out, tc.body)
			}
			e := lastUsageLogEntry(t, st)
			if e.ResponseID != expectedResponseID(rawID) {
				t.Fatalf("responseId = %q, want %q", e.ResponseID, expectedResponseID(rawID))
			}
			if tc.wantUsage {
				if e.PromptTokens != 152 || e.CompletionTokens != 5 || e.TotalTokens != 157 || e.CacheRead != 100 || e.CacheCreation != 40 || e.UsageSource != usageSourceUpstream {
					t.Fatalf("same-protocol non-stream usage mismatch: %+v", e)
				}
			} else {
				if e.PromptTokens != 0 || e.CompletionTokens != 0 || e.TotalTokens != 0 || e.CacheRead != 0 || e.CacheCreation != 0 || e.UsageSource != usageSourceMissing {
					t.Fatalf("same-protocol non-stream missing usage mismatch: %+v", e)
				}
			}
			assertLogDoesNotLeak(t, e, rawID, testSecretPrompt, testSecretResponse)
		})
	}
}

func TestUsageLogRingPreservesOldEntriesAndAtomicity(t *testing.T) {
	const rawID = "chatcmpl-ring-RAW"
	body := `{"id":"` + rawID + `","object":"chat.completion","model":"up-model","choices":[{"index":0,"message":{"role":"assistant","content":"` + testSecretResponse + `"},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":5,"total_tokens":125,"prompt_tokens_details":{"cached_tokens":80}}}`
	upstream := fixedUsageUpstream("application/json", body)
	defer upstream.Close()

	dir := t.TempDir()
	_, key := setupUsageStore(t, dir, protocol.ProtoOpenAIChat, upstream.URL)

	oldLogs := make([]store.LogEntry, 0, 500)
	for i := 0; i < 500; i++ {
		oldLogs = append(oldLogs, store.LogEntry{
			RequestID:        fmt.Sprintf("old-%03d", i),
			ClientKeyID:      "ck_old",
			Alias:            "old-alias",
			IngressProtocol:  protocol.ProtoOpenAIChat,
			UpstreamProtocol: protocol.ProtoOpenAIChat,
			HTTPStatus:       http.StatusOK,
			PromptTokens:     i + 1,
			CompletionTokens: 2,
			TotalTokens:      i + 3,
			CreatedAt:        "2026-01-01T00:00:00Z",
		})
	}
	oldJSON, err := json.MarshalIndent(oldLogs, "", "  ")
	if err != nil {
		t.Fatalf("marshal old logs: %v", err)
	}
	oldJSON = append(oldJSON, '\n')
	if err := os.WriteFile(filepath.Join(dir, "logs.ring.json"), oldJSON, 0o600); err != nil {
		t.Fatalf("write old logs.ring.json: %v", err)
	}

	reloaded, err := store.Load(dir, "admin-token-for-tests")
	if err != nil {
		t.Fatalf("reload store: %v", err)
	}
	if logs := reloaded.Logs(500); len(logs) != 500 || logs[0].RequestID != "old-000" {
		t.Fatalf("old ring entries not loaded: len=%d first=%v", len(logs), logs[0].RequestID)
	}
	px := New(reloaded, breaker.New(3, 30*time.Second))
	status, out := postUsageRequest(t, px, key, "/v1/chat/completions", openAINonStreamRequest())
	if status != http.StatusOK {
		t.Fatalf("status = %d body=%s", status, out)
	}

	logs := reloaded.Logs(500)
	if len(logs) != 500 {
		t.Fatalf("ring capacity = %d, want 500", len(logs))
	}
	if logs[0].RequestID != "old-001" || logs[498].RequestID != "old-499" {
		t.Fatalf("oldest entry not evicted as expected: first=%q lastOld=%q", logs[0].RequestID, logs[498].RequestID)
	}
	if logs[0].PromptTokens != 2 || logs[0].ResponseID != "" || logs[0].UsageSource != "" || logs[0].CacheRead != 0 || logs[0].CacheCreation != 0 {
		t.Fatalf("old log entry fields not preserved: %+v", logs[0])
	}
	newest := logs[499]
	if !strings.HasPrefix(newest.RequestID, "gw_") {
		t.Fatalf("newest log requestId = %q, want gw_ prefix", newest.RequestID)
	}
	if newest.ResponseID != expectedResponseID(rawID) || newest.UsageSource != usageSourceUpstream || newest.CacheRead != 80 || newest.PromptTokens != 120 {
		t.Fatalf("newest log usage fields mismatch: %+v", newest)
	}
	assertLogDoesNotLeak(t, newest, rawID, testSecretPrompt, testSecretResponse)

	rawRing, err := os.ReadFile(filepath.Join(dir, "logs.ring.json"))
	if err != nil {
		t.Fatalf("read logs.ring.json: %v", err)
	}
	if strings.Contains(string(rawRing), rawID) || strings.Contains(string(rawRing), testSecretResponse) {
		t.Fatalf("logs.ring.json leaked raw upstream id or content")
	}
	var decoded []store.LogEntry
	if err := json.Unmarshal(rawRing, &decoded); err != nil {
		t.Fatalf("logs.ring.json is not valid JSON: %v", err)
	}
	if len(decoded) != 500 {
		t.Fatalf("persisted ring len = %d, want 500", len(decoded))
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read state dir: %v", err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".tmp-") {
			t.Fatalf("temporary file left after atomic log write: %s", entry.Name())
		}
	}
}
