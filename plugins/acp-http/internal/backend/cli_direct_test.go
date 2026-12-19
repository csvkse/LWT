package backend

import "testing"

func TestParseCliLineSkipsSyntheticClaudeNotice(t *testing.T) {
	notice := `{"type":"assistant","session_id":"s1","isApiErrorMessage":true,"message":{"model":"<synthetic>","content":[{"type":"text","text":"Optional API features are off after a refused request. /clear turns them back on."}]}}`
	chunk, sid, mdl, _, _, isJSON := parseCliLine(notice)
	if !isJSON || sid != "s1" || chunk != "" || mdl != "" {
		t.Fatalf("expected synthetic notice to be skipped, got chunk=%q sid=%q mdl=%q isJSON=%v", chunk, sid, mdl, isJSON)
	}

	sysNotice := `{"type":"system","subtype":"informational","session_id":"s1","text":"Optional API features are off after a refused request. /clear turns them back on."}`
	chunk, _, _, _, _, isJSON = parseCliLine(sysNotice)
	if !isJSON || chunk != "" {
		t.Fatalf("expected system notice to be ignored, got chunk=%q", chunk)
	}

	real := `{"type":"assistant","session_id":"s1","message":{"model":"stable-code-latest","content":[{"type":"text","text":"PONG"}],"usage":{"input_tokens":5}}}`
	chunk, sid, mdl, usage, _, isJSON := parseCliLine(real)
	if !isJSON || sid != "s1" || chunk != "PONG" || mdl != "stable-code-latest" || usage == nil {
		t.Fatalf("unexpected real assistant parse: chunk=%q sid=%q mdl=%q usage=%v", chunk, sid, mdl, usage)
	}
}
