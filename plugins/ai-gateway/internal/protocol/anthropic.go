package protocol

import (
	"fmt"
	"net/http"
	"strings"
)

type anthropicCodec struct{}

func (anthropicCodec) DecodeRequest(body []byte, _ string) (*Request, error) {
	m, err := JSONObject(body)
	if err != nil {
		return nil, err
	}
	req := &Request{
		Model:       stringAt(m, "model"),
		Stream:      boolAt(m, "stream"),
		MaxTokens:   intAt(m, "max_tokens"),
		Temperature: floatPtrAt(m, "temperature"),
		TopP:        floatPtrAt(m, "top_p"),
	}
	for _, s := range sliceAt(m, "stop_sequences") {
		if str, ok := s.(string); ok && str != "" {
			req.Stop = append(req.Stop, str)
		}
	}
	switch sys := m["system"].(type) {
	case string:
		req.System = sys
		if sys != "" {
			req.SystemBlocks = []SystemBlock{{Text: sys}}
		}
	case []any:
		var b strings.Builder
		for _, blkRaw := range sys {
			if blk, ok := blkRaw.(map[string]any); ok && stringAt(blk, "type") == "text" {
				text := stringAt(blk, "text")
				b.WriteString(text)
				req.SystemBlocks = append(req.SystemBlocks, SystemBlock{
					Text:         text,
					CacheControl: mapAt(blk, "cache_control"),
				})
			}
		}
		req.System = b.String()
	}
	rawMsgs := sliceAt(m, "messages")
	if len(rawMsgs) == 0 {
		return nil, NewError(http.StatusBadRequest, "invalid_request", "messages is required")
	}
	for _, raw := range rawMsgs {
		mm, ok := raw.(map[string]any)
		if !ok {
			return nil, NewError(http.StatusBadRequest, "invalid_request", "invalid message entry")
		}
		role := stringAt(mm, "role")
		if role != "user" && role != "assistant" {
			return nil, NewError(http.StatusBadRequest, "invalid_request", fmt.Sprintf("unsupported message role %q", role))
		}
		msg := Message{Role: role}
		switch content := mm["content"].(type) {
		case string:
			msg.Text = content
		case []any:
			for _, blkRaw := range content {
				blk, ok := blkRaw.(map[string]any)
				if !ok {
					continue
				}
				cc := mapAt(blk, "cache_control")
				switch stringAt(blk, "type") {
				case "text":
					text := stringAt(blk, "text")
					msg.Text += text
					msg.Parts = append(msg.Parts, ContentPart{
						Type: "text", Text: text, CacheControl: cc,
					})
				case "image":
					src := mapAt(blk, "source")
					if src == nil {
						return nil, NewError(http.StatusBadRequest, "invalid_request", "image block missing source")
					}
					switch stringAt(src, "type") {
					case "base64":
						media := stringAt(src, "media_type")
						if err := ValidateImageMediaType(media); err != nil {
							return nil, err
						}
						data := stringAt(src, "data")
						if strings.TrimSpace(data) == "" {
							return nil, NewError(http.StatusBadRequest, "invalid_request", "image source missing data")
						}
						img := Image{
							MediaType:    media,
							Data:         data,
							CacheControl: cc,
						}
						msg.Images = append(msg.Images, img)
						cpImg := img
						msg.Parts = append(msg.Parts, ContentPart{
							Type: "image", Image: &cpImg, CacheControl: cc,
						})
					case "url":
						return nil, NewError(http.StatusBadRequest, "unsupported_content", "remote image URLs are not supported; use base64 source")
					default:
						return nil, NewError(http.StatusBadRequest, "unsupported_content", "unsupported image source type")
					}
				case "tool_use":
					tc := ToolCall{
						ID:           stringAt(blk, "id"),
						Name:         stringAt(blk, "name"),
						Arguments:    ArgumentsFromAny(blk["input"]),
						CacheControl: cc,
					}
					msg.ToolCalls = append(msg.ToolCalls, tc)
					cpTC := tc
					msg.Parts = append(msg.Parts, ContentPart{
						Type: "tool_use", ToolCall: &cpTC, CacheControl: cc,
					})
				case "tool_result":
					tr := ToolResult{
						CallID:       stringAt(blk, "tool_use_id"),
						Content:      anthropicToolResultContent(blk["content"]),
						IsError:      boolAt(blk, "is_error"),
						CacheControl: cc,
					}
					msg.ToolResults = append(msg.ToolResults, tr)
					cpTR := tr
					part := ContentPart{
						Type: "tool_result", ToolResult: &cpTR, CacheControl: cc,
					}
					if rawContent, ok := blk["content"]; ok && rawContent != nil {
						part.ToolResult.Content = anthropicToolResultContent(rawContent)
					}
					msg.Parts = append(msg.Parts, part)
				case "thinking", "redacted_thinking":
					// Opaque signatures are dropped cross-protocol (D8).
				case "document":
					return nil, NewError(http.StatusBadRequest, "unsupported_content", "document blocks are not supported cross-protocol")
				default:
					return nil, NewError(http.StatusBadRequest, "unsupported_content", "unsupported content block type")
				}
			}
		case nil:
		default:
			return nil, NewError(http.StatusBadRequest, "invalid_request", "invalid message content")
		}
		req.Messages = append(req.Messages, msg)
	}
	for _, tRaw := range sliceAt(m, "tools") {
		tm, ok := tRaw.(map[string]any)
		if !ok {
			continue
		}
		req.Tools = append(req.Tools, Tool{
			Name:         stringAt(tm, "name"),
			Description:  stringAt(tm, "description"),
			Parameters:   rawJSON(tm["input_schema"]),
			CacheControl: mapAt(tm, "cache_control"),
		})
	}
	if tc := mapAt(m, "tool_choice"); tc != nil {
		switch stringAt(tc, "type") {
		case "auto":
			req.ToolChoice = &ToolChoice{Mode: "auto"}
		case "any":
			req.ToolChoice = &ToolChoice{Mode: "required"}
		case "none":
			req.ToolChoice = &ToolChoice{Mode: "none"}
		case "tool":
			req.ToolChoice = &ToolChoice{Mode: "tool", Name: stringAt(tc, "name")}
		}
	}
	return req, nil
}

func anthropicToolResultContent(v any) string {
	switch c := v.(type) {
	case string:
		return c
	case []any:
		var b strings.Builder
		for _, raw := range c {
			if blk, ok := raw.(map[string]any); ok && stringAt(blk, "type") == "text" {
				b.WriteString(stringAt(blk, "text"))
			}
		}
		return b.String()
	case nil:
		return ""
	default:
		return ArgumentsFromAny(c)
	}
}

func (anthropicCodec) EncodeRequest(req *Request, upstreamModel string, stream bool) ([]byte, error) {
	out := map[string]any{"model": upstreamModel}
	maxTokens := req.MaxTokens
	if maxTokens <= 0 {
		maxTokens = 4096
	}
	out["max_tokens"] = maxTokens
	hasSystemCache := false
	for _, sb := range req.SystemBlocks {
		if len(sb.CacheControl) > 0 {
			hasSystemCache = true
			break
		}
	}
	if hasSystemCache {
		blocks := make([]any, 0, len(req.SystemBlocks))
		for _, sb := range req.SystemBlocks {
			blk := map[string]any{"type": "text", "text": sb.Text}
			if len(sb.CacheControl) > 0 {
				blk["cache_control"] = sb.CacheControl
			}
			blocks = append(blocks, blk)
		}
		out["system"] = blocks
	} else if len(req.SystemBlocks) > 1 {
		blocks := make([]any, 0, len(req.SystemBlocks))
		for _, sb := range req.SystemBlocks {
			blk := map[string]any{"type": "text", "text": sb.Text}
			if len(sb.CacheControl) > 0 {
				blk["cache_control"] = sb.CacheControl
			}
			blocks = append(blocks, blk)
		}
		out["system"] = blocks
	} else if req.System != "" {
		out["system"] = req.System
	}
	msgs := make([]any, 0, len(req.Messages))
	for _, m := range req.Messages {
		blocks := make([]any, 0, len(m.Parts)+2)
		if len(m.Parts) > 0 {
			for _, part := range m.Parts {
				blk := anthropicPartBlock(part)
				if blk != nil {
					blocks = append(blocks, blk)
				}
			}
		} else if m.Role == "assistant" {
			if m.Text != "" {
				blocks = append(blocks, map[string]any{"type": "text", "text": m.Text})
			}
			for _, tc := range m.ToolCalls {
				blk := map[string]any{
					"type":  "tool_use",
					"id":    tc.ID,
					"name":  tc.Name,
					"input": ParseArgumentsObject(tc.Arguments),
				}
				if len(tc.CacheControl) > 0 {
					blk["cache_control"] = tc.CacheControl
				}
				blocks = append(blocks, blk)
			}
			if len(blocks) == 0 {
				blocks = append(blocks, map[string]any{"type": "text", "text": ""})
			}
			msgs = append(msgs, map[string]any{"role": "assistant", "content": blocks})
			continue
		} else {
			for _, tr := range m.ToolResults {
				blk := map[string]any{
					"type":        "tool_result",
					"tool_use_id": tr.CallID,
					"content":     tr.Content,
				}
				if tr.IsError {
					blk["is_error"] = true
				}
				if len(tr.CacheControl) > 0 {
					blk["cache_control"] = tr.CacheControl
				}
				blocks = append(blocks, blk)
			}
			if m.Text != "" {
				blocks = append(blocks, map[string]any{"type": "text", "text": m.Text})
			}
			for _, img := range m.Images {
				blk := map[string]any{
					"type": "image",
					"source": map[string]any{
						"type":       "base64",
						"media_type": img.MediaType,
						"data":       img.Data,
					},
				}
				if len(img.CacheControl) > 0 {
					blk["cache_control"] = img.CacheControl
				}
				blocks = append(blocks, blk)
			}
		}
		if len(blocks) == 0 {
			blocks = append(blocks, map[string]any{"type": "text", "text": ""})
		}
		msgs = append(msgs, map[string]any{"role": m.Role, "content": blocks})
	}
	out["messages"] = msgs
	if len(req.Tools) > 0 {
		tools := make([]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			var schema any = map[string]any{"type": "object", "properties": map[string]any{}}
			if len(t.Parameters) > 0 {
				if p, err := JSONObject(t.Parameters); err == nil {
					schema = p
				}
			}
			tool := map[string]any{
				"name":         t.Name,
				"description":  t.Description,
				"input_schema": schema,
			}
			if len(t.CacheControl) > 0 {
				tool["cache_control"] = t.CacheControl
			}
			tools = append(tools, tool)
		}
		out["tools"] = tools
	}
	if req.ToolChoice != nil {
		switch req.ToolChoice.Mode {
		case "auto", "none":
			out["tool_choice"] = map[string]any{"type": req.ToolChoice.Mode}
		case "required":
			out["tool_choice"] = map[string]any{"type": "any"}
		case "tool":
			out["tool_choice"] = map[string]any{"type": "tool", "name": req.ToolChoice.Name}
		}
	}
	if req.Temperature != nil {
		out["temperature"] = *req.Temperature
	}
	if req.TopP != nil {
		out["top_p"] = *req.TopP
	}
	if len(req.Stop) > 0 {
		out["stop_sequences"] = req.Stop
	}
	if stream {
		out["stream"] = true
	}
	return MarshalNoEscape(out)
}

func anthropicPartBlock(part ContentPart) map[string]any {
	var blk map[string]any
	switch part.Type {
	case "text":
		blk = map[string]any{"type": "text", "text": part.Text}
	case "image":
		if part.Image == nil {
			return nil
		}
		blk = map[string]any{
			"type": "image",
			"source": map[string]any{
				"type":       "base64",
				"media_type": part.Image.MediaType,
				"data":       part.Image.Data,
			},
		}
	case "tool_use":
		if part.ToolCall == nil {
			return nil
		}
		blk = map[string]any{
			"type":  "tool_use",
			"id":    part.ToolCall.ID,
			"name":  part.ToolCall.Name,
			"input": ParseArgumentsObject(part.ToolCall.Arguments),
		}
	case "tool_result":
		if part.ToolResult == nil {
			return nil
		}
		blk = map[string]any{
			"type":        "tool_result",
			"tool_use_id": part.ToolResult.CallID,
			"content":     part.ToolResult.Content,
		}
		if part.ToolResult.IsError {
			blk["is_error"] = true
		}
	default:
		return nil
	}
	if len(part.CacheControl) > 0 {
		blk["cache_control"] = part.CacheControl
	}
	return blk
}

func (anthropicCodec) DecodeResponse(body []byte) (*Response, error) {
	m, err := JSONObject(body)
	if err != nil {
		return nil, err
	}
	resp := &Response{
		ID:    stringAt(m, "id"),
		Model: stringAt(m, "model"),
	}
	for _, blkRaw := range sliceAt(m, "content") {
		blk, ok := blkRaw.(map[string]any)
		if !ok {
			continue
		}
		switch stringAt(blk, "type") {
		case "text":
			resp.Text += stringAt(blk, "text")
		case "tool_use":
			resp.ToolCalls = append(resp.ToolCalls, ToolCall{
				ID:        stringAt(blk, "id"),
				Name:      stringAt(blk, "name"),
				Arguments: ArgumentsFromAny(blk["input"]),
			})
		}
	}
	resp.StopReason = MapAnthropicToCanonicalStop(stringAt(m, "stop_reason"))
	if len(resp.ToolCalls) > 0 && resp.StopReason == "stop" {
		resp.StopReason = "tool_calls"
	}
	if u := mapAt(m, "usage"); u != nil {
		resp.Usage = decodeAnthropicUsage(u)
	}
	return resp, nil
}

func decodeAnthropicUsage(u map[string]any) Usage {
	// Anthropic's input_tokens excludes cache reads and cache creation; fold
	// them into canonical PromptTokens (OpenAI total-prompt semantics).
	uncached := intAt(u, "input_tokens")
	cached := intAt(u, "cache_read_input_tokens")
	creation := intAt(u, "cache_creation_input_tokens")
	usage := Usage{
		PromptTokens:        uncached + cached + creation,
		CompletionTokens:    intAt(u, "output_tokens"),
		CachedTokens:        cached,
		CacheCreationTokens: creation,
	}
	usage.TotalTokens = usage.PromptTokens + usage.CompletionTokens
	return usage
}

// anthropicUncachedInputTokens converts canonical total prompt tokens into
// Anthropic's uncached input_tokens without double-counting cache tokens.
func anthropicUncachedInputTokens(u Usage) int {
	uncached := u.PromptTokens - u.CachedTokens - u.CacheCreationTokens
	if uncached < 0 {
		return 0
	}
	return uncached
}

func anthropicUsageMap(u Usage) map[string]any {
	m := map[string]any{
		"input_tokens":  anthropicUncachedInputTokens(u),
		"output_tokens": u.CompletionTokens,
	}
	if u.CachedTokens > 0 {
		m["cache_read_input_tokens"] = u.CachedTokens
	}
	if u.CacheCreationTokens > 0 {
		m["cache_creation_input_tokens"] = u.CacheCreationTokens
	}
	return m
}

func (anthropicCodec) EncodeResponse(resp *Response, model string) ([]byte, error) {
	id := resp.ID
	if id == "" {
		id = "msg_gw"
	}
	if model == "" {
		model = resp.Model
	}
	content := make([]any, 0, 2)
	if resp.Text != "" || len(resp.ToolCalls) == 0 {
		content = append(content, map[string]any{"type": "text", "text": resp.Text})
	}
	for _, tc := range resp.ToolCalls {
		content = append(content, map[string]any{
			"type":  "tool_use",
			"id":    tc.ID,
			"name":  tc.Name,
			"input": ParseArgumentsObject(tc.Arguments),
		})
	}
	out := map[string]any{
		"id":            id,
		"type":          "message",
		"role":          "assistant",
		"model":         model,
		"content":       content,
		"stop_reason":   MapCanonicalToAnthropicStop(resp.StopReason),
		"stop_sequence": nil,
		"usage":         anthropicUsageMap(resp.Usage),
	}
	return MarshalNoEscape(out)
}

func (anthropicCodec) NewStreamDecoder() StreamDecoder {
	return &anthropicStreamDecoder{blocks: map[int]string{}}
}

func (anthropicCodec) NewStreamEncoder(w Writer, model string, opts StreamOptions) StreamEncoder {
	return &anthropicStreamEncoder{w: w, model: model, id: "msg_gw", blockIndex: -1, toolBlocks: map[string]int{}}
}

type anthropicStreamDecoder struct {
	started             bool
	finished            bool
	failed              bool
	id                  string
	model               string
	inputTokens         int
	outputTokens        int
	cachedTokens        int
	cacheCreationTokens int
	stopReason          string
	blocks              map[int]string // block index -> tool call id for tool_use blocks
	nextTool            int
}

func (d *anthropicStreamDecoder) DecodeEvent(ev SSEEvent) ([]StreamEvent, error) {
	var out []StreamEvent
	if strings.TrimSpace(ev.Data) == "" {
		return nil, nil
	}
	m, err := JSONObject([]byte(ev.Data))
	if err != nil {
		return nil, fmt.Errorf("malformed anthropic stream event")
	}
	typ := stringAt(m, "type")
	if typ == "" {
		typ = ev.Event
	}
	switch typ {
	case "message_start":
		msg := mapAt(m, "message")
		if msg != nil {
			d.id = stringAt(msg, "id")
			d.model = stringAt(msg, "model")
			if u := mapAt(msg, "usage"); u != nil {
				d.inputTokens = intAt(u, "input_tokens")
				d.outputTokens = intAt(u, "output_tokens")
				d.cachedTokens = intAt(u, "cache_read_input_tokens")
				d.cacheCreationTokens = intAt(u, "cache_creation_input_tokens")
			}
		}
		if !d.started {
			d.started = true
			out = append(out, StreamEvent{Type: EventStart, ID: d.id, Model: d.model, Usage: usagePtr(d.usage())})
		}
	case "content_block_start":
		idx := intAt(m, "index")
		cb := mapAt(m, "content_block")
		if cb == nil {
			return out, nil
		}
		if stringAt(cb, "type") == "tool_use" {
			id := stringAt(cb, "id")
			if id == "" {
				d.nextTool++
				id = fmt.Sprintf("call_%d", d.nextTool)
			}
			d.blocks[idx] = id
			out = append(out, StreamEvent{Type: EventToolStart, ID: id, Name: stringAt(cb, "name")})
		}
	case "content_block_delta":
		idx := intAt(m, "index")
		delta := mapAt(m, "delta")
		if delta == nil {
			return out, nil
		}
		switch stringAt(delta, "type") {
		case "text_delta":
			if text := stringAt(delta, "text"); text != "" {
				out = append(out, StreamEvent{Type: EventText, Text: text})
			}
		case "input_json_delta":
			if args := stringAt(delta, "partial_json"); args != "" {
				id := d.blocks[idx]
				out = append(out, StreamEvent{Type: EventToolArgs, ID: id, Arguments: args})
			}
		}
	case "content_block_stop":
		idx := intAt(m, "index")
		if id, ok := d.blocks[idx]; ok {
			delete(d.blocks, idx)
			out = append(out, StreamEvent{Type: EventToolStop, ID: id})
		}
	case "message_delta":
		if delta := mapAt(m, "delta"); delta != nil {
			if sr := stringAt(delta, "stop_reason"); sr != "" {
				d.stopReason = MapAnthropicToCanonicalStop(sr)
			}
		}
		if u := mapAt(m, "usage"); u != nil {
			if v := intAt(u, "output_tokens"); v > 0 || d.outputTokens == 0 {
				d.outputTokens = v
			}
			if v := intAt(u, "input_tokens"); v > 0 {
				d.inputTokens = v
			}
			if v := intAt(u, "cache_read_input_tokens"); v > 0 {
				d.cachedTokens = v
			}
			if v := intAt(u, "cache_creation_input_tokens"); v > 0 {
				d.cacheCreationTokens = v
			}
		}
		u := d.usage()
		out = append(out, StreamEvent{Type: EventUsage, Usage: &u})
	case "message_stop":
		if !d.finished {
			d.finished = true
			out = append(out, StreamEvent{Type: EventDone, ID: d.id, Model: d.model, StopReason: d.stopReason, Usage: usagePtr(d.usage())})
		}
	case "ping":
		return nil, nil
	case "error":
		d.failed = true
		out = append(out, StreamEvent{Type: EventError, Err: NewError(http.StatusBadGateway, "stream_error", "upstream stream error")})
	default:
		// Unknown events are ignored.
	}
	return out, nil
}

func (d *anthropicStreamDecoder) usage() Usage {
	u := Usage{
		PromptTokens:        d.inputTokens + d.cachedTokens + d.cacheCreationTokens,
		CompletionTokens:    d.outputTokens,
		CachedTokens:        d.cachedTokens,
		CacheCreationTokens: d.cacheCreationTokens,
	}
	u.TotalTokens = u.PromptTokens + u.CompletionTokens
	return u
}

func (d *anthropicStreamDecoder) Finish() []StreamEvent {
	if d.finished || d.failed || !d.started {
		return nil
	}
	d.finished = true
	return []StreamEvent{{Type: EventDone, ID: d.id, Model: d.model, StopReason: d.stopReason, Usage: usagePtr(d.usage())}}
}

type anthropicStreamEncoder struct {
	w           Writer
	model       string
	id          string
	started     bool
	ended       bool
	blockOpen   bool
	blockType   string
	blockIndex  int
	currentTool string
	toolBlocks  map[string]int
	usage       Usage
}

func (e *anthropicStreamEncoder) write(typ string, obj map[string]any) error {
	obj["type"] = typ
	b, err := MarshalNoEscape(obj)
	if err != nil {
		return err
	}
	return WriteSSE(e.w, typ, b)
}

func (e *anthropicStreamEncoder) ensureStarted() error {
	if e.started {
		return nil
	}
	e.started = true
	usageMap := map[string]any{
		"input_tokens":  anthropicUncachedInputTokens(e.usage),
		"output_tokens": 0,
	}
	if e.usage.CachedTokens > 0 {
		usageMap["cache_read_input_tokens"] = e.usage.CachedTokens
	}
	if e.usage.CacheCreationTokens > 0 {
		usageMap["cache_creation_input_tokens"] = e.usage.CacheCreationTokens
	}
	return e.write("message_start", map[string]any{
		"message": map[string]any{
			"id":            e.id,
			"type":          "message",
			"role":          "assistant",
			"model":         e.model,
			"content":       []any{},
			"stop_reason":   nil,
			"stop_sequence": nil,
			"usage":         usageMap,
		},
	})
}

func (e *anthropicStreamEncoder) closeBlock() error {
	if !e.blockOpen {
		return nil
	}
	idx := e.blockIndex
	e.blockOpen = false
	e.blockType = ""
	e.currentTool = ""
	return e.write("content_block_stop", map[string]any{"index": idx})
}

func (e *anthropicStreamEncoder) startBlock(typ string, contentBlock map[string]any) error {
	if err := e.closeBlock(); err != nil {
		return err
	}
	e.blockIndex++
	e.blockOpen = true
	e.blockType = typ
	return e.write("content_block_start", map[string]any{
		"index":         e.blockIndex,
		"content_block": contentBlock,
	})
}

func (e *anthropicStreamEncoder) WriteEvent(ev StreamEvent) error {
	if e.ended {
		return nil
	}
	switch ev.Type {
	case EventStart:
		if ev.ID != "" {
			e.id = ev.ID
		}
		if ev.Model != "" && e.model == "" {
			e.model = ev.Model
		}
		if ev.Usage != nil {
			mergeUsage(&e.usage, *ev.Usage)
		}
		return e.ensureStarted()
	case EventText:
		if err := e.ensureStarted(); err != nil {
			return err
		}
		if e.blockType != "text" || !e.blockOpen {
			if err := e.startBlock("text", map[string]any{"type": "text", "text": ""}); err != nil {
				return err
			}
		}
		return e.write("content_block_delta", map[string]any{
			"index": e.blockIndex,
			"delta": map[string]any{"type": "text_delta", "text": ev.Text},
		})
	case EventToolStart:
		if err := e.ensureStarted(); err != nil {
			return err
		}
		id := ev.ID
		if id == "" {
			id = fmt.Sprintf("call_%d", len(e.toolBlocks)+1)
		}
		if err := e.startBlock("tool_use", map[string]any{
			"type": "tool_use", "id": id, "name": ev.Name, "input": map[string]any{},
		}); err != nil {
			return err
		}
		e.currentTool = id
		e.toolBlocks[id] = e.blockIndex
		return nil
	case EventToolArgs:
		if err := e.ensureStarted(); err != nil {
			return err
		}
		if !e.blockOpen || e.blockType != "tool_use" || (ev.ID != "" && e.currentTool != ev.ID) {
			id := ev.ID
			if id == "" {
				id = fmt.Sprintf("call_%d", len(e.toolBlocks)+1)
			}
			if err := e.startBlock("tool_use", map[string]any{
				"type": "tool_use", "id": id, "name": "", "input": map[string]any{},
			}); err != nil {
				return err
			}
			e.currentTool = id
			e.toolBlocks[id] = e.blockIndex
		}
		return e.write("content_block_delta", map[string]any{
			"index": e.blockIndex,
			"delta": map[string]any{"type": "input_json_delta", "partial_json": ev.Arguments},
		})
	case EventToolStop:
		if e.blockOpen && e.blockType == "tool_use" && (ev.ID == "" || e.currentTool == ev.ID) {
			return e.closeBlock()
		}
		return nil
	case EventUsage:
		if ev.Usage != nil {
			mergeUsage(&e.usage, *ev.Usage)
		}
		return nil
	case EventDone:
		if err := e.ensureStarted(); err != nil {
			return err
		}
		if ev.Usage != nil {
			mergeUsage(&e.usage, *ev.Usage)
		}
		if err := e.closeBlock(); err != nil {
			return err
		}
		deltaUsage := map[string]any{
			"input_tokens":  anthropicUncachedInputTokens(e.usage),
			"output_tokens": e.usage.CompletionTokens,
		}
		if e.usage.CachedTokens > 0 {
			deltaUsage["cache_read_input_tokens"] = e.usage.CachedTokens
		}
		if e.usage.CacheCreationTokens > 0 {
			deltaUsage["cache_creation_input_tokens"] = e.usage.CacheCreationTokens
		}
		if err := e.write("message_delta", map[string]any{
			"delta": map[string]any{
				"stop_reason":   MapCanonicalToAnthropicStop(ev.StopReason),
				"stop_sequence": nil,
			},
			"usage": deltaUsage,
		}); err != nil {
			return err
		}
		if err := e.write("message_stop", map[string]any{}); err != nil {
			return err
		}
		e.ended = true
		return nil
	case EventError:
		_, data := StreamErrorEvent(ProtoAnthropic, ev.Err)
		if err := WriteSSE(e.w, "error", data); err != nil {
			return err
		}
		e.ended = true
		return nil
	}
	return nil
}

func (e *anthropicStreamEncoder) Close() error { return nil }
