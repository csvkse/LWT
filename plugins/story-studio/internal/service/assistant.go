package service

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/store"
)

type assistantRawReply struct {
	Answer string `json:"answer"`
	Edits  []struct {
		TargetKind string `json:"target_kind"` // "novel_project" | "novel_chapter" | "character_card" | "world_bible"
		TargetID   string `json:"target_id"`
		Field      string `json:"field"`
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
		if ref.ChapterID != "" {
			for _, ch := range d.Chapters {
				if ch.ID == ref.ChapterID {
					focusNo = ch.ChapterNo
					break
				}
			}
		}

		// Automatic prior-chapter recap (eliminates blind-spot on empty new chapters)
		if len(d.Chapters) > 0 {
			b.WriteString("【章节目录与前情提要】\n")
			for _, ch := range d.Chapters {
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
				fmt.Fprintf(&b, "- ID=%s 第%d章《%s》前情：%s\n", ch.ID, ch.ChapterNo, ch.Title, recap)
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

// AssistantTurn runs one unified assistant turn, returning the persisted session and any reviewable ChangeSet.
func (s *Service) AssistantTurn(ctx context.Context, sess store.AssistantSession, userInput string, ref store.AssistantContextRef) (store.AssistantSession, store.AssistantMessage, error) {
	userInput = strings.TrimSpace(userInput)
	if userInput == "" {
		return sess, store.AssistantMessage{}, errors.New("invalid: 请输入对话内容")
	}
	sess.Context = ref
	ctxText, err := s.BuildAssistantContext(ref)
	if err != nil {
		return sess, store.AssistantMessage{}, err
	}

	var hist strings.Builder
	start := 0
	if len(sess.Messages) > 8 {
		start = len(sess.Messages) - 8
	}
	for _, m := range sess.Messages[start:] {
		fmt.Fprintf(&hist, "%s: %s\n", m.Role, trimRunes(m.Content, 400))
	}

	system := `你是 AI 故事工坊的统一创作助手，同时掌握当前小说（含前情提要）、角色设定与世界观。
严格返回 JSON 对象（不要在 JSON 外输出多余内容）：
{"answer":"给作者的清晰回复","edits":[{"target_kind":"novel_project|novel_chapter|character_card|world_bible","target_id":"实体ID","field":"字段名","value":"修改后的完整内容"}]}
规则：
1. 纯提问/头脑风暴时 edits 为空数组 []。
2. 涉及修改时，将每项具体修改放入 edits，供作者勾选审阅。
3. 允许字段：
   - novel_project: title, premise, style_guide, bible, outline_md
   - novel_chapter: title, beat_sheet, summary, content_md
   - character_card: name, description, personality, scenario
   - world_bible: name, global_rules
4. 必须严格使用上下文中给出的真实实体 ID 填写 edits.target_id；但 answer 面向作者自然表达，严禁在 answer 中暴露内部 ID（如 ch_xxx、novel_xxx、char_xxx）。`

	raw, err := s.complete(ctx, messages(system, fmt.Sprintf("上下文资料：\n%s\n近期对话：\n%s\n作者请求：%s", ctxText, hist.String(), userInput)), 3000, nil)
	if err != nil {
		return sess, store.AssistantMessage{}, err
	}

	var parsed assistantRawReply
	if err := strict(raw, &parsed); err != nil {
		// Graceful fallback: treat as plain answer if model returned prose without JSON
		parsed = assistantRawReply{Answer: strings.TrimSpace(raw)}
	}

	var changes []store.AssistantChangeItem
	for _, e := range parsed.Edits {
		item, ok := s.buildChangeItem(ref.NovelID, e.TargetKind, e.TargetID, e.Field, e.Value)
		if ok {
			changes = append(changes, item)
		}
	}

	now := time.Now().UTC()
	if sess.Title == "" || sess.Title == "新创作对话" {
		sess.Title = trimRunes(userInput, 18)
	}
	userMsg := store.AssistantMessage{
		ID:        store.NewID("amsg"),
		Role:      "user",
		Content:   userInput,
		CreatedAt: now,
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
	saved, err := s.Store.SaveAssistantSession(sess)
	if err != nil {
		return sess, asstMsg, err
	}
	return saved, asstMsg, nil
}

func (s *Service) buildChangeItem(novelID, kind, targetID, field, value string) (store.AssistantChangeItem, bool) {
	item := store.AssistantChangeItem{
		ID:         store.NewID("chg"),
		TargetKind: kind,
		TargetID:   targetID,
		Field:      field,
		After:      value,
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
				return item, item.Before != item.After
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
