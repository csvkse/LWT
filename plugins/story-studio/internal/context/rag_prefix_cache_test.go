package storyctx

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"

	"linuxwebtool.local/story-studio/internal/llm"
)

func TestAppendDynamicTailRAGPreservesPrefixCache(t *testing.T) {
	sys := AssembleStaticSystemPrompt(StaticPrefixPayload{
		WorldSetting:  "大唐长安，坊市分明。",
		CharacterCard: "沈砚，冷峻断案官。",
		WritingRules:  "保持古风克制叙事。",
	})
	history := []llm.Message{
		{Role: "user", Content: "昨夜西市发生何事？"},
		{Role: "assistant", Content: "胡商货栈失窃，留下一枚玄铁令牌。"},
	}

	withoutRAG := BuildAppendOnlyMessages(sys, "早期摘要", history, llm.Message{
		Role:    "user",
		Content: AppendDynamicTail("我检查令牌背面的纹路。", DynamicTailPayload{TriggeredLorebook: []string{"玄铁令：禁军密物"}}),
	})
	withRAG := BuildAppendOnlyMessages(sys, "早期摘要", history, llm.Message{
		Role: "user",
		Content: AppendDynamicTail("我检查令牌背面的纹路。", DynamicTailPayload{
			TriggeredLorebook: []string{"玄铁令：禁军密物"},
			RetrievedMemories: []string{"[设定考据]《兵器谱》：玄铁令牌仅由左羽林卫统领签发。"},
		}),
	})

	if len(withoutRAG) != len(withRAG) {
		t.Fatalf("message count changed: %d vs %d", len(withoutRAG), len(withRAG))
	}
	// All messages prior to the final user turn must be byte-for-byte identical.
	for i := 0; i < len(withoutRAG)-1; i++ {
		h1 := sha256.Sum256([]byte(withoutRAG[i].Role + ":" + withoutRAG[i].Content))
		h2 := sha256.Sum256([]byte(withRAG[i].Role + ":" + withRAG[i].Content))
		if hex.EncodeToString(h1[:]) != hex.EncodeToString(h2[:]) {
			t.Fatalf("prefix message %d mutated after injecting RAG memories", i)
		}
	}
	last := withRAG[len(withRAG)-1].Content
	if !strings.Contains(last, "[相关记忆与参考资料]") || !strings.Contains(last, "左羽林卫") {
		t.Fatalf("expected retrieved memories in dynamic tail, got: %s", last)
	}
}
