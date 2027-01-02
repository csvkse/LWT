package storyctx

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"

	"linuxwebtool.local/story-studio/internal/model"
)

func TestAssembleNovelChapterRewrite_PrefixCacheAndDynamicTail(t *testing.T) {
	proj := model.NovelProject{
		Title:      "雾港疑案",
		StyleGuide: "克制冷峻的悬疑写实笔触，避免抒情套话。",
		Bible:      "核心伏笔：青铜怀表背面刻有港口灯塔经纬度。",
		OutlineMD:  "第一卷：雾夜失踪案；第二卷：灯塔真相。",
	}
	world := &model.WorldBible{
		Name:        "旧雾港",
		Genre:       "悬疑推理",
		GlobalRules: "终年海雾弥漫，潮汐时刻决定所有船只进出。",
		Lorebook: []model.LorebookEntry{
			{
				ID:       "lb1",
				Name:     "青铜怀表",
				Keys:     []string{"怀表", "密信"},
				Content:  "每逢大潮子时，表盖内侧会显露隐形墨水。",
				Priority: 10,
				Enabled:  true,
			},
		},
	}
	chars := []model.CharacterCard{
		{Name: "沈砚", Description: "海事调查官", Personality: "冷静多疑"},
		{Name: "林霜", Description: "档案管理员", Personality: "敏锐果敢"},
	}

	ch2 := model.NovelChapter{
		ID:        "ch_2",
		ChapterNo: 2,
		Volume:    "第一卷 雾夜",
		Title:     "密信惊变",
		BeatSheet: "林霜在档案馆发现密信，沈砚察觉监视者逼近。",
		ContentMD: "旧章正文：林霜翻开泛黄的账册，夹页中滑落一封密封的密信与一块怀表。",
	}
	msgsWithAnchor := AssembleNovelChapterRewrite(proj, world, chars, ch2, ChapterRewriteOptions{
		PrevSummaries:       []string{"第1章 沈砚深夜抵达雾港码头。"},
		PrevTail:            "第1章末尾：潮水拍击石阶，沈砚推开了档案馆沉重的铁门。",
		NextHead:            "第3章开头：黎明破晓时，警笛声撕裂了港口浓雾。",
		UseNextAnchor:       true,
		Presets:             []string{model.RewritePresetPolishProse, model.RewritePresetDialogueVivid},
		PreserveConstraints: "必须保留林霜发现密信的桥段，以及末尾窗外出现人影的悬念。",
		Instruction:         "加强雨声与灯光细节，压缩多余解释。",
		TargetWords:         2800,
	})

	if len(msgsWithAnchor) != 2 {
		t.Fatalf("expected 2 messages, got %d", len(msgsWithAnchor))
	}
	sysContent := msgsWithAnchor[0].Content
	userContent := msgsWithAnchor[1].Content

	// Fixed book-wide settings must live in system prefix.
	for _, want := range []string{
		proj.StyleGuide,
		world.Name,
		world.GlobalRules,
		"沈砚",
		"林霜",
		proj.Bible,
		proj.OutlineMD,
	} {
		if !strings.Contains(sysContent, want) {
			t.Errorf("system prompt missing fixed book setting %q", want)
		}
	}
	// Per-chapter dynamic inputs must NOT pollute system prefix.
	for _, forbid := range []string{
		"旧章正文",
		"第1章末尾",
		"第3章开头",
		"必须保留林霜发现密信",
		"polish_prose",
		"每逢大潮子时",
	} {
		if strings.Contains(sysContent, forbid) {
			t.Errorf("system prompt must stay static, unexpectedly contained %q", forbid)
		}
	}

	// Dynamic user message must contain all chapter-specific rewrite inputs + Lorebook tail.
	for _, want := range []string{
		"第1章 沈砚深夜抵达雾港码头",
		"第1章末尾：潮水拍击石阶",
		"第3章开头：黎明破晓时",
		"第一卷 雾夜",
		"密信惊变",
		"2800",
		"polish_prose",
		"dialogue_vivid",
		"必须保留林霜发现密信",
		"加强雨声与灯光细节",
		ch2.ContentMD,
		"[本轮触发世界书]",
		"每逢大潮子时",
	} {
		if !strings.Contains(userContent, want) {
			t.Errorf("user prompt missing expected dynamic field %q", want)
		}
	}

	// Chapter 3 with different options + UseNextAnchor=false + RAG injection must keep byte-identical system prefix.
	ch3 := model.NovelChapter{
		ID:        "ch_3",
		ChapterNo: 3,
		Title:     "黎明追缉",
		ContentMD: "旧章3正文：警笛声响起。",
	}
	msgsWithoutAnchor := AssembleNovelChapterRewrite(proj, world, chars, ch3, ChapterRewriteOptions{
		PrevTail:            "第2章末尾：窗外黑影一闪而逝。",
		NextHead:            "第4章开头：不应出现的锚点内容。",
		UseNextAnchor:       false,
		Presets:             []string{model.RewritePresetPacingTighten},
		PreserveConstraints: "保留码头追逐戏。",
	})
	msgsWithRAG := InjectRAGMemoriesIntoMessages(msgsWithoutAnchor, []string{
		"[设定考据]《雾港志》：北岸灯塔建于1923年。",
	})

	hash := func(s string) string {
		sum := sha256.Sum256([]byte(s))
		return hex.EncodeToString(sum[:])
	}
	if hash(msgsWithAnchor[0].Content) != hash(msgsWithoutAnchor[0].Content) {
		t.Fatalf("system prefix changed across chapters, breaking Prefix Cache")
	}
	if hash(msgsWithAnchor[0].Content) != hash(msgsWithRAG[0].Content) {
		t.Fatalf("system prefix changed after RAG injection, breaking Prefix Cache")
	}
	if strings.Contains(msgsWithoutAnchor[1].Content, "不应出现的锚点内容") {
		t.Fatalf("nextHead leaked into user prompt when UseNextAnchor=false")
	}
	if !strings.Contains(msgsWithRAG[1].Content, "北岸灯塔建于1923年") {
		t.Fatalf("expected RAG memory in user dynamic tail")
	}
}

func TestNormalizeAndFormatRewritePresets(t *testing.T) {
	norm := NormalizeRewritePresets([]string{" Polish_Prose ", "dialogue_vivid", "polish_prose", "", "自定义节奏"})
	if len(norm) != 3 {
		t.Fatalf("expected 3 normalized presets, got %v", norm)
	}
	if norm[0] != model.RewritePresetPolishProse || norm[1] != model.RewritePresetDialogueVivid || norm[2] != "自定义节奏" {
		t.Fatalf("unexpected normalized presets: %v", norm)
	}
	formatted := FormatRewritePresets(norm)
	for _, want := range []string{"polish_prose", "去 AI 味", "dialogue_vivid", "对白重塑", "自定义节奏"} {
		if !strings.Contains(formatted, want) {
			t.Errorf("formatted presets missing %q: %s", want, formatted)
		}
	}
}
