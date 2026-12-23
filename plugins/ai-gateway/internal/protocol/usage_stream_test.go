package protocol

import (
	"bytes"
	"io"
	"strings"
	"testing"
)

func usageStreamParse(t *testing.T, raw []byte) []SSEEvent {
	t.Helper()
	parser := &IncrementalParser{}
	return append(parser.Feed(raw), parser.Flush()...)
}

func runOpenAIToAnthropicUsageStream(t *testing.T, openaiEvents []SSEEvent) []SSEEvent {
	t.Helper()
	openaiCodec, _ := CodecFor(ProtoOpenAIChat)
	anthropicCodec, _ := CodecFor(ProtoAnthropic)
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
	return usageStreamParse(t, out.Bytes())
}

// TestOpenAIToAnthropicStreamUsageTimingContract pins the cross-protocol
// streaming contract investigated in ab-message-usage-runtime-investigation:
// OpenAI usage arriving in the first chunk or tail chunk (or being completely
// absent) still produces a zero-placeholder message_start and a final
// message_delta. Streaming stays unbuffered: message_start is emitted as soon
// as EventStart arrives, never delayed until usage is known.
func TestOpenAIToAnthropicStreamUsageTimingContract(t *testing.T) {
	const rawID = "chatcmpl-contract-raw-id"
	const usageJSON = `{"prompt_tokens":120,"completion_tokens":5,"total_tokens":125,"prompt_tokens_details":{"cached_tokens":80}}`

	firstChunk := []SSEEvent{
		{Data: `{"id":"` + rawID + `","model":"gpt","choices":[{"index":0,"delta":{"content":"Hi"},"finish_reason":null}],"usage":` + usageJSON + `}`},
		{Data: `{"id":"` + rawID + `","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`},
		{Data: `[DONE]`},
	}
	tailChunk := []SSEEvent{
		{Data: `{"id":"` + rawID + `","model":"gpt","choices":[{"index":0,"delta":{"content":"Hi"},"finish_reason":null}]}`},
		{Data: `{"id":"` + rawID + `","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`},
		{Data: `{"choices":[],"usage":` + usageJSON + `}`},
		{Data: `[DONE]`},
	}
	missingUsage := []SSEEvent{
		{Data: `{"id":"` + rawID + `","model":"gpt","choices":[{"index":0,"delta":{"content":"Hi"},"finish_reason":null}]}`},
		{Data: `{"id":"` + rawID + `","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`},
		{Data: `[DONE]`},
	}

	// Root timing contract: the decoder emits EventStart before EventUsage when
	// both originate from the same first chunk.
	openaiCodec, _ := CodecFor(ProtoOpenAIChat)
	firstDec := openaiCodec.NewStreamDecoder()
	firstEvents, err := firstDec.DecodeEvent(firstChunk[0])
	if err != nil {
		t.Fatalf("first chunk decode: %v", err)
	}
	if len(firstEvents) < 2 || firstEvents[0].Type != EventStart || firstEvents[1].Type != EventUsage {
		t.Fatalf("first chunk event order = %+v, want EventStart before EventUsage", firstEvents)
	}
	if firstEvents[0].ID != rawID {
		t.Fatalf("EventStart ID = %q, want raw upstream id for correlation", firstEvents[0].ID)
	}
	if firstEvents[1].Usage == nil || firstEvents[1].Usage.PromptTokens != 120 || firstEvents[1].Usage.CachedTokens != 80 || firstEvents[1].Usage.TotalTokens != 125 {
		t.Fatalf("first chunk usage decode mismatch: %+v", firstEvents[1].Usage)
	}
	tailDec := openaiCodec.NewStreamDecoder()
	if _, err := tailDec.DecodeEvent(tailChunk[0]); err != nil {
		t.Fatalf("tail chunk probe decode: %v", err)
	}
	tailUsageEvents, err := tailDec.DecodeEvent(tailChunk[2])
	if err != nil {
		t.Fatalf("tail usage chunk decode: %v", err)
	}
	if len(tailUsageEvents) != 1 || tailUsageEvents[0].Type != EventUsage || tailUsageEvents[0].Usage == nil || tailUsageEvents[0].Usage.CachedTokens != 80 {
		t.Fatalf("tail usage chunk event mismatch: %+v", tailUsageEvents)
	}

	cases := []struct {
		name          string
		events        []SSEEvent
		wantInput     int
		wantOutput    int
		wantCacheRead int
	}{
		{name: "first_chunk_usage", events: firstChunk, wantInput: 40, wantOutput: 5, wantCacheRead: 80},
		{name: "tail_chunk_usage", events: tailChunk, wantInput: 40, wantOutput: 5, wantCacheRead: 80},
		{name: "missing_usage", events: missingUsage, wantInput: 0, wantOutput: 0, wantCacheRead: 0},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sseEvents := runOpenAIToAnthropicUsageStream(t, tc.events)
			if len(sseEvents) == 0 || sseEvents[0].Event != "message_start" {
				t.Fatalf("first output event = %+v, want message_start", sseEvents)
			}
			if sseEvents[len(sseEvents)-1].Event != "message_stop" {
				t.Fatalf("last output event = %+v, want message_stop", sseEvents[len(sseEvents)-1])
			}
			var msgStart, msgDelta map[string]any
			startIdx, deltaIdx := -1, -1
			for i, ev := range sseEvents {
				obj := mustObj(t, []byte(ev.Data))
				switch ev.Event {
				case "message_start":
					msgStart = obj
					startIdx = i
				case "message_delta":
					msgDelta = obj
					deltaIdx = i
				}
			}
			if msgStart == nil || msgDelta == nil {
				t.Fatalf("missing message_start/message_delta: start=%v delta=%v events=%v", msgStart, msgDelta, sseEvents)
			}
			if startIdx >= deltaIdx {
				t.Fatalf("event order start=%d delta=%d, want start before delta", startIdx, deltaIdx)
			}
			msgObj := mapAt(msgStart, "message")
			if stringAt(msgObj, "id") != rawID {
				t.Fatalf("message_start id = %q, want raw upstream id %q", stringAt(msgObj, "id"), rawID)
			}
			startUsage := mapAt(msgObj, "usage")
			if startUsage == nil || intAt(startUsage, "input_tokens") != 0 || intAt(startUsage, "output_tokens") != 0 {
				t.Fatalf("message_start usage must remain zero placeholder, got %v", startUsage)
			}
			if intAt(startUsage, "cache_read_input_tokens") != 0 {
				t.Fatalf("message_start cache_read_input_tokens = %v, want 0 placeholder", startUsage["cache_read_input_tokens"])
			}
			deltaUsage := mapAt(msgDelta, "usage")
			if deltaUsage == nil {
				t.Fatalf("message_delta missing usage")
			}
			if intAt(deltaUsage, "input_tokens") != tc.wantInput || intAt(deltaUsage, "output_tokens") != tc.wantOutput {
				t.Fatalf("message_delta usage = %v, want input=%d output=%d", deltaUsage, tc.wantInput, tc.wantOutput)
			}
			if tc.wantCacheRead > 0 {
				if intAt(deltaUsage, "cache_read_input_tokens") != tc.wantCacheRead {
					t.Fatalf("message_delta cache_read_input_tokens = %v, want %d", deltaUsage["cache_read_input_tokens"], tc.wantCacheRead)
				}
			} else if intAt(deltaUsage, "cache_read_input_tokens") != 0 || intAt(deltaUsage, "cache_creation_input_tokens") != 0 {
				t.Fatalf("missing-usage message_delta cache fields should be zero: %v", deltaUsage)
			}
		})
	}
}

func TestAnthropicToOpenAIStreamCacheUsageContract(t *testing.T) {
	const rawID = "msg_contract-raw-id"
	anthropicCodec, _ := CodecFor(ProtoAnthropic)
	openaiCodec, _ := CodecFor(ProtoOpenAIChat)
	events := []SSEEvent{
		{Event: "message_start", Data: `{"type":"message_start","message":{"id":"` + rawID + `","model":"claude","usage":{"input_tokens":12,"output_tokens":0,"cache_read_input_tokens":100,"cache_creation_input_tokens":40}}}`},
		{Event: "content_block_start", Data: `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`},
		{Event: "content_block_delta", Data: `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}`},
		{Event: "content_block_stop", Data: `{"type":"content_block_stop","index":0}`},
		{Event: "message_delta", Data: `{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}`},
		{Event: "message_stop", Data: `{"type":"message_stop"}`},
	}
	dec := anthropicCodec.NewStreamDecoder()
	var buf bytes.Buffer
	enc := openaiCodec.NewStreamEncoder(&buf, "gpt-out", StreamOptions{IncludeUsage: true})
	for _, ev := range events {
		out, err := dec.DecodeEvent(ev)
		if err != nil {
			t.Fatalf("anthropic DecodeEvent: %v", err)
		}
		for _, e := range out {
			if err := enc.WriteEvent(e); err != nil {
				t.Fatalf("openai WriteEvent: %v", err)
			}
		}
	}
	for _, e := range dec.Finish() {
		if err := enc.WriteEvent(e); err != nil {
			t.Fatalf("openai Finish WriteEvent: %v", err)
		}
	}
	if err := enc.Close(); err != nil {
		t.Fatalf("openai Close: %v", err)
	}

	reader := NewReader(bytes.NewReader(buf.Bytes()))
	var firstID string
	var streamUsage map[string]any
	done := false
	for {
		ev, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("reader.Next: %v", err)
		}
		if strings.TrimSpace(ev.Data) == "[DONE]" {
			done = true
			continue
		}
		obj := mustObj(t, []byte(ev.Data))
		if firstID == "" {
			firstID = stringAt(obj, "id")
		}
		if u := mapAt(obj, "usage"); u != nil {
			streamUsage = u
		}
	}
	if !done {
		t.Fatalf("missing [DONE] terminator")
	}
	if firstID != rawID {
		t.Fatalf("first OpenAI chunk id = %q, want raw upstream id %q", firstID, rawID)
	}
	if streamUsage == nil {
		t.Fatalf("missing streamed usage chunk")
	}
	if intAt(streamUsage, "prompt_tokens") != 152 || intAt(streamUsage, "completion_tokens") != 5 || intAt(streamUsage, "total_tokens") != 157 {
		t.Fatalf("streamed usage totals mismatch: %v", streamUsage)
	}
	if intAt(mapAt(streamUsage, "prompt_tokens_details"), "cached_tokens") != 100 {
		t.Fatalf("streamed usage cached_tokens mismatch: %v", streamUsage)
	}
}

// TestAnthropicStreamEncoderDoesNotBufferForUsage guarantees low-latency
// streaming: message_start is written immediately on EventStart with the zero
// placeholder and later usage merges only into message_delta, matching the
// documented contract instead of buffering the stream.
func TestAnthropicStreamEncoderDoesNotBufferForUsage(t *testing.T) {
	anthropicCodec, _ := CodecFor(ProtoAnthropic)
	var buf bytes.Buffer
	enc := anthropicCodec.NewStreamEncoder(&buf, "claude-out", StreamOptions{IncludeUsage: true})
	if err := enc.WriteEvent(StreamEvent{Type: EventStart, ID: "msg_unbuffered-raw", Model: "claude-out"}); err != nil {
		t.Fatalf("WriteEvent start: %v", err)
	}
	preUsage := buf.String()
	if !strings.Contains(preUsage, "event: message_start") {
		t.Fatalf("message_start was not flushed/written on EventStart: %q", preUsage)
	}
	if strings.Contains(preUsage, "message_delta") {
		t.Fatalf("message_delta emitted before any usage/done event")
	}
	preEvents := usageStreamParse(t, buf.Bytes())
	if len(preEvents) != 1 || preEvents[0].Event != "message_start" {
		t.Fatalf("immediate start events = %+v, want only message_start", preEvents)
	}
	u := Usage{PromptTokens: 120, CompletionTokens: 5, TotalTokens: 125, CachedTokens: 80}
	if err := enc.WriteEvent(StreamEvent{Type: EventUsage, Usage: &u}); err != nil {
		t.Fatalf("WriteEvent usage: %v", err)
	}
	if strings.Contains(buf.String(), "message_delta") {
		t.Fatalf("usage event must not buffer/rewrite message_start or emit delta early")
	}
	if err := enc.WriteEvent(StreamEvent{Type: EventDone, ID: "msg_unbuffered-raw", StopReason: "stop", Usage: &u}); err != nil {
		t.Fatalf("WriteEvent done: %v", err)
	}
	if err := enc.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	all := usageStreamParse(t, buf.Bytes())
	var startUsage, deltaUsage map[string]any
	for _, ev := range all {
		obj := mustObj(t, []byte(ev.Data))
		switch ev.Event {
		case "message_start":
			startUsage = mapAt(mapAt(obj, "message"), "usage")
		case "message_delta":
			deltaUsage = mapAt(obj, "usage")
		}
	}
	if intAt(startUsage, "input_tokens") != 0 || intAt(startUsage, "output_tokens") != 0 {
		t.Fatalf("immediate message_start usage = %v, want zero placeholder", startUsage)
	}
	if intAt(deltaUsage, "input_tokens") != 40 || intAt(deltaUsage, "output_tokens") != 5 || intAt(deltaUsage, "cache_read_input_tokens") != 80 {
		t.Fatalf("message_delta usage = %v, want 40/5/80", deltaUsage)
	}
}
