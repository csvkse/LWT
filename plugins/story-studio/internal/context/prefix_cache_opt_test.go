package storyctx

import (
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
)

func TestStaticPrefixStableAcrossDynamicLorebookChanges(t *testing.T) {
	static := StaticPrefixPayload{
		WorldSetting:  "赛博朋克新东京",
		CharacterCard: "林雾：侦探",
		WritingRules:  "保持第三人称",
	}
	sys1 := AssembleStaticSystemPrompt(static)
	sys2 := AssembleStaticSystemPrompt(static)
	if sys1 != sys2 {
		t.Fatalf("static system prompt must be byte-identical")
	}

	u1 := AppendDynamicTail("进入酒吧调查", DynamicTailPayload{TriggeredLorebook: []string{"黑市情报网"}})
	u2 := AppendDynamicTail("离开酒吧", DynamicTailPayload{TriggeredLorebook: []string{"警署通缉令"}, DirectorNote: "加快节奏"})
	if !strings.Contains(u1, "黑市情报网") || !strings.Contains(u2, "加快节奏") {
		t.Fatalf("expected dynamic tail injection")
	}
}

// TestGate_AssembleRoleplayLorebookInDynamicTailNotSystem guards the RP root-cause fix:
// per-turn Lorebook hits must be appended to the tail of the LAST user message (via
// AppendDynamicTail) instead of being written into the leading system prompt, otherwise
// the system prefix shifts every turn and LLM Prefix Cache never hits.
func TestGate_AssembleRoleplayLorebookInDynamicTailNotSystem(t *testing.T) {
	world := &model.WorldBible{
		Name:        "赛博朋克新东京",
		Genre:       "赛博朋克",
		GlobalRules: "高科技，低生活。",
		Lorebook: []model.LorebookEntry{
			{Name: "黑市情报网", Keys: []string{"酒吧"}, Content: "酒吧地下室藏着黑市情报网。", Priority: 10, Enabled: true},
		},
	}
	sess := model.RPSession{AuthorNote: "保持轻松日常氛围"}
	turns := []model.RPTurn{
		{Role: "assistant", Candidates: []model.RPCandidate{{Content: "雨夜的霓虹映在积水里。", Status: "done"}}},
		{Role: "user", Candidates: []model.RPCandidate{{Content: "我推开酒吧的门", Status: "done"}}},
	}
	msgs := AssembleRoleplay(sess, world, nil, nil, turns, 32768, 1024, "long", "romance", "", "")
	if len(msgs) < 2 {
		t.Fatalf("expected at least 2 messages, got %d", len(msgs))
	}
	// 1) Single leading system message only (existing contract).
	if msgs[0].Role != "system" {
		t.Fatalf("expected leading system message, got %q", msgs[0].Role)
	}
	for i := 1; i < len(msgs); i++ {
		if msgs[i].Role == "system" {
			t.Fatalf("unexpected non-leading system message at index %d", i)
		}
	}
	// 2) Dynamic Lorebook must NOT pollute the system prefix.
	if strings.Contains(msgs[0].Content, "[本轮触发世界书]") || strings.Contains(msgs[0].Content, "黑市情报网") {
		t.Fatalf("dynamic lorebook leaked into system prefix (prefix cache killer): %s", msgs[0].Content)
	}
	// 3) AuthorNote stays in system (existing contract TestAssembleRoleplaySingleSystemAndCleanPrompt).
	if !strings.Contains(msgs[0].Content, "保持轻松日常氛围") {
		t.Fatalf("author note must stay in system prompt")
	}
	// 4) Dynamic Lorebook must be at the tail of the LAST user message.
	last := msgs[len(msgs)-1]
	if last.Role != "user" {
		t.Fatalf("expected last message to be user, got %q", last.Role)
	}
	if !strings.Contains(last.Content, "[本轮触发世界书]") || !strings.Contains(last.Content, "黑市情报网") {
		t.Fatalf("expected lorebook injected at tail of last user message, got: %s", last.Content)
	}
	if !strings.Contains(last.Content, "我推开酒吧的门") {
		t.Fatalf("expected original user content preserved before the dynamic tail: %s", last.Content)
	}
	if strings.Index(last.Content, "我推开酒吧的门") > strings.Index(last.Content, "[本轮触发世界书]") {
		t.Fatalf("dynamic tail must come after the user content: %s", last.Content)
	}
}

// TestGate_AssembleRoleplayNoHeadEvictionBeyondEightTurns guards the removed
// "last 8 turns" head sliding window: with >8 turns in budget, every stored turn must
// remain in the assembled list in chronological order, and the prefix bytes must stay
// stable across consecutive turns (append-only).
func TestGate_AssembleRoleplayNoHeadEvictionBeyondEightTurns(t *testing.T) {
	world := &model.WorldBible{
		Name: "赛博朋克新东京",
		Lorebook: []model.LorebookEntry{
			{Name: "黑市情报网", Keys: []string{"酒吧"}, Content: "酒吧地下室藏着黑市情报网。", Priority: 10, Enabled: true},
			{Name: "警署通缉令", Keys: []string{"通缉"}, Content: "全城张贴着通缉令。", Priority: 5, Enabled: true},
		},
	}
	const total = 14 // well beyond the removed 8-turn head window
	turns := make([]model.RPTurn, 0, total)
	for i := 0; i < total; i++ {
		// Keep the newest turn as a user turn so AssembleRoleplay attaches the dynamic
		// tail to it in place (no extra synthetic user message appended).
		role := "user"
		if i%2 == 1 && i != total-1 {
			role = "assistant"
		}
		content := "历史消息" + string(rune('A'+i)) + "：雨夜霓虹"
		if i == total-1 {
			content += "，我推开酒吧的门"
		}
		turns = append(turns, model.RPTurn{Role: role, Candidates: []model.RPCandidate{{Content: content, Status: "done"}}})
	}
	msgs := AssembleRoleplay(model.RPSession{}, world, nil, nil, turns, 32768, 1024, "long", "", "", "")
	if len(msgs) != total+1 {
		t.Fatalf("expected 1 system + %d history turns = %d msgs, got %d (head eviction regression?)", total, total+1, len(msgs))
	}
	for i := 0; i < total; i++ {
		want := "历史消息" + string(rune('A'+i))
		if !strings.Contains(msgs[i+1].Content, want) {
			t.Fatalf("history turn %d (%s) missing or reordered at index %d: %s", i, want, i+1, msgs[i+1].Content)
		}
	}

	// Prefix stability across consecutive turns: everything except the freshly mutated
	// last user turn must be byte-identical when one more turn is appended.
	nextTurns := append(append([]model.RPTurn{}, turns...), model.RPTurn{
		Role:       "user",
		Candidates: []model.RPCandidate{{Content: "我想打听通缉的事", Status: "done"}},
	})
	nextMsgs := AssembleRoleplay(model.RPSession{}, world, nil, nil, nextTurns, 32768, 1024, "long", "", "", "")
	if nextMsgs[0].Content != msgs[0].Content {
		t.Fatalf("system prefix changed between consecutive turns (dynamic lorebook must not touch system)")
	}
	for i := 0; i < len(msgs)-1; i++ {
		if nextMsgs[i].Role != msgs[i].Role || nextMsgs[i].Content != msgs[i].Content {
			t.Fatalf("prefix message %d shifted between consecutive turns: %q vs %q", i, msgs[i].Content, nextMsgs[i].Content)
		}
	}
	// The new dynamic lorebook hit must appear only at the new tail.
	last := nextMsgs[len(nextMsgs)-1]
	if !strings.Contains(last.Content, "[本轮触发世界书]") || !strings.Contains(last.Content, "警署通缉令") {
		t.Fatalf("expected new lorebook hit at the new last user message tail, got: %s", last.Content)
	}
}

// TestGate_ChapterSpillMaxEntriesEvictsOldest guards the entry-count ceiling of
// the chapter spill store: a long assistant turn can call read_chapter many
// times, and without a cap every chapter body stays resident forever.
func TestGate_ChapterSpillMaxEntriesEvictsOldest(t *testing.T) {
	store := NewBoundedChapterSpillStore(time.Minute, 3, DefaultChapterSpillMaxTotalBytes)
	body := strings.Repeat("剧情段落。", 400) // 2000 bytes, well under the byte caps
	refs := []string{"ch_1", "ch_2", "ch_3", "ch_4", "ch_5"}
	for _, ref := range refs {
		store.Put(ref, body)
		if store.Count() > 3 {
			t.Fatalf("entry cap exceeded after Put(%s): count=%d", ref, store.Count())
		}
	}
	if store.Count() != 3 {
		t.Fatalf("want 3 retained entries, got %d", store.Count())
	}
	// FIFO eviction: the two oldest handles must be gone, the newest must read.
	for _, evicted := range refs[:2] {
		if _, _, ok := store.ReadChunk(evicted, 0, 50); ok {
			t.Fatalf("oldest entry %q must be evicted under maxEntries=3", evicted)
		}
	}
	chunk, _, ok := store.ReadChunk(refs[len(refs)-1], 0, 50)
	if !ok || len([]rune(chunk)) != 50 {
		t.Fatalf("newest entry must remain readable, ok=%v chunkLen=%d", ok, len([]rune(chunk)))
	}
}

// TestGate_ChapterSpillMaxTotalBytesEvictsOldest guards the total-byte ceiling:
// retained bytes must never exceed maxTotalBytes, and accounting must stay exact
// (no drift that would let the map grow unbounded over time).
func TestGate_ChapterSpillMaxTotalBytesEvictsOldest(t *testing.T) {
	const maxTotal = 1000
	store := NewBoundedChapterSpillStore(time.Minute, 64, maxTotal)
	body := strings.Repeat("a", 400)
	for i := 0; i < 6; i++ {
		store.Put(string(rune('A'+i)), body)
		if store.TotalBytes() > maxTotal {
			t.Fatalf("TotalBytes %d exceeded maxTotalBytes %d after Put #%d", store.TotalBytes(), maxTotal, i)
		}
	}
	if store.TotalBytes() != 800 || store.Count() != 2 {
		t.Fatalf("expected 2 x 400B = 800B retained, got bytes=%d count=%d", store.TotalBytes(), store.Count())
	}
	if _, _, ok := store.ReadChunk("A", 0, 10); ok {
		t.Fatalf("oldest entry A must be evicted under maxTotalBytes=%d", maxTotal)
	}
	if _, _, ok := store.ReadChunk("F", 0, 10); !ok {
		t.Fatalf("newest entry F must survive under maxTotalBytes=%d", maxTotal)
	}
	// Overwriting an existing ref must not double-count its bytes.
	store.Put("F", body)
	if store.TotalBytes() != 800 {
		t.Fatalf("overwrite of existing ref must keep totalBytes=800, got %d", store.TotalBytes())
	}
}

// TestGate_ChapterSpillTTLCleanup guards proactive TTL pruning on write/read:
// an expired handle must be reported as expired (never silently served stale),
// and expiring entries must release their byte budget so memory is reclaimed.
func TestGate_ChapterSpillTTLCleanup(t *testing.T) {
	store := NewBoundedChapterSpillStore(20*time.Millisecond, 32, DefaultChapterSpillMaxTotalBytes)
	store.Put("ch_ttl", strings.Repeat("片段", 300))
	if _, _, ok := store.ReadChunk("ch_ttl", 0, 10); !ok {
		t.Fatalf("entry must be readable before TTL expiry")
	}
	time.Sleep(60 * time.Millisecond)

	if store.Count() != 0 || store.TotalBytes() != 0 {
		t.Fatalf("expired entries must be pruned on Count/TotalBytes, got count=%d bytes=%d", store.Count(), store.TotalBytes())
	}
	if _, _, ok := store.ReadChunk("ch_ttl", 0, 10); ok {
		t.Fatalf("expired handle must not be readable (must return ok=false, not stale text)")
	}
	// After expiry the byte budget must be fully reusable (no negative/drifted accounting).
	store.Put("ch_new", strings.Repeat("x", 500))
	if store.TotalBytes() != 500 || store.Count() != 1 {
		t.Fatalf("budget must reset cleanly after TTL prune, got bytes=%d count=%d", store.TotalBytes(), store.Count())
	}
}

func TestEvaluateContextBudgetAndChapterSpill(t *testing.T) {
	b1 := EvaluateContextBudget(64000, 128000, 0, 0.75)
	if b1.ShouldCompact {
		t.Fatalf("50%% should not trigger compact")
	}
	b2 := EvaluateContextBudget(100000, 128000, 1, 0.75)
	if !b2.ShouldCompact {
		t.Fatalf("78%% should trigger compact")
	}

	store := NewChapterSpillStore(time.Minute)
	store.Put("ch_01", strings.Repeat("剧情段落。", 500))
	chunk, hasMore, ok := store.ReadChunk("ch_01", 0, 100)
	if !ok || !hasMore || len([]rune(chunk)) != 100 {
		t.Fatalf("unexpected chunk read: ok=%v hasMore=%v len=%d", ok, hasMore, len([]rune(chunk)))
	}
}
