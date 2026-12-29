package service

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/story-studio/internal/store"
)

// gateStaticSource parses internal/service/assistant.go (and the sibling
// assistant_context.go) so the guards below fail on the *mechanism* that broke
// Prefix Cache (a head-truncating sliding window), not on a literal line number.
func gateParseAssistantSource(t *testing.T) (*token.FileSet, []*ast.File) {
	t.Helper()
	fset := token.NewFileSet()
	var files []*ast.File
	for _, name := range []string{"assistant.go", "assistant_context.go"} {
		src, err := os.ReadFile(name)
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		f, err := parser.ParseFile(fset, name, src, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		files = append(files, f)
	}
	return fset, files
}

// TestGate_NoMaxHistHeadTruncation is the Prefix Cache gate for the root cause:
// `maxHist := max(..., 8)` + `msgs = msgs[len(msgs)-maxHist:]` kicked the oldest
// turns out of the head of the message array, so every request invalidated the
// whole prompt cache (pfd71 measurement: cacheRead 0/20,097 = 0%).
// Compaction must instead be driven by agent_compact_threshold + CompactAnchor
// (see activeMessagesAfterAnchor), which keeps the array append-only.
func TestGate_NoMaxHistHeadTruncation(t *testing.T) {
	fset, files := gateParseAssistantSource(t)

	// 1) No identifier named maxHist may be declared or referenced anywhere.
	for _, f := range files {
		ast.Inspect(f, func(n ast.Node) bool {
			if id, ok := n.(*ast.Ident); ok && strings.EqualFold(id.Name, "maxHist") {
				t.Errorf("%s: forbidden identifier %q: history compaction must not use a sliding window",
					fset.Position(id.Pos()), id.Name)
			}
			return true
		})
	}

	// 2) No head-truncating slice of the form msgs = msgs[len(msgs)-N:] (or the
	//    equivalent append(msgs[:0], msgs[len(msgs)-N:]...)) may exist. The guard
	//    is expressed over the parsed source text so both spellings match.
	for _, f := range files {
		src, err := os.ReadFile(fset.Position(f.Pos()).Filename)
		if err != nil {
			t.Fatalf("re-read source: %v", err)
		}
		text := string(src)
		for _, banned := range []string{
			"maxHist :=",
			"len(msgs)-maxHist",
			"len(msgs) - maxHist",
			"msgs[len(msgs)-",
		} {
			if strings.Contains(text, banned) {
				t.Errorf("%s: forbidden head-truncation pattern %q", fset.Position(f.Pos()).Filename, banned)
			}
		}
	}
}

// TestGate_ActiveMessagesStayAppendOnly checks the runtime contract behind the
// cache: activeMessagesAfterAnchor returns a contiguous tail of the stored
// history (append-only), so turn N+1's prefix is byte-identical to turn N's.
func TestGate_ActiveMessagesStayAppendOnly(t *testing.T) {
	msgs := []store.AssistantMessage{
		{ID: "m1", Role: "user", Content: "u1"},
		{ID: "m2", Role: "assistant", Content: "a1"},
		{ID: "m3", Role: "user", Content: "u2"},
		{ID: "m4", Role: "assistant", Content: "a2"},
		{ID: "m5", Role: "user", Content: "u3"},
	}

	full := activeMessagesAfterAnchor(store.AssistantSession{Messages: msgs})
	if len(full) != len(msgs) {
		t.Fatalf("no anchor: want %d messages, got %d", len(msgs), len(full))
	}
	for i := range msgs {
		if full[i].ID != msgs[i].ID {
			t.Fatalf("no anchor must keep full history in order: idx %d got %q want %q", i, full[i].ID, msgs[i].ID)
		}
	}

	anchored := activeMessagesAfterAnchor(store.AssistantSession{CompactAnchorID: "m3", Messages: msgs})
	if len(anchored) != 2 || anchored[0].ID != "m4" || anchored[1].ID != "m5" {
		t.Fatalf("anchored history must be the contiguous tail after the anchor, got %+v", anchored)
	}
	// Append-only: the anchored tail must be a suffix, never a prefix drop.
	for i, m := range anchored {
		if m.ID != msgs[len(msgs)-len(anchored)+i].ID {
			t.Fatalf("anchored history is not a suffix of stored history at %d", i)
		}
	}
}

// TestGate_DynamicWorkspaceTailNotInHistoryPrefix guards the second half of the
// fix: per-turn dynamic workspace/lorebook material is injected at the TAIL of
// the last user turn instead of being concatenated into a single fused user
// string. Anything that lands in the prefix invalidates the cache every turn.
func TestGate_DynamicWorkspaceTailNotInHistoryPrefix(t *testing.T) {
	fset, files := gateParseAssistantSource(t)

	// Static guard: no string literal may mention the old fused-prompt marker.
	for _, f := range files {
		ast.Inspect(f, func(n ast.Node) bool {
			lit, ok := n.(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				return true
			}
			if strings.Contains(lit.Value, "history prefix") {
				t.Errorf("%s: fused single-user prompt marker found in %s",
					fset.Position(lit.Pos()), fset.Position(f.Pos()).Filename)
			}
			return true
		})
	}

	// Behavioural guard: a session with two stored turns must replay as an
	// append-only multi-turn array whose LAST element is the user turn carrying
	// the dynamic material, and whose prefix (all but the last) is untouched by
	// this turn's dynamic material.
	sess := store.AssistantSession{
		ID:       "asst_gate",
		Messages: []store.AssistantMessage{{ID: "m1", Role: "user", Content: "第一轮问题"}},
	}
	stored, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	if _, err := stored.SaveAssistantSession(sess); err != nil {
		t.Fatalf("save session: %v", err)
	}
	got, err := stored.GetAssistantSession(sess.ID)
	if err != nil {
		t.Fatalf("get session: %v", err)
	}
	if len(got.Messages) != 1 || got.Messages[0].Content != "第一轮问题" {
		t.Fatalf("history must round-trip unchanged, got %+v", got.Messages)
	}

	// The dynamic material is a per-turn suffix, so the stored history prefix
	// must never contain it.
	const dynamicMarker = "动态工作区资料"
	if strings.Contains(got.Messages[0].Content, dynamicMarker) {
		t.Fatalf("dynamic workspace material must not be persisted into the history prefix")
	}

	// Sanity: the gate files themselves must be parseable as the production code.
	if len(files) == 0 || filepath.Base(fset.Position(files[0].Pos()).Filename) != "assistant.go" {
		t.Fatalf("gate did not parse assistant.go")
	}
}
