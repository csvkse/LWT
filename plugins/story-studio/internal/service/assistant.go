package service

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	storyctx "linuxwebtool.local/story-studio/internal/context"
	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/store"
)

type assistantRawReply struct {
	Answer   string `json:"answer"`
	ToolCall *struct {
		Name string         `json:"name"`
		Args map[string]any `json:"args"`
	} `json:"tool_call,omitempty"`
	Edits []struct {
		TargetKind string `json:"target_kind"` // "novel_project" | "novel_chapter" | "character_card" | "world_bible"
		TargetID   string `json:"target_id"`
		Field      string `json:"field"`
		OldText    string `json:"old_text,omitempty"` // optional: exact local patch replacement
		Value      string `json:"value"`
	} `json:"edits"`
}

// BuildAssistantContext implements ContextBudgetStrategy:
// automatically injects prior chapters' summaries/excerpts (chapters 1..N-1) when focusing chapter N,
// plus novel metadata, cast, and explicitly mounted characters/worlds.
func (s *Service) BuildAssistantContext(ref store.AssistantContextRef) (string, error) {
	var b strings.Builder

	if ref.NovelID != "" {
		d, err := s.Store.GetNovel(ref.NovelID)
		if err != nil {
			return "", err
		}
		world, chars, _, _ := s.novelSources(d.Project)
		fmt.Fprintf(&b, "【当前小说】ID=%s 标题=《%s》\n简介：%s\n文风：%s\n设定/素材：%s\n总纲：%s\n",
			d.Project.ID, d.Project.Title, d.Project.Premise, d.Project.StyleGuide, d.Project.Bible, d.Project.OutlineMD)
		if world != nil {
			fmt.Fprintf(&b, "【本书世界观】ID=%s 名称=%s 规则=%s\n", world.ID, world.Name, world.GlobalRules)
		}
		if len(chars) > 0 {
			b.WriteString("【本书人物】\n")
			for _, c := range chars {
				fmt.Fprintf(&b, "- ID=%s 姓名=%s 简介=%s 性格=%s\n", c.ID, c.Name, c.Description, c.Personality)
			}
		}

		focusNo := 0
		focusIdx := -1
		if ref.ChapterID != "" {
			for i, ch := range d.Chapters {
				if ch.ID == ref.ChapterID {
					focusNo = ch.ChapterNo
					focusIdx = i
					break
				}
			}
		}

		// Automatic prior-chapter recap (eliminates blind-spot on empty new chapters).
		// For long novels (>60 chapters), apply focal-window truncation (first 10 +
		// current +/- 15 + last 10) to avoid overflowing the assistant context window.
		if len(d.Chapters) > 0 {
			mask, truncated := focalChapterMask(len(d.Chapters), focusIdx)
			if truncated {
				fmt.Fprintf(&b, "【章节目录与前情提要】（全书共%d章，已启用焦点窗口截断：展示前10章 + 当前章前后各15章 + 末10章；省略章节请使用 grep_novel / read_chapter 按需读取）\n", len(d.Chapters))
			} else {
				b.WriteString("【章节目录与前情提要】\n")
			}
			for i := 0; i < len(d.Chapters); i++ {
				if truncated && !mask[i] {
					j := i
					for j+1 < len(d.Chapters) && !mask[j+1] {
						j++
					}
					b.WriteString(formatFocalOmissionNote(d.Chapters, i, j))
					i = j
					continue
				}
				ch := d.Chapters[i]
				if ref.ChapterID != "" && ch.ID == ref.ChapterID {
					fmt.Fprintf(&b, ">>> [当前聚焦章节] ID=%s 第%d章《%s》\n细纲：%s\n摘要：%s\n正文：%s\n",
						ch.ID, ch.ChapterNo, ch.Title, ch.BeatSheet, ch.Summary, trimRunes(ch.ContentMD, 3000))
					continue
				}
				if focusNo > 0 && ch.ChapterNo > focusNo {
					fmt.Fprintf(&b, "- ID=%s 第%d章《%s》（后续章节，仅供参考目录）\n", ch.ID, ch.ChapterNo, ch.Title)
					continue
				}
				recap := strings.TrimSpace(ch.Summary)
				if recap == "" {
					recap = headTailRunes(ch.ContentMD, 160)
				}
				if recap == "" {
					recap = strings.TrimSpace(ch.BeatSheet)
				}
				fmt.Fprintf(&b, "- ID=%s 第%d章《%s》[正文%d字] 前情：%s\n", ch.ID, ch.ChapterNo, ch.Title, len([]rune(strings.TrimSpace(ch.ContentMD))), recap)
			}
		}
	}

	if len(ref.CharacterIDs) > 0 {
		b.WriteString("【显式挂载的共享角色卡】\n")
		for _, cid := range ref.CharacterIDs {
			if c, err := s.Store.GetCharacter(cid); err == nil {
				fmt.Fprintf(&b, "- ID=%s 姓名=%s 简介=%s 性格=%s 场景=%s\n",
					c.ID, c.Name, c.Description, c.Personality, c.Scenario)
			}
		}
	}

	if len(ref.WorldIDs) > 0 {
		b.WriteString("【显式挂载的共享世界观】\n")
		for _, wid := range ref.WorldIDs {
			if w, err := s.Store.GetWorld(wid); err == nil {
				fmt.Fprintf(&b, "- ID=%s 名称=%s 规则=%s\n", w.ID, w.Name, w.GlobalRules)
			}
		}
	}

	if len(ref.RPSessionIDs) > 0 {
		b.WriteString("【显式挂载的 RP 试演片段（仅供取材参考）】\n")
		for _, sid := range ref.RPSessionIDs {
			if detail, err := s.Store.GetRPSession(sid); err == nil {
				fmt.Fprintf(&b, "会话《%s》最近回合：\n", detail.Session.Title)
				turns := detail.Turns
				if len(turns) > 6 {
					turns = turns[len(turns)-6:]
				}
				for _, t := range turns {
					speaker := t.SpeakerName
					if speaker == "" {
						speaker = t.Role
					}
					fmt.Fprintf(&b, "  [%s] %s\n", speaker, trimRunes(t.ActiveContent(), 240))
				}
			}
		}
	}

	if b.Len() == 0 {
		b.WriteString("（当前未挂载特定作品或设定，请先回答通用创作问题，或提示作者在上方选择作品/角色卡。）\n")
	}
	return b.String(), nil
}

func trimRunes(s string, maxLen int) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) <= maxLen {
		return string(r)
	}
	return string(r[:maxLen]) + "…"
}

func headTailRunes(s string, half int) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) == 0 {
		return ""
	}
	if len(r) <= half*2 {
		return string(r)
	}
	return string(r[:half]) + " … " + string(r[len(r)-half:])
}

// AssistantTurn runs one unified assistant turn without attachments (backward-compatible wrapper).
func (s *Service) AssistantTurn(ctx context.Context, sess store.AssistantSession, userInput string, ref store.AssistantContextRef, onDelta func(string) error) (store.AssistantSession, store.AssistantMessage, error) {
	return s.AssistantTurnWithAttachments(ctx, sess, userInput, ref, nil, onDelta)
}

// AssistantTurnWithAttachments runs one unified assistant turn with optional uploaded attachments,
// dynamic agent config limits, usage tracking, and automatic non-destructive compaction.
func (s *Service) AssistantTurnWithAttachments(ctx context.Context, sess store.AssistantSession, userInput string, ref store.AssistantContextRef, attachmentIDs []string, onDelta func(string) error) (store.AssistantSession, store.AssistantMessage, error) {
	return s.AssistantTurnStream(ctx, sess, userInput, ref, attachmentIDs, AssistantStreamCallbacks{OnDelta: onDelta})
}

// AssistantTurnStream runs one unified assistant turn with structured streaming callbacks
// (clean unescaped answer deltas + tool/progress status updates).
func (s *Service) AssistantTurnStream(ctx context.Context, sess store.AssistantSession, userInput string, ref store.AssistantContextRef, attachmentIDs []string, cb AssistantStreamCallbacks) (store.AssistantSession, store.AssistantMessage, error) {
	userInput = strings.TrimSpace(userInput)
	if userInput == "" && len(attachmentIDs) == 0 {
		return sess, store.AssistantMessage{}, errors.New("invalid: 请输入对话内容")
	}
	if userInput == "" {
		userInput = "请结合我上传的附件内容进行分析或提供创作建议。"
	}
	cfg, _ := s.Store.GetSettings()
	cfg.NormalizeAgentSettings()

	sess.Context = ref
	ctxText, err := s.BuildAssistantContext(ref)
	if err != nil {
		return sess, store.AssistantMessage{}, err
	}
	if atQueries := ParseAtKBRefs(userInput); len(atQueries) > 0 && s.RAG != nil && s.RAG.Configured() {
		var bindings []model.RAGBinding
		for _, kbID := range ref.KnowledgeBaseIDs {
			bindings = append(bindings, model.RAGBinding{KBID: kbID, Role: "lore"})
		}
		if len(bindings) == 0 {
			if sources, serr := s.RAGSources(ctx); serr == nil {
				for _, src := range sources {
					bindings = append(bindings, model.RAGBinding{KBID: src.ID, KBName: src.Name, Role: "lore"})
				}
			}
		}
		if len(bindings) > 0 {
			mems, meta := s.RetrieveMemories(ctx, bindings, strings.Join(atQueries, " "), nil, nil, 1600, 4*time.Second)
			emitRAGMeta(ctx, meta)
			if len(mems) > 0 {
				ctxText = strings.TrimSpace(ctxText) + "\n\n【@kb 知识库显式引用】\n" + strings.Join(mems, "\n")
			}
		}
	}

	// 彻底移除滑动窗口截断：在触发自动压缩（移动 CompactAnchor）前保持 100% Append-Only 多轮消息，
	// 将动态工作区上下文放在最后一条 user 消息尾部，最大化命中 LLM Prompt Prefix Cache。
	activeMsgs := activeMessagesAfterAnchor(sess)

	system := `你是 AI 故事工坊的统一创作助手，同时掌握当前小说工作区、角色设定与世界观。
严格返回 JSON 对象（不要在 JSON 外输出多余内容）：
1. 如需读取某章正文原文、全文检索、统计节奏或检索外部 ReferenceRAG 知识库（避免凭残缺摘要猜测），请先调用只读工具：
{"tool_call":{"name":"read_chapter|grep_novel|style_metrics|rag_search","args":{"chapter":"1","start_line":1,"end_line":80,"query":"关键词"}}}
2. 信息足够时直接给出最终回复（纯问答时 edits 为 []）：
{"answer":"给作者的清晰回复","edits":[{"target_kind":"novel_project|novel_chapter|character_card|world_bible","target_id":"实体ID","field":"字段名","old_text":"可选：局部精准替换的原片段","value":"修改后的内容或替换片段"}]}
规则：
- 若章节标注[正文N字](N>0)且作者问该章写了什么，必须先调用 read_chapter 读取原文再回答，严禁说“正文没存进来”。
- 局部修改正文时优先提供 old_text + value，避免重写整章。
- 允许字段：novel_project(title,premise,style_guide,bible,outline_md)、novel_chapter(title,beat_sheet,summary,content_md)、character_card(name,description,personality,scenario)、world_bible(name,global_rules)。
- 严禁在 answer 中暴露内部 ID（如 ch_xxx、novel_xxx、char_xxx），ID 仅用于 edits.target_id。`

	var activePreset *store.UserPreset
	if strings.TrimSpace(ref.PresetID) != "" {
		if presets, perr := s.Store.ListUserPresets(); perr == nil {
			for i := range presets {
				if presets[i].ID == ref.PresetID {
					activePreset = &presets[i]
					break
				}
			}
		}
		if activePreset != nil && strings.TrimSpace(activePreset.SystemPrompt) != "" {
			system += "\n\n【作者选定的提示词预设：" + activePreset.Name + "（仅影响文风、视角与创作策略，严禁破坏上述 JSON 输出格式）】\n" + strings.TrimSpace(activePreset.SystemPrompt)
		}
	}

	tools := s.StoryTools()
	var toolTrace strings.Builder
	var parsed assistantRawReply
	maxToolSteps := cfg.AgentMaxToolSteps
	if maxToolSteps < 1 {
		maxToolSteps = 6
	}
	var attachedMetas []store.AssistantAttachment
	for step := 0; step <= maxToolSteps; step++ {
		prompt := fmt.Sprintf("上下文资料：\n%s\n\n作者请求：%s", ctxText, userInput)
		if toolTrace.Len() > 0 {
			prompt += "\n\n已调用工具返回结果：\n" + toolTrace.String()
		}
		if step == maxToolSteps {
			prompt += "\n\n（已达工具调用预算上限，请立即基于已有资料输出最终 JSON answer，不要再调用 tool_call。）"
		}
		var deltaFn func(string) error
		if cb.OnDelta != nil {
			filter := newAnswerStreamFilter(cb.OnDelta)
			deltaFn = filter.Push
		}
		userLLM, metas, _ := s.buildUserMessageWithAttachments(prompt, attachmentIDs)
		if step == 0 {
			attachedMetas = metas
		}
		historyLLM := make([]llm.Message, 0, len(activeMsgs))
		for _, m := range activeMsgs {
			if strings.TrimSpace(m.Content) == "" {
				continue
			}
			historyLLM = append(historyLLM, llm.Message{Role: m.Role, Content: m.Content})
		}
		msgs := storyctx.BuildAppendOnlyMessages(system, sess.CompactSummary, historyLLM, userLLM)
		raw, err := s.completeWithPreset(llm.WithTraceID(ctx, sess.ID), msgs, 3000, activePreset, deltaFn)
		if err != nil {
			return sess, store.AssistantMessage{}, err
		}
		parsed = assistantRawReply{}
		if err := strict(raw, &parsed); err != nil {
			parsed = assistantRawReply{Answer: strings.TrimSpace(raw)}
			break
		}
		if parsed.ToolCall == nil || step == maxToolSteps {
			break
		}
		args := parsed.ToolCall.Args
		if args == nil {
			args = map[string]any{}
		}
		if strArg(args, "novel_id") == "" && ref.NovelID != "" {
			args["novel_id"] = ref.NovelID
		}
		if cb.OnStatus != nil {
			_ = cb.OnStatus(formatToolStatus(parsed.ToolCall.Name, args))
		}
		resText, callErr := tools.CallTool(ctx, parsed.ToolCall.Name, args)
		if callErr != nil {
			resText = "工具调用错误：" + callErr.Error()
		}
		fmt.Fprintf(&toolTrace, "[%s] %s\n", parsed.ToolCall.Name, trimRunes(resText, cfg.AgentToolBudgetChars))
		if cb.OnStatus != nil {
			_ = cb.OnStatus("正在整理资料并生成回复…")
		}
	}

	var changes []store.AssistantChangeItem
	for _, e := range parsed.Edits {
		item, ok := s.buildChangeItem(ref.NovelID, e.TargetKind, e.TargetID, e.Field, e.OldText, e.Value)
		if ok {
			changes = append(changes, item)
		}
	}

	now := time.Now().UTC()
	if sess.Title == "" || sess.Title == "新创作对话" {
		sess.Title = trimRunes(userInput, 18)
	}
	userMsg := store.AssistantMessage{
		ID:          store.NewID("amsg"),
		Role:        "user",
		Content:     userInput,
		Attachments: attachedMetas,
		CreatedAt:   now,
	}
	asstMsg := store.AssistantMessage{
		ID:        store.NewID("amsg"),
		Role:      "assistant",
		Content:   strings.TrimSpace(parsed.Answer),
		Changes:   changes,
		CreatedAt: now,
	}
	if len(changes) > 0 {
		asstMsg.Token = store.NewID("acset") + "_" + store.NewID("key")
	}
	sess.Messages = append(sess.Messages, userMsg, asstMsg)
	u := s.EstimateSessionUsage(sess)
	sess.Usage = &u
	saved, err := s.Store.SaveAssistantSession(sess)
	if err != nil {
		return sess, asstMsg, err
	}
	if cfg.AgentAutoCompact != nil && *cfg.AgentAutoCompact && u.Ratio >= cfg.AgentCompactThreshold {
		if compacted, _, _, cerr := s.CompactAssistantSession(ctx, saved, ""); cerr == nil {
			saved = compacted
		}
	}
	return saved, asstMsg, nil
}

func (s *Service) buildChangeItem(novelID, kind, targetID, field, oldText, value string) (store.AssistantChangeItem, bool) {
	item := store.AssistantChangeItem{
		ID:         store.NewID("chg"),
		TargetKind: kind,
		TargetID:   targetID,
		Field:      field,
		After:      value,
	}
	applyPatch := func(before string) (string, bool) {
		if oldText == "" {
			return value, before != value
		}
		if !strings.Contains(before, oldText) {
			return "", false
		}
		patched := strings.Replace(before, oldText, value, 1)
		return patched, patched != before
	}
	switch kind {
	case "novel_project":
		id := targetID
		if id == "" {
			id = novelID
		}
		d, err := s.Store.GetNovel(id)
		if err != nil {
			return item, false
		}
		item.TargetID = d.Project.ID
		item.TargetTitle = "小说《" + d.Project.Title + "》"
		item.BaseRevision = d.Project.Revision
		switch field {
		case "title":
			item.Before = d.Project.Title
		case "premise":
			item.Before = d.Project.Premise
		case "style_guide":
			item.Before = d.Project.StyleGuide
		case "bible":
			item.Before = d.Project.Bible
		case "outline_md":
			item.Before = d.Project.OutlineMD
		default:
			return item, false
		}
		return item, item.Before != item.After

	case "novel_chapter":
		if novelID == "" {
			return item, false
		}
		d, err := s.Store.GetNovel(novelID)
		if err != nil {
			return item, false
		}
		for _, ch := range d.Chapters {
			if ch.ID == targetID {
				item.TargetTitle = fmt.Sprintf("第%d章《%s》", ch.ChapterNo, ch.Title)
				item.BaseRevision = d.Project.Revision
				switch field {
				case "title":
					item.Before = ch.Title
				case "beat_sheet":
					item.Before = ch.BeatSheet
				case "summary":
					item.Before = ch.Summary
				case "content_md":
					item.Before = ch.ContentMD
				default:
					return item, false
				}
				patched, ok := applyPatch(item.Before)
				if !ok {
					return item, false
				}
				item.After = patched
				return item, true
			}
		}
		return item, false

	case "character_card":
		c, err := s.Store.GetCharacter(targetID)
		if err != nil {
			return item, false
		}
		item.TargetTitle = "共享角色卡《" + c.Name + "》"
		item.BaseRevision = c.Revision
		if u, err := s.Store.Usage("characters", c.ID); err == nil && (u.Books+u.Sessions > 0) {
			item.ImpactWarning = fmt.Sprintf("共享角色卡被 %d 部小说、%d 个 RP 会话引用", u.Books, u.Sessions)
		}
		switch field {
		case "name":
			item.Before = c.Name
		case "description":
			item.Before = c.Description
		case "personality":
			item.Before = c.Personality
		case "scenario":
			item.Before = c.Scenario
		default:
			return item, false
		}
		return item, item.Before != item.After

	case "world_bible":
		w, err := s.Store.GetWorld(targetID)
		if err != nil {
			return item, false
		}
		item.TargetTitle = "共享世界观《" + w.Name + "》"
		item.BaseRevision = w.Revision
		if u, err := s.Store.Usage("worlds", w.ID); err == nil && (u.Books+u.Sessions > 0) {
			item.ImpactWarning = fmt.Sprintf("共享世界观被 %d 部小说、%d 个 RP 会话引用", u.Books, u.Sessions)
		}
		switch field {
		case "name":
			item.Before = w.Name
		case "global_rules":
			item.Before = w.GlobalRules
		default:
			return item, false
		}
		return item, item.Before != item.After
	}
	return item, false
}

// ApplyAssistantChanges applies user-selected ChangeItems with per-entity revision checks.
func (s *Service) ApplyAssistantChanges(sessID, token string, selectedIDs []string) (store.AssistantSession, int, error) {
	sess, err := s.Store.GetAssistantSession(sessID)
	if err != nil {
		return sess, 0, err
	}
	msgIdx := -1
	for i := range sess.Messages {
		if sess.Messages[i].Token == token && token != "" {
			msgIdx = i
			break
		}
	}
	if msgIdx < 0 {
		return sess, 0, store.ErrConflict
	}

	var chosen []store.AssistantChangeItem
	for _, chg := range sess.Messages[msgIdx].Changes {
		if chg.Applied {
			continue
		}
		if len(selectedIDs) == 0 || slices.Contains(selectedIDs, chg.ID) {
			chosen = append(chosen, chg)
		}
	}
	if len(chosen) == 0 {
		return sess, 0, errors.New("invalid: 未选择任何待应用的修改")
	}

	// Group novel edits so they commit atomically in one revision
	var novelEdits []store.AssistantChangeItem
	var otherEdits []store.AssistantChangeItem
	for _, c := range chosen {
		if c.TargetKind == "novel_project" || c.TargetKind == "novel_chapter" {
			novelEdits = append(novelEdits, c)
		} else {
			otherEdits = append(otherEdits, c)
		}
	}

	appliedSet := map[string]bool{}
	if len(novelEdits) > 0 {
		novelID := sess.Context.NovelID
		if novelID == "" && novelEdits[0].TargetKind == "novel_project" {
			novelID = novelEdits[0].TargetID
		}
		d, err := s.Store.GetNovel(novelID)
		if err != nil {
			return sess, 0, err
		}
		if d.Project.Revision != novelEdits[0].BaseRevision {
			return sess, 0, store.ErrConflict
		}
		p := d.Project
		chMap := map[string]model.NovelChapter{}
		for _, ch := range d.Chapters {
			chMap[ch.ID] = ch
		}
		dirtyCh := map[string]bool{}
		for _, e := range novelEdits {
			if e.TargetKind == "novel_project" {
				switch e.Field {
				case "title":
					p.Title = e.After
				case "premise":
					p.Premise = e.After
				case "style_guide":
					p.StyleGuide = e.After
				case "bible":
					p.Bible = e.After
				case "outline_md":
					p.OutlineMD = e.After
				}
			} else {
				ch := chMap[e.TargetID]
				switch e.Field {
				case "title":
					ch.Title = e.After
				case "beat_sheet":
					ch.BeatSheet = e.After
				case "summary":
					ch.Summary = e.After
				case "content_md":
					ch.ContentMD = e.After
					ch.SummaryStale = true
				}
				chMap[e.TargetID] = ch
				dirtyCh[e.TargetID] = true
			}
			appliedSet[e.ID] = true
		}
		var updatedCh []model.NovelChapter
		for id := range dirtyCh {
			updatedCh = append(updatedCh, chMap[id])
		}
		if _, _, err := s.Store.CommitReviewed(p, updatedCh, nil, nil); err != nil {
			return sess, 0, err
		}
	}

	for _, e := range otherEdits {
		switch e.TargetKind {
		case "character_card":
			c, err := s.Store.GetCharacter(e.TargetID)
			if err != nil {
				return sess, len(appliedSet), err
			}
			if c.Revision != e.BaseRevision {
				return sess, len(appliedSet), store.ErrConflict
			}
			switch e.Field {
			case "name":
				c.Name = e.After
			case "description":
				c.Description = e.After
			case "personality":
				c.Personality = e.After
			case "scenario":
				c.Scenario = e.After
			}
			if _, err := s.Store.SaveCharacter(c); err != nil {
				return sess, len(appliedSet), err
			}
			appliedSet[e.ID] = true

		case "world_bible":
			w, err := s.Store.GetWorld(e.TargetID)
			if err != nil {
				return sess, len(appliedSet), err
			}
			if w.Revision != e.BaseRevision {
				return sess, len(appliedSet), store.ErrConflict
			}
			switch e.Field {
			case "name":
				w.Name = e.After
			case "global_rules":
				w.GlobalRules = e.After
			}
			if _, err := s.Store.SaveWorld(w); err != nil {
				return sess, len(appliedSet), err
			}
			appliedSet[e.ID] = true
		}
	}

	for i := range sess.Messages[msgIdx].Changes {
		if appliedSet[sess.Messages[msgIdx].Changes[i].ID] {
			sess.Messages[msgIdx].Changes[i].Applied = true
		}
	}
	saved, err := s.Store.SaveAssistantSession(sess)
	return saved, len(appliedSet), err
}
