package service_test

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	storyctx "linuxwebtool.local/story-studio/internal/context"
	"linuxwebtool.local/story-studio/internal/service"
)

// spillBackend is a minimal WorkspaceBackend that returns a long chapter body,
// so the read_chapter hot path can be exercised without a JSON store.
type spillBackend struct {
	body      string
	lastEnd   int
	readCalls int
}

func (b *spillBackend) Manifest(novelID string) (string, error) { return "manifest", nil }

func (b *spillBackend) ReadChapter(novelID, chapterRef string, startLine, endLine int) (string, error) {
	b.readCalls++
	b.lastEnd = endLine
	if endLine > 0 {
		return "explicit-range-read", nil
	}
	return b.body, nil
}

func (b *spillBackend) GrepNovel(novelID, query string, maxHits int) (string, error) { return "", nil }
func (b *spillBackend) StyleMetrics(novelID, chapterRef string) (string, error)     { return "", nil }

// extractRefID pulls the chapter spill handle out of the read_chapter answer.
func extractRefID(t *testing.T, out string) string {
	t.Helper()
	const marker = `ref_id="`
	i := strings.Index(out, marker)
	if i < 0 {
		t.Fatalf("read_chapter output must advertise a ref_id handle, got: %s", truncate(out))
	}
	rest := out[i+len(marker):]
	j := strings.Index(rest, `"`)
	if j < 0 {
		t.Fatalf("unterminated ref_id marker: %s", truncate(out))
	}
	return rest[:j]
}

func truncate(s string) string {
	r := []rune(s)
	if len(r) > 200 {
		return string(r[:200]) + "…"
	}
	return s
}

// longRunes builds a body whose rune pattern varies with position, so chunk
// offsets can be asserted byte-exactly.
func longRunes(n int) []rune {
	out := make([]rune, n)
	for i := 0; i < n; i++ {
		out[i] = rune('a' + i%26)
	}
	return out
}

// TestGate_ReadChapterLargeBodyAutoSpillAndResume guards the read_chapter hot
// path: a long chapter (no end_line, body > DefaultChapterSpillThreshold) must
// be spilled into bounded memory and answered with a bounded preview + ref_id,
// never by dumping the whole body into the assistant context window (which
// triggers 75% budget compaction and destroys Prefix Cache).
func TestGate_ReadChapterLargeBodyAutoSpillAndResume(t *testing.T) {
	const bodyRunes = 12000
	runes := longRunes(bodyRunes)
	body := string(runes)
	if len(body) <= storyctx.DefaultChapterSpillThreshold {
		t.Fatalf("fixture must exceed DefaultChapterSpillThreshold=%d, got %d", storyctx.DefaultChapterSpillThreshold, len(body))
	}

	backend := &spillBackend{body: body}
	spill := storyctx.NewChapterSpillStore(time.Minute)
	p := &service.StoryToolProvider{Backend: backend, Spill: spill}
	args := map[string]any{"novel_id": "n1", "chapter": "1"}

	out, err := p.CallTool(context.Background(), "read_chapter", args)
	if err != nil {
		t.Fatalf("read_chapter failed: %v", err)
	}
	if len(out) >= bodyRunes {
		t.Fatalf("long chapter must not be returned in full, got %d bytes", len(out))
	}
	if !strings.Contains(out, "已内存暂存") {
		t.Fatalf("answer must explain the spill handle, got: %s", truncate(out))
	}
	refID := extractRefID(t, out)
	if got := spill.Count(); got != 1 {
		t.Fatalf("expected exactly 1 spill entry, got %d", got)
	}
	// Preview must be exactly the first 2400 runes of the body.
	preview := string(runes[:2400])
	if !strings.HasPrefix(out, preview) {
		t.Fatalf("preview must be the first 2400 runes of the chapter body")
	}

	// Resume reading from the advertised offset in 1200-rune slices.
	offset := 2400
	total := 0
	for page := 0; page < 12; page++ {
		chunkOut, err := p.CallTool(context.Background(), "read_chapter", map[string]any{
			"novel_id": "n1",
			"ref_id":   refID,
			"offset":   offset,
			"limit":    1200,
		})
		if err != nil {
			t.Fatalf("resume read failed at offset %d: %v", offset, err)
		}
		end := offset + 1200
		if end > bodyRunes {
			end = bodyRunes
		}
		wantChunk := string(runes[offset:end])
		if !strings.HasPrefix(chunkOut, wantChunk) {
			t.Fatalf("chunk at offset %d mismatch: got %s", offset, truncate(chunkOut))
		}
		total += end - offset
		offset = end
		if !strings.Contains(chunkOut, "仍有后续内容") {
			break
		}
		if !strings.Contains(chunkOut, fmt.Sprintf("offset=%d", offset)) {
			t.Fatalf("continuation hint must advertise offset=%d, got: %s", offset, truncate(chunkOut))
		}
	}
	if offset != bodyRunes {
		t.Fatalf("resume loop must reach end of body (%d), stopped at %d (read %d runes)", bodyRunes, offset, total)
	}

	// Explicit end_line reads stay on the ranged path (no spill, no extra handle).
	before := spill.Count()
	if _, err := p.CallTool(context.Background(), "read_chapter", map[string]any{
		"novel_id": "n1", "chapter": "1", "start_line": 1, "end_line": 10,
	}); err != nil {
		t.Fatalf("ranged read failed: %v", err)
	}
	if spill.Count() != before {
		t.Fatalf("explicit end_line read must not create a spill entry, count %d -> %d", before, spill.Count())
	}
	if backend.lastEnd == 0 {
		t.Fatalf("explicit end_line must be forwarded to the backend")
	}
}

// TestGate_ReadChapterExpiredRefIsReported guards the failure path: after the
// spill entry expires, read_chapter(ref_id=…) must return a clear error instead
// of silently returning an empty success (which the model would read as
// "the chapter is empty").
func TestGate_ReadChapterExpiredRefIsReported(t *testing.T) {
	backend := &spillBackend{body: strings.Repeat("x", 20000)}
	spill := storyctx.NewBoundedChapterSpillStore(15*time.Millisecond, 4, storyctx.DefaultChapterSpillMaxTotalBytes)
	p := &service.StoryToolProvider{Backend: backend, Spill: spill}

	out, err := p.CallTool(context.Background(), "read_chapter", map[string]any{"novel_id": "n1", "chapter": "1"})
	if err != nil {
		t.Fatalf("spill path failed: %v", err)
	}
	refID := extractRefID(t, out)
	time.Sleep(50 * time.Millisecond)

	if _, err := p.CallTool(context.Background(), "read_chapter", map[string]any{
		"novel_id": "n1", "ref_id": refID, "offset": 0, "limit": 100,
	}); err == nil || !strings.Contains(err.Error(), "not found or expired") {
		t.Fatalf("expired ref must surface an explicit error, got: %v", err)
	}
}
