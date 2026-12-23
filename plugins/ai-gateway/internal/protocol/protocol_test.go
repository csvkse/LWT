package protocol

import (
	"bytes"
	"io"
	"net/http"
	"strings"
	"testing"
)

func mustObj(t *testing.T, b []byte) map[string]any {
	t.Helper()
	m, err := JSONObject(b)
	if err != nil {
		t.Fatalf("invalid JSON %s: %v", b, err)
	}
	return m
}

func TestOpenAIToAnthropicRequestConversion(t *testing.T) {
	openAI := []byte(`{
		"model":"gpt-alias",
		"stream":true,
		"stream_options":{"include_usage":true},
		"max_tokens":256,
		"temperature":0.2,
		"top_p":0.9,
		"stop":["END"],
		"messages":[
			{"role":"system","content":"sys one"},
			{"role":"user","content":[{"type":"text","text":"look"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]},
			{"role":"assistant","content":"","tool_calls":[{"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"}}]},
			{"role":"tool","tool_call_id":"call_1","content":"sunny"}
		],
		"tools":[{"type":"function","function":{"name":"get_weather","description":"weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}],
		"tool_choice":{"type":"function","function":{"name":"get_weather"}}
	}`)
	openaiCodec, _ := CodecFor(ProtoOpenAIChat)
	anthropicCodec, _ := CodecFor(ProtoAnthropic)

	req, err := openaiCodec.DecodeRequest(openAI, "")
	if err != nil {
		t.Fatalf("openai DecodeRequest: %v", err)
	}
	if req.Model != "gpt-alias" || req.System != "sys one" || !req.Stream || !req.IncludeUsage {
		t.Fatalf("canonical metadata mismatch: %+v", req)
	}
	if req.MaxTokens != 256 || req.Temperature == nil || *req.Temperature != 0.2 || req.TopP == nil || *req.TopP != 0.9 {
		t.Fatalf("canonical params mismatch: %+v", req)
	}
	if len(req.Stop) != 1 || req.Stop[0] != "END" {
		t.Fatalf("stop mismatch: %+v", req.Stop)
	}
	if len(req.Messages) != 3 {
		t.Fatalf("messages len = %d, want 3", len(req.Messages))
	}
	if req.Messages[0].Role != "user" || req.Messages[0].Text != "look" || len(req.Messages[0].Images) != 1 {
		t.Fatalf("user message mismatch: %+v", req.Messages[0])
	}
	if req.Messages[0].Images[0].MediaType != "image/png" || req.Messages[0].Images[0].Data != "AAAA" {
		t.Fatalf("image mismatch: %+v", req.Messages[0].Images[0])
	}
	if len(req.Messages[1].ToolCalls) != 1 || req.Messages[1].ToolCalls[0].ID != "call_1" || req.Messages[1].ToolCalls[0].Name != "get_weather" {
		t.Fatalf("assistant tool call mismatch: %+v", req.Messages[1])
	}
	if len(req.Messages[2].ToolResults) != 1 || req.Messages[2].ToolResults[0].CallID != "call_1" || req.Messages[2].ToolResults[0].Content != "sunny" {
		t.Fatalf("tool result mismatch: %+v", req.Messages[2])
	}
	if len(req.Tools) != 1 || req.Tools[0].Name != "get_weather" {
		t.Fatalf("tools mismatch: %+v", req.Tools)
	}
	if req.ToolChoice == nil || req.ToolChoice.Mode != "tool" || req.ToolChoice.Name != "get_weather" {
		t.Fatalf("tool choice mismatch: %+v", req.ToolChoice)
	}
	if args := ParseArgumentsObject(req.Messages[1].ToolCalls[0].Arguments); stringAt(args, "city") != "Paris" {
		t.Fatalf("tool call args mismatch: %s", req.Messages[1].ToolCalls[0].Arguments)
	}

	encoded, err := anthropicCodec.EncodeRequest(req, "claude-up", true)
	if err != nil {
		t.Fatalf("anthropic EncodeRequest: %v", err)
	}
	out := mustObj(t, encoded)
	if stringAt(out, "model") != "claude-up" || intAt(out, "max_tokens") != 256 || !boolAt(out, "stream") {
		t.Fatalf("anthropic body metadata mismatch: %s", encoded)
	}
	if stringAt(out, "system") != "sys one" {
		t.Fatalf("anthropic system = %v", out["system"])
	}
	if arr := sliceAt(out, "stop_sequences"); len(arr) != 1 || arr[0] != "END" {
		t.Fatalf("anthropic stop_sequences = %v", out["stop_sequences"])
	}
	msgs := sliceAt(out, "messages")
	if len(msgs) != 3 {
		t.Fatalf("anthropic messages len = %d, want 3", len(msgs))
	}
	userBlocks := sliceAt(msgs[0].(map[string]any), "content")
	if len(userBlocks) != 2 {
		t.Fatalf("user blocks = %v", userBlocks)
	}
	textBlock := userBlocks[0].(map[string]any)
	imgBlock := userBlocks[1].(map[string]any)
	if stringAt(textBlock, "type") != "text" || stringAt(textBlock, "text") != "look" {
		t.Fatalf("text block mismatch: %v", textBlock)
	}
	if stringAt(imgBlock, "type") != "image" || stringAt(mapAt(imgBlock, "source"), "data") != "AAAA" {
		t.Fatalf("image block mismatch: %v", imgBlock)
	}
	assistantBlocks := sliceAt(msgs[1].(map[string]any), "content")
	if len(assistantBlocks) != 1 {
		t.Fatalf("assistant blocks = %v", assistantBlocks)
	}
	toolUse := assistantBlocks[0].(map[string]any)
	if stringAt(toolUse, "type") != "tool_use" || stringAt(toolUse, "name") != "get_weather" || stringAt(mapAt(toolUse, "input"), "city") != "Paris" {
		t.Fatalf("tool_use block mismatch: %v", toolUse)
	}
	toolResultMsg := msgs[2].(map[string]any)
	trBlocks := sliceAt(toolResultMsg, "content")
	if len(trBlocks) != 1 {
		t.Fatalf("tool result blocks = %v", trBlocks)
	}
	trBlock := trBlocks[0].(map[string]any)
	if stringAt(trBlock, "type") != "tool_result" || stringAt(trBlock, "tool_use_id") != "call_1" || stringAt(trBlock, "content") != "sunny" {
		t.Fatalf("tool_result block mismatch: %v", trBlock)
	}
	tools := sliceAt(out, "tools")
	if len(tools) != 1 || stringAt(tools[0].(map[string]any), "name") != "get_weather" {
		t.Fatalf("anthropic tools = %v", out["tools"])
	}
	if mapAt(tools[0].(map[string]any), "input_schema") == nil {
		t.Fatalf("anthropic tool missing input_schema")
	}
	tc := mapAt(out, "tool_choice")
	if stringAt(tc, "type") != "tool" || stringAt(tc, "name") != "get_weather" {
		t.Fatalf("anthropic tool_choice = %v", tc)
	}

	roundTrip, err := anthropicCodec.DecodeRequest(encoded, "")
	if err != nil {
		t.Fatalf("anthropic DecodeRequest roundtrip: %v", err)
	}
	if roundTrip.System != "sys one" || len(roundTrip.Messages) != 3 || len(roundTrip.Tools) != 1 {
		t.Fatalf("anthropic roundtrip mismatch: %+v", roundTrip)
	}
	if roundTrip.ToolChoice == nil || roundTrip.ToolChoice.Mode != "tool" || roundTrip.ToolChoice.Name != "get_weather" {
		t.Fatalf("anthropic roundtrip tool_choice mismatch: %+v", roundTrip.ToolChoice)
	}
}

func TestAnthropicToOpenAIRequestConversion(t *testing.T) {
	anthropicReq := []byte(`{
		"model":"claude-alias",
		"max_tokens":512,
		"stream":true,
		"temperature":0.5,
		"top_p":0.8,
		"stop_sequences":["STOP"],
		"system":[{"type":"text","text":"system A"}],
		"messages":[
			{"role":"user","content":[{"type":"text","text":"hi"},{"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"BBBB"}}]},
			{"role":"assistant","content":[{"type":"text","text":"calling"},{"type":"tool_use","id":"toolu_1","name":"calc","input":{"x":2}}]},
			{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":[{"type":"text","text":"4"}],"is_error":true},{"type":"text","text":"thanks"}]}
		],
		"tools":[{"name":"calc","description":"calculator","input_schema":{"type":"object","properties":{"x":{"type":"integer"}}}}],
		"tool_choice":{"type":"any"}
	}`)
	anthropicCodec, _ := CodecFor(ProtoAnthropic)
	openaiCodec, _ := CodecFor(ProtoOpenAIChat)

	req, err := anthropicCodec.DecodeRequest(anthropicReq, "")
	if err != nil {
		t.Fatalf("anthropic DecodeRequest: %v", err)
	}
	if req.System != "system A" || req.MaxTokens != 512 || !req.Stream || len(req.Stop) != 1 {
		t.Fatalf("canonical mismatch: %+v", req)
	}
	if req.ToolChoice == nil || req.ToolChoice.Mode != "required" {
		t.Fatalf("tool_choice mismatch: %+v", req.ToolChoice)
	}
	if len(req.Messages) != 3 {
		t.Fatalf("messages len = %d", len(req.Messages))
	}
	if len(req.Messages[0].Images) != 1 || req.Messages[0].Images[0].MediaType != "image/jpeg" {
		t.Fatalf("image mismatch: %+v", req.Messages[0])
	}
	if len(req.Messages[1].ToolCalls) != 1 || req.Messages[1].Text != "calling" {
		t.Fatalf("assistant mismatch: %+v", req.Messages[1])
	}
	if len(req.Messages[2].ToolResults) != 1 || !req.Messages[2].ToolResults[0].IsError || req.Messages[2].ToolResults[0].Content != "4" {
		t.Fatalf("tool result mismatch: %+v", req.Messages[2])
	}
	if req.Messages[2].Text != "thanks" {
		t.Fatalf("tool result companion text = %q", req.Messages[2].Text)
	}

	encoded, err := openaiCodec.EncodeRequest(req, "gpt-up", true)
	if err != nil {
		t.Fatalf("openai EncodeRequest: %v", err)
	}
	out := mustObj(t, encoded)
	if stringAt(out, "model") != "gpt-up" || intAt(out, "max_tokens") != 512 || !boolAt(out, "stream") {
		t.Fatalf("openai body metadata mismatch: %s", encoded)
	}
	if !boolAt(mapAt(out, "stream_options"), "include_usage") {
		t.Fatalf("stream_options.include_usage not set")
	}
	msgs := sliceAt(out, "messages")
	if len(msgs) != 5 {
		t.Fatalf("openai messages len = %d, want 5: %v", len(msgs), msgs)
	}
	if stringAt(msgs[0].(map[string]any), "role") != "system" || stringAt(msgs[0].(map[string]any), "content") != "system A" {
		t.Fatalf("system message mismatch: %v", msgs[0])
	}
	userParts := sliceAt(msgs[1].(map[string]any), "content")
	if len(userParts) != 2 || stringAt(userParts[1].(map[string]any), "type") != "image_url" {
		t.Fatalf("user content parts mismatch: %v", userParts)
	}
	if url := stringAt(mapAt(userParts[1].(map[string]any), "image_url"), "url"); url != "data:image/jpeg;base64,BBBB" {
		t.Fatalf("image url = %q", url)
	}
	assistant := msgs[2].(map[string]any)
	if stringAt(assistant, "content") != "calling" || len(sliceAt(assistant, "tool_calls")) != 1 {
		t.Fatalf("assistant message mismatch: %v", assistant)
	}
	toolMsg := msgs[3].(map[string]any)
	if stringAt(toolMsg, "role") != "tool" || stringAt(toolMsg, "tool_call_id") != "toolu_1" || stringAt(toolMsg, "content") != "4" {
		t.Fatalf("tool message mismatch: %v", toolMsg)
	}
	if stringAt(msgs[4].(map[string]any), "role") != "user" || stringAt(msgs[4].(map[string]any), "content") != "thanks" {
		t.Fatalf("tail user message mismatch: %v", msgs[4])
	}
	if out["tool_choice"] != "required" {
		t.Fatalf("tool_choice = %v, want required", out["tool_choice"])
	}
	tools := sliceAt(out, "tools")
	if len(tools) != 1 || stringAt(mapAt(tools[0].(map[string]any), "function"), "name") != "calc" {
		t.Fatalf("tools mismatch: %v", out["tools"])
	}

	if _, err := anthropicCodec.DecodeRequest([]byte(`{"messages":[{"role":"user","content":[{"type":"image","source":{"type":"url","url":"https://example.com/a.png"}}]}]}`), ""); err == nil {
		t.Fatalf("remote image source accepted")
	}
}

func TestOpenAIAnthropicResponseConversion(t *testing.T) {
	openaiCodec, _ := CodecFor(ProtoOpenAIChat)
	anthropicCodec, _ := CodecFor(ProtoAnthropic)

	openaiBody := []byte(`{
		"id":"chatcmpl-1","object":"chat.completion","model":"gpt-4",
		"choices":[{"index":0,"message":{"role":"assistant","content":"hello","tool_calls":[{"id":"call_9","type":"function","function":{"name":"f","arguments":"{\"a\":1}"}}]},"finish_reason":"tool_calls"}],
		"usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18,"prompt_tokens_details":{"cached_tokens":3},"completion_tokens_details":{"reasoning_tokens":2}}
	}`)
	resp, err := openaiCodec.DecodeResponse(openaiBody)
	if err != nil {
		t.Fatalf("openai DecodeResponse: %v", err)
	}
	if resp.Text != "hello" || len(resp.ToolCalls) != 1 || resp.StopReason != "tool_calls" {
		t.Fatalf("openai response decode mismatch: %+v", resp)
	}
	if resp.Usage.PromptTokens != 11 || resp.Usage.CompletionTokens != 7 || resp.Usage.TotalTokens != 18 || resp.Usage.CachedTokens != 3 || resp.Usage.ReasoningTokens != 2 {
		t.Fatalf("openai usage mismatch: %+v", resp.Usage)
	}

	encoded, err := anthropicCodec.EncodeResponse(resp, "claude-alias")
	if err != nil {
		t.Fatalf("anthropic EncodeResponse: %v", err)
	}
	out := mustObj(t, encoded)
	if stringAt(out, "id") != "chatcmpl-1" || stringAt(out, "type") != "message" || stringAt(out, "model") != "claude-alias" {
		t.Fatalf("anthropic envelope mismatch: %s", encoded)
	}
	if stringAt(out, "stop_reason") != "tool_use" {
		t.Fatalf("anthropic stop_reason = %v", out["stop_reason"])
	}
	content := sliceAt(out, "content")
	if len(content) != 2 || stringAt(content[0].(map[string]any), "type") != "text" || stringAt(content[1].(map[string]any), "type") != "tool_use" {
		t.Fatalf("anthropic content mismatch: %v", content)
	}
	usage := mapAt(out, "usage")
	if intAt(usage, "input_tokens") != 8 || intAt(usage, "output_tokens") != 7 || intAt(usage, "cache_read_input_tokens") != 3 {
		t.Fatalf("anthropic usage mismatch: %v", usage)
	}

	anthropicBody := []byte(`{
		"id":"msg_1","type":"message","role":"assistant","model":"claude",
		"content":[{"type":"text","text":"answer"},{"type":"tool_use","id":"toolu_9","name":"lookup","input":{"k":"v"}}],
		"stop_reason":"max_tokens",
		"usage":{"input_tokens":20,"output_tokens":9,"cache_read_input_tokens":4}
	}`)
	resp2, err := anthropicCodec.DecodeResponse(anthropicBody)
	if err != nil {
		t.Fatalf("anthropic DecodeResponse: %v", err)
	}
	if resp2.Text != "answer" || len(resp2.ToolCalls) != 1 || resp2.StopReason != "length" {
		t.Fatalf("anthropic response decode mismatch: %+v", resp2)
	}
	if resp2.Usage.PromptTokens != 24 || resp2.Usage.CompletionTokens != 9 || resp2.Usage.TotalTokens != 33 || resp2.Usage.CachedTokens != 4 {
		t.Fatalf("anthropic usage mismatch: %+v", resp2.Usage)
	}
	encoded2, err := openaiCodec.EncodeResponse(resp2, "gpt-alias")
	if err != nil {
		t.Fatalf("openai EncodeResponse: %v", err)
	}
	out2 := mustObj(t, encoded2)
	choices := sliceAt(out2, "choices")
	if len(choices) != 1 || stringAt(choices[0].(map[string]any), "finish_reason") != "length" {
		t.Fatalf("openai choices mismatch: %v", choices)
	}
	choiceMsg := mapAt(choices[0].(map[string]any), "message")
	if stringAt(choiceMsg, "content") != "answer" || len(sliceAt(choiceMsg, "tool_calls")) != 1 {
		t.Fatalf("openai message mismatch: %v", choiceMsg)
	}
	usage2 := mapAt(out2, "usage")
	if intAt(usage2, "prompt_tokens") != 24 || intAt(usage2, "completion_tokens") != 9 || intAt(usage2, "total_tokens") != 33 {
		t.Fatalf("openai usage mismatch: %v", usage2)
	}
	if intAt(mapAt(usage2, "prompt_tokens_details"), "cached_tokens") != 4 {
		t.Fatalf("openai cached tokens missing: %v", usage2)
	}
}

func TestOpenAIAnthropicSSEConversion(t *testing.T) {
	openaiCodec, _ := CodecFor(ProtoOpenAIChat)
	anthropicCodec, _ := CodecFor(ProtoAnthropic)

	openaiEvents := []SSEEvent{
		{Data: `{"id":"chatcmpl-s","model":"gpt","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}`},
		{Data: `{"id":"chatcmpl-s","model":"gpt","choices":[{"index":0,"delta":{"content":"Hel"},"finish_reason":null}]}`},
		{Data: `{"id":"chatcmpl-s","model":"gpt","choices":[{"index":0,"delta":{"content":"lo"},"finish_reason":null}]}`},
		{Data: `{"id":"chatcmpl-s","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"lookup","arguments":""}}]},"finish_reason":null}]}`},
		{Data: `{"id":"chatcmpl-s","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"q\":"}}]},"finish_reason":null}]}`},
		{Data: `{"id":"chatcmpl-s","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"x\"}"}}]},"finish_reason":null}]}`},
		{Data: `{"id":"chatcmpl-s","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`},
		{Data: `{"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":4,"total_tokens":9}}`},
		{Data: `[DONE]`},
	}
	dec := openaiCodec.NewStreamDecoder()
	var out bytes.Buffer
	enc := anthropicCodec.NewStreamEncoder(&out, "claude-out", StreamOptions{IncludeUsage: true})
	for _, ev := range openaiEvents {
		events, err := dec.DecodeEvent(ev)
		if err != nil {
			t.Fatalf("openai DecodeEvent: %v", err)
		}
		for _, e := range events {
			if err := enc.WriteEvent(e); err != nil {
				t.Fatalf("anthropic WriteEvent: %v", err)
			}
		}
	}
	for _, e := range dec.Finish() {
		if err := enc.WriteEvent(e); err != nil {
			t.Fatalf("anthropic Finish WriteEvent: %v", err)
		}
	}
	if err := enc.Close(); err != nil {
		t.Fatalf("anthropic Close: %v", err)
	}

	parser := &IncrementalParser{}
	sseEvents := append(parser.Feed(out.Bytes()), parser.Flush()...)
	var types []string
	var text strings.Builder
	var toolJSON strings.Builder
	var msgStart, toolStart, msgDelta map[string]any
	for _, ev := range sseEvents {
		obj := mustObj(t, []byte(ev.Data))
		types = append(types, ev.Event)
		switch ev.Event {
		case "message_start":
			msgStart = obj
		case "content_block_start":
			cb := mapAt(obj, "content_block")
			if stringAt(cb, "type") == "tool_use" {
				toolStart = obj
			}
		case "content_block_delta":
			delta := mapAt(obj, "delta")
			if stringAt(delta, "type") == "text_delta" {
				text.WriteString(stringAt(delta, "text"))
			} else if stringAt(delta, "type") == "input_json_delta" {
				toolJSON.WriteString(stringAt(delta, "partial_json"))
			}
		case "message_delta":
			msgDelta = obj
		}
	}
	if msgStart == nil || stringAt(mapAt(msgStart, "message"), "id") != "chatcmpl-s" || stringAt(mapAt(msgStart, "message"), "model") != "claude-out" {
		t.Fatalf("message_start mismatch: %v", msgStart)
	}
	if text.String() != "Hello" {
		t.Fatalf("anthropic streamed text = %q, want Hello", text.String())
	}
	if toolStart == nil || stringAt(mapAt(toolStart, "content_block"), "id") != "call_1" || stringAt(mapAt(toolStart, "content_block"), "name") != "lookup" {
		t.Fatalf("tool content_block_start mismatch: %v", toolStart)
	}
	if toolJSON.String() != `{"q":"x"}` {
		t.Fatalf("anthropic tool args = %q", toolJSON.String())
	}
	if msgDelta == nil || stringAt(mapAt(msgDelta, "delta"), "stop_reason") != "tool_use" {
		t.Fatalf("message_delta stop_reason mismatch: %v", msgDelta)
	}
	usage := mapAt(msgDelta, "usage")
	if intAt(usage, "input_tokens") != 5 || intAt(usage, "output_tokens") != 4 {
		t.Fatalf("message_delta usage mismatch: %v", usage)
	}
	if len(types) < 5 || types[len(types)-1] != "message_stop" {
		t.Fatalf("event types = %v", types)
	}

	anthropicEvents := []SSEEvent{
		{Event: "message_start", Data: `{"type":"message_start","message":{"id":"msg_s","model":"claude","usage":{"input_tokens":6,"output_tokens":0,"cache_read_input_tokens":2}}}`},
		{Event: "content_block_start", Data: `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`},
		{Event: "content_block_delta", Data: `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}`},
		{Event: "content_block_stop", Data: `{"type":"content_block_stop","index":0}`},
		{Event: "content_block_start", Data: `{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"calc","input":{}}}`},
		{Event: "content_block_delta", Data: `{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"x\":1}"}}`},
		{Event: "content_block_stop", Data: `{"type":"content_block_stop","index":1}`},
		{Event: "message_delta", Data: `{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":3}}`},
		{Event: "message_stop", Data: `{"type":"message_stop"}`},
	}
	dec2 := anthropicCodec.NewStreamDecoder()
	var out2 bytes.Buffer
	enc2 := openaiCodec.NewStreamEncoder(&out2, "gpt-out", StreamOptions{IncludeUsage: true})
	for _, ev := range anthropicEvents {
		events, err := dec2.DecodeEvent(ev)
		if err != nil {
			t.Fatalf("anthropic DecodeEvent: %v", err)
		}
		for _, e := range events {
			if err := enc2.WriteEvent(e); err != nil {
				t.Fatalf("openai WriteEvent: %v", err)
			}
		}
	}
	for _, e := range dec2.Finish() {
		if err := enc2.WriteEvent(e); err != nil {
			t.Fatalf("openai Finish WriteEvent: %v", err)
		}
	}
	if err := enc2.Close(); err != nil {
		t.Fatalf("openai Close: %v", err)
	}
	reader := NewReader(bytes.NewReader(out2.Bytes()))
	var content strings.Builder
	var toolArgs strings.Builder
	var finishReason string
	var streamUsage map[string]any
	doneSeen := false
	for {
		ev, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("reader.Next: %v", err)
		}
		if strings.TrimSpace(ev.Data) == "[DONE]" {
			doneSeen = true
			continue
		}
		obj := mustObj(t, []byte(ev.Data))
		if u := mapAt(obj, "usage"); u != nil {
			streamUsage = u
		}
		choices := sliceAt(obj, "choices")
		if len(choices) == 0 {
			continue
		}
		ch := choices[0].(map[string]any)
		if fr, ok := ch["finish_reason"].(string); ok && fr != "" {
			finishReason = fr
		}
		delta := mapAt(ch, "delta")
		if s, ok := delta["content"].(string); ok {
			content.WriteString(s)
		}
		for _, tcRaw := range sliceAt(delta, "tool_calls") {
			tc := tcRaw.(map[string]any)
			if args := stringAt(mapAt(tc, "function"), "arguments"); args != "" {
				toolArgs.WriteString(args)
			}
		}
	}
	if content.String() != "Hi" || toolArgs.String() != `{"x":1}` {
		t.Fatalf("openai streamed content=%q args=%q", content.String(), toolArgs.String())
	}
	if finishReason != "tool_calls" || !doneSeen {
		t.Fatalf("finish_reason=%q done=%v", finishReason, doneSeen)
	}
	if streamUsage == nil || intAt(streamUsage, "prompt_tokens") != 8 || intAt(streamUsage, "completion_tokens") != 3 || intAt(streamUsage, "total_tokens") != 11 || intAt(mapAt(streamUsage, "prompt_tokens_details"), "cached_tokens") != 2 {
		t.Fatalf("openai streamed usage mismatch: %v", streamUsage)
	}
}

func TestGeminiConversion(t *testing.T) {
	geminiCodec, _ := CodecFor(ProtoGemini)
	openaiCodec, _ := CodecFor(ProtoOpenAIChat)
	anthropicCodec, _ := CodecFor(ProtoAnthropic)

	geminiReq := []byte(`{
		"systemInstruction":{"parts":[{"text":"be brief"}]},
		"contents":[
			{"role":"user","parts":[{"text":"hi"},{"inlineData":{"mimeType":"image/png","data":"AAAA"}}]},
			{"role":"model","parts":[{"functionCall":{"name":"lookup","args":{"q":"x"}}}]},
			{"role":"user","parts":[{"functionResponse":{"name":"lookup","response":{"answer":"42"}}}]}
		],
		"generationConfig":{"maxOutputTokens":128,"temperature":0.3,"topP":0.7,"stopSequences":["END"]},
		"tools":[{"functionDeclarations":[{"name":"lookup","description":"find","parameters":{"type":"object","properties":{"q":{"type":"string"}}}}]}],
		"toolConfig":{"functionCallingConfig":{"mode":"AUTO"}}
	}`)
	req, err := geminiCodec.DecodeRequest(geminiReq, "models/gemini-pro")
	if err != nil {
		t.Fatalf("gemini DecodeRequest: %v", err)
	}
	if req.Model != "gemini-pro" || req.System != "be brief" || req.MaxTokens != 128 {
		t.Fatalf("gemini canonical metadata mismatch: %+v", req)
	}
	if req.ToolChoice == nil || req.ToolChoice.Mode != "auto" {
		t.Fatalf("gemini tool choice mismatch: %+v", req.ToolChoice)
	}
	if len(req.Messages) != 3 || req.Messages[0].Text != "hi" || len(req.Messages[0].Images) != 1 {
		t.Fatalf("gemini messages mismatch: %+v", req.Messages)
	}
	if len(req.Messages[1].ToolCalls) != 1 || req.Messages[1].ToolCalls[0].Name != "lookup" || req.Messages[1].ToolCalls[0].ID != "call_1" {
		t.Fatalf("gemini tool call mismatch: %+v", req.Messages[1])
	}
	if len(req.Messages[2].ToolResults) != 1 || req.Messages[2].ToolResults[0].CallID != "call_1" || req.Messages[2].ToolResults[0].Content != `{"answer":"42"}` {
		t.Fatalf("gemini tool result mismatch: %+v", req.Messages[2])
	}
	if len(req.Tools) != 1 || req.Tools[0].Name != "lookup" {
		t.Fatalf("gemini tools mismatch: %+v", req.Tools)
	}

	encodedOpenAI, err := openaiCodec.EncodeRequest(req, "gpt-up", false)
	if err != nil {
		t.Fatalf("openai EncodeRequest from gemini: %v", err)
	}
	out := mustObj(t, encodedOpenAI)
	msgs := sliceAt(out, "messages")
	if len(msgs) != 4 {
		t.Fatalf("openai messages from gemini = %d, want 4: %v", len(msgs), msgs)
	}
	if stringAt(msgs[0].(map[string]any), "role") != "system" || stringAt(msgs[0].(map[string]any), "content") != "be brief" {
		t.Fatalf("openai system message mismatch: %v", msgs[0])
	}
	parts := sliceAt(msgs[1].(map[string]any), "content")
	if len(parts) != 2 || stringAt(mapAt(parts[1].(map[string]any), "image_url"), "url") != "data:image/png;base64,AAAA" {
		t.Fatalf("openai image parts mismatch: %v", parts)
	}
	if len(sliceAt(msgs[2].(map[string]any), "tool_calls")) != 1 {
		t.Fatalf("openai assistant tool_calls missing: %v", msgs[2])
	}
	if stringAt(msgs[3].(map[string]any), "role") != "tool" || stringAt(msgs[3].(map[string]any), "tool_call_id") != "call_1" {
		t.Fatalf("openai tool message mismatch: %v", msgs[3])
	}

	openaiReq := []byte(`{
		"model":"gpt-alias",
		"messages":[
			{"role":"system","content":"sys"},
			{"role":"user","content":"hello"},
			{"role":"assistant","content":"","tool_calls":[{"id":"call_7","type":"function","function":{"name":"lookup","arguments":"{\"q\":\"x\"}"}}]},
			{"role":"tool","tool_call_id":"call_7","content":"{\"answer\":\"42\"}"}
		],
		"tools":[{"type":"function","function":{"name":"lookup","description":"find","parameters":{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","additionalProperties":false,"properties":{"q":{"type":"string","description":"query"}},"required":["q"]}}}],
		"tool_choice":"required",
		"max_tokens":64,
		"temperature":0.1,
		"stop":["DONE"]
	}`)
	canonical, err := openaiCodec.DecodeRequest(openaiReq, "")
	if err != nil {
		t.Fatalf("openai DecodeRequest: %v", err)
	}
	encodedGemini, err := geminiCodec.EncodeRequest(canonical, "gemini-up", true)
	if err != nil {
		t.Fatalf("gemini EncodeRequest: %v", err)
	}
	gout := mustObj(t, encodedGemini)
	systemParts := sliceAt(mapAt(gout, "systemInstruction"), "parts")
	if len(systemParts) != 1 || stringAt(systemParts[0].(map[string]any), "text") != "sys" {
		t.Fatalf("gemini systemInstruction mismatch: %v", gout["systemInstruction"])
	}
	contents := sliceAt(gout, "contents")
	if len(contents) != 3 {
		t.Fatalf("gemini contents len = %d: %v", len(contents), contents)
	}
	if stringAt(contents[1].(map[string]any), "role") != "model" {
		t.Fatalf("gemini model role mismatch: %v", contents[1])
	}
	fc := mapAt(sliceAt(contents[1].(map[string]any), "parts")[0].(map[string]any), "functionCall")
	if stringAt(fc, "name") != "lookup" || stringAt(mapAt(fc, "args"), "q") != "x" {
		t.Fatalf("gemini functionCall mismatch: %v", fc)
	}
	fr := mapAt(sliceAt(contents[2].(map[string]any), "parts")[0].(map[string]any), "functionResponse")
	if stringAt(fr, "name") != "lookup" || stringAt(mapAt(fr, "response"), "answer") != "42" {
		t.Fatalf("gemini functionResponse mismatch: %v", fr)
	}
	toolObj := sliceAt(gout, "tools")[0].(map[string]any)
	declObj := sliceAt(toolObj, "functionDeclarations")[0].(map[string]any)
	decl := mapAt(declObj, "parameters")
	if mapAt(decl, "additionalProperties") != nil {
		t.Fatalf("gemini schema kept additionalProperties")
	}
	if _, exists := decl["$schema"]; exists {
		t.Fatalf("gemini schema kept $schema")
	}
	schema := mapAt(decl, "properties")
	if schema == nil || mapAt(schema, "q") == nil {
		t.Fatalf("gemini schema sanitized away properties: %v", gout["tools"])
	}
	fcc := mapAt(mapAt(gout, "toolConfig"), "functionCallingConfig")
	if stringAt(fcc, "mode") != "ANY" {
		t.Fatalf("gemini toolConfig mismatch: %v", fcc)
	}
	gc := mapAt(gout, "generationConfig")
	if intAt(gc, "maxOutputTokens") != 64 || len(sliceAt(gc, "stopSequences")) != 1 {
		t.Fatalf("gemini generationConfig mismatch: %v", gc)
	}
	if _, exists := gout["stream"]; exists {
		t.Fatalf("gemini body unexpectedly carries stream flag")
	}

	geminiResp := []byte(`{
		"responseId":"resp_1","modelVersion":"gemini-pro",
		"candidates":[{"content":{"role":"model","parts":[{"text":"hello"},{"functionCall":{"name":"lookup","args":{"q":"x"}}}]},"finishReason":"STOP","index":0}],
		"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":2,"totalTokenCount":6,"cachedContentTokenCount":1,"thoughtsTokenCount":1}
	}`)
	resp, err := geminiCodec.DecodeResponse(geminiResp)
	if err != nil {
		t.Fatalf("gemini DecodeResponse: %v", err)
	}
	if resp.ID != "resp_1" || resp.Text != "hello" || len(resp.ToolCalls) != 1 || resp.StopReason != "tool_calls" {
		t.Fatalf("gemini response decode mismatch: %+v", resp)
	}
	if resp.Usage.PromptTokens != 4 || resp.Usage.CompletionTokens != 2 || resp.Usage.TotalTokens != 6 || resp.Usage.CachedTokens != 1 || resp.Usage.ReasoningTokens != 1 {
		t.Fatalf("gemini usage mismatch: %+v", resp.Usage)
	}
	encodedResp, err := openaiCodec.EncodeResponse(resp, "gpt-alias")
	if err != nil {
		t.Fatalf("openai EncodeResponse from gemini: %v", err)
	}
	outResp := mustObj(t, encodedResp)
	choice := sliceAt(outResp, "choices")[0].(map[string]any)
	if stringAt(choice, "finish_reason") != "tool_calls" || len(sliceAt(mapAt(choice, "message"), "tool_calls")) != 1 {
		t.Fatalf("openai response from gemini mismatch: %v", choice)
	}
	if intAt(mapAt(outResp, "usage"), "total_tokens") != 6 {
		t.Fatalf("openai usage from gemini mismatch: %v", outResp["usage"])
	}
	encodedRespA, err := anthropicCodec.EncodeResponse(resp, "claude-alias")
	if err != nil {
		t.Fatalf("anthropic EncodeResponse from gemini: %v", err)
	}
	outRespA := mustObj(t, encodedRespA)
	if stringAt(outRespA, "stop_reason") != "tool_use" || len(sliceAt(outRespA, "content")) != 2 {
		t.Fatalf("anthropic response from gemini mismatch: %v", outRespA)
	}
	if intAt(mapAt(outRespA, "usage"), "input_tokens") != 3 || intAt(mapAt(outRespA, "usage"), "output_tokens") != 2 {
		t.Fatalf("anthropic usage from gemini mismatch: %v", outRespA["usage"])
	}
}

func TestAnthropicPromptCachingRoundTrip(t *testing.T) {
	anthropicCodec, _ := CodecFor(ProtoAnthropic)

	body := []byte(`{
		"model":"claude-cache",
		"max_tokens":256,
		"system":[
			{"type":"text","text":"stable prefix","cache_control":{"type":"ephemeral","ttl":"5m"}},
			{"type":"text","text":"dynamic suffix"}
		],
		"messages":[
			{"role":"user","content":[
				{"type":"text","text":"hello","cache_control":{"type":"ephemeral"}},
				{"type":"image","source":{"type":"base64","media_type":"image/png","data":"AAAA"},"cache_control":{"type":"ephemeral","ttl":"1h"}}
			]},
			{"role":"assistant","content":[
				{"type":"tool_use","id":"toolu_1","name":"calc","input":{"x":1},"cache_control":{"type":"ephemeral"}}
			]},
			{"role":"user","content":[
				{"type":"tool_result","tool_use_id":"toolu_1","content":"2","cache_control":{"type":"ephemeral"}}
			]}
		],
		"tools":[
			{"name":"calc","description":"calculator","input_schema":{"type":"object","properties":{"x":{"type":"integer"}}},"cache_control":{"type":"ephemeral","ttl":"5m"}}
		]
	}`)

	req, err := anthropicCodec.DecodeRequest(body, "")
	if err != nil {
		t.Fatalf("anthropic DecodeRequest: %v", err)
	}
	if len(req.SystemBlocks) != 2 {
		t.Fatalf("system blocks = %d, want 2", len(req.SystemBlocks))
	}
	if cc := req.SystemBlocks[0].CacheControl; stringAt(cc, "type") != "ephemeral" || stringAt(cc, "ttl") != "5m" {
		t.Fatalf("system block cache_control mismatch: %v", cc)
	}
	if req.SystemBlocks[1].CacheControl != nil {
		t.Fatalf("second system block unexpectedly has cache_control: %v", req.SystemBlocks[1].CacheControl)
	}
	if len(req.Messages) != 3 {
		t.Fatalf("messages = %d, want 3", len(req.Messages))
	}
	if len(req.Messages[0].Parts) != 2 {
		t.Fatalf("user parts = %d, want 2", len(req.Messages[0].Parts))
	}
	if cc := req.Messages[0].Parts[0].CacheControl; stringAt(cc, "type") != "ephemeral" {
		t.Fatalf("user text part cache_control mismatch: %v", cc)
	}
	if req.Messages[0].Parts[1].Image == nil || stringAt(req.Messages[0].Parts[1].Image.CacheControl, "ttl") != "1h" {
		t.Fatalf("image part cache_control mismatch: %+v", req.Messages[0].Parts[1].Image)
	}
	if len(req.Messages[1].Parts) != 1 || req.Messages[1].Parts[0].ToolCall == nil || stringAt(req.Messages[1].Parts[0].CacheControl, "type") != "ephemeral" {
		t.Fatalf("tool_use part cache_control mismatch: %+v", req.Messages[1].Parts)
	}
	if len(req.Messages[2].Parts) != 1 || req.Messages[2].Parts[0].ToolResult == nil || stringAt(req.Messages[2].Parts[0].CacheControl, "type") != "ephemeral" {
		t.Fatalf("tool_result part cache_control mismatch: %+v", req.Messages[2].Parts)
	}
	if len(req.Tools) != 1 || stringAt(req.Tools[0].CacheControl, "ttl") != "5m" {
		t.Fatalf("tool cache_control mismatch: %+v", req.Tools)
	}

	encoded, err := anthropicCodec.EncodeRequest(req, "claude-cache-up", false)
	if err != nil {
		t.Fatalf("anthropic EncodeRequest: %v", err)
	}
	out := mustObj(t, encoded)

	sysBlocks := sliceAt(out, "system")
	if len(sysBlocks) != 2 {
		t.Fatalf("encoded system blocks = %v", out["system"])
	}
	sb0 := sysBlocks[0].(map[string]any)
	if stringAt(mapAt(sb0, "cache_control"), "type") != "ephemeral" || stringAt(mapAt(sb0, "cache_control"), "ttl") != "5m" {
		t.Fatalf("encoded system cache_control mismatch: %v", sb0)
	}
	if _, exists := sysBlocks[1].(map[string]any)["cache_control"]; exists {
		t.Fatalf("encoded second system block has unexpected cache_control: %v", sysBlocks[1])
	}

	msgs := sliceAt(out, "messages")
	u0 := sliceAt(msgs[0].(map[string]any), "content")
	if len(u0) != 2 || stringAt(mapAt(u0[0].(map[string]any), "cache_control"), "type") != "ephemeral" {
		t.Fatalf("encoded user text cache_control mismatch: %v", u0)
	}
	if stringAt(mapAt(u0[1].(map[string]any), "cache_control"), "ttl") != "1h" {
		t.Fatalf("encoded image cache_control mismatch: %v", u0[1])
	}
	a0 := sliceAt(msgs[1].(map[string]any), "content")
	if stringAt(mapAt(a0[0].(map[string]any), "cache_control"), "type") != "ephemeral" {
		t.Fatalf("encoded tool_use cache_control mismatch: %v", a0)
	}
	tr0 := sliceAt(msgs[2].(map[string]any), "content")
	if stringAt(mapAt(tr0[0].(map[string]any), "cache_control"), "type") != "ephemeral" {
		t.Fatalf("encoded tool_result cache_control mismatch: %v", tr0)
	}
	tools := sliceAt(out, "tools")
	if stringAt(mapAt(tools[0].(map[string]any), "cache_control"), "ttl") != "5m" {
		t.Fatalf("encoded tool cache_control mismatch: %v", tools[0])
	}

	roundTrip, err := anthropicCodec.DecodeRequest(encoded, "")
	if err != nil {
		t.Fatalf("anthropic DecodeRequest roundtrip: %v", err)
	}
	if len(roundTrip.SystemBlocks) != 2 || stringAt(roundTrip.SystemBlocks[0].CacheControl, "type") != "ephemeral" {
		t.Fatalf("roundtrip system blocks mismatch: %+v", roundTrip.SystemBlocks)
	}
	if len(roundTrip.Messages[0].Parts) != 2 || stringAt(roundTrip.Messages[0].Parts[0].CacheControl, "type") != "ephemeral" {
		t.Fatalf("roundtrip user parts mismatch: %+v", roundTrip.Messages[0].Parts)
	}
	if len(roundTrip.Tools) != 1 || stringAt(roundTrip.Tools[0].CacheControl, "ttl") != "5m" {
		t.Fatalf("roundtrip tools mismatch: %+v", roundTrip.Tools)
	}
}

func TestAnthropicPromptCachingUsage(t *testing.T) {
	anthropicCodec, _ := CodecFor(ProtoAnthropic)

	// Non-streaming decode + encode.
	body := []byte(`{
		"id":"msg_cache","type":"message","role":"assistant","model":"claude-cache",
		"content":[{"type":"text","text":"ok"}],
		"stop_reason":"end_turn",
		"usage":{"input_tokens":12,"output_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":40}
	}`)
	resp, err := anthropicCodec.DecodeResponse(body)
	if err != nil {
		t.Fatalf("anthropic DecodeResponse: %v", err)
	}
	if resp.Usage.CachedTokens != 100 || resp.Usage.CacheCreationTokens != 40 {
		t.Fatalf("decoded cache usage mismatch: %+v", resp.Usage)
	}
	encoded, err := anthropicCodec.EncodeResponse(resp, "claude-cache")
	if err != nil {
		t.Fatalf("anthropic EncodeResponse: %v", err)
	}
	out := mustObj(t, encoded)
	usage := mapAt(out, "usage")
	if intAt(usage, "cache_read_input_tokens") != 100 || intAt(usage, "cache_creation_input_tokens") != 40 {
		t.Fatalf("non-streaming encoded cache usage mismatch: %v", usage)
	}

	// Streaming decode: message_start + message_delta.
	dec := anthropicCodec.NewStreamDecoder()
	events, err := dec.DecodeEvent(SSEEvent{Event: "message_start", Data: `{"type":"message_start","message":{"id":"msg_s","model":"claude-cache","usage":{"input_tokens":12,"output_tokens":0,"cache_read_input_tokens":100,"cache_creation_input_tokens":40}}}`})
	if err != nil {
		t.Fatalf("message_start decode: %v", err)
	}
	if len(events) == 0 || events[0].Type != EventStart {
		t.Fatalf("message_start events mismatch: %+v", events)
	}
	_, err = dec.DecodeEvent(SSEEvent{Event: "content_block_start", Data: `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`})
	if err != nil {
		t.Fatalf("content_block_start decode: %v", err)
	}
	_, err = dec.DecodeEvent(SSEEvent{Event: "content_block_delta", Data: `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}`})
	if err != nil {
		t.Fatalf("content_block_delta decode: %v", err)
	}
	deltaEvents, err := dec.DecodeEvent(SSEEvent{Event: "message_delta", Data: `{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}`})
	if err != nil {
		t.Fatalf("message_delta decode: %v", err)
	}
	var streamedUsage *Usage
	for _, ev := range deltaEvents {
		if ev.Type == EventUsage && ev.Usage != nil {
			streamedUsage = ev.Usage
		}
	}
	if streamedUsage == nil || streamedUsage.CachedTokens != 100 || streamedUsage.CacheCreationTokens != 40 {
		t.Fatalf("streaming decoded cache usage mismatch: %+v", streamedUsage)
	}
	doneEvents := dec.Finish()
	if len(doneEvents) != 1 || doneEvents[0].Usage == nil || doneEvents[0].Usage.CacheCreationTokens != 40 {
		t.Fatalf("streaming Finish usage mismatch: %+v", doneEvents)
	}

	// Streaming encode: message_start and message_delta carry both cache fields.
	var buf bytes.Buffer
	pen := anthropicCodec.NewStreamEncoder(&buf, "claude-cache", StreamOptions{IncludeUsage: true})
	u := Usage{PromptTokens: 152, CompletionTokens: 5, TotalTokens: 157, CachedTokens: 100, CacheCreationTokens: 40}
	for _, ev := range []StreamEvent{
		{Type: EventStart, ID: "msg_s", Model: "claude-cache", Usage: &u},
		{Type: EventText, Text: "ok"},
		{Type: EventUsage, Usage: &u},
		{Type: EventDone, ID: "msg_s", Model: "claude-cache", StopReason: "stop", Usage: &u},
	} {
		if err := pen.WriteEvent(ev); err != nil {
			t.Fatalf("anthropic WriteEvent: %v", err)
		}
	}
	if err := pen.Close(); err != nil {
		t.Fatalf("anthropic Close: %v", err)
	}
	parser := &IncrementalParser{}
	sseEvents := append(parser.Feed(buf.Bytes()), parser.Flush()...)
	var msgStart, msgDelta map[string]any
	for _, ev := range sseEvents {
		obj := mustObj(t, []byte(ev.Data))
		switch ev.Event {
		case "message_start":
			msgStart = obj
		case "message_delta":
			msgDelta = obj
		}
	}
	if msgStart == nil {
		t.Fatalf("missing message_start event")
	}
	startUsage := mapAt(mapAt(msgStart, "message"), "usage")
	if intAt(startUsage, "input_tokens") != 12 || intAt(startUsage, "cache_read_input_tokens") != 100 || intAt(startUsage, "cache_creation_input_tokens") != 40 {
		t.Fatalf("message_start cache usage mismatch: %v", startUsage)
	}
	if msgDelta == nil {
		t.Fatalf("missing message_delta event")
	}
	deltaUsage := mapAt(msgDelta, "usage")
	if intAt(deltaUsage, "input_tokens") != 12 || intAt(deltaUsage, "cache_read_input_tokens") != 100 || intAt(deltaUsage, "cache_creation_input_tokens") != 40 {
		t.Fatalf("message_delta cache usage mismatch: %v", deltaUsage)
	}
}

func TestAnthropicUsageDoesNotDoubleCountCachedTokens(t *testing.T) {
	anthropicCodec, _ := CodecFor(ProtoAnthropic)
	openaiCodec, _ := CodecFor(ProtoOpenAIChat)

	// (a) OpenAI prompt_tokens=1000, cached_tokens=900 -> Anthropic input_tokens=100.
	openaiBody := []byte(`{
		"id":"chatcmpl-u","object":"chat.completion","model":"gpt-4",
		"choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],
		"usage":{"prompt_tokens":1000,"completion_tokens":50,"total_tokens":1050,"prompt_tokens_details":{"cached_tokens":900}}
	}`)
	resp, err := openaiCodec.DecodeResponse(openaiBody)
	if err != nil {
		t.Fatalf("openai DecodeResponse: %v", err)
	}
	if resp.Usage.PromptTokens != 1000 || resp.Usage.CachedTokens != 900 {
		t.Fatalf("canonical usage mismatch: %+v", resp.Usage)
	}
	encoded, err := anthropicCodec.EncodeResponse(resp, "claude")
	if err != nil {
		t.Fatalf("anthropic EncodeResponse: %v", err)
	}
	usage := mapAt(mustObj(t, encoded), "usage")
	if intAt(usage, "input_tokens") != 100 || intAt(usage, "cache_read_input_tokens") != 900 || intAt(usage, "output_tokens") != 50 {
		t.Fatalf("anthropic usage mismatch: %v", usage)
	}

	// Streaming OpenAI -> Anthropic also subtracts cached tokens.
	openaiSSE := []SSEEvent{
		{Data: `{"id":"chatcmpl-u","model":"gpt","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}`},
		{Data: `{"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":50,"total_tokens":1050,"prompt_tokens_details":{"cached_tokens":900}}}`},
		{Data: `[DONE]`},
	}
	dec := openaiCodec.NewStreamDecoder()
	var buf bytes.Buffer
	enc := anthropicCodec.NewStreamEncoder(&buf, "claude", StreamOptions{IncludeUsage: true})
	for _, ev := range openaiSSE {
		events, err := dec.DecodeEvent(ev)
		if err != nil {
			t.Fatalf("openai DecodeEvent: %v", err)
		}
		for _, e := range events {
			if err := enc.WriteEvent(e); err != nil {
				t.Fatalf("anthropic WriteEvent: %v", err)
			}
		}
	}
	if err := enc.Close(); err != nil {
		t.Fatalf("anthropic Close: %v", err)
	}
	parser := &IncrementalParser{}
	sseEvents := append(parser.Feed(buf.Bytes()), parser.Flush()...)
	var startUsage, deltaUsage map[string]any
	for _, ev := range sseEvents {
		obj := mustObj(t, []byte(ev.Data))
		switch ev.Event {
		case "message_start":
			startUsage = mapAt(mapAt(obj, "message"), "usage")
		case "message_delta":
			deltaUsage = mapAt(obj, "usage")
		}
	}
	if startUsage == nil {
		t.Fatalf("missing stream message_start usage")
	}
	if intAt(deltaUsage, "input_tokens") != 100 || intAt(deltaUsage, "cache_read_input_tokens") != 900 || intAt(deltaUsage, "output_tokens") != 50 {
		t.Fatalf("stream message_delta usage mismatch: %v", deltaUsage)
	}

	// (b) Anthropic -> Anthropic round-trip preserves exact usage fields.
	anthropicBody := []byte(`{
		"id":"msg_rt","type":"message","role":"assistant","model":"claude",
		"content":[{"type":"text","text":"ok"}],
		"stop_reason":"end_turn",
		"usage":{"input_tokens":12,"output_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":40}
	}`)
	respA, err := anthropicCodec.DecodeResponse(anthropicBody)
	if err != nil {
		t.Fatalf("anthropic DecodeResponse: %v", err)
	}
	if respA.Usage.PromptTokens != 152 || respA.Usage.CachedTokens != 100 || respA.Usage.CacheCreationTokens != 40 {
		t.Fatalf("anthropic canonical usage mismatch: %+v", respA.Usage)
	}
	encodedA, err := anthropicCodec.EncodeResponse(respA, "claude")
	if err != nil {
		t.Fatalf("anthropic EncodeResponse: %v", err)
	}
	usageA := mapAt(mustObj(t, encodedA), "usage")
	if intAt(usageA, "input_tokens") != 12 || intAt(usageA, "cache_read_input_tokens") != 100 || intAt(usageA, "cache_creation_input_tokens") != 40 || intAt(usageA, "output_tokens") != 5 {
		t.Fatalf("anthropic round-trip usage mismatch: %v", usageA)
	}

	// Streaming Anthropic -> Anthropic round-trip.
	decA := anthropicCodec.NewStreamDecoder()
	var bufA bytes.Buffer
	encA := anthropicCodec.NewStreamEncoder(&bufA, "claude", StreamOptions{IncludeUsage: true})
	anthropicEvents := []SSEEvent{
		{Event: "message_start", Data: `{"type":"message_start","message":{"id":"msg_rt","model":"claude","usage":{"input_tokens":12,"output_tokens":0,"cache_read_input_tokens":100,"cache_creation_input_tokens":40}}}`},
		{Event: "content_block_start", Data: `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`},
		{Event: "content_block_delta", Data: `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}`},
		{Event: "content_block_stop", Data: `{"type":"content_block_stop","index":0}`},
		{Event: "message_delta", Data: `{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}`},
		{Event: "message_stop", Data: `{"type":"message_stop"}`},
	}
	for _, ev := range anthropicEvents {
		events, err := decA.DecodeEvent(ev)
		if err != nil {
			t.Fatalf("anthropic DecodeEvent: %v", err)
		}
		for _, e := range events {
			if err := encA.WriteEvent(e); err != nil {
				t.Fatalf("anthropic WriteEvent: %v", err)
			}
		}
	}
	if err := encA.Close(); err != nil {
		t.Fatalf("anthropic Close: %v", err)
	}
	parserA := &IncrementalParser{}
	var streamStart, streamDelta map[string]any
	for _, ev := range append(parserA.Feed(bufA.Bytes()), parserA.Flush()...) {
		obj := mustObj(t, []byte(ev.Data))
		switch ev.Event {
		case "message_start":
			streamStart = mapAt(mapAt(obj, "message"), "usage")
		case "message_delta":
			streamDelta = mapAt(obj, "usage")
		}
	}
	if intAt(streamStart, "input_tokens") != 12 || intAt(streamStart, "cache_read_input_tokens") != 100 || intAt(streamStart, "cache_creation_input_tokens") != 40 {
		t.Fatalf("anthropic stream round-trip message_start mismatch: %v", streamStart)
	}
	if intAt(streamDelta, "input_tokens") != 12 || intAt(streamDelta, "cache_read_input_tokens") != 100 || intAt(streamDelta, "cache_creation_input_tokens") != 40 || intAt(streamDelta, "output_tokens") != 5 {
		t.Fatalf("anthropic stream round-trip message_delta mismatch: %v", streamDelta)
	}

	// Underflow clamp: cached tokens exceeding PromptTokens must not go negative.
	clamped := anthropicUsageMap(Usage{PromptTokens: 50, CompletionTokens: 5, CachedTokens: 80})
	if intAt(clamped, "input_tokens") != 0 {
		t.Fatalf("clamped input_tokens = %v, want 0", clamped["input_tokens"])
	}
}

func TestAnthropicPromptCachingMergeUsage(t *testing.T) {
	var dst Usage
	mergeUsage(&dst, Usage{PromptTokens: 10, CachedTokens: 4, CacheCreationTokens: 3})
	if dst.CachedTokens != 4 || dst.CacheCreationTokens != 3 {
		t.Fatalf("mergeUsage cache fields mismatch: %+v", dst)
	}
	mergeUsage(&dst, Usage{CachedTokens: 7, CacheCreationTokens: 5})
	if dst.CachedTokens != 7 || dst.CacheCreationTokens != 5 {
		t.Fatalf("mergeUsage cache overwrite mismatch: %+v", dst)
	}
}

func TestRewriteModelPreservesUnknownFields(t *testing.T) {
	body := []byte(`{"model":"old","messages":[{"role":"user","content":"hi"}],"temperature":0.25,"seed":12345678901234567890,"unknown":{"nested":[1,2,3]},"extra":"keep"}`)
	rewritten, err := RewriteModel(body, "new-model")
	if err != nil {
		t.Fatalf("RewriteModel: %v", err)
	}
	if !bytes.Contains(rewritten, []byte("12345678901234567890")) {
		t.Fatalf("numeric literal was not preserved: %s", rewritten)
	}
	obj := mustObj(t, rewritten)
	if stringAt(obj, "model") != "new-model" || stringAt(obj, "extra") != "keep" {
		t.Fatalf("rewritten model/extra mismatch: %s", rewritten)
	}
	nested := mapAt(obj, "unknown")
	if nested == nil || len(sliceAt(nested, "nested")) != 3 {
		t.Fatalf("unknown field was not preserved: %s", rewritten)
	}

	if _, err := RewriteModel([]byte(`[1,2,3]`), "x"); err == nil {
		t.Fatalf("RewriteModel accepted JSON array")
	}
	if _, err := JSONObject([]byte(`null`)); err == nil {
		t.Fatalf("JSONObject accepted null")
	}
	if _, err := JSONObject([]byte(`[]`)); err == nil {
		t.Fatalf("JSONObject accepted array")
	}
}

func TestStopReasonMappings(t *testing.T) {
	if got := MapCanonicalToOpenAIStop("length"); got != "length" {
		t.Fatalf("canonical->openai length = %q", got)
	}
	if got := MapCanonicalToOpenAIStop("tool_calls"); got != "tool_calls" {
		t.Fatalf("canonical->openai tool_calls = %q", got)
	}
	if got := MapOpenAIToCanonicalStop("content_filter"); got != "content_filter" {
		t.Fatalf("openai->canonical content_filter = %q", got)
	}
	if got := MapOpenAIToCanonicalStop("function_call"); got != "tool_calls" {
		t.Fatalf("openai->canonical function_call = %q", got)
	}
	if got := MapCanonicalToAnthropicStop("length"); got != "max_tokens" {
		t.Fatalf("canonical->anthropic length = %q", got)
	}
	if got := MapCanonicalToAnthropicStop("tool_calls"); got != "tool_use" {
		t.Fatalf("canonical->anthropic tool_calls = %q", got)
	}
	if got := MapAnthropicToCanonicalStop("max_tokens"); got != "length" {
		t.Fatalf("anthropic->canonical max_tokens = %q", got)
	}
	if got := MapAnthropicToCanonicalStop("pause_turn"); got != "stop" {
		t.Fatalf("anthropic->canonical pause_turn = %q", got)
	}
	if got := MapCanonicalToGeminiFinish("length"); got != "MAX_TOKENS" {
		t.Fatalf("canonical->gemini length = %q", got)
	}
	if got := MapGeminiToCanonicalFinish("SAFETY", false); got != "content_filter" {
		t.Fatalf("gemini->canonical SAFETY = %q", got)
	}
	if got := MapGeminiToCanonicalFinish("STOP", true); got != "tool_calls" {
		t.Fatalf("gemini->canonical STOP with tools = %q", got)
	}
	if got := MapGeminiToCanonicalFinish("MAX_TOKENS", true); got != "length" {
		t.Fatalf("gemini->canonical MAX_TOKENS = %q", got)
	}
}

func TestErrorBodyProtocolShapes(t *testing.T) {
	ge := NewError(429, "rate_limited", "slow down")
	openai := mustObj(t, ErrorBody(ProtoOpenAIChat, ge))
	errObj := mapAt(openai, "error")
	if stringAt(errObj, "type") != "rate_limit_error" || stringAt(errObj, "code") != "rate_limited" || stringAt(errObj, "message") != "slow down" {
		t.Fatalf("openai error body mismatch: %v", openai)
	}
	if _, exists := errObj["param"]; !exists {
		t.Fatalf("openai error body missing param")
	}

	anthropic := mustObj(t, ErrorBody(ProtoAnthropic, ge))
	if stringAt(anthropic, "type") != "error" || stringAt(mapAt(anthropic, "error"), "type") != "rate_limit_error" {
		t.Fatalf("anthropic error body mismatch: %v", anthropic)
	}
	anthropicOverload := mustObj(t, ErrorBody(ProtoAnthropic, NewError(503, "upstream_unavailable", "down")))
	if stringAt(mapAt(anthropicOverload, "error"), "type") != "overloaded_error" {
		t.Fatalf("anthropic overload error type mismatch: %v", anthropicOverload)
	}

	gemini := mustObj(t, ErrorBody(ProtoGemini, ge))
	if intAt(mapAt(gemini, "error"), "code") != 429 || stringAt(mapAt(gemini, "error"), "status") != "RESOURCE_EXHAUSTED" {
		t.Fatalf("gemini error body mismatch: %v", gemini)
	}

	name, data := StreamErrorEvent(ProtoAnthropic, NewError(401, "unauthorized", "bad key"))
	if name != "error" || stringAt(mapAt(mustObj(t, data), "error"), "type") != "authentication_error" {
		t.Fatalf("anthropic stream error mismatch: %q %s", name, data)
	}
	name, data = StreamErrorEvent(ProtoOpenAIChat, NewError(401, "unauthorized", "bad key"))
	if name != "" || stringAt(mapAt(mustObj(t, data), "error"), "type") != "authentication_error" {
		t.Fatalf("openai stream error mismatch: %q %s", name, data)
	}
	name, data = StreamErrorEvent(ProtoGemini, NewError(504, "upstream_timeout", "timeout"))
	if name != "" || stringAt(mapAt(mustObj(t, data), "error"), "status") != "DEADLINE_EXCEEDED" {
		t.Fatalf("gemini stream error mismatch: %q %s", name, data)
	}

	modelsOpenAI := mustObj(t, ModelsBody("openai", []string{"a", "b"}))
	if stringAt(modelsOpenAI, "object") != "list" || len(sliceAt(modelsOpenAI, "data")) != 2 {
		t.Fatalf("openai models body mismatch: %v", modelsOpenAI)
	}
	modelsAnthropic := mustObj(t, ModelsBody("anthropic", []string{"a", "b"}))
	if stringAt(modelsAnthropic, "first_id") != "a" || stringAt(modelsAnthropic, "last_id") != "b" || len(sliceAt(modelsAnthropic, "data")) != 2 {
		t.Fatalf("anthropic models body mismatch: %v", modelsAnthropic)
	}
	modelsGemini := mustObj(t, ModelsBody("gemini", []string{"a"}))
	if stringAt(sliceAt(modelsGemini, "models")[0].(map[string]any), "name") != "models/a" {
		t.Fatalf("gemini models body mismatch: %v", modelsGemini)
	}
}

func TestBaseURLNormalizationAndDataURL(t *testing.T) {
	cases := []struct {
		name string
		fn   func(string) (string, error)
		base string
		want string
	}{
		{"openai_root", OpenAIChatURL, "https://api.example.com", "https://api.example.com/v1/chat/completions"},
		{"openai_v1", OpenAIChatURL, "https://api.example.com/v1/", "https://api.example.com/v1/chat/completions"},
		{"openai_subpath", OpenAIChatURL, "https://gateway.example.com/openai/v1", "https://gateway.example.com/openai/v1/chat/completions"},
		{"anthropic_root", AnthropicMessagesURL, "https://api.example.com/", "https://api.example.com/v1/messages"},
		{"anthropic_v1", AnthropicMessagesURL, "https://api.example.com/v1", "https://api.example.com/v1/messages"},
		{"responses", OpenAIResponsesURL, "https://api.example.com/v1", "https://api.example.com/v1/responses"},
		{"openai_models", OpenAIModelsURL, "https://api.example.com/v1", "https://api.example.com/v1/models"},
		{"anthropic_models", AnthropicModelsURL, "https://api.example.com", "https://api.example.com/v1/models"},
		{"gemini_models", GeminiModelsURL, "https://generativelanguage.googleapis.com/v1beta", "https://generativelanguage.googleapis.com/v1beta/models"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := tc.fn(tc.base)
			if err != nil || got != tc.want {
				t.Fatalf("got %q, %v; want %q", got, err, tc.want)
			}
		})
	}
	got, err := GeminiURL("https://generativelanguage.googleapis.com", "gemini-2.0", "generateContent", false)
	if err != nil || got != "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0:generateContent" {
		t.Fatalf("GeminiURL = %q, %v", got, err)
	}
	got, err = GeminiURL("https://generativelanguage.googleapis.com/v1beta", "gemini-2.0", "streamGenerateContent", true)
	if err != nil || got != "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0:streamGenerateContent?alt=sse" {
		t.Fatalf("GeminiURL sse = %q, %v", got, err)
	}
	for _, bad := range []string{"https://user:pass@example.com", "https://example.com/v1?x=1", "https://example.com/v1#f", "not a url", ""} {
		if _, err := OpenAIChatURL(bad); err == nil {
			t.Fatalf("OpenAIChatURL(%q) accepted invalid base", bad)
		}
	}

	img, err := ParseDataURL("data:image/png;base64,AAAA")
	if err != nil || img.MediaType != "image/png" || img.Data != "AAAA" {
		t.Fatalf("ParseDataURL valid = %+v, %v", img, err)
	}
	if _, err := ParseDataURL("data:;base64,AAAA"); err == nil {
		t.Fatalf("ParseDataURL accepted missing media type")
	}
	if _, err := ParseDataURL("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="); err == nil {
		t.Fatalf("ParseDataURL accepted svg")
	}
	if _, err := ParseDataURL("https://example.com/a.png"); err == nil {
		t.Fatalf("ParseDataURL accepted remote url")
	}
	if _, err := ParseDataURL("data:text/plain,hello"); err == nil {
		t.Fatalf("ParseDataURL accepted non-base64 data")
	}
	if _, err := ParseDataURL("data:image/png;base64"); err == nil {
		t.Fatalf("ParseDataURL accepted malformed data url")
	}

	if ArgumentsFromAny(nil) != "{}" || ArgumentsFromAny("raw") != "raw" {
		t.Fatalf("ArgumentsFromAny scalar mismatch")
	}
	if args := ArgumentsFromAny(map[string]any{"k": "v"}); args != `{"k":"v"}` {
		t.Fatalf("ArgumentsFromAny map = %q", args)
	}
	if len(ParseArgumentsObject("not json")) != 0 || len(ParseArgumentsObject(`[1]`)) != 0 {
		t.Fatalf("ParseArgumentsObject accepted non-object")
	}
	if m := ParseArgumentsObject(`{"x":1}`); intAt(m, "x") != 1 {
		t.Fatalf("ParseArgumentsObject valid = %v", m)
	}
}

func TestSSEParserAndReader(t *testing.T) {
	formatted := string(FormatSSE("delta", []byte("line1\nline2")))
	if formatted != "event: delta\ndata: line1\ndata: line2\n\n" {
		t.Fatalf("FormatSSE = %q", formatted)
	}
	var buf bytes.Buffer
	if err := WriteSSE(&buf, "evt", []byte("payload")); err != nil {
		t.Fatalf("WriteSSE: %v", err)
	}
	if err := WriteComment(&buf, "keep-alive"); err != nil {
		t.Fatalf("WriteComment: %v", err)
	}
	if !strings.Contains(buf.String(), ": keep-alive\n\n") {
		t.Fatalf("WriteComment output = %q", buf.String())
	}

	parser := &IncrementalParser{}
	if evs := parser.Feed([]byte(": comment\n")); len(evs) != 0 {
		t.Fatalf("comment dispatched: %v", evs)
	}
	if evs := parser.Feed([]byte("event: delta\r\nid: 7\ndata: par")); len(evs) != 0 {
		t.Fatalf("partial event dispatched early: %v", evs)
	}
	evs := parser.Feed([]byte("t1\ndata: part2\n\n"))
	if len(evs) != 1 || evs[0].Event != "delta" || evs[0].ID != "7" || evs[0].Data != "part1\npart2" {
		t.Fatalf("incremental parse mismatch: %+v", evs)
	}
	if evs := parser.Feed([]byte("data: tail")); len(evs) != 0 {
		t.Fatalf("tail dispatched before flush: %v", evs)
	}
	flushed := parser.Flush()
	if len(flushed) != 1 || flushed[0].Data != "tail" {
		t.Fatalf("Flush mismatch: %+v", flushed)
	}

	raw := ": ping\nevent: msg\nid: 1\ndata: a\ndata: b\n\ndata: final"
	reader := NewReader(strings.NewReader(raw))
	first, err := reader.Next()
	if err != nil || first.Event != "msg" || first.ID != "1" || first.Data != "a\nb" {
		t.Fatalf("Reader first = %+v, %v", first, err)
	}
	second, err := reader.Next()
	if err != nil || second.Data != "final" {
		t.Fatalf("Reader second = %+v, %v", second, err)
	}
	if _, err := reader.Next(); err != io.EOF {
		t.Fatalf("Reader EOF = %v", err)
	}
	if _, err := reader.Next(); err != io.EOF {
		t.Fatalf("Reader repeated EOF = %v", err)
	}
}

func TestValidateSameProtocolImages(t *testing.T) {
	validCases := []struct {
		name  string
		proto string
		body  string
	}{
		{"openai_base64", ProtoOpenAIChat, `{"messages":[{"role":"user","content":[{"type":"text","text":"hi"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]}]}`},
		{"openai_string_image", ProtoOpenAIChat, `{"messages":[{"role":"user","content":[{"type":"image_url","image_url":"data:image/webp;base64,AAAA"}]}]}`},
		{"responses_input_image", ProtoOpenAIResponses, `{"input":[{"role":"user","content":[{"type":"input_image","image_url":"data:image/jpeg;base64,AAAA"}]}]}`},
		{"anthropic_base64", ProtoAnthropic, `{"messages":[{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/gif","data":"AAAA"}}]}]}`},
		{"gemini_inline", ProtoGemini, `{"contents":[{"role":"user","parts":[{"inlineData":{"mimeType":"image/png","data":"AAAA"}}]}]}`},
	}
	for _, tc := range validCases {
		if err := ValidateSameProtocolImages(tc.proto, []byte(tc.body)); err != nil {
			t.Fatalf("%s rejected valid base64 image: %v", tc.name, err)
		}
	}

	rejectCases := []struct {
		name  string
		proto string
		body  string
	}{
		{"openai_remote_http", ProtoOpenAIChat, `{"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"http://169.254.169.254/latest/meta-data"}}]}]}`},
		{"openai_remote_https", ProtoOpenAIChat, `{"messages":[{"role":"user","content":[{"type":"image_url","image_url":"https://example.com/a.png"}]}]}`},
		{"openai_svg", ProtoOpenAIChat, `{"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="}}]}]}`},
		{"responses_remote", ProtoOpenAIResponses, `{"input":[{"role":"user","content":[{"type":"input_image","image_url":"https://example.com/a.png"}]}]}`},
		{"anthropic_url", ProtoAnthropic, `{"messages":[{"role":"user","content":[{"type":"image","source":{"type":"url","url":"https://example.com/a.png"}}]}]}`},
		{"anthropic_svg", ProtoAnthropic, `{"messages":[{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/svg+xml","data":"AAAA"}}]}]}`},
		{"gemini_filedata", ProtoGemini, `{"contents":[{"role":"user","parts":[{"fileData":{"mimeType":"image/png","fileUri":"https://example.com/a.png"}}]}]}`},
		{"gemini_svg", ProtoGemini, `{"contents":[{"role":"user","parts":[{"inlineData":{"mimeType":"image/svg+xml","data":"AAAA"}}]}]}`},
	}
	for _, tc := range rejectCases {
		err := ValidateSameProtocolImages(tc.proto, []byte(tc.body))
		if err == nil {
			t.Fatalf("%s accepted unsafe image payload", tc.name)
		}
		ge, ok := err.(*GatewayError)
		if !ok || ge.Status != http.StatusBadRequest {
			t.Fatalf("%s error = %#v, want 400 GatewayError", tc.name, err)
		}
	}
}

func TestCrossProtocolRejectsSVGImages(t *testing.T) {
	openaiCodec, _ := CodecFor(ProtoOpenAIChat)
	if _, err := openaiCodec.DecodeRequest([]byte(`{"model":"m","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="}}]}]}`), ""); err == nil {
		t.Fatalf("openai decoder accepted svg image")
	}
	anthropicCodec, _ := CodecFor(ProtoAnthropic)
	if _, err := anthropicCodec.DecodeRequest([]byte(`{"messages":[{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/svg+xml","data":"AAAA"}}]}]}`), ""); err == nil {
		t.Fatalf("anthropic decoder accepted svg image")
	}
	geminiCodec, _ := CodecFor(ProtoGemini)
	if _, err := geminiCodec.DecodeRequest([]byte(`{"contents":[{"role":"user","parts":[{"inlineData":{"mimeType":"image/svg+xml","data":"AAAA"}}]}]}`), "m"); err == nil {
		t.Fatalf("gemini decoder accepted svg image")
	}
}
