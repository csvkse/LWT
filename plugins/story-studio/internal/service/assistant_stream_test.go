package service

import (
	"strings"
	"testing"
)

func TestAnswerStreamFilter_JSONAnswerAndEdits(t *testing.T) {
	var chunks []string
	f := newAnswerStreamFilter(func(s string) error {
		chunks = append(chunks, s)
		return nil
	})
	input := "```json\n{\"answer\":\"第一段\\n第二段\\\"引号\\\" \\u4F60\\u597D \\uD83D\\uDE00\",\"edits\":[{\"field\":\"title\",\"value\":\"不应泄露\"}]}\n```"
	// Feed 1 byte at a time to stress cross-chunk escapes and UTF-16 surrogate pairs.
	for i := 0; i < len(input); i++ {
		if err := f.Push(input[i : i+1]); err != nil {
			t.Fatalf("push byte %d: %v", i, err)
		}
	}
	got := strings.Join(chunks, "")
	want := "第一段\n第二段\"引号\" 你好 😀"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	if len(chunks) < 5 {
		t.Fatalf("expected incremental streaming chunks, got only %d", len(chunks))
	}
}

func TestAnswerStreamFilter_SuppressesToolCall(t *testing.T) {
	var out strings.Builder
	f := newAnswerStreamFilter(func(s string) error {
		out.WriteString(s)
		return nil
	})
	input := `{"tool_call":{"name":"read_chapter","args":{"chapter":"1"}}}`
	for i := 0; i < len(input); i += 3 {
		end := min(i+3, len(input))
		if err := f.Push(input[i:end]); err != nil {
			t.Fatal(err)
		}
	}
	if out.Len() != 0 {
		t.Fatalf("expected tool_call to emit zero delta, got %q", out.String())
	}
}

func TestAnswerStreamFilter_PlainTextFallback(t *testing.T) {
	var out strings.Builder
	f := newAnswerStreamFilter(func(s string) error {
		out.WriteString(s)
		return nil
	})
	parts := []string{"你好，", "这是直接的", "纯文本回复。"}
	for _, p := range parts {
		if err := f.Push(p); err != nil {
			t.Fatal(err)
		}
	}
	if got, want := out.String(), "你好，这是直接的纯文本回复。"; got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func TestAnswerStreamFilter_AnswerAfterOtherField(t *testing.T) {
	var out strings.Builder
	f := newAnswerStreamFilter(func(s string) error {
		out.WriteString(s)
		return nil
	})
	input := `{"edits":[{"field":"summary","value":"忽略我"}],"answer":"真正给用户看的正文"}`
	if err := f.Push(input); err != nil {
		t.Fatal(err)
	}
	if got, want := out.String(), "真正给用户看的正文"; got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}
