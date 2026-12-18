package compact

import (
	"context"
	"strings"
	"testing"

	"linuxwebtool.local/ui-assistant/internal/provider"
)

func TestEstimateMessageCountsImages(t *testing.T) {
	textOnly := provider.Message{Role: "user", Content: "hi"}
	withImage := provider.Message{Role: "user", Content: "hi", Parts: []provider.ContentPart{
		{Type: "text", Text: "hi"},
		{Type: "image_url", ImageURL: &provider.ImageURL{URL: "data:image/png;base64,AAAA"}},
	}}
	if diff := EstimateMessage(withImage) - EstimateMessage(textOnly); diff != EstimateImageTokens {
		t.Fatalf("image token delta = %d, want %d", diff, EstimateImageTokens)
	}
}

func TestCompactHistoryDegradesOldImagesAndKeepsRecent(t *testing.T) {
	oldUser := provider.Message{
		Role: "user", Content: "first screenshot",
		Attachments: []provider.AttachmentMeta{{Name: "shot.png", Kind: "image"}},
		Parts: []provider.ContentPart{
			{Type: "text", Text: "first screenshot"},
			{Type: "image_url", ImageURL: &provider.ImageURL{URL: "data:image/png;base64,OLDBASE64DATA"}, Name: "shot.png"},
		},
	}
	oldAssistant := provider.Message{Role: "assistant", Content: "seen"}
	recentUser := provider.Message{
		Role: "user", Content: "second screenshot",
		Attachments: []provider.AttachmentMeta{{Name: "recent.png", Kind: "image"}},
		Parts: []provider.ContentPart{
			{Type: "text", Text: "second screenshot"},
			{Type: "image_url", ImageURL: &provider.ImageURL{URL: "data:image/png;base64,RECENTBASE64DATA"}, Name: "recent.png"},
		},
	}
	hist := []provider.Message{oldUser, oldAssistant, recentUser}
	keep := 1
	res := CompactHistory(context.Background(), "sys", nil, hist, Options{
		Budget: NewBudget(1000, 100, 75, 1, "trim"), Strategy: "trim", KeepRecentTurns: &keep,
	})
	if !res.Compacted {
		t.Fatalf("expected compaction, reason=%s", res.Reason)
	}
	if strings.Contains(res.Summary, "OLDBASE64DATA") {
		t.Fatal("summary leaked old base64 image data")
	}
	if !strings.Contains(res.Summary, "[图片附件: shot.png]") {
		t.Fatalf("summary missing degraded placeholder: %q", res.Summary)
	}
	foundRecentImage := false
	for _, m := range res.History {
		for _, p := range m.Parts {
			if p.Type == "image_url" && strings.Contains(p.ImageURL.URL, "OLDBASE64DATA") {
				t.Fatal("old image part survived compaction")
			}
			if p.Type == "image_url" && strings.Contains(p.ImageURL.URL, "RECENTBASE64DATA") {
				foundRecentImage = true
			}
		}
	}
	if !foundRecentImage {
		t.Fatal("recent turn image part should be preserved")
	}
}

func TestMicroCompactDegradesOldImages(t *testing.T) {
	old := provider.Message{
		Role: "user", Content: "old",
		Parts: []provider.ContentPart{{Type: "image_url", ImageURL: &provider.ImageURL{URL: "data:image/png;base64,OLDDATA"}}},
	}
	recent := provider.Message{
		Role: "user", Content: "new",
		Parts: []provider.ContentPart{{Type: "image_url", ImageURL: &provider.ImageURL{URL: "data:image/png;base64,NEWDATA"}}},
	}
	out, _ := MicroCompact([]provider.Message{old, recent}, 1, 512)
	if len(out) != 2 {
		t.Fatalf("len(out)=%d", len(out))
	}
	if strings.Contains(out[0].Content, "OLDDATA") || len(out[0].Parts) != 0 {
		t.Fatalf("old image not degraded: %+v", out[0])
	}
	if !strings.Contains(out[0].Content, "[图片附件:") {
		t.Fatalf("missing placeholder: %q", out[0].Content)
	}
	if len(out[1].Parts) != 1 {
		t.Fatalf("recent image should be kept: %+v", out[1])
	}
}

func TestMicroCompactFoldsOldToolResults(t *testing.T) {
	big := `{"untrusted":true,"ok":true,"data":{"items":["` + strings.Repeat("x", 600) + `"]}}`
	hist := []provider.Message{
		{Role: "user", Content: "old question"},
		{Role: "assistant", ToolCalls: []provider.ToolCall{{ID: "c1", Type: "function", Function: provider.FunctionCall{Name: "api.get", Arguments: "{}"}}}},
		{Role: "tool", ToolCallID: "c1", Name: "api.get", Content: big},
		{Role: "user", Content: "new question"},
	}
	out, folded := MicroCompact(hist, 1, MicroFoldMinBytes)
	if folded != 1 {
		t.Fatalf("folded=%d want 1", folded)
	}
	if !strings.Contains(out[2].Content, `"compacted":true`) || !strings.Contains(out[2].Content, `"tool":"api.get"`) {
		t.Fatalf("old tool result not folded: %s", out[2].Content)
	}
	if !strings.Contains(out[2].Content, `"originalBytes":`) {
		t.Fatalf("missing originalBytes: %s", out[2].Content)
	}
	if len(out[2].Content) >= len(big) {
		t.Fatalf("folded content not smaller: %d >= %d", len(out[2].Content), len(big))
	}
	if hist[2].Content != big {
		t.Fatal("MicroCompact mutated the input history")
	}
	if out[3].Content != "new question" {
		t.Fatalf("recent turn changed: %q", out[3].Content)
	}
}

func TestMicroCompactFoldsSmallTruncatedOldToolResult(t *testing.T) {
	truncated := `{"untrusted":true,"ok":true,"truncated":true,"data":{"preview":"short"}}`
	hist := []provider.Message{
		{Role: "user", Content: "old"},
		{Role: "tool", ToolCallID: "c1", Name: "ui.snapshot", Content: truncated},
		{Role: "user", Content: "recent"},
	}
	out, folded := MicroCompact(hist, 1, 4096)
	if folded != 1 || !strings.Contains(out[1].Content, `"compacted":true`) {
		t.Fatalf("truncated small tool result should fold: folded=%d content=%s", folded, out[1].Content)
	}
}
