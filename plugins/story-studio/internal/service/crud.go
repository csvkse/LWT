package service

import (
	"errors"
	"fmt"
	"slices"
	"strings"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/store"
)

// affectedRPSessions implements CascadePolicy: lists derived RP sessions whose cutoff chapter is touched.
func (s *Service) affectedRPSessions(novelID string, touchedChapterIDs []string) []string {
	sessions, err := s.Store.ListRPSessions()
	if err != nil {
		return nil
	}
	var names []string
	for _, sess := range sessions {
		if sess.SourceNovelID == novelID && (len(touchedChapterIDs) == 0 || slices.Contains(touchedChapterIDs, sess.SourceChapterID)) {
			names = append(names, fmt.Sprintf("《%s》(截至第%d章)", sess.Title, sess.SourceChapterNo))
		}
	}
	return names
}

func (s *Service) deleteChapterPlan(d model.NovelDetail, r Request) (Proposal, error) {
	out := Proposal{Project: d.Project, Sources: store.Sources{}}
	ids := append([]string(nil), r.ChapterIDs...)
	if len(ids) == 0 && r.Chapter != "" {
		ids = []string{r.Chapter}
	}
	if len(ids) == 0 {
		return out, errors.New("invalid: 请指定要删除的章节")
	}
	toRemove := map[string]bool{}
	var removedNames []string
	for _, id := range ids {
		found := false
		for _, ch := range d.Chapters {
			if ch.ID == id {
				toRemove[id] = true
				removedNames = append(removedNames, fmt.Sprintf("第%d章《%s》", ch.ChapterNo, ch.Title))
				found = true
				break
			}
		}
		if !found {
			return out, store.ErrNotFound
		}
	}
	var remaining []model.NovelChapter
	for _, ch := range d.Chapters {
		if !toRemove[ch.ID] {
			remaining = append(remaining, ch)
		}
	}
	out.Remove = ids
	if r.Renumber {
		for i := range remaining {
			if remaining[i].ChapterNo != i+1 {
				remaining[i].ChapterNo = i + 1
				out.Chapters = append(out.Chapters, remaining[i])
			}
		}
	}
	var msg strings.Builder
	fmt.Fprintf(&msg, "将删除 %d 个章节：%s。提交后可通过「撤销上次保存」一键还原。", len(ids), strings.Join(removedNames, "、"))
	if affected := s.affectedRPSessions(d.Project.ID, ids); len(affected) > 0 {
		fmt.Fprintf(&msg, "\n⚠️ 级联提醒：以下衍生 RP 试演会话引用了被删章节，删除后将进入复核状态：%s。", strings.Join(affected, "、"))
	}
	out.Answer = msg.String()
	return out, nil
}

func (s *Service) reorderChaptersPlan(d model.NovelDetail, r Request) (Proposal, error) {
	out := Proposal{Project: d.Project, Sources: store.Sources{}}
	if len(r.ChapterIDs) != len(d.Chapters) {
		return out, errors.New("invalid: 重排章节列表必须包含本书全部章节")
	}
	byID := map[string]model.NovelChapter{}
	for _, ch := range d.Chapters {
		byID[ch.ID] = ch
	}
	seen := map[string]bool{}
	var changedIDs []string
	for idx, id := range r.ChapterIDs {
		ch, ok := byID[id]
		if !ok || seen[id] {
			return out, errors.New("invalid: 重排章节 ID 无效或重复")
		}
		seen[id] = true
		newNo := idx + 1
		if ch.ChapterNo != newNo {
			ch.ChapterNo = newNo
			out.Chapters = append(out.Chapters, ch)
			changedIDs = append(changedIDs, ch.ID)
		}
	}
	if len(out.Chapters) == 0 {
		out.Answer = "章节顺序未发生变化。"
		return out, nil
	}
	var msg strings.Builder
	fmt.Fprintf(&msg, "将重排 %d 个章节的章号。提交后可通过「撤销上次保存」还原。", len(out.Chapters))
	if affected := s.affectedRPSessions(d.Project.ID, changedIDs); len(affected) > 0 {
		fmt.Fprintf(&msg, "\n⚠️ 级联提醒：以下衍生 RP 试演会话的截点章号将变化并进入复核状态：%s。", strings.Join(affected, "、"))
	}
	out.Answer = msg.String()
	return out, nil
}
