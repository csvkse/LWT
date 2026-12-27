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

// RPFromNovelRequest requests a preview of a new pinned RP session derived from a novel chapter cutoff.
type RPFromNovelRequest struct {
	NovelID        string   `json:"novel_id"`
	UptoChapterID  string   `json:"upto_chapter_id,omitempty"`
	UptoChapterNo  int      `json:"upto_chapter_no,omitempty"`
	CharacterIDs   []string `json:"character_ids,omitempty"`
	PersonaName    string   `json:"persona_name,omitempty"`
	Title          string   `json:"title,omitempty"`
	IdempotencyKey string   `json:"idempotency_key,omitempty"`
}

// RPFromNovelProposal holds the reviewed, spoiler-free RP session snapshot ready for atomic creation.
type RPFromNovelProposal struct {
	NovelID       string          `json:"novel_id"`
	NovelRevision int64           `json:"novel_revision"`
	Summary       string          `json:"summary"`
	Session       model.RPSession `json:"session"`
	Turns         []model.RPTurn  `json:"turns"`
}

// PreviewRPFromNovel builds a spoiler-free, pinned RP session snapshot up to the specified chapter.
func (s *Service) PreviewRPFromNovel(req RPFromNovelRequest) (RPFromNovelProposal, error) {
	if strings.TrimSpace(req.NovelID) == "" {
		return RPFromNovelProposal{}, errors.New("invalid: 缺少小说 ID")
	}
	d, err := s.Store.GetNovel(req.NovelID)
	if err != nil {
		return RPFromNovelProposal{}, err
	}
	world, chars, _, err := s.novelSources(d.Project)
	if err != nil {
		return RPFromNovelProposal{}, err
	}

	// Determine chapter cutoff (strictly excludes future chapters - ISO-04)
	uptoNo := req.UptoChapterNo
	uptoChID := req.UptoChapterID
	if uptoChID != "" {
		found := false
		for _, ch := range d.Chapters {
			if ch.ID == uptoChID {
				uptoNo = ch.ChapterNo
				found = true
				break
			}
		}
		if !found {
			return RPFromNovelProposal{}, store.ErrNotFound
		}
	} else if uptoNo > 0 {
		for _, ch := range d.Chapters {
			if ch.ChapterNo == uptoNo {
				uptoChID = ch.ID
				break
			}
		}
	} else if len(d.Chapters) > 0 {
		last := d.Chapters[len(d.Chapters)-1]
		uptoNo = last.ChapterNo
		uptoChID = last.ID
	}

	// Filter characters if caller specified a subset
	var selected []model.CharacterCard
	if len(req.CharacterIDs) > 0 {
		for _, c := range chars {
			if slices.Contains(req.CharacterIDs, c.ID) {
				selected = append(selected, c)
			}
		}
	} else {
		selected = chars
	}
	if len(selected) == 0 {
		return RPFromNovelProposal{}, errors.New("invalid: 请先在小说中添加至少一名人物再发起角色扮演")
	}

	// Collect only events up to uptoNo (never future chapters)
	var timeline strings.Builder
	includedChapters := 0
	for _, ch := range d.Chapters {
		if uptoNo > 0 && ch.ChapterNo > uptoNo {
			continue
		}
		includedChapters++
		fact := strings.TrimSpace(ch.Summary)
		if fact == "" {
			fact = strings.TrimSpace(ch.BeatSheet)
		}
		if fact == "" {
			runes := []rune(strings.TrimSpace(ch.ContentMD))
			if len(runes) > 160 {
				fact = string(runes[:160]) + "…"
			} else {
				fact = string(runes)
			}
		}
		fmt.Fprintf(&timeline, "第%d章《%s》：%s\n", ch.ChapterNo, ch.Title, fact)
	}

	var charIDs []string
	var fixedChars []model.CharacterCard
	for _, c := range selected {
		charIDs = append(charIDs, c.ID)
		fixedChars = append(fixedChars, model.CharacterCard{
			ID:          c.ID,
			Name:        c.Name,
			Description: c.Description,
			Personality: c.Personality,
			Scenario:    fmt.Sprintf("源自小说《%s》截至第%d章的剧情试演。严禁提及或剧透第%d章之后的任何未来事件。", d.Project.Title, uptoNo, uptoNo),
		})
	}

	var fixedWorld *model.WorldBible
	if world != nil {
		wCopy := *world
		fixedWorld = &wCopy
	}

	persona := strings.TrimSpace(req.PersonaName)
	if persona == "" {
		persona = "观察者"
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = fmt.Sprintf("《%s》第%d章试演", d.Project.Title, uptoNo)
	}

	authorNote := fmt.Sprintf("【时间线截点：截至第%d章】\n已发生剧情：\n%s\n规则：角色仅知晓以上已发生剧情，绝不知晓后续章节。", uptoNo, timeline.String())
	now := time.Now().UTC()
	opening := fmt.Sprintf("（剧情试演开始：承接《%s》第%d章，人物已就位。）", d.Project.Title, uptoNo)
	turns := []model.RPTurn{{
		ID:                 store.NewID("turn"),
		Role:               "assistant",
		SpeakerID:          fixedChars[0].ID,
		SpeakerName:        fixedChars[0].Name,
		ActiveCandidateIdx: 0,
		Candidates:         []model.RPCandidate{{Content: opening, Status: "done", CreatedAt: now}},
		CreatedAt:          now,
		UpdatedAt:          now,
	}}

	sess := model.RPSession{
		Pinned:          true,
		FixedCharacters: fixedChars,
		FixedWorld:      fixedWorld,
		SourceNovelID:   d.Project.ID,
		SourceChapterID: uptoChID,
		SourceChapterNo: uptoNo,
		IdempotencyKey:  strings.TrimSpace(req.IdempotencyKey),
		Title:           title,
		CharacterIDs:    charIDs,
		PersonaName:     persona,
		AuthorNote:      authorNote,
	}

	summary := fmt.Sprintf("将基于《%s》截至第%d章（共纳入 %d 章已发生剧情，屏蔽后续章节）创建固定快照 RP 会话，包含 %d 名人物。", d.Project.Title, uptoNo, includedChapters, len(fixedChars))
	return RPFromNovelProposal{
		NovelID:       d.Project.ID,
		NovelRevision: d.Project.Revision,
		Summary:       summary,
		Session:       sess,
		Turns:         turns,
	}, nil
}

// ApplyRPFromNovel atomically creates the previewed RP session.
func (s *Service) ApplyRPFromNovel(prop RPFromNovelProposal) (model.RPSessionDetail, error) {
	return s.Store.CreateRPSessionAtomic(prop.Session, prop.Turns, prop.NovelID, prop.NovelRevision)
}

// importRPExcerpt adapts selected RP turns (active candidates only) into novel material/chapter.
func (s *Service) importRPExcerpt(ctx context.Context, d model.NovelDetail, r Request) (Proposal, error) {
	p := d.Project
	out := Proposal{Project: p, Sources: store.Sources{}}

	if r.IdempotencyKey != "" && slices.Contains(p.ImportedKeys, r.IdempotencyKey) {
		out.Answer = "该 RP 片段已导入过（幂等跳过，未重复写入）。"
		return out, nil
	}
	if strings.TrimSpace(r.SessionID) == "" || len(r.TurnIDs) == 0 {
		return out, errors.New("invalid: 请选择来源 RP 会话和至少一条回合")
	}

	rpDetail, err := s.Store.GetRPSession(r.SessionID)
	if err != nil {
		return out, err
	}

	// Only extract explicitly selected turns' ActiveContent (never unselected candidates, summaries, or author notes)
	turnByID := map[string]model.RPTurn{}
	for _, t := range rpDetail.Turns {
		turnByID[t.ID] = t
	}
	var excerpt strings.Builder
	for _, tid := range r.TurnIDs {
		t, ok := turnByID[tid]
		if !ok {
			return out, store.ErrNotFound
		}
		speaker := t.SpeakerName
		if speaker == "" {
			if t.Role == "user" {
				speaker = "旁白"
			} else {
				speaker = "角色"
			}
		}
		if mapped, ok := r.CharacterMap[speaker]; ok && strings.TrimSpace(mapped) != "" {
			speaker = strings.TrimSpace(mapped)
		}
		fmt.Fprintf(&excerpt, "【%s】\n%s\n\n", speaker, strings.TrimSpace(t.ActiveContent()))
	}

	rawText := strings.TrimSpace(excerpt.String())
	if rawText == "" {
		return out, errors.New("invalid: 选中的回合内容为空")
	}

	// Track idempotency key in project metadata
	if r.IdempotencyKey != "" {
		p.ImportedKeys = append(p.ImportedKeys, r.IdempotencyKey)
		if len(p.ImportedKeys) > 64 {
			p.ImportedKeys = p.ImportedKeys[len(p.ImportedKeys)-64:]
		}
	}

	targetKind := r.TargetKind
	if targetKind == "" {
		targetKind = "bible"
	}

	adapted := rawText
	if strings.TrimSpace(r.Instruction) != "" || targetKind == "chapter" || targetKind == "outline" {
		world, chars, refs, err := s.novelSources(p)
		if err != nil {
			return out, err
		}
		out.Sources = refs
		inst := strings.TrimSpace(r.Instruction)
		if inst == "" {
			inst = "将以下角色扮演片段自然改编为符合本书文风的小说内容，保留核心对白与动作，去除聊天格式。"
		}
		adapted, err = s.complete(ctx, messages(
			"你是专业小说编辑。仅输出改编后的中文正文或设定内容，不要输出多余解释。",
			sourceNotes(world, chars)+"作者要求："+inst+"\n\n来源片段：\n"+rawText,
		), 2500, r.OnDelta)
		if err != nil {
			return out, err
		}
	}

	switch targetKind {
	case "bible":
		if strings.TrimSpace(p.Bible) != "" {
			p.Bible = strings.TrimSpace(p.Bible) + "\n\n【RP 取材】\n" + adapted
		} else {
			p.Bible = "【RP 取材】\n" + adapted
		}
		out.Project = p
		out.Answer = fmt.Sprintf("已从 RP 会话《%s》提取 %d 条回合到本书设定/素材库（未修改源会话）。", rpDetail.Session.Title, len(r.TurnIDs))
	case "outline":
		if strings.TrimSpace(p.OutlineMD) != "" {
			p.OutlineMD = strings.TrimSpace(p.OutlineMD) + "\n\n" + adapted
		} else {
			p.OutlineMD = adapted
		}
		out.Project = p
		out.Answer = fmt.Sprintf("已从 RP 会话《%s》改编 %d 条回合追加至总纲（未修改源会话）。", rpDetail.Session.Title, len(r.TurnIDs))
	case "chapter":
		var targetCh model.NovelChapter
		found := false
		if r.Chapter != "" {
			for _, ch := range d.Chapters {
				if ch.ID == r.Chapter {
					targetCh = ch
					found = true
					break
				}
			}
		}
		if found {
			if strings.TrimSpace(targetCh.ContentMD) != "" {
				targetCh.ContentMD = strings.TrimSpace(targetCh.ContentMD) + "\n\n" + adapted
			} else {
				targetCh.ContentMD = adapted
			}
			targetCh.Status = "revised"
			targetCh.SummaryStale = true
		} else {
			nextNo := 1
			for _, ch := range d.Chapters {
				if ch.ChapterNo >= nextNo {
					nextNo = ch.ChapterNo + 1
				}
			}
			targetCh = model.NovelChapter{
				ProjectID: p.ID,
				ChapterNo: nextNo,
				Title:     fmt.Sprintf("第%d章（RP改编）", nextNo),
				ContentMD: adapted,
				Status:    "generated",
			}
		}
		out.Project = p
		out.Chapters = []model.NovelChapter{targetCh}
		out.Answer = fmt.Sprintf("已从 RP 会话《%s》改编 %d 条回合至第%d章（未修改源会话）。", rpDetail.Session.Title, len(r.TurnIDs), targetCh.ChapterNo)
	default:
		return out, errors.New("invalid: 不支持的 target_kind")
	}

	return out, nil
}
