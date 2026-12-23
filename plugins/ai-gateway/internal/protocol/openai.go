package protocol

import (
	"fmt"
	"net/http"
	"strings"
	"time"
)

type openaiChatCodec struct{}

func (openaiChatCodec) DecodeRequest(body []byte, _ string) (*Request, error) {
	m, err := JSONObject(body)
	if err != nil {
		return nil, err
	}
	if n := intAt(m, "n"); n > 1 {
		return nil, NewError(http.StatusBadRequest, "unsupported_parameter", "n > 1 is not supported")
	}
	req := &Request{
		Model:        stringAt(m, "model"),
		Stream:       boolAt(m, "stream"),
		Temperature:  floatPtrAt(m, "temperature"),
		TopP:         floatPtrAt(m, "top_p"),
		MaxTokens:    intAt(m, "max_completion_tokens"),
	}
	if req.MaxTokens == 0 {
		req.MaxTokens = intAt(m, "max_tokens")
	}
	if so := mapAt(m, "stream_options"); so != nil {
		req.IncludeUsage = boolAt(so, "include_usage")
	}
	switch stop := m["stop"].(type) {
	case string:
		if stop != "" {
			req.Stop = []string{stop}
		}
	case []any:
		for _, s := range stop {
			if str, ok := s.(string); ok && str != "" {
				req.Stop = append(req.Stop, str)
			}
		}
	}
	var sysParts []string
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
		switch role {
		case "system", "developer":
			text, _, err := openAIContent(mm["content"])
			if err != nil {
				return nil, err
			}
			if text != "" {
				sysParts = append(sysParts, text)
			}
		case "user":
			text, imgs, err := openAIContent(mm["content"])
			if err != nil {
				return nil, err
			}
			req.Messages = append(req.Messages, Message{Role: "user", Text: text, Images: imgs})
		case "assistant":
			text, _, err := openAIContent(mm["content"])
			if err != nil {
				return nil, err
			}
			msg := Message{Role: "assistant", Text: text}
			for _, tcRaw := range sliceAt(mm, "tool_calls") {
				tc, ok := tcRaw.(map[string]any)
				if !ok {
					continue
				}
				fn := mapAt(tc, "function")
				if fn == nil {
					continue
				}
				msg.ToolCalls = append(msg.ToolCalls, ToolCall{
					ID:        stringAt(tc, "id"),
					Name:      stringAt(fn, "name"),
					Arguments: ArgumentsFromAny(fn["arguments"]),
				})
			}
			req.Messages = append(req.Messages, msg)
		case "tool":
			text, _, err := openAIContent(mm["content"])
			if err != nil {
				return nil, err
			}
			tr := ToolResult{
				CallID:  stringAt(mm, "tool_call_id"),
				Name:    stringAt(mm, "name"),
				Content: text,
			}
			if n := len(req.Messages); n > 0 && req.Messages[n-1].Role == "user" && len(req.Messages[n-1].ToolResults) > 0 && req.Messages[n-1].Text == "" {
				req.Messages[n-1].ToolResults = append(req.Messages[n-1].ToolResults, tr)
			} else {
				req.Messages = append(req.Messages, Message{Role: "user", ToolResults: []ToolResult{tr}})
			}
		default:
			return nil, NewError(http.StatusBadRequest, "invalid_request", fmt.Sprintf("unsupported message role %q", role))
		}
	}
	req.System = strings.Join(sysParts, "\n\n")
	for _, tRaw := range sliceAt(m, "tools") {
		tm, ok := tRaw.(map[string]any)
		if !ok {
			continue
		}
		if stringAt(tm, "type") != "" && stringAt(tm, "type") != "function" {
			continue
		}
		fn := mapAt(tm, "function")
		if fn == nil {
			continue
		}
		req.Tools = append(req.Tools, Tool{
			Name:        stringAt(fn, "name"),
			Description: stringAt(fn, "description"),
			Parameters:  rawJSON(fn["parameters"]),
		})
	}
	if tc := m["tool_choice"]; tc != nil {
		switch v := tc.(type) {
		case string:
			switch v {
			case "auto", "none", "required":
				req.ToolChoice = &ToolChoice{Mode: v}
			}
		case map[string]any:
			if f := mapAt(v, "function"); f != nil {
				req.ToolChoice = &ToolChoice{Mode: "tool", Name: stringAt(f, "name")}
			} else if t := stringAt(v, "type"); t == "auto" || t == "none" || t == "required" {
				req.ToolChoice = &ToolChoice{Mode: t}
			}
		}
	}
	return req, nil
}

func openAIContent(content any) (string, []Image, error) {
	switch v := content.(type) {
	case nil:
		return "", nil, nil
	case string:
		return v, nil, nil
	case []any:
		var b strings.Builder
		var imgs []Image
		for _, partRaw := range v {
			pm, ok := partRaw.(map[string]any)
			if !ok {
				continue
			}
			switch stringAt(pm, "type") {
			case "text", "input_text":
				b.WriteString(stringAt(pm, "text"))
			case "image_url":
				var raw string
				if iu := mapAt(pm, "image_url"); iu != nil {
					raw = stringAt(iu, "url")
				} else {
					raw = stringAt(pm, "image_url")
				}
				img, err := ParseDataURL(raw)
				if err != nil {
					return "", nil, err
				}
				imgs = append(imgs, img)
			}
		}
		return b.String(), imgs, nil
	default:
		return "", nil, NewError(http.StatusBadRequest, "invalid_request", "invalid message content")
	}
}

func (openaiChatCodec) EncodeRequest(req *Request, upstreamModel string, stream bool) ([]byte, error) {
	out := map[string]any{"model": upstreamModel}
	msgs := make([]any, 0, len(req.Messages)+1)
	if req.System != "" {
		msgs = append(msgs, map[string]any{"role": "system", "content": req.System})
	}
	for _, m := range req.Messages {
		switch m.Role {
		case "assistant":
			am := map[string]any{"role": "assistant"}
			if m.Text != "" || len(m.ToolCalls) == 0 {
				am["content"] = m.Text
			} else {
				am["content"] = nil
			}
			if len(m.ToolCalls) > 0 {
				tcs := make([]any, 0, len(m.ToolCalls))
				for _, tc := range m.ToolCalls {
					tcs = append(tcs, map[string]any{
						"id":   tc.ID,
						"type": "function",
						"function": map[string]any{
							"name":      tc.Name,
							"arguments": tc.Arguments,
						},
					})
				}
				am["tool_calls"] = tcs
			}
			msgs = append(msgs, am)
		default:
			for _, tr := range m.ToolResults {
				tm := map[string]any{
					"role":         "tool",
					"tool_call_id": tr.CallID,
					"content":      tr.Content,
				}
				if tr.Name != "" {
					tm["name"] = tr.Name
				}
				msgs = append(msgs, tm)
			}
			if m.Text != "" || len(m.Images) > 0 {
				if len(m.Images) == 0 {
					msgs = append(msgs, map[string]any{"role": "user", "content": m.Text})
				} else {
					parts := make([]any, 0, len(m.Images)+1)
					if m.Text != "" {
						parts = append(parts, map[string]any{"type": "text", "text": m.Text})
					}
					for _, img := range m.Images {
						parts = append(parts, map[string]any{
							"type":      "image_url",
							"image_url": map[string]any{"url": imageDataURL(img)},
						})
					}
					msgs = append(msgs, map[string]any{"role": "user", "content": parts})
				}
			}
		}
	}
	out["messages"] = msgs
	if len(req.Tools) > 0 {
		tools := make([]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			var params any = map[string]any{"type": "object", "properties": map[string]any{}}
			if len(t.Parameters) > 0 {
				if p, err := JSONObject(t.Parameters); err == nil {
					params = p
				}
			}
			tools = append(tools, map[string]any{
				"type": "function",
				"function": map[string]any{
					"name":        t.Name,
					"description": t.Description,
					"parameters":  params,
				},
			})
		}
		out["tools"] = tools
	}
	if req.ToolChoice != nil {
		switch req.ToolChoice.Mode {
		case "auto", "none", "required":
			out["tool_choice"] = req.ToolChoice.Mode
		case "tool":
			out["tool_choice"] = map[string]any{
				"type":     "function",
				"function": map[string]any{"name": req.ToolChoice.Name},
			}
		}
	}
	if req.MaxTokens > 0 {
		out["max_tokens"] = req.MaxTokens
	}
	if req.Temperature != nil {
		out["temperature"] = *req.Temperature
	}
	if req.TopP != nil {
		out["top_p"] = *req.TopP
	}
	if len(req.Stop) > 0 {
		out["stop"] = req.Stop
	}
	if stream {
		out["stream"] = true
		// Cross-protocol callers need usage; ask OpenAI-compatible upstreams for a usage chunk.
		out["stream_options"] = map[string]any{"include_usage": true}
	}
	return MarshalNoEscape(out)
}

func (openaiChatCodec) DecodeResponse(body []byte) (*Response, error) {
	m, err := JSONObject(body)
	if err != nil {
		return nil, err
	}
	resp := &Response{ID: stringAt(m, "id"), Model: stringAt(m, "model")}
	choices := sliceAt(m, "choices")
	if len(choices) > 0 {
		ch, _ := choices[0].(map[string]any)
		if ch != nil {
			if msg := mapAt(ch, "message"); msg != nil {
				text, _, err := openAIContent(msg["content"])
				if err != nil {
					return nil, err
				}
				resp.Text = text
				for _, tcRaw := range sliceAt(msg, "tool_calls") {
					tc, _ := tcRaw.(map[string]any)
					if tc == nil {
						continue
					}
					fn := mapAt(tc, "function")
					if fn == nil {
						continue
					}
					resp.ToolCalls = append(resp.ToolCalls, ToolCall{
						ID:        stringAt(tc, "id"),
						Name:      stringAt(fn, "name"),
						Arguments: ArgumentsFromAny(fn["arguments"]),
					})
				}
			}
			resp.StopReason = MapOpenAIToCanonicalStop(stringAt(ch, "finish_reason"))
			if len(resp.ToolCalls) > 0 && resp.StopReason == "stop" {
				resp.StopReason = "tool_calls"
			}
		}
	}
	if len(resp.ToolCalls) > 0 && resp.StopReason == "stop" {
		resp.StopReason = "tool_calls"
	}
	resp.Usage = decodeOpenAIUsage(mapAt(m, "usage"))
	return resp, nil
}

func decodeOpenAIUsage(u map[string]any) Usage {
	if u == nil {
		return Usage{}
	}
	usage := Usage{
		PromptTokens:     intAt(u, "prompt_tokens"),
		CompletionTokens: intAt(u, "completion_tokens"),
		TotalTokens:      intAt(u, "total_tokens"),
	}
	if d := mapAt(u, "prompt_tokens_details"); d != nil {
		usage.CachedTokens = intAt(d, "cached_tokens")
	}
	if d := mapAt(u, "completion_tokens_details"); d != nil {
		usage.ReasoningTokens = intAt(d, "reasoning_tokens")
	}
	if usage.TotalTokens == 0 {
		usage.TotalTokens = usage.PromptTokens + usage.CompletionTokens
	}
	return usage
}

func openAIUsageMap(u Usage) map[string]any {
	m := map[string]any{
		"prompt_tokens":     u.PromptTokens,
		"completion_tokens": u.CompletionTokens,
		"total_tokens":      u.TotalTokens,
	}
	if u.CachedTokens > 0 {
		m["prompt_tokens_details"] = map[string]any{"cached_tokens": u.CachedTokens}
	}
	if u.ReasoningTokens > 0 {
		m["completion_tokens_details"] = map[string]any{"reasoning_tokens": u.ReasoningTokens}
	}
	return m
}

func (openaiChatCodec) EncodeResponse(resp *Response, model string) ([]byte, error) {
	id := resp.ID
	if id == "" {
		id = "chatcmpl-gw"
	}
	if model == "" {
		model = resp.Model
	}
	msg := map[string]any{"role": "assistant"}
	if resp.Text == "" && len(resp.ToolCalls) > 0 {
		msg["content"] = nil
	} else {
		msg["content"] = resp.Text
	}
	if len(resp.ToolCalls) > 0 {
		tcs := make([]any, 0, len(resp.ToolCalls))
		for _, tc := range resp.ToolCalls {
			tcs = append(tcs, map[string]any{
				"id":   tc.ID,
				"type": "function",
				"function": map[string]any{
					"name":      tc.Name,
					"arguments": tc.Arguments,
				},
			})
		}
		msg["tool_calls"] = tcs
	}
	usage := resp.Usage
	if usage.TotalTokens == 0 {
		usage.TotalTokens = usage.PromptTokens + usage.CompletionTokens
	}
	out := map[string]any{
		"id":      id,
		"object":  "chat.completion",
		"created": time.Now().Unix(),
		"model":   model,
		"choices": []any{map[string]any{
			"index":         0,
			"message":       msg,
			"finish_reason": MapCanonicalToOpenAIStop(resp.StopReason),
		}},
		"usage": openAIUsageMap(usage),
	}
	return MarshalNoEscape(out)
}

func (openaiChatCodec) NewStreamDecoder() StreamDecoder {
	return &openAIStreamDecoder{toolIndex: map[int]bool{}, toolIDs: map[int]string{}, nextTool: 0}
}

func (openaiChatCodec) NewStreamEncoder(w Writer, model string, opts StreamOptions) StreamEncoder {
	return &openAIStreamEncoder{w: w, model: model, id: "chatcmpl-gw", created: time.Now().Unix(), toolIndex: map[string]int{}, opts: opts}
}

type openAIStreamDecoder struct {
	started     bool
	finished    bool
	failed      bool
	id          string
	model       string
	stopReason  string
	usage       Usage
	toolIndex   map[int]bool
	toolIDs     map[int]string
	nextTool    int
}

func (d *openAIStreamDecoder) DecodeEvent(ev SSEEvent) ([]StreamEvent, error) {
	var out []StreamEvent
	if strings.TrimSpace(ev.Data) == "[DONE]" {
		if !d.finished && !d.failed {
			d.finished = true
			out = append(out, StreamEvent{Type: EventDone, ID: d.id, Model: d.model, StopReason: d.stopReason, Usage: usagePtr(d.usage)})
		}
		return out, nil
	}
	if ev.Event == "error" || strings.Contains(ev.Data, `"error"`) {
		m, err := JSONObject([]byte(ev.Data))
		if err == nil {
			if em := mapAt(m, "error"); em != nil {
				d.failed = true
				msg := "upstream stream error"
				out = append(out, StreamEvent{Type: EventError, Err: NewError(http.StatusBadGateway, "stream_error", msg)})
				return out, nil
			}
		}
		if ev.Event == "error" {
			d.failed = true
			out = append(out, StreamEvent{Type: EventError, Err: NewError(http.StatusBadGateway, "stream_error", "upstream stream error")})
			return out, nil
		}
	}
	m, err := JSONObject([]byte(ev.Data))
	if err != nil {
		return nil, fmt.Errorf("malformed openai stream event")
	}
	if id := stringAt(m, "id"); id != "" {
		d.id = id
	}
	if model := stringAt(m, "model"); model != "" {
		d.model = model
	}
	if !d.started {
		d.started = true
		out = append(out, StreamEvent{Type: EventStart, ID: d.id, Model: d.model})
	}
	if u := mapAt(m, "usage"); u != nil {
		d.usage = decodeOpenAIUsage(u)
		uCopy := d.usage
		out = append(out, StreamEvent{Type: EventUsage, Usage: &uCopy})
	}
	choices := sliceAt(m, "choices")
	if len(choices) > 0 {
		ch, _ := choices[0].(map[string]any)
		if ch != nil {
			if delta := mapAt(ch, "delta"); delta != nil {
				if content, ok := delta["content"].(string); ok && content != "" {
					out = append(out, StreamEvent{Type: EventText, Text: content})
				}
				for _, tcRaw := range sliceAt(delta, "tool_calls") {
					tc, _ := tcRaw.(map[string]any)
					if tc == nil {
						continue
					}
					idx := intAt(tc, "index")
					fn := mapAt(tc, "function")
					if !d.toolIndex[idx] {
						d.toolIndex[idx] = true
						d.nextTool++
						id := stringAt(tc, "id")
						name := ""
						if fn != nil {
							name = stringAt(fn, "name")
						}
						if id == "" {
							id = d.toolIDs[idx]
						}
						if id == "" {
							id = fmt.Sprintf("call_%d", d.nextTool)
						}
						d.toolIDs[idx] = id
						out = append(out, StreamEvent{Type: EventToolStart, ID: id, Name: name})
					}
					if fn != nil {
						if args := stringAt(fn, "arguments"); args != "" {
							id := d.toolIDs[idx]
							out = append(out, StreamEvent{Type: EventToolArgs, ID: id, Arguments: args})
						}
					}
				}
			}
			if fr, ok := ch["finish_reason"].(string); ok && fr != "" {
				d.stopReason = MapOpenAIToCanonicalStop(fr)
			}
		}
	}
	return out, nil
}

func (d *openAIStreamDecoder) Finish() []StreamEvent {
	if d.finished || d.failed {
		return nil
	}
	if !d.started {
		return nil
	}
	d.finished = true
	return []StreamEvent{{Type: EventDone, ID: d.id, Model: d.model, StopReason: d.stopReason, Usage: usagePtr(d.usage)}}
}

type openAIStreamEncoder struct {
	w           Writer
	model       string
	id          string
	created     int64
	started     bool
	ended       bool
	toolIndex   map[string]int
	nextTool    int
	usage       Usage
	stopReason  string
	opts        StreamOptions
}

func (e *openAIStreamEncoder) writeChunk(obj map[string]any) error {
	obj["id"] = e.id
	obj["object"] = "chat.completion.chunk"
	obj["created"] = e.created
	obj["model"] = e.model
	b, err := MarshalNoEscape(obj)
	if err != nil {
		return err
	}
	return WriteSSE(e.w, "", b)
}

func (e *openAIStreamEncoder) ensureStarted() error {
	if e.started {
		return nil
	}
	e.started = true
	return e.writeChunk(map[string]any{
		"choices": []any{map[string]any{
			"index":         0,
			"delta":         map[string]any{"role": "assistant", "content": ""},
			"finish_reason": nil,
		}},
	})
}

func (e *openAIStreamEncoder) WriteEvent(ev StreamEvent) error {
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
		return e.ensureStarted()
	case EventText:
		if err := e.ensureStarted(); err != nil {
			return err
		}
		if ev.Text == "" {
			return nil
		}
		return e.writeChunk(map[string]any{
			"choices": []any{map[string]any{
				"index":         0,
				"delta":         map[string]any{"content": ev.Text},
				"finish_reason": nil,
			}},
		})
	case EventToolStart:
		if err := e.ensureStarted(); err != nil {
			return err
		}
		idx := e.nextTool
		e.nextTool++
		key := ev.ID
		if key == "" {
			key = fmt.Sprintf("call_%d", idx+1)
		}
		e.toolIndex[key] = idx
		return e.writeChunk(map[string]any{
			"choices": []any{map[string]any{
				"index": 0,
				"delta": map[string]any{"tool_calls": []any{map[string]any{
					"index": idx,
					"id":    key,
					"type":  "function",
					"function": map[string]any{
						"name":      ev.Name,
						"arguments": "",
					},
				}}},
				"finish_reason": nil,
			}},
		})
	case EventToolArgs:
		if err := e.ensureStarted(); err != nil {
			return err
		}
		idx, ok := e.toolIndex[ev.ID]
		if !ok {
			idx = e.nextTool
			e.nextTool++
			key := ev.ID
			if key == "" {
				key = fmt.Sprintf("call_%d", idx+1)
			}
			e.toolIndex[key] = idx
		}
		if ev.Arguments == "" {
			return nil
		}
		return e.writeChunk(map[string]any{
			"choices": []any{map[string]any{
				"index": 0,
				"delta": map[string]any{"tool_calls": []any{map[string]any{
					"index":    idx,
					"function": map[string]any{"arguments": ev.Arguments},
				}}},
				"finish_reason": nil,
			}},
		})
	case EventToolStop:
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
		stop := ev.StopReason
		if stop == "" {
			stop = e.stopReason
		}
		finish := MapCanonicalToOpenAIStop(stop)
		if err := e.writeChunk(map[string]any{
			"choices": []any{map[string]any{
				"index":         0,
				"delta":         map[string]any{},
				"finish_reason": finish,
			}},
		}); err != nil {
			return err
		}
		if e.opts.IncludeUsage && (e.usage.PromptTokens > 0 || e.usage.CompletionTokens > 0 || e.usage.TotalTokens > 0) {
			u := e.usage
			if u.TotalTokens == 0 {
				u.TotalTokens = u.PromptTokens + u.CompletionTokens
			}
			if err := e.writeChunk(map[string]any{
				"choices": []any{},
				"usage":   openAIUsageMap(u),
			}); err != nil {
				return err
			}
		}
		if _, err := e.w.Write([]byte("data: [DONE]\n\n")); err != nil {
			return err
		}
		e.ended = true
		return nil
	case EventError:
		_, data := StreamErrorEvent(ProtoOpenAIChat, ev.Err)
		if err := WriteSSE(e.w, "", data); err != nil {
			return err
		}
		if _, err := e.w.Write([]byte("data: [DONE]\n\n")); err != nil {
			return err
		}
		e.ended = true
		return nil
	}
	return nil
}

func (e *openAIStreamEncoder) Close() error { return nil }

func usagePtr(u Usage) *Usage {
	if u.PromptTokens == 0 && u.CompletionTokens == 0 && u.TotalTokens == 0 && u.CachedTokens == 0 && u.CacheCreationTokens == 0 && u.ReasoningTokens == 0 {
		return nil
	}
	cp := u
	return &cp
}

func mergeUsage(dst *Usage, src Usage) {
	if src.PromptTokens > 0 || dst.PromptTokens == 0 {
		dst.PromptTokens = src.PromptTokens
	}
	if src.CompletionTokens > 0 || dst.CompletionTokens == 0 {
		dst.CompletionTokens = src.CompletionTokens
	}
	if src.TotalTokens > 0 {
		dst.TotalTokens = src.TotalTokens
	}
	if src.CachedTokens > 0 {
		dst.CachedTokens = src.CachedTokens
	}
	if src.CacheCreationTokens > 0 {
		dst.CacheCreationTokens = src.CacheCreationTokens
	}
	if src.ReasoningTokens > 0 {
		dst.ReasoningTokens = src.ReasoningTokens
	}
	if dst.TotalTokens == 0 {
		dst.TotalTokens = dst.PromptTokens + dst.CompletionTokens
	}
}
