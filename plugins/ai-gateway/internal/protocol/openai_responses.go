package protocol

import (
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"
)

// openaiResponsesCodec implements the OpenAI Responses API (/v1/responses)
// ingress and (pass-through) upstream protocol.
type openaiResponsesCodec struct{}

func (openaiResponsesCodec) DecodeRequest(body []byte, _ string) (*Request, error) {
	m, err := JSONObject(body)
	if err != nil {
		return nil, err
	}
	req := &Request{
		Model:       stringAt(m, "model"),
		Stream:      boolAt(m, "stream"),
		Temperature: floatPtrAt(m, "temperature"),
		TopP:        floatPtrAt(m, "top_p"),
		MaxTokens:   intAt(m, "max_output_tokens"),
	}
	req.System = stringAt(m, "instructions")
	var sysParts []string
	if req.System != "" {
		sysParts = append(sysParts, req.System)
	}
	appendSystem := func(text string) {
		if text != "" {
			sysParts = append(sysParts, text)
		}
	}
	assistantIdx := -1
	addAssistant := func() int {
		if assistantIdx >= 0 && assistantIdx < len(req.Messages) && req.Messages[assistantIdx].Role == "assistant" {
			return assistantIdx
		}
		req.Messages = append(req.Messages, Message{Role: "assistant"})
		assistantIdx = len(req.Messages) - 1
		return assistantIdx
	}
	addToolResult := func(tr ToolResult) {
		assistantIdx = -1
		if n := len(req.Messages); n > 0 {
			last := &req.Messages[n-1]
			if last.Role == "user" && len(last.ToolResults) > 0 && last.Text == "" && len(last.Images) == 0 {
				last.ToolResults = append(last.ToolResults, tr)
				return
			}
		}
		req.Messages = append(req.Messages, Message{Role: "user", ToolResults: []ToolResult{tr}})
	}
	handleItem := func(raw any) error {
		im, ok := raw.(map[string]any)
		if !ok {
			return NewError(http.StatusBadRequest, "invalid_request", "invalid input item")
		}
		typ := stringAt(im, "type")
		switch typ {
		case "", "message":
			role := stringAt(im, "role")
			text, imgs, err := responsesContent(im["content"])
			if err != nil {
				return err
			}
			switch role {
			case "system", "developer":
				if text != "" {
					appendSystem(text)
				}
			case "user":
				assistantIdx = -1
				req.Messages = append(req.Messages, Message{Role: "user", Text: text, Images: imgs})
			case "assistant":
				idx := addAssistant()
				req.Messages[idx].Text += text
			default:
				return NewError(http.StatusBadRequest, "invalid_request", fmt.Sprintf("unsupported message role %q", role))
			}
		case "function_call":
			callID := stringAt(im, "call_id")
			if callID == "" {
				callID = stringAt(im, "id")
			}
			idx := addAssistant()
			args := ArgumentsFromAny(im["arguments"])
			req.Messages[idx].ToolCalls = append(req.Messages[idx].ToolCalls, ToolCall{
				ID: callID, Name: stringAt(im, "name"), Arguments: args,
			})
		case "function_call_output":
			out := ""
			switch v := im["output"].(type) {
			case string:
				out = v
			case nil:
				out = ""
			default:
				text, _, err := responsesContent(v)
				if err != nil {
					return err
				}
				out = text
			}
			addToolResult(ToolResult{CallID: stringAt(im, "call_id"), Content: out})
		case "reasoning", "item_reference":
			// Opaque reasoning state is dropped when converting protocols.
		case "custom_tool_call":
			callID := stringAt(im, "call_id")
			if callID == "" {
				callID = stringAt(im, "id")
			}
			input := stringAt(im, "input")
			if input == "" {
				input = stringAt(im, "arguments")
			}
			args, _ := MarshalNoEscape(map[string]any{"input": input})
			idx := addAssistant()
			req.Messages[idx].ToolCalls = append(req.Messages[idx].ToolCalls, ToolCall{
				ID: callID, Name: stringAt(im, "name"), Arguments: string(args),
			})
		case "custom_tool_call_output":
			out := ""
			if v, ok := im["output"].(string); ok {
				out = v
			}
			addToolResult(ToolResult{CallID: stringAt(im, "call_id"), Content: out})
		default:
			// Unknown item types are ignored rather than failing the request.
		}
		return nil
	}
	switch input := m["input"].(type) {
	case string:
		if input != "" {
			req.Messages = append(req.Messages, Message{Role: "user", Text: input})
		}
	case []any:
		for _, raw := range input {
			if err := handleItem(raw); err != nil {
				return nil, err
			}
		}
	case nil:
	default:
		return nil, NewError(http.StatusBadRequest, "invalid_request", "input must be a string or an array")
	}
	req.System = strings.Join(sysParts, "\n\n")
	if len(req.Messages) == 0 {
		return nil, NewError(http.StatusBadRequest, "invalid_request", "input is required")
	}
	for _, tRaw := range sliceAt(m, "tools") {
		tm, ok := tRaw.(map[string]any)
		if !ok {
			continue
		}
		typ := stringAt(tm, "type")
		if typ != "" && typ != "function" {
			continue
		}
		fn := tm
		if inner := mapAt(tm, "function"); inner != nil {
			if stringAt(inner, "name") == "" {
				continue
			}
			fn = inner
		}
		name := stringAt(fn, "name")
		if name == "" {
			continue
		}
		req.Tools = append(req.Tools, Tool{
			Name:        name,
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
			switch stringAt(v, "type") {
			case "function":
				name := stringAt(v, "name")
				if name == "" {
					if fn := mapAt(v, "function"); fn != nil {
						name = stringAt(fn, "name")
					}
				}
				if name != "" {
					req.ToolChoice = &ToolChoice{Mode: "tool", Name: name}
				}
			case "auto", "none", "required":
				req.ToolChoice = &ToolChoice{Mode: stringAt(v, "type")}
			}
		}
	}
	return req, nil
}

func responsesContent(content any) (string, []Image, error) {
	switch v := content.(type) {
	case nil:
		return "", nil, nil
	case string:
		return v, nil, nil
	case []any:
		var b strings.Builder
		var imgs []Image
		for _, raw := range v {
			pm, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			switch stringAt(pm, "type") {
			case "input_text", "output_text", "text":
				b.WriteString(stringAt(pm, "text"))
			case "input_image":
				rawURL := stringAt(pm, "image_url")
				if rawURL == "" {
					if iu := mapAt(pm, "image_url"); iu != nil {
						rawURL = stringAt(iu, "url")
					}
				}
				if rawURL == "" {
					continue
				}
				img, err := ParseDataURL(rawURL)
				if err != nil {
					return "", nil, err
				}
				imgs = append(imgs, img)
			}
		}
		return b.String(), imgs, nil
	default:
		return "", nil, NewError(http.StatusBadRequest, "invalid_request", "invalid content")
	}
}

func (openaiResponsesCodec) EncodeRequest(req *Request, upstreamModel string, stream bool) ([]byte, error) {
	// Responses upstreams accept the same input array shape. This path is only
	// used when a channel explicitly declares upstreamProtocol=openai_responses
	// together with a non-Responses ingress protocol.
	input := make([]any, 0, len(req.Messages)+2)
	if req.System != "" {
		input = append(input, map[string]any{"role": "system", "content": req.System})
	}
	for _, m := range req.Messages {
		if m.Role == "assistant" {
			if m.Text != "" {
				input = append(input, map[string]any{"role": "assistant", "content": m.Text})
			}
			for _, tc := range m.ToolCalls {
				input = append(input, map[string]any{
					"type": "function_call", "call_id": tc.ID, "name": tc.Name, "arguments": tc.Arguments,
				})
			}
			continue
		}
		for _, tr := range m.ToolResults {
			input = append(input, map[string]any{
				"type": "function_call_output", "call_id": tr.CallID, "output": tr.Content,
			})
		}
		if m.Text != "" {
			input = append(input, map[string]any{"role": "user", "content": m.Text})
		}
	}
	out := map[string]any{"model": upstreamModel, "input": input}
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
				"type": "function", "name": t.Name, "description": t.Description, "parameters": params,
			})
		}
		out["tools"] = tools
	}
	if req.ToolChoice != nil {
		switch req.ToolChoice.Mode {
		case "auto", "none", "required":
			out["tool_choice"] = req.ToolChoice.Mode
		case "tool":
			out["tool_choice"] = map[string]any{"type": "function", "name": req.ToolChoice.Name}
		}
	}
	if req.MaxTokens > 0 {
		out["max_output_tokens"] = req.MaxTokens
	}
	if req.Temperature != nil {
		out["temperature"] = *req.Temperature
	}
	if req.TopP != nil {
		out["top_p"] = *req.TopP
	}
	if stream {
		out["stream"] = true
	}
	return MarshalNoEscape(out)
}

func responsesUsageMap(u Usage) map[string]any {
	if u.TotalTokens == 0 {
		u.TotalTokens = u.PromptTokens + u.CompletionTokens
	}
	return map[string]any{
		"input_tokens":          u.PromptTokens,
		"input_tokens_details":  map[string]any{"cached_tokens": u.CachedTokens},
		"output_tokens":         u.CompletionTokens,
		"output_tokens_details": map[string]any{"reasoning_tokens": u.ReasoningTokens},
		"total_tokens":          u.TotalTokens,
	}
}

func decodeResponsesUsage(u map[string]any) Usage {
	if u == nil {
		return Usage{}
	}
	usage := Usage{
		PromptTokens:     intAt(u, "input_tokens"),
		CompletionTokens: intAt(u, "output_tokens"),
		TotalTokens:      intAt(u, "total_tokens"),
	}
	if d := mapAt(u, "input_tokens_details"); d != nil {
		usage.CachedTokens = intAt(d, "cached_tokens")
	}
	if d := mapAt(u, "output_tokens_details"); d != nil {
		usage.ReasoningTokens = intAt(d, "reasoning_tokens")
	}
	if usage.TotalTokens == 0 {
		usage.TotalTokens = usage.PromptTokens + usage.CompletionTokens
	}
	return usage
}

func responsesNormalizeID(id string) string {
	if id == "" {
		return "resp_gw"
	}
	if !strings.HasPrefix(id, "resp_") {
		return "resp_" + id
	}
	return id
}

func responsesIDPrefix(id string) string {
	suffix := strings.TrimPrefix(responsesNormalizeID(id), "resp_")
	if suffix == "" {
		suffix = "gw"
	}
	return suffix
}

func responsesItemID(kind, id string) string {
	return kind + "_" + responsesIDPrefix(id)
}

func responsesMessageItem(itemID, text string, status string) map[string]any {
	content := []any{}
	if status == "completed" || text != "" {
		content = append(content, map[string]any{"type": "output_text", "text": text, "annotations": []any{}})
	}
	return map[string]any{
		"id": itemID, "type": "message", "status": status, "role": "assistant", "content": content,
	}
}

func responsesFunctionItem(itemID, callID, name, args, status string) map[string]any {
	return map[string]any{
		"id": itemID, "type": "function_call", "status": status,
		"call_id": callID, "name": name, "arguments": args,
	}
}

func responsesResponseObject(id, model, status string, createdAt int64, output []any, usage *Usage, incomplete any, errObj any) map[string]any {
	r := map[string]any{
		"id": id, "object": "response", "created_at": createdAt, "status": status,
		"model": model, "output": output, "parallel_tool_calls": true,
		"error": errObj, "incomplete_details": incomplete,
	}
	if usage != nil {
		r["usage"] = responsesUsageMap(*usage)
	}
	return r
}

func (openaiResponsesCodec) DecodeResponse(body []byte) (*Response, error) {
	m, err := JSONObject(body)
	if err != nil {
		return nil, err
	}
	resp := &Response{ID: stringAt(m, "id"), Model: stringAt(m, "model")}
	if u := mapAt(m, "usage"); u != nil {
		resp.Usage = decodeResponsesUsage(u)
	}
	if errObj := mapAt(m, "error"); errObj != nil {
		msg := stringAt(errObj, "message")
		if msg == "" {
			msg = "upstream returned an error"
		}
		return nil, NewError(http.StatusBadGateway, "upstream_error", msg)
	}
	for _, itemRaw := range sliceAt(m, "output") {
		item, ok := itemRaw.(map[string]any)
		if !ok {
			continue
		}
		switch stringAt(item, "type") {
		case "message":
			for _, partRaw := range sliceAt(item, "content") {
				part, ok := partRaw.(map[string]any)
				if !ok {
					continue
				}
				if stringAt(part, "type") == "output_text" || stringAt(part, "type") == "text" {
					resp.Text += stringAt(part, "text")
				}
			}
		case "function_call":
			callID := stringAt(item, "call_id")
			if callID == "" {
				callID = stringAt(item, "id")
			}
			resp.ToolCalls = append(resp.ToolCalls, ToolCall{
				ID: callID, Name: stringAt(item, "name"), Arguments: ArgumentsFromAny(item["arguments"]),
			})
		}
	}
	if strings.EqualFold(stringAt(m, "status"), "incomplete") && mapAt(m, "incomplete_details") != nil {
		if stringAt(mapAt(m, "incomplete_details"), "reason") == "max_output_tokens" {
			resp.StopReason = "length"
		}
	}
	if len(resp.ToolCalls) > 0 && resp.StopReason == "" {
		resp.StopReason = "tool_calls"
	}
	if resp.StopReason == "" {
		resp.StopReason = "stop"
	}
	return resp, nil
}

func (openaiResponsesCodec) EncodeResponse(resp *Response, model string) ([]byte, error) {
	id := responsesNormalizeID(resp.ID)
	if model == "" {
		model = resp.Model
	}
	output := make([]any, 0, 2)
	if resp.Text != "" || len(resp.ToolCalls) == 0 {
		output = append(output, responsesMessageItem("msg_"+responsesIDPrefix(id), resp.Text, "completed"))
	}
	for i, tc := range resp.ToolCalls {
		callID := tc.ID
		if callID == "" {
			callID = fmt.Sprintf("call_%d", i+1)
		}
		output = append(output, responsesFunctionItem(fmt.Sprintf("fc_%s_%d", responsesIDPrefix(id), i+1), callID, tc.Name, tc.Arguments, "completed"))
	}
	status := "completed"
	var incomplete any
	if resp.StopReason == "length" {
		status = "incomplete"
		incomplete = map[string]any{"reason": "max_output_tokens"}
	}
	usage := resp.Usage
	out := responsesResponseObject(id, model, status, time.Now().Unix(), output, &usage, incomplete, nil)
	return MarshalNoEscape(out)
}

func (openaiResponsesCodec) NewStreamDecoder() StreamDecoder {
	return &responsesStreamDecoder{items: map[int]*responsesDecodedCall{}}
}

func (openaiResponsesCodec) NewStreamEncoder(w Writer, model string, _ StreamOptions) StreamEncoder {
	return &responsesStreamEncoder{
		w: w, model: model, openTools: map[string]*responsesToolState{},
	}
}

// ---- upstream Responses SSE decoder ----

type responsesDecodedCall struct {
	id   string
	name string
	args strings.Builder
}

type responsesStreamDecoder struct {
	started    bool
	finished   bool
	failed     bool
	id         string
	model      string
	stopReason string
	hasTool    bool
	usage      Usage
	items      map[int]*responsesDecodedCall
	nextCall   int
}

func (d *responsesStreamDecoder) DecodeEvent(ev SSEEvent) ([]StreamEvent, error) {
	if strings.TrimSpace(ev.Data) == "" || strings.TrimSpace(ev.Data) == "[DONE]" {
		return nil, nil
	}
	m, err := JSONObject([]byte(ev.Data))
	if err != nil {
		return nil, fmt.Errorf("malformed responses stream event")
	}
	typ := stringAt(m, "type")
	var out []StreamEvent
	start := func(id, model string) {
		if id != "" {
			d.id = id
		}
		if model != "" {
			d.model = model
		}
		if !d.started {
			d.started = true
			out = append(out, StreamEvent{Type: EventStart, ID: d.id, Model: d.model})
		}
	}
	switch typ {
	case "response.created", "response.in_progress":
		if r := mapAt(m, "response"); r != nil {
			start(stringAt(r, "id"), stringAt(r, "model"))
		}
	case "response.output_item.added":
		if r := mapAt(m, "response"); r != nil {
			start(stringAt(r, "id"), stringAt(r, "model"))
		}
		idx := intAt(m, "output_index")
		item := mapAt(m, "item")
		if item == nil {
			return out, nil
		}
		switch stringAt(item, "type") {
		case "function_call":
			d.hasTool = true
			callID := stringAt(item, "call_id")
			if callID == "" {
				callID = stringAt(item, "id")
			}
			if callID == "" {
				d.nextCall++
				callID = fmt.Sprintf("call_%d", d.nextCall)
			}
			d.items[idx] = &responsesDecodedCall{id: callID, name: stringAt(item, "name")}
			out = append(out, StreamEvent{Type: EventToolStart, ID: callID, Name: stringAt(item, "name")})
		case "message":
			if text := responsesItemText(item); text != "" {
				out = append(out, StreamEvent{Type: EventText, Text: text})
			}
		}
	case "response.output_text.delta":
		if r := mapAt(m, "response"); r != nil {
			start(stringAt(r, "id"), stringAt(r, "model"))
		}
		if delta := stringAt(m, "delta"); delta != "" {
			out = append(out, StreamEvent{Type: EventText, Text: delta})
		}
	case "response.output_text.done":
		// Text already streamed via deltas.
	case "response.function_call_arguments.delta":
		idx := intAt(m, "output_index")
		call := d.items[idx]
		if call == nil {
			if itemID := stringAt(m, "item_id"); itemID != "" {
				call = &responsesDecodedCall{id: itemID, name: ""}
				d.items[idx] = call
				out = append(out, StreamEvent{Type: EventToolStart, ID: itemID})
			} else {
				return out, nil
			}
		}
		if delta := stringAt(m, "delta"); delta != "" {
			call.args.WriteString(delta)
			out = append(out, StreamEvent{Type: EventToolArgs, ID: call.id, Arguments: delta})
		}
	case "response.function_call_arguments.done":
		idx := intAt(m, "output_index")
		call := d.items[idx]
		if call != nil {
			if strings.TrimSpace(call.args.String()) == "" {
				if args := ArgumentsFromAny(m["arguments"]); args != "{}" && args != "" {
					call.args.WriteString(args)
					out = append(out, StreamEvent{Type: EventToolArgs, ID: call.id, Arguments: args})
				}
			}
			delete(d.items, idx)
			out = append(out, StreamEvent{Type: EventToolStop, ID: call.id})
		}
	case "response.output_item.done":
		idx := intAt(m, "output_index")
		if call := d.items[idx]; call != nil {
			if args := stringAt(mapAt(m, "item"), "arguments"); args != "" && call.args.Len() == 0 {
				out = append(out, StreamEvent{Type: EventToolArgs, ID: call.id, Arguments: args})
			}
			delete(d.items, idx)
			out = append(out, StreamEvent{Type: EventToolStop, ID: call.id})
		}
	case "response.completed", "response.incomplete":
		if r := mapAt(m, "response"); r != nil {
			start(stringAt(r, "id"), stringAt(r, "model"))
			if u := mapAt(r, "usage"); u != nil {
				d.usage = decodeResponsesUsage(u)
				uc := d.usage
				out = append(out, StreamEvent{Type: EventUsage, Usage: &uc})
			}
			if strings.EqualFold(stringAt(r, "status"), "incomplete") {
				if det := mapAt(r, "incomplete_details"); det != nil && stringAt(det, "reason") == "max_output_tokens" {
					d.stopReason = "length"
				}
			}
		}
		if d.stopReason == "" {
			if d.hasTool {
				d.stopReason = "tool_calls"
			} else {
				d.stopReason = "stop"
			}
		}
		if !d.finished {
			d.finished = true
			out = append(out, StreamEvent{Type: EventDone, ID: d.id, Model: d.model, StopReason: d.stopReason, Usage: usagePtr(d.usage)})
		}
	case "response.failed", "error":
		d.failed = true
		out = append(out, StreamEvent{Type: EventError, Err: NewError(http.StatusBadGateway, "stream_error", "upstream stream error")})
	}
	return out, nil
}

func responsesItemText(item map[string]any) string {
	var b strings.Builder
	for _, partRaw := range sliceAt(item, "content") {
		if part, ok := partRaw.(map[string]any); ok {
			b.WriteString(stringAt(part, "text"))
		}
	}
	return b.String()
}

func (d *responsesStreamDecoder) Finish() []StreamEvent {
	if d.finished || d.failed || !d.started {
		return nil
	}
	d.finished = true
	sr := d.stopReason
	if sr == "" {
		if d.hasTool {
			sr = "tool_calls"
		} else {
			sr = "stop"
		}
	}
	return []StreamEvent{{Type: EventDone, ID: d.id, Model: d.model, StopReason: sr, Usage: usagePtr(d.usage)}}
}

// ---- Responses SSE encoder ----

type responsesToolState struct {
	itemID      string
	outputIndex int
	callID      string
	name        string
	args        strings.Builder
}

type responsesDoneItem struct {
	index int
	item  map[string]any
}

type responsesStreamEncoder struct {
	w           Writer
	model       string
	id          string
	started     bool
	ended       bool
	seq         int
	createdAt   int64
	outputIndex int
	textOpen    bool
	textItemID  string
	textIndex   int
	text        strings.Builder
	currentTool string
	openTools   map[string]*responsesToolState
	toolOrder   []string
	doneItems   []responsesDoneItem
	usage       Usage
	stopReason  string
	nextTool    int
}

func (e *responsesStreamEncoder) nextSeq() int {
	s := e.seq
	e.seq++
	return s
}

func (e *responsesStreamEncoder) writeEvent(eventType string, payload map[string]any) error {
	payload["type"] = eventType
	payload["sequence_number"] = e.nextSeq()
	b, err := MarshalNoEscape(payload)
	if err != nil {
		return err
	}
	return WriteSSE(e.w, eventType, b)
}

func (e *responsesStreamEncoder) response(status string, output []any, incomplete any, errObj any) map[string]any {
	id := responsesNormalizeID(e.id)
	var usagePtr *Usage
	if status == "completed" || status == "incomplete" {
		u := e.usage
		usagePtr = &u
	}
	return responsesResponseObject(id, e.model, status, e.createdAt, output, usagePtr, incomplete, errObj)
}

func (e *responsesStreamEncoder) ensureStarted() error {
	if e.started {
		return nil
	}
	e.started = true
	e.createdAt = time.Now().Unix()
	e.id = responsesNormalizeID(e.id)
	if err := e.writeEvent("response.created", map[string]any{
		"response": e.response("in_progress", []any{}, nil, nil),
	}); err != nil {
		return err
	}
	return e.writeEvent("response.in_progress", map[string]any{
		"response": e.response("in_progress", []any{}, nil, nil),
	})
}

func (e *responsesStreamEncoder) sortedDone() []any {
	items := append([]responsesDoneItem(nil), e.doneItems...)
	sort.SliceStable(items, func(i, j int) bool { return items[i].index < items[j].index })
	out := make([]any, 0, len(items))
	for _, it := range items {
		out = append(out, it.item)
	}
	return out
}

func (e *responsesStreamEncoder) closeText() error {
	if !e.textOpen {
		return nil
	}
	text := e.text.String()
	itemID := e.textItemID
	if err := e.writeEvent("response.output_text.done", map[string]any{
		"item_id": itemID, "output_index": e.textIndex, "content_index": 0, "text": text,
	}); err != nil {
		return err
	}
	if err := e.writeEvent("response.content_part.done", map[string]any{
		"item_id": itemID, "output_index": e.textIndex, "content_index": 0,
		"part": map[string]any{"type": "output_text", "text": text, "annotations": []any{}},
	}); err != nil {
		return err
	}
	item := responsesMessageItem(itemID, text, "completed")
	if err := e.writeEvent("response.output_item.done", map[string]any{
		"output_index": e.textIndex, "item": item,
	}); err != nil {
		return err
	}
	e.doneItems = append(e.doneItems, responsesDoneItem{index: e.textIndex, item: item})
	e.textOpen = false
	e.text.Reset()
	return nil
}

func (e *responsesStreamEncoder) openTextItem() error {
	if e.textOpen {
		return nil
	}
	if e.id == "" {
		e.id = "resp_gw"
	}
	e.textIndex = e.outputIndex
	e.outputIndex++
	e.textItemID = fmt.Sprintf("msg_%s_%d", responsesIDPrefix(e.id), e.textIndex+1)
	if err := e.writeEvent("response.output_item.added", map[string]any{
		"output_index": e.textIndex,
		"item":         responsesMessageItem(e.textItemID, "", "in_progress"),
	}); err != nil {
		return err
	}
	if err := e.writeEvent("response.content_part.added", map[string]any{
		"item_id": e.textItemID, "output_index": e.textIndex, "content_index": 0,
		"part": map[string]any{"type": "output_text", "text": "", "annotations": []any{}},
	}); err != nil {
		return err
	}
	e.textOpen = true
	return nil
}

func (e *responsesStreamEncoder) startTool(id, name string) (*responsesToolState, error) {
	if err := e.closeText(); err != nil {
		return nil, err
	}
	if id == "" {
		e.nextTool++
		id = fmt.Sprintf("call_%d", e.nextTool)
	}
	itemID := fmt.Sprintf("fc_%s_%d", responsesIDPrefix(e.id), e.outputIndex+1)
	st := &responsesToolState{itemID: itemID, outputIndex: e.outputIndex, callID: id, name: name}
	e.outputIndex++
	e.openTools[id] = st
	e.toolOrder = append(e.toolOrder, id)
	e.currentTool = id
	if err := e.writeEvent("response.output_item.added", map[string]any{
		"output_index": st.outputIndex,
		"item":         responsesFunctionItem(itemID, id, name, "", "in_progress"),
	}); err != nil {
		return nil, err
	}
	return st, nil
}

func (e *responsesStreamEncoder) finishTool(id string) error {
	st, ok := e.openTools[id]
	if !ok {
		return nil
	}
	delete(e.openTools, id)
	args := st.args.String()
	if err := e.writeEvent("response.function_call_arguments.done", map[string]any{
		"item_id": st.itemID, "output_index": st.outputIndex, "arguments": args,
	}); err != nil {
		return err
	}
	item := responsesFunctionItem(st.itemID, st.callID, st.name, args, "completed")
	if err := e.writeEvent("response.output_item.done", map[string]any{
		"output_index": st.outputIndex, "item": item,
	}); err != nil {
		return err
	}
	e.doneItems = append(e.doneItems, responsesDoneItem{index: st.outputIndex, item: item})
	if e.currentTool == id {
		e.currentTool = ""
	}
	return nil
}

func (e *responsesStreamEncoder) WriteEvent(ev StreamEvent) error {
	if e.ended {
		return nil
	}
	switch ev.Type {
	case EventStart:
		if ev.ID != "" {
			e.id = responsesNormalizeID(ev.ID)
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
		if err := e.openTextItem(); err != nil {
			return err
		}
		e.text.WriteString(ev.Text)
		return e.writeEvent("response.output_text.delta", map[string]any{
			"item_id": e.textItemID, "output_index": e.textIndex, "content_index": 0, "delta": ev.Text,
		})
	case EventToolStart:
		if err := e.ensureStarted(); err != nil {
			return err
		}
		_, err := e.startTool(ev.ID, ev.Name)
		return err
	case EventToolArgs:
		if err := e.ensureStarted(); err != nil {
			return err
		}
		id := ev.ID
		if id == "" {
			id = e.currentTool
		}
		st := e.openTools[id]
		if st == nil {
			var err error
			st, err = e.startTool(id, "")
			if err != nil {
				return err
			}
			id = st.callID
		}
		st.args.WriteString(ev.Arguments)
		return e.writeEvent("response.function_call_arguments.delta", map[string]any{
			"item_id": st.itemID, "output_index": st.outputIndex, "delta": ev.Arguments,
		})
	case EventToolStop:
		if err := e.ensureStarted(); err != nil {
			return err
		}
		id := ev.ID
		if id == "" {
			id = e.currentTool
		}
		return e.finishTool(id)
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
		if ev.StopReason != "" {
			e.stopReason = ev.StopReason
		}
		if err := e.closeText(); err != nil {
			return err
		}
		for _, id := range e.toolOrder {
			if _, open := e.openTools[id]; open {
				if err := e.finishTool(id); err != nil {
					return err
				}
			}
		}
		status := "completed"
		var incomplete any
		if e.stopReason == "length" {
			status = "incomplete"
			incomplete = map[string]any{"reason": "max_output_tokens"}
		}
		if err := e.writeEvent("response."+status, map[string]any{
			"response": e.response(status, e.sortedDone(), incomplete, nil),
		}); err != nil {
			return err
		}
		e.ended = true
		return nil
	case EventError:
		ge := ev.Err
		if ge == nil {
			ge = NewError(http.StatusBadGateway, "stream_error", "upstream stream error")
		}
		if !e.started {
			e.started = true
			e.createdAt = time.Now().Unix()
			e.id = responsesNormalizeID(e.id)
		}
		_ = e.writeEvent("response.failed", map[string]any{
			"response": e.response("failed", e.sortedDone(), nil, map[string]any{
				"code": ge.Code, "message": ge.Message,
			}),
		})
		e.ended = true
		return nil
	}
	return nil
}

func (e *responsesStreamEncoder) Close() error {
	return nil
}
