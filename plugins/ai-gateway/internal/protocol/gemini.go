package protocol

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
)

type geminiCodec struct{}

func (geminiCodec) DecodeRequest(body []byte, pathModel string) (*Request, error) {
	m, err := JSONObject(body)
	if err != nil {
		return nil, err
	}
	model := strings.TrimPrefix(pathModel, "models/")
	req := &Request{Model: model}
	if gc := mapAt(m, "generationConfig"); gc != nil {
		if intAt(gc, "candidateCount") > 1 {
			return nil, NewError(http.StatusBadRequest, "unsupported_parameter", "candidateCount > 1 is not supported")
		}
		req.MaxTokens = intAt(gc, "maxOutputTokens")
		req.Temperature = floatPtrAt(gc, "temperature")
		req.TopP = floatPtrAt(gc, "topP")
		for _, s := range sliceAt(gc, "stopSequences") {
			if str, ok := s.(string); ok && str != "" {
				req.Stop = append(req.Stop, str)
			}
		}
	}
	if si := mapAt(m, "systemInstruction"); si != nil {
		var b strings.Builder
		for _, pRaw := range sliceAt(si, "parts") {
			if pm, ok := pRaw.(map[string]any); ok && !boolAt(pm, "thought") {
				b.WriteString(stringAt(pm, "text"))
			}
		}
		req.System = b.String()
	}
	rawContents := sliceAt(m, "contents")
	if len(rawContents) == 0 {
		return nil, NewError(http.StatusBadRequest, "invalid_request", "contents is required")
	}
	callIDByName := map[string]string{}
	nextCall := 0
	for _, raw := range rawContents {
		cm, ok := raw.(map[string]any)
		if !ok {
			return nil, NewError(http.StatusBadRequest, "invalid_request", "invalid content entry")
		}
		role := stringAt(cm, "role")
		msgRole := "user"
		if role == "model" {
			msgRole = "assistant"
		}
		msg := Message{Role: msgRole}
		for _, pRaw := range sliceAt(cm, "parts") {
			pm, ok := pRaw.(map[string]any)
			if !ok {
				continue
			}
			if boolAt(pm, "thought") {
				continue
			}
			if fc := mapAt(pm, "functionCall"); fc != nil {
				id := stringAt(fc, "id")
				if id == "" {
					nextCall++
					id = fmt.Sprintf("call_%d", nextCall)
				}
				name := stringAt(fc, "name")
				callIDByName[name] = id
				msg.ToolCalls = append(msg.ToolCalls, ToolCall{
					ID:        id,
					Name:      name,
					Arguments: ArgumentsFromAny(fc["args"]),
				})
				continue
			}
			if fr := mapAt(pm, "functionResponse"); fr != nil {
				name := stringAt(fr, "name")
				id := stringAt(fr, "id")
				if id == "" {
					if mapped, ok := callIDByName[name]; ok {
						id = mapped
					} else {
						id = name
					}
				}
				msg.ToolResults = append(msg.ToolResults, ToolResult{
					CallID:  id,
					Name:    name,
					Content: ArgumentsFromAny(fr["response"]),
				})
				continue
			}
			if id := mapAt(pm, "inlineData"); id != nil {
				if err := validateGeminiInlineData(id); err != nil {
					return nil, err
				}
				msg.Images = append(msg.Images, Image{
					MediaType: stringAt(id, "mimeType"),
					Data:      stringAt(id, "data"),
				})
				continue
			}
			if mapAt(pm, "fileData") != nil {
				return nil, NewError(http.StatusBadRequest, "unsupported_content", "remote fileData is not supported")
			}
			if text, ok := pm["text"].(string); ok {
				msg.Text += text
			}
		}
		req.Messages = append(req.Messages, msg)
	}
	for _, tRaw := range sliceAt(m, "tools") {
		tm, ok := tRaw.(map[string]any)
		if !ok {
			continue
		}
		for _, declRaw := range sliceAt(tm, "functionDeclarations") {
			dm, ok := declRaw.(map[string]any)
			if !ok {
				continue
			}
			req.Tools = append(req.Tools, Tool{
				Name:        stringAt(dm, "name"),
				Description: stringAt(dm, "description"),
				Parameters:  rawJSON(dm["parameters"]),
			})
		}
	}
	if tc := mapAt(m, "toolConfig"); tc != nil {
		if fcc := mapAt(tc, "functionCallingConfig"); fcc != nil {
			mode := strings.ToUpper(stringAt(fcc, "mode"))
			var allowed []string
			for _, s := range sliceAt(fcc, "allowedFunctionNames") {
				if str, ok := s.(string); ok {
					allowed = append(allowed, str)
				}
			}
			switch mode {
			case "NONE":
				req.ToolChoice = &ToolChoice{Mode: "none"}
			case "ANY":
				if len(allowed) == 1 {
					req.ToolChoice = &ToolChoice{Mode: "tool", Name: allowed[0]}
				} else {
					req.ToolChoice = &ToolChoice{Mode: "required"}
				}
			case "AUTO", "VALIDATED", "":
				req.ToolChoice = &ToolChoice{Mode: "auto"}
			}
		}
	}
	return req, nil
}

func (geminiCodec) EncodeRequest(req *Request, upstreamModel string, stream bool) ([]byte, error) {
	out := map[string]any{}
	if req.System != "" {
		out["systemInstruction"] = map[string]any{
			"parts": []any{map[string]any{"text": req.System}},
		}
	}
	callNameByID := map[string]string{}
	contents := make([]any, 0, len(req.Messages))
	for _, m := range req.Messages {
		role := "user"
		if m.Role == "assistant" {
			role = "model"
		}
		parts := make([]any, 0, 2)
		if m.Role == "assistant" {
			if m.Text != "" {
				parts = append(parts, map[string]any{"text": m.Text})
			}
			for _, tc := range m.ToolCalls {
				callNameByID[tc.ID] = tc.Name
				fc := map[string]any{
					"name": tc.Name,
					"args": ParseArgumentsObject(tc.Arguments),
				}
				if tc.ID != "" {
					fc["id"] = tc.ID
				}
				parts = append(parts, map[string]any{"functionCall": fc})
			}
		} else {
			for _, tr := range m.ToolResults {
				name := tr.Name
				if name == "" {
					name = callNameByID[tr.CallID]
				}
				if name == "" {
					name = tr.CallID
				}
				fr := map[string]any{
					"name":     name,
					"response": geminiResponseObject(tr.Content),
				}
				if tr.CallID != "" {
					fr["id"] = tr.CallID
				}
				parts = append(parts, map[string]any{"functionResponse": fr})
			}
			if m.Text != "" {
				parts = append(parts, map[string]any{"text": m.Text})
			}
			for _, img := range m.Images {
				parts = append(parts, map[string]any{
					"inlineData": map[string]any{"mimeType": img.MediaType, "data": img.Data},
				})
			}
		}
		if len(parts) == 0 {
			parts = append(parts, map[string]any{"text": ""})
		}
		contents = append(contents, map[string]any{"role": role, "parts": parts})
	}
	out["contents"] = contents
	if len(req.Tools) > 0 {
		decls := make([]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			decls = append(decls, map[string]any{
				"name":        t.Name,
				"description": t.Description,
				"parameters":  sanitizeGeminiSchema(t.Parameters),
			})
		}
		out["tools"] = []any{map[string]any{"functionDeclarations": decls}}
	}
	if req.ToolChoice != nil {
		fcc := map[string]any{}
		switch req.ToolChoice.Mode {
		case "none":
			fcc["mode"] = "NONE"
		case "required":
			fcc["mode"] = "ANY"
		case "tool":
			fcc["mode"] = "ANY"
			fcc["allowedFunctionNames"] = []string{req.ToolChoice.Name}
		default:
			fcc["mode"] = "AUTO"
		}
		out["toolConfig"] = map[string]any{"functionCallingConfig": fcc}
	}
	gc := map[string]any{}
	if req.MaxTokens > 0 {
		gc["maxOutputTokens"] = req.MaxTokens
	}
	if req.Temperature != nil {
		gc["temperature"] = *req.Temperature
	}
	if req.TopP != nil {
		gc["topP"] = *req.TopP
	}
	if len(req.Stop) > 0 {
		gc["stopSequences"] = req.Stop
	}
	if len(gc) > 0 {
		out["generationConfig"] = gc
	}
	_ = upstreamModel
	return MarshalNoEscape(out)
}

func geminiResponseObject(content string) any {
	if strings.TrimSpace(content) != "" {
		if m, err := JSONObject([]byte(content)); err == nil {
			return m
		}
	}
	return map[string]any{"content": content}
}

// sanitizeGeminiSchema recursively removes JSON Schema keywords outside the
// Gemini OpenAPI subset, preserving properties/required/items/enum/description.
func sanitizeGeminiSchema(raw json.RawMessage) any {
	if len(raw) == 0 {
		return map[string]any{"type": "object", "properties": map[string]any{}}
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return map[string]any{"type": "object", "properties": map[string]any{}}
	}
	clean := sanitizeSchemaValue(v)
	if _, ok := clean.(map[string]any); !ok {
		return map[string]any{"type": "object", "properties": map[string]any{}}
	}
	return clean
}

func sanitizeSchemaValue(v any) any {
	switch node := v.(type) {
	case map[string]any:
		out := map[string]any{}
		for k, val := range node {
			switch k {
			case "$schema", "additionalProperties", "$id", "$defs", "definitions",
				"oneOf", "anyOf", "not", "patternProperties", "dependentRequired",
				"dependentSchemas", "if", "then", "else", "const", "$ref", "examples", "default":
				continue
			}
			if k == "type" {
				if arr, ok := val.([]any); ok {
					for _, t := range arr {
						if s, ok := t.(string); ok && s != "null" {
							out["type"] = s
							break
						}
					}
					continue
				}
			}
			switch k {
			case "properties":
				if pm, ok := val.(map[string]any); ok {
					props := map[string]any{}
					for pk, pv := range pm {
						props[pk] = sanitizeSchemaValue(pv)
					}
					out["properties"] = props
				}
			case "items":
				out["items"] = sanitizeSchemaValue(val)
			default:
				out[k] = val
			}
		}
		return out
	default:
		return v
	}
}

func (geminiCodec) DecodeResponse(body []byte) (*Response, error) {
	m, err := JSONObject(body)
	if err != nil {
		return nil, err
	}
	resp := &Response{ID: stringAt(m, "responseId"), Model: stringAt(m, "modelVersion")}
	finishReason := ""
	nextCall := 0
	if cands := sliceAt(m, "candidates"); len(cands) > 0 {
		if cand, ok := cands[0].(map[string]any); ok {
			finishReason = stringAt(cand, "finishReason")
			if content := mapAt(cand, "content"); content != nil {
				for _, pRaw := range sliceAt(content, "parts") {
					pm, ok := pRaw.(map[string]any)
					if !ok {
						continue
					}
					if boolAt(pm, "thought") {
						continue
					}
					if fc := mapAt(pm, "functionCall"); fc != nil {
						nextCall++
						id := stringAt(fc, "id")
						if id == "" {
							id = fmt.Sprintf("call_%d", nextCall)
						}
						resp.ToolCalls = append(resp.ToolCalls, ToolCall{
							ID:        id,
							Name:      stringAt(fc, "name"),
							Arguments: ArgumentsFromAny(fc["args"]),
						})
						continue
					}
					if text, ok := pm["text"].(string); ok {
						resp.Text += text
					}
				}
			}
		}
	}
	resp.StopReason = MapGeminiToCanonicalFinish(finishReason, len(resp.ToolCalls) > 0)
	resp.Usage = decodeGeminiUsage(mapAt(m, "usageMetadata"))
	return resp, nil
}

func decodeGeminiUsage(u map[string]any) Usage {
	if u == nil {
		return Usage{}
	}
	usage := Usage{
		PromptTokens:     intAt(u, "promptTokenCount"),
		CompletionTokens: intAt(u, "candidatesTokenCount"),
		TotalTokens:      intAt(u, "totalTokenCount"),
		CachedTokens:     intAt(u, "cachedContentTokenCount"),
		ReasoningTokens:  intAt(u, "thoughtsTokenCount"),
	}
	if usage.TotalTokens == 0 {
		usage.TotalTokens = usage.PromptTokens + usage.CompletionTokens + usage.ReasoningTokens
	}
	return usage
}

func geminiUsageMap(u Usage) map[string]any {
	if u.PromptTokens == 0 && u.CompletionTokens == 0 && u.TotalTokens == 0 && u.CachedTokens == 0 && u.ReasoningTokens == 0 {
		return nil
	}
	out := map[string]any{
		"promptTokenCount":     u.PromptTokens,
		"candidatesTokenCount": u.CompletionTokens,
		"totalTokenCount":      u.TotalTokens,
	}
	if u.CachedTokens > 0 {
		out["cachedContentTokenCount"] = u.CachedTokens
	}
	if u.ReasoningTokens > 0 {
		out["thoughtsTokenCount"] = u.ReasoningTokens
	}
	return out
}

func (geminiCodec) EncodeResponse(resp *Response, model string) ([]byte, error) {
	id := resp.ID
	if id == "" {
		id = "resp_gw"
	}
	if model == "" {
		model = resp.Model
	}
	parts := make([]any, 0, 2)
	if resp.Text != "" || len(resp.ToolCalls) == 0 {
		parts = append(parts, map[string]any{"text": resp.Text})
	}
	for _, tc := range resp.ToolCalls {
		fc := map[string]any{"name": tc.Name, "args": ParseArgumentsObject(tc.Arguments)}
		if tc.ID != "" {
			fc["id"] = tc.ID
		}
		parts = append(parts, map[string]any{"functionCall": fc})
	}
	out := map[string]any{
		"candidates": []any{map[string]any{
			"content":      map[string]any{"role": "model", "parts": parts},
			"finishReason": MapCanonicalToGeminiFinish(resp.StopReason),
			"index":        0,
		}},
		"modelVersion": model,
		"responseId":   id,
	}
	if u := geminiUsageMap(resp.Usage); u != nil {
		out["usageMetadata"] = u
	}
	return MarshalNoEscape(out)
}

func (geminiCodec) NewStreamDecoder() StreamDecoder {
	return &geminiStreamDecoder{}
}

func (geminiCodec) NewStreamEncoder(w Writer, model string, opts StreamOptions) StreamEncoder {
	return &geminiStreamEncoder{w: w, model: model, openTools: map[string]*geminiToolBuf{}}
}

type geminiStreamDecoder struct {
	started      bool
	finished     bool
	failed       bool
	id           string
	model        string
	finishReason string
	stopReason   string
	hasToolCalls bool
	usage        Usage
	nextCall     int
}

func (d *geminiStreamDecoder) DecodeEvent(ev SSEEvent) ([]StreamEvent, error) {
	var out []StreamEvent
	if strings.TrimSpace(ev.Data) == "[DONE]" {
		if !d.finished && !d.failed && d.started {
			d.finished = true
			sr := d.stopReason
			if sr == "" {
				sr = MapGeminiToCanonicalFinish(d.finishReason, d.hasToolCalls)
			}
			out = append(out, StreamEvent{Type: EventDone, ID: d.id, Model: d.model, StopReason: sr, Usage: usagePtr(d.usage)})
		}
		return out, nil
	}
	if strings.TrimSpace(ev.Data) == "" {
		return nil, nil
	}
	m, err := JSONObject([]byte(ev.Data))
	if err != nil {
		return nil, fmt.Errorf("malformed gemini stream event")
	}
	if em := mapAt(m, "error"); em != nil {
		d.failed = true
		return []StreamEvent{{Type: EventError, Err: NewError(http.StatusBadGateway, "stream_error", "upstream stream error")}}, nil
	}
	if id := stringAt(m, "responseId"); id != "" {
		d.id = id
	}
	if model := stringAt(m, "modelVersion"); model != "" {
		d.model = model
	}
	if !d.started {
		d.started = true
		out = append(out, StreamEvent{Type: EventStart, ID: d.id, Model: d.model})
	}
	if cands := sliceAt(m, "candidates"); len(cands) > 0 {
		if cand, ok := cands[0].(map[string]any); ok {
			if content := mapAt(cand, "content"); content != nil {
				for _, pRaw := range sliceAt(content, "parts") {
					pm, ok := pRaw.(map[string]any)
					if !ok || boolAt(pm, "thought") {
						continue
					}
					if fc := mapAt(pm, "functionCall"); fc != nil {
						d.hasToolCalls = true
						d.nextCall++
						id := stringAt(fc, "id")
						if id == "" {
							id = fmt.Sprintf("call_%d", d.nextCall)
						}
						out = append(out, StreamEvent{Type: EventToolStart, ID: id, Name: stringAt(fc, "name")})
						args := ArgumentsFromAny(fc["args"])
						out = append(out, StreamEvent{Type: EventToolArgs, ID: id, Arguments: args})
						out = append(out, StreamEvent{Type: EventToolStop, ID: id})
						continue
					}
					if text, ok := pm["text"].(string); ok && text != "" {
						out = append(out, StreamEvent{Type: EventText, Text: text})
					}
				}
			}
			if fr := stringAt(cand, "finishReason"); fr != "" {
				d.finishReason = fr
			}
		}
	}
	if u := mapAt(m, "usageMetadata"); u != nil {
		d.usage = decodeGeminiUsage(u)
		uCopy := d.usage
		out = append(out, StreamEvent{Type: EventUsage, Usage: &uCopy})
	}
	return out, nil
}

func (d *geminiStreamDecoder) Finish() []StreamEvent {
	if d.finished || d.failed || !d.started {
		return nil
	}
	d.finished = true
	if d.stopReason == "" {
		d.stopReason = MapGeminiToCanonicalFinish(d.finishReason, d.hasToolCalls)
	}
	return []StreamEvent{{Type: EventDone, ID: d.id, Model: d.model, StopReason: d.stopReason, Usage: usagePtr(d.usage)}}
}

type geminiToolBuf struct {
	name string
	args strings.Builder
}

type geminiStreamEncoder struct {
	w          Writer
	model      string
	ended      bool
	openTools  map[string]*geminiToolBuf
	toolOrder  []string
	usage      Usage
	stopReason string
	nextTool   int
}

func (e *geminiStreamEncoder) writeChunk(obj map[string]any) error {
	b, err := MarshalNoEscape(obj)
	if err != nil {
		return err
	}
	return WriteSSE(e.w, "", b)
}

func (e *geminiStreamEncoder) textChunk(text string) error {
	return e.writeChunk(map[string]any{
		"candidates": []any{map[string]any{
			"content": map[string]any{
				"role":  "model",
				"parts": []any{map[string]any{"text": text}},
			},
			"index": 0,
		}},
		"modelVersion": e.model,
	})
}

func (e *geminiStreamEncoder) flushTool(id string) error {
	buf, ok := e.openTools[id]
	if !ok {
		return nil
	}
	delete(e.openTools, id)
	fc := map[string]any{
		"name": buf.name,
		"args": ParseArgumentsObject(buf.args.String()),
	}
	if id != "" {
		fc["id"] = id
	}
	return e.writeChunk(map[string]any{
		"candidates": []any{map[string]any{
			"content": map[string]any{
				"role":  "model",
				"parts": []any{map[string]any{"functionCall": fc}},
			},
			"index": 0,
		}},
		"modelVersion": e.model,
	})
}

func (e *geminiStreamEncoder) WriteEvent(ev StreamEvent) error {
	if e.ended {
		return nil
	}
	switch ev.Type {
	case EventStart:
		if ev.Model != "" && e.model == "" {
			e.model = ev.Model
		}
		return nil
	case EventText:
		if ev.Text == "" {
			return nil
		}
		return e.textChunk(ev.Text)
	case EventToolStart:
		id := ev.ID
		if id == "" {
			e.nextTool++
			id = fmt.Sprintf("call_%d", e.nextTool)
		}
		if _, exists := e.openTools[id]; !exists {
			e.toolOrder = append(e.toolOrder, id)
		}
		e.openTools[id] = &geminiToolBuf{name: ev.Name}
		return nil
	case EventToolArgs:
		id := ev.ID
		buf, ok := e.openTools[id]
		if !ok {
			e.nextTool++
			if id == "" {
				id = fmt.Sprintf("call_%d", e.nextTool)
			}
			buf = &geminiToolBuf{name: ""}
			e.openTools[id] = buf
			e.toolOrder = append(e.toolOrder, id)
		}
		buf.args.WriteString(ev.Arguments)
		return nil
	case EventToolStop:
		return e.flushTool(ev.ID)
	case EventUsage:
		if ev.Usage != nil {
			mergeUsage(&e.usage, *ev.Usage)
		}
		return nil
	case EventDone:
		if ev.Usage != nil {
			mergeUsage(&e.usage, *ev.Usage)
		}
		for _, id := range e.toolOrder {
			if _, ok := e.openTools[id]; ok {
				if err := e.flushTool(id); err != nil {
					return err
				}
			}
		}
		final := map[string]any{
			"candidates": []any{map[string]any{
				"content":      map[string]any{"role": "model", "parts": []any{}},
				"finishReason": MapCanonicalToGeminiFinish(ev.StopReason),
				"index":        0,
			}},
			"modelVersion": e.model,
		}
		if u := geminiUsageMap(e.usage); u != nil {
			final["usageMetadata"] = u
		}
		if err := e.writeChunk(final); err != nil {
			return err
		}
		e.ended = true
		return nil
	case EventError:
		_, data := StreamErrorEvent(ProtoGemini, ev.Err)
		if _, err := e.w.Write(FormatSSE("", data)); err != nil {
			return err
		}
		e.ended = true
		return nil
	}
	return nil
}

func (e *geminiStreamEncoder) Close() error { return nil }
