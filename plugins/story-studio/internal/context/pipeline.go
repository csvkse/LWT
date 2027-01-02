// Package storyctx implements layered prompt assembly, local token estimation,
// Lorebook keyword triggering, and budget-aware history trimming.
package storyctx

import (
	"fmt"
	"sort"
	"strings"
	"unicode/utf8"

	"linuxwebtool.local/story-studio/internal/engine"
	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
)

// EstimateTokens provides a fast zero-dependency token estimate for CJK + Latin text.
func EstimateTokens(s string) int {
	if s == "" {
		return 0
	}
	runes := utf8.RuneCountInString(s)
	bytes := len(s)
	// CJK chars are ~3 bytes in UTF-8 and ~1-1.5 tokens; ASCII is ~4 chars/token.
	if bytes > runes*2 {
		return int(float64(runes)*1.2) + 1
	}
	return (runes / 4) + 1
}

// MatchLorebook scans recentText and returns enabled Lorebook entries whose keys match,
// sorted by priority descending and capped to tokenBudget.
func MatchLorebook(entries []model.LorebookEntry, recentText string, tokenBudget int) []model.LorebookEntry {
	if len(entries) == 0 || strings.TrimSpace(recentText) == "" || tokenBudget <= 0 {
		return nil
	}
	lowerText := strings.ToLower(recentText)
	var matched []model.LorebookEntry
	for _, e := range entries {
		if !e.Enabled || strings.TrimSpace(e.Content) == "" {
			continue
		}
		hit := false
		for _, k := range e.Keys {
			k = strings.TrimSpace(k)
			if k != "" && strings.Contains(lowerText, strings.ToLower(k)) {
				hit = true
				break
			}
		}
		if hit {
			matched = append(matched, e)
		}
	}
	sort.SliceStable(matched, func(i, j int) bool {
		return matched[i].Priority > matched[j].Priority
	})
	var kept []model.LorebookEntry
	used := 0
	for _, e := range matched {
		cost := EstimateTokens(e.Name + ": " + e.Content)
		if used+cost > tokenBudget && len(kept) > 0 {
			break
		}
		kept = append(kept, e)
		used += cost
	}
	return kept
}

// AssembleRoleplay builds the layered OpenAI message list for a roleplay turn.
func AssembleRoleplay(
	sess model.RPSession,
	world *model.WorldBible,
	chars []model.CharacterCard,
	targetChar *model.CharacterCard,
	turns []model.RPTurn,
	contextWindow int,
	maxOutput int,
	lengthPreset string,
	stylePreset string,
	customSystemPrompt string,
	postHistoryInst string,
) []llm.Message {
	if contextWindow <= 0 {
		contextWindow = 32768
	}
	budget := contextWindow - maxOutput - 1024
	if budget < 2048 {
		budget = 2048
	}

	var sys strings.Builder
	sys.WriteString("你正在参与一部互动小说与角色扮演创作。请立足角色设定与当前情境，以自然流畅的文学笔触续写故事，像真实的人一样对话与行动。\n")
	if stPrompt := engine.StatePrompt(engine.NormalizeState(sess.NarrativeState)); stPrompt != "" {
		sys.WriteString(stPrompt + "\n")
	}
	if stratText := engine.ComposeStrategies(sess.ActiveStrategies); stratText != "" {
		sys.WriteString(stratText)
	}
	sys.WriteString("只描写角色自身的言行与心理，不代替玩家决定行动，结尾自然留白、不说教。遇到 [场景推进] 或 [突发事件] 标记时，顺着新局面立刻做出真实、立体的现场反应。\n")
	switch strings.ToLower(strings.TrimSpace(stylePreset)) {
	case "modern":
		sys.WriteString("[文风预设：现代日常] 语言贴近真实生活口语，节奏轻松自然，富有烟火气。\n")
	case "wuxia":
		sys.WriteString("[文风预设：古风仙侠] 措辞典雅克制，带有江湖或古韵意境，但不晦涩做作。\n")
	case "mystery":
		sys.WriteString("[文风预设：悬疑推理] 注重细节伏笔、环境压迫感与微妙的心理博弈。\n")
	case "lightnovel":
		sys.WriteString("[文风预设：轻小说] 互动轻快生动，情绪张力强，富有画面感与吐槽趣味。\n")
	case "romance":
		sys.WriteString("[文风预设：细腻情感 / 慢镜头] 放慢叙事节奏，聚焦当下这一拍（Single Beat），不快进跳过过程。善用「局部特写 + 动态姿势打破 + 半步距离留白」：每轮精选 1~2 处全新细节（都市如锁骨链、肩线、高跟鞋轻点、指尖绕发；古风如广袖皓腕、步摇微颤、团扇半掩、眼波流转），以环境光影与淡香烘托，通过声线起伏、眼神落点与对话潜台词展现克制而极具吸引力的情感拉扯。\n")
	case "charm":
		sys.WriteString("[文风预设：妩媚撩人 / 魅力拉扯] 融合高密度感官修辞与多变情绪反差，写出极具活人感与风情的女性角色：1) 卸架子反差——刻画人前端庄得体、私下慵懒随性的鲜明对比；2) 感官词库与通感用词——自然化用叠词、拟声词及精准感官词（每轮择机点缀 2~3 个，切忌堆砌）：触感如滑腻/温润/柔腻/绵软/莹润，光影如莹白/泛着哑光/玫瑰色/暗纹流转，神态如眼波流转/桃花眼微挑/长睫轻颤/眼尾泛水光/娇慵嗔怪，声线如软糯/低哑/尾音轻挑/裹着蜜糖，花香与烟火气交织；3) 服饰与姿态韵律——以动写美，刻画斜倚、腰肢微折、足弓轻弯、脚尖轻晃、裙摆顺势滑落、发簪下碎发黏在颈侧等鲜活线条；4) 娇媚口语与情绪切换——自然使用「呐～」「嘛」「哼」等软糯尾音，串联「慵懒调侃 → 得意捉弄 → 咬唇轻斥/装可怜撒娇（眸底藏狡黠）」及明面台词与内心小算盘的反差；5) 强互动钩子——用轻快肢体截路、抛出具体诱饵提条件交换，结尾留下让人忍不住接话的催促。\n")
	}
	if strings.TrimSpace(customSystemPrompt) != "" {
		sys.WriteString("\n[用户自定义全局创作指令]\n" + strings.TrimSpace(customSystemPrompt) + "\n")
	}
	switch strings.ToLower(strings.TrimSpace(lengthPreset)) {
	case "short":
		sys.WriteString("[节奏] 简洁自然，约 200~350 字，口语流畅干脆，带少量关键神态与动作细节。\n")
	case "medium":
		sys.WriteString("[节奏] 适中饱满，约 450~700 字，以真实对话为主，辅以贴合情境的感官、神态与环境描写。\n")
	case "epic":
		sys.WriteString("[节奏] 超长电影感沉浸，约 1400~2000 字，放慢时间流速，多段深度展开当下这一拍的环境光影、五感细节、心理活动、微表情与人物对话，严禁快进或草草收尾。\n")
	default:
		sys.WriteString("[节奏] 细腻沉浸，约 800~1200 字，分 3~5 段自然展开当前场景的感官细节、情绪流转与真实互动，避免空洞注水或提前收尾。\n")
	}
	if world != nil {
		sys.WriteString(fmt.Sprintf("\n[世界观：%s (%s)]\n%s\n", world.Name, world.Genre, world.GlobalRules))
	}
	for _, c := range chars {
		sys.WriteString(fmt.Sprintf("\n[角色：%s]\n简介：%s\n性格：%s\n场景：%s\n", c.Name, c.Description, c.Personality, c.Scenario))
		if strings.TrimSpace(c.MesExample) != "" {
			sys.WriteString("对话示例（仅作语气口癖参考，不限制篇幅）：\n" + c.MesExample + "\n")
		}
	}
	if len(chars) > 1 && targetChar != nil {
		sys.WriteString(fmt.Sprintf("\n[当前群聊发言角色] 请以「%s」的身份回复下一轮。\n", targetChar.Name))
	}
	if strings.TrimSpace(sess.PersonaName) != "" {
		sys.WriteString(fmt.Sprintf("\n[玩家身份：%s] %s\n", sess.PersonaName, sess.PersonaDesc))
	}

	// Scan last 3 turns for Lorebook keyword matching.
	var recentBuf strings.Builder
	startScan := len(turns) - 3
	if startScan < 0 {
		startScan = 0
	}
	for _, t := range turns[startScan:] {
		recentBuf.WriteString(t.ActiveContent())
		recentBuf.WriteByte('\n')
	}
	var triggeredLore []string
	if world != nil {
		loreBudget := budget / 5
		matched := MatchLorebook(world.Lorebook, recentBuf.String(), loreBudget)
		for _, e := range matched {
			triggeredLore = append(triggeredLore, fmt.Sprintf("%s: %s", e.Name, e.Content))
		}
	}

	if strings.TrimSpace(sess.RollingSummary) != "" {
		sys.WriteString("\n[前情提要（早期对话摘要）]\n")
		sys.WriteString(sess.RollingSummary)
		sys.WriteByte('\n')
	}
	if strings.TrimSpace(sess.AuthorNote) != "" {
		sys.WriteString("\n[作者/导演注释]\n")
		sys.WriteString(strings.TrimSpace(sess.AuthorNote))
		sys.WriteByte('\n')
	}
	if targetChar != nil && strings.TrimSpace(targetChar.SystemPrompt) != "" {
		sys.WriteString("\n[最高优先级 · 当前角色专属指令（必须严格执行）]\n")
		sys.WriteString(strings.TrimSpace(targetChar.SystemPrompt))
		sys.WriteByte('\n')
	}
	sys.WriteString("\n[真人感与去复读铁律]\n")
	sys.WriteString("1. 禁止动作与意象复读：绝对不要连续两轮重复写相同的小动作或生理反应（如反复写耳根发红、撩碎发、轻笑一声、顿了顿、摆弄同一件物件），每轮必须结合当前场景换全新的具体行为与感官锚点。\n")
	sys.WriteString("2. 鲜活的真人主体性：角色有自己的小脾气、生活节奏、主见与主导欲，不要一味被动附和或动不动就害羞脸红；多用反问、反将一军、提条件、故意逗弄、半真半假的吐槽与情绪反差来拉满互动张力。\n")
	sys.WriteString("3. 具象化魅力与五感烟火气：用具体的环境声响/温度/气味开篇定调，把情感揉进日常琐事与具体物件中；用声线高低与尾音停顿、视线落点、距离进退和衣料光线细节展现魅力，善用「表面镇定、内心反差」的口是心非写法，少用空洞形容词。\n")
	sys.WriteString("4. 电影焦距与氛围张力：段落遵循「环境光影/声响起景 → 中景动作与对话 → 关键句前切极近微表情特写 → 留白钩子收尾」的节奏；在合适情境可自然带入半公开环境动静（门外脚步、窗外声响）营造压低声音的微妙紧张感，转场时用简短五感画面自然衔接。\n")
	if strings.TrimSpace(postHistoryInst) != "" {
		sys.WriteString("\n[补充创作指引]\n")
		sys.WriteString(strings.TrimSpace(postHistoryInst))
		sys.WriteByte('\n')
	} else {
		switch strings.ToLower(strings.TrimSpace(stylePreset)) {
		case "charm":
			sys.WriteString("\n[收尾同向引导] 顺着妩媚撩人与角色魅力自然展开，注重具象姿态、近距离眼神与鲜活口语互动，不要端着架子。\n")
		case "romance":
			sys.WriteString("\n[收尾同向引导] 保持慢镜头沉浸感，用具体动作、光影与对话潜台词推进当下这一拍，不要快进跳过过程。\n")
		case "wuxia":
			sys.WriteString("\n[收尾同向引导] 保持古风韵味与江湖人物风骨，措辞自然凝练、留有余韵。\n")
		case "mystery":
			sys.WriteString("\n[收尾同向引导] 注重细节伏笔、环境压迫感与微妙的心理博弈，自然留白。\n")
		}
	}

	sysMsg := llm.Message{Role: "system", Content: sys.String()}
	used := EstimateTokens(sysMsg.Content)

	// Keep all turns after SummaryUptoTurn as Append-Only history (no 8-turn head eviction)
	// so LLM Prompt Prefix Cache remains valid until RollingSummary advances SummaryUptoTurn.
	startTurn := sess.SummaryUptoTurn
	if startTurn < 0 {
		startTurn = 0
	}
	if startTurn > len(turns) {
		startTurn = len(turns)
	}
	activeTurns := turns[startTurn:]

	// Keep most recent turns within remaining token budget.
	// Note: keep a single leading system message for maximum compatibility and lower false-positive refusal rates.
	var selected []llm.Message
	for i := len(activeTurns) - 1; i >= 0; i-- {
		t := activeTurns[i]
		if t.ActiveStatus() == "refused" {
			continue
		}
		content := t.ActiveContent()
		if strings.TrimSpace(content) == "" {
			continue
		}
		role := t.Role
		if role == "system" {
			content = "[场景推进] " + content
			role = "user"
		} else if role == "assistant" && len(chars) > 1 && t.SpeakerName != "" {
			content = fmt.Sprintf("[%s]: %s", t.SpeakerName, content)
		}
		if role != "user" && role != "assistant" {
			role = "user"
		}
		cost := EstimateTokens(content)
		if used+cost > budget && len(selected) > 0 {
			break
		}
		used += cost
		selected = append(selected, llm.Message{Role: role, Content: content})
	}
	// Reverse selected to chronological order.
	for i, j := 0, len(selected)-1; i < j; i, j = i+1, j-1 {
		selected[i], selected[j] = selected[j], selected[i]
	}

	// Append a lightweight length/pacing anchor to the final user turn (keeping single leading system message).
	var anchor string
	switch strings.ToLower(strings.TrimSpace(lengthPreset)) {
	case "short":
		anchor = "\n\n[篇幅锚点：请写出 1~2 段简洁自然的回复，约 200~300 字]"
	case "medium":
		anchor = "\n\n[篇幅锚点：请分 3 个自然段充分展开环境、动作神态、心理与对话，篇幅严格不少于 420 字]"
	case "epic":
		anchor = "\n\n[篇幅锚点：请分 6~8 个自然段深度展开当下这一拍的电影感五感细节、体态动作、内心独白与对话，篇幅严格不少于 1300 字]"
	default: // long
		anchor = "\n\n[篇幅锚点：请分 4~5 个自然段细致展开光影环境、外貌体态特写、内心戏与真实对话，篇幅严格不少于 750 字]"
	}
	if len(selected) > 0 && selected[len(selected)-1].Role == "user" {
		selected[len(selected)-1].Content = AppendDynamicTail(selected[len(selected)-1].Content+anchor, DynamicTailPayload{
			TriggeredLorebook: triggeredLore,
		})
	} else {
		selected = append(selected, llm.Message{
			Role: "user",
			Content: AppendDynamicTail("请顺着当前剧情继续演绎。"+anchor, DynamicTailPayload{
				TriggeredLorebook: triggeredLore,
			}),
		})
	}

	msgs := make([]llm.Message, 0, len(selected)+1)
	msgs = append(msgs, sysMsg)
	msgs = append(msgs, selected...)
	if sess.ShowStatusPanel && len(msgs) > 1 {
		const statusHint = "\n\n[请在正文结束后另起一行附带状态栏：<status>\n角色名：...\n位置：...\n状态：...\n内心：...\n</status>]"
		last := &msgs[len(msgs)-1]
		if last.Role == "user" {
			last.Content += statusHint
		} else {
			msgs = append(msgs, llm.Message{Role: "user", Content: strings.TrimSpace(statusHint)})
		}
	}
	return msgs
}

// AssembleNovelOutline builds prompt messages for generating a novel outline.
func AssembleNovelOutline(proj model.NovelProject, world *model.WorldBible, chars []model.CharacterCard, instruction string) []llm.Message {
	var sys strings.Builder
	sys.WriteString("你是一位专业的小说架构师。请根据作品设定生成结构清晰、节奏紧凑、伏笔合理的小说总纲与分章规划（Markdown 格式）。\n")
	if world != nil {
		sys.WriteString(fmt.Sprintf("\n[世界观：%s (%s)]\n%s\n", world.Name, world.Genre, world.GlobalRules))
	}
	for _, c := range chars {
		sys.WriteString(fmt.Sprintf("\n[主要角色：%s]\n%s\n性格：%s\n", c.Name, c.Description, c.Personality))
	}
	user := fmt.Sprintf("作品标题：《%s》\n核心脑洞/简介：%s\n文风要求：%s\n", proj.Title, proj.Premise, proj.StyleGuide)
	if strings.TrimSpace(instruction) != "" {
		user += "\n补充要求：" + instruction
	}
	return []llm.Message{
		{Role: "system", Content: sys.String()},
		{Role: "user", Content: user},
	}
}

// AssembleNovelChapter builds prompt messages for generating or continuing a chapter.
func AssembleNovelChapter(
	proj model.NovelProject,
	world *model.WorldBible,
	chars []model.CharacterCard,
	prevSummaries []string,
	ch model.NovelChapter,
	mode string, // "generate" | "continue"
	targetWords int,
	instruction string,
) []llm.Message {
	if targetWords <= 0 {
		targetWords = 2000
	}
	var sys strings.Builder
	sys.WriteString("你是一位文笔细腻、擅长叙事节奏的小说作家。请严格遵循世界观、人物性格与文风要求进行正文创作，直接输出小说正文，不要输出多余寒暄。\n")
	sys.WriteString(fmt.Sprintf("[篇幅与描写要求] 目标篇幅约 %d 字。请通过具体场景、感官细节、动作神态、心理活动与人物对话充分展开剧情，严禁大纲式概括或快进跳过冲突。\n", targetWords))
	if strings.TrimSpace(proj.StyleGuide) != "" {
		sys.WriteString("\n[文风指南]\n" + proj.StyleGuide + "\n")
	}
	if world != nil {
		sys.WriteString(fmt.Sprintf("\n[世界观：%s]\n%s\n", world.Name, world.GlobalRules))
		scanText := ch.Title + "\n" + ch.BeatSheet + "\n" + ch.ContentMD
		for _, e := range MatchLorebook(world.Lorebook, scanText, 2048) {
			sys.WriteString(fmt.Sprintf("- [世界书:%s] %s\n", e.Name, e.Content))
		}
	}
	for _, c := range chars {
		sys.WriteString(fmt.Sprintf("\n[角色：%s] %s（性格：%s）\n", c.Name, c.Description, c.Personality))
	}
	if strings.TrimSpace(proj.OutlineMD) != "" {
		sys.WriteString("\n[作品总纲]\n" + proj.OutlineMD + "\n")
	}
	if len(prevSummaries) > 0 {
		sys.WriteString("\n[前情提要]\n" + strings.Join(prevSummaries, "\n") + "\n")
	}

	var user strings.Builder
	user.WriteString(fmt.Sprintf("当前章节：第 %d 章 %s\n", ch.ChapterNo, ch.Title))
	if strings.TrimSpace(ch.BeatSheet) != "" {
		user.WriteString("本章细纲/节拍：\n" + ch.BeatSheet + "\n")
	}
	if mode == "continue" && strings.TrimSpace(ch.ContentMD) != "" {
		tail := ch.ContentMD
		if len(tail) > 4000 {
			tail = tail[len(tail)-4000:]
		}
		user.WriteString("\n已有正文末尾：\n" + tail + "\n\n请紧接上文自然续写，充分展开场景与对话细节。")
	} else {
		user.WriteString(fmt.Sprintf("\n请根据细纲撰写本章完整正文，分多段充分展开场景、感官细节、心理与人物对话，篇幅尽量达到 %d 字左右，不要提前草草收尾。", targetWords))
	}
	if strings.TrimSpace(instruction) != "" {
		user.WriteString("\n额外指令：" + instruction)
	}
	return []llm.Message{
		{Role: "system", Content: sys.String()},
		{Role: "user", Content: user.String()},
	}
}

// AssembleNovelRewrite builds prompt messages for rewriting/expanding a selected excerpt.
func AssembleNovelRewrite(proj model.NovelProject, ch model.NovelChapter, selectedText, action, instruction string) []llm.Message {
	sys := "你是资深小说编辑。请严格按指令改写/扩写/润色用户选中的小说片段，保持上下文语境与人称一致。只输出替换后的片段文本，不要附加解释。"
	if strings.TrimSpace(proj.StyleGuide) != "" {
		sys += "\n文风要求：" + proj.StyleGuide
	}
	user := fmt.Sprintf("操作类型：%s\n额外指令：%s\n\n待处理片段：\n%s", action, instruction, selectedText)
	return []llm.Message{
		{Role: "system", Content: sys},
		{Role: "user", Content: user},
	}
}

// ChapterRewriteOptions configures Prefix-Cache-friendly full-chapter rewrite prompt assembly.
type ChapterRewriteOptions struct {
	PrevSummaries       []string
	PrevTail            string
	NextHead            string
	UseNextAnchor       bool
	Presets             []string
	PreserveConstraints string
	Instruction         string
	TargetWords         int
}

var rewritePresetGuides = map[string]string{
	model.RewritePresetPolishProse:   "文笔润色 / 去 AI 味：保留全部情节与对白骨架，消除模板腔与说教感，增强五感描写与具象动作。",
	model.RewritePresetPacingTighten: "紧凑节奏 / 精简注水：压缩重复内心独白与无效过场，拉高冲突密度与叙事推进效率。",
	model.RewritePresetExpandScene:   "细节扩写 / 电影感展开：放慢关键节拍，充实环境光影、肢体动作、心理暗流与微表情。",
	model.RewritePresetShiftPOV:      "视角转换：按要求切换叙事视角（如第一人称与第三人称有限视角互转），严格维护信息差与称谓一致。",
	model.RewritePresetDialogueVivid: "对白重塑：结合人物性格强化口癖、潜台词与性格反差，用对话推动冲突。",
	model.RewritePresetPlotRevision:  "剧情重构：严格按照本章细纲与修改指令重构剧情走向，同时自然对齐前后文衔接锚点。",
}

// NormalizeRewritePresets trims, deduplicates, and canonicalizes rewrite preset identifiers.
func NormalizeRewritePresets(presets []string) []string {
	if len(presets) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(presets))
	out := make([]string, 0, len(presets))
	for _, raw := range presets {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		key := strings.ToLower(s)
		if _, ok := rewritePresetGuides[key]; ok {
			s = key
		}
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, s)
	}
	return out
}

// FormatRewritePresets renders rewrite dimension presets into structured prompt guidance.
func FormatRewritePresets(presets []string) string {
	norm := NormalizeRewritePresets(presets)
	if len(norm) == 0 {
		return ""
	}
	lines := make([]string, 0, len(norm))
	for _, p := range norm {
		if guide, ok := rewritePresetGuides[strings.ToLower(p)]; ok {
			lines = append(lines, fmt.Sprintf("- %s：%s", p, guide))
		} else {
			lines = append(lines, "- "+p)
		}
	}
	return strings.Join(lines, "\n")
}

// AssembleNovelChapterRewrite builds Prefix-Cache-friendly prompt messages for
// full-chapter rewriting. Fixed book-wide settings stay byte-stable in the
// system prefix, while original chapter text, preserve constraints, rewrite
// presets, previous/next chapter anchors, and matched Lorebook entries are
// placed in the dynamic user message.
func AssembleNovelChapterRewrite(
	proj model.NovelProject,
	world *model.WorldBible,
	chars []model.CharacterCard,
	ch model.NovelChapter,
	opts ChapterRewriteOptions,
) []llm.Message {
	var sys strings.Builder
	sys.WriteString("你是一位资深小说作家与精修编辑。请根据全书固定设定、本章细纲、重写维度、保留约束与前后章衔接锚点，对指定章节进行整章重写。\n")
	sys.WriteString("[重写铁律]\n")
	sys.WriteString("1. 直接输出重写后的完整章节正文，严禁输出任何解释、说明、寒暄或修改清单。\n")
	sys.WriteString("2. 严格遵守【保留约束】，不得删除、弱化或篡改任何要求保留的关键剧情、道具、线索、对白或伏笔。\n")
	sys.WriteString("3. 严格保持世界观、人物性格、称谓与文风一致；如提供前后章衔接锚点，必须使本章首尾自然承接。\n")
	sys.WriteString("4. 通过具体场景、感官细节、动作神态与人物对白充分展开正文，严禁大纲式概括或草草收尾。\n")

	if s := strings.TrimSpace(proj.StyleGuide); s != "" {
		sys.WriteString("\n[作品文风指南]\n" + s + "\n")
	}
	if world != nil {
		if g := strings.TrimSpace(world.Genre); g != "" {
			sys.WriteString(fmt.Sprintf("\n[世界观设定：%s (%s)]\n%s\n", world.Name, g, world.GlobalRules))
		} else {
			sys.WriteString(fmt.Sprintf("\n[世界观设定：%s]\n%s\n", world.Name, world.GlobalRules))
		}
	}
	if len(chars) > 0 {
		sys.WriteString("\n[核心人物表]\n")
		for _, c := range chars {
			sys.WriteString(fmt.Sprintf("- %s：%s（性格：%s）\n", c.Name, c.Description, c.Personality))
		}
	}
	if s := strings.TrimSpace(proj.Bible); s != "" {
		sys.WriteString("\n[本书设定与伏笔]\n" + s + "\n")
	}
	if s := strings.TrimSpace(proj.OutlineMD); s != "" {
		sys.WriteString("\n[作品总纲]\n" + s + "\n")
	}

	var user strings.Builder
	if len(opts.PrevSummaries) > 0 {
		summaries := make([]string, 0, len(opts.PrevSummaries))
		for _, s := range opts.PrevSummaries {
			if trimmed := strings.TrimSpace(s); trimmed != "" {
				summaries = append(summaries, trimmed)
			}
		}
		if len(summaries) > 12 {
			summaries = summaries[len(summaries)-12:]
		}
		if len(summaries) > 0 {
			user.WriteString("[前文剧情摘要窗口]\n")
			user.WriteString(strings.Join(summaries, "\n"))
			user.WriteString("\n\n")
		}
	}

	if prevTail := strings.TrimSpace(opts.PrevTail); prevTail != "" {
		user.WriteString("[上一章末尾衔接段]\n")
		user.WriteString("请确保重写后的本章开头在时间、地点、动作与情绪上自然承接以下上章结尾：\n")
		user.WriteString(prevTail)
		user.WriteString("\n\n")
	}

	if opts.UseNextAnchor {
		if nextHead := strings.TrimSpace(opts.NextHead); nextHead != "" {
			user.WriteString("[下一章开头衔接锚点]\n")
			user.WriteString("请确保重写后的本章结尾自然过渡至以下下章开头场景，避免情节或时空断层：\n")
			user.WriteString(nextHead)
			user.WriteString("\n\n")
		}
	}

	user.WriteString("[本章信息]\n")
	if vol := strings.TrimSpace(ch.Volume); vol != "" {
		user.WriteString(fmt.Sprintf("当前章节：第 %d 章 %s（卷：%s）\n", ch.ChapterNo, ch.Title, vol))
	} else {
		user.WriteString(fmt.Sprintf("当前章节：第 %d 章 %s\n", ch.ChapterNo, ch.Title))
	}
	if beat := strings.TrimSpace(ch.BeatSheet); beat != "" {
		user.WriteString("本章细纲/节拍：\n" + beat + "\n")
	}
	if opts.TargetWords > 0 {
		user.WriteString(fmt.Sprintf("目标篇幅：约 %d 字\n", opts.TargetWords))
	}

	if formatted := FormatRewritePresets(opts.Presets); formatted != "" {
		user.WriteString("\n[重写维度预设]\n" + formatted + "\n")
	}
	if constraints := strings.TrimSpace(opts.PreserveConstraints); constraints != "" {
		user.WriteString("\n[保留约束（必须严格遵守，不得遗漏或篡改）]\n" + constraints + "\n")
	}
	if inst := strings.TrimSpace(opts.Instruction); inst != "" {
		user.WriteString("\n[单章重写指令]\n" + inst + "\n")
	}

	user.WriteString("\n[待重写原章正文]\n")
	user.WriteString(ch.ContentMD)
	user.WriteString("\n\n请严格遵循上述设定、重写维度、保留约束与前后衔接要求，直接输出重写后的完整本章正文。")

	userPrompt := user.String()
	if world != nil && len(world.Lorebook) > 0 {
		scanText := ch.Title + "\n" + ch.BeatSheet + "\n" + ch.ContentMD + "\n" + opts.Instruction + "\n" + opts.PreserveConstraints
		matched := MatchLorebook(world.Lorebook, scanText, 2048)
		if len(matched) > 0 {
			loreItems := make([]string, 0, len(matched))
			for _, e := range matched {
				loreItems = append(loreItems, fmt.Sprintf("[世界书:%s] %s", e.Name, e.Content))
			}
			userPrompt = AppendDynamicTail(userPrompt, DynamicTailPayload{
				TriggeredLorebook: loreItems,
			})
		}
	}

	return []llm.Message{
		{Role: "system", Content: sys.String()},
		{Role: "user", Content: userPrompt},
	}
}
