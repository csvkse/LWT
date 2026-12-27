package store

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
)

// FieldDiff describes a 3-way field comparison between snapshot base, local override, and current shared card.
type FieldDiff struct {
	Field  string `json:"field"`
	Base   string `json:"base"`
	Local  string `json:"local"`
	Remote string `json:"remote"`
}

// CastEntryReport describes the binding health and effective values for one character or world.
type CastEntryReport struct {
	ID              string            `json:"id"`
	Kind            string            `json:"kind"` // "character" | "world"
	Mode            string            `json:"mode"` // "local" | "pinned" | "linked"
	SourceID        string            `json:"source_id,omitempty"`
	SourceRevision  int64             `json:"source_revision,omitempty"`
	CurrentRevision int64             `json:"current_revision,omitempty"`
	Name            string            `json:"name"`
	Description     string            `json:"description,omitempty"`
	Personality     string            `json:"personality,omitempty"`
	Overrides       map[string]string `json:"overrides,omitempty"`
	Health          string            `json:"health"` // "ok" | "outdated" | "missing" | "conflict" | "legacy"
	Message         string            `json:"message,omitempty"`
	Diffs           []FieldDiff       `json:"diffs,omitempty"`
}

// NovelCastReport aggregates cast & world health for GET /api/novels/{id}/cast.
type NovelCastReport struct {
	NovelID         string            `json:"novel_id"`
	Revision        int64             `json:"revision"`
	LegacyPending   bool              `json:"legacy_pending,omitempty"`
	Characters      []CastEntryReport `json:"characters"`
	World           *CastEntryReport  `json:"world,omitempty"`
	MissingCount    int               `json:"missing_count"`
	ConflictCount   int               `json:"conflict_count"`
	OutdatedCount   int               `json:"outdated_count"`
}

// RPCastReport aggregates cast, world & source-novel timeline health for GET /api/rp/sessions/{id}/cast.
type RPCastReport struct {
	SessionID       string            `json:"session_id"`
	Revision        int64             `json:"revision"`
	Pinned          bool              `json:"pinned"`
	SourceNovelID   string            `json:"source_novel_id,omitempty"`
	SourceChapterID string            `json:"source_chapter_id,omitempty"`
	SourceChapterNo int               `json:"source_chapter_no,omitempty"`
	NeedsReview     bool              `json:"needs_review,omitempty"`
	ReviewReason    string            `json:"review_reason,omitempty"`
	Characters      []CastEntryReport `json:"characters"`
	World           *CastEntryReport  `json:"world,omitempty"`
	MissingCount    int               `json:"missing_count"`
}

func (s *Store) GetNovelCastReport(novelID string) (NovelCastReport, error) {
	if err := validateID(novelID); err != nil {
		return NovelCastReport{}, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()

	var p model.NovelProject
	if err := readJSON(filepath.Join(s.dir, "novels", novelID, "project.json"), &p); err != nil {
		return NovelCastReport{}, err
	}
	report := NovelCastReport{
		NovelID:    p.ID,
		Revision:   p.Revision,
		Characters: []CastEntryReport{},
	}

	// Legacy unconfirmed detection: old books with raw CharacterIDs/WorldID and no Cast/FixedWorld and not confirmed.
	isLegacy := !p.LegacyConfirmed && len(p.Cast) == 0 && p.FixedWorld == nil && (len(p.CharacterIDs) > 0 || p.WorldID != "")
	if isLegacy {
		report.LegacyPending = true
	}

	// 1. Linked CharacterIDs
	for _, cid := range p.CharacterIDs {
		entry := CastEntryReport{ID: cid, Kind: "character", Mode: "linked", SourceID: cid}
		var card model.CharacterCard
		if err := readJSON(filepath.Join(s.dir, "characters", cid+".json"), &card); err != nil {
			entry.Name = cid
			entry.Health = "missing"
			entry.Message = "共享角色卡已缺失，请解除关联或转为独立人物"
			report.MissingCount++
		} else {
			entry.Name = card.Name
			entry.Description = card.Description
			entry.Personality = card.Personality
			entry.CurrentRevision = card.Revision
			entry.SourceRevision = card.Revision
			if isLegacy {
				entry.Health = "legacy"
				entry.Message = "旧引用，待确认"
			} else {
				entry.Health = "ok"
			}
		}
		report.Characters = append(report.Characters, entry)
	}

	// 2. Cast entries (local, pinned, or linked with overrides)
	for _, person := range p.Cast {
		mode := person.EffectiveMode()
		entry := CastEntryReport{
			ID:             person.ID,
			Kind:           "character",
			Mode:           mode,
			SourceID:       person.SourceID,
			SourceRevision: person.SourceRevision,
			Name:           person.Name,
			Description:    person.Description,
			Personality:    person.Personality,
			Overrides:      person.Overrides,
			Health:         "ok",
		}
		if person.SourceID != "" {
			var card model.CharacterCard
			if err := readJSON(filepath.Join(s.dir, "characters", person.SourceID+".json"), &card); err != nil {
				if mode == "linked" {
					entry.Health = "missing"
					entry.Message = "共享角色卡已缺失，请转为独立人物或移出"
					report.MissingCount++
				} else {
					entry.Health = "ok"
					entry.Message = "来源已删除，继续使用本书快照"
				}
			} else {
				entry.CurrentRevision = card.Revision
				if mode == "linked" {
					// Apply overrides on top of live card
					entry.Name = card.Name
					entry.Description = card.Description
					entry.Personality = card.Personality
					if v, ok := person.Overrides["name"]; ok && strings.TrimSpace(v) != "" {
						entry.Name = v
					}
					if v, ok := person.Overrides["description"]; ok {
						entry.Description = v
					}
					if v, ok := person.Overrides["personality"]; ok {
						entry.Personality = v
					}
					if card.Revision != person.SourceRevision && len(person.Overrides) > 0 {
						diffs := computeFieldDiffs(person, card)
						if len(diffs) > 0 {
							entry.Health = "conflict"
							entry.Diffs = diffs
							entry.Message = fmt.Sprintf("共享卡已更新至 v%d，与本书覆盖字段存在冲突", card.Revision)
							report.ConflictCount++
						}
					}
				} else if mode == "pinned" && card.Revision != person.SourceRevision {
					entry.Health = "outdated"
					entry.Diffs = computeFieldDiffs(person, card)
					entry.Message = fmt.Sprintf("共享卡已更新至 v%d，当前快照不受影响", card.Revision)
					report.OutdatedCount++
				}
			}
		}
		report.Characters = append(report.Characters, entry)
	}

	// 3. World
	if p.FixedWorld != nil {
		wEntry := &CastEntryReport{
			ID:             p.FixedWorld.ID,
			Kind:           "world",
			Mode:           "pinned",
			SourceID:       p.FixedWorld.ID,
			SourceRevision: p.FixedWorld.Revision,
			Name:           p.FixedWorld.Name,
			Description:    p.FixedWorld.GlobalRules,
			Health:         "ok",
		}
		var live model.WorldBible
		if err := readJSON(filepath.Join(s.dir, "worlds", p.FixedWorld.ID+".json"), &live); err == nil {
			wEntry.CurrentRevision = live.Revision
			if live.Revision != p.FixedWorld.Revision {
				wEntry.Health = "outdated"
				wEntry.Message = fmt.Sprintf("共享世界观已更新至 v%d，当前快照不受影响", live.Revision)
				report.OutdatedCount++
			}
		} else {
			wEntry.Message = "来源世界观已删除，继续使用本书快照"
		}
		report.World = wEntry
	} else if p.WorldID != "" {
		wEntry := &CastEntryReport{
			ID:       p.WorldID,
			Kind:     "world",
			Mode:     "linked",
			SourceID: p.WorldID,
		}
		var live model.WorldBible
		if err := readJSON(filepath.Join(s.dir, "worlds", p.WorldID+".json"), &live); err != nil {
			wEntry.Name = p.WorldID
			wEntry.Health = "missing"
			wEntry.Message = "共享世界观已缺失，请解除关联"
			report.MissingCount++
		} else {
			wEntry.Name = live.Name
			wEntry.Description = live.GlobalRules
			wEntry.CurrentRevision = live.Revision
			wEntry.SourceRevision = live.Revision
			if isLegacy {
				wEntry.Health = "legacy"
				wEntry.Message = "旧引用，待确认"
			} else {
				wEntry.Health = "ok"
			}
		}
		report.World = wEntry
	}

	return report, nil
}

func computeFieldDiffs(person model.NovelPerson, remote model.CharacterCard) []FieldDiff {
	var diffs []FieldDiff
	check := func(field, base, remoteVal string) {
		localVal := base
		if v, ok := person.Overrides[field]; ok {
			localVal = v
		}
		if remoteVal != base && remoteVal != localVal {
			diffs = append(diffs, FieldDiff{
				Field:  field,
				Base:   base,
				Local:  localVal,
				Remote: remoteVal,
			})
		}
	}
	check("name", person.Name, remote.Name)
	check("description", person.Description, remote.Description)
	check("personality", person.Personality, remote.Personality)
	return diffs
}

func (s *Store) GetRPCastReport(sessionID string) (RPCastReport, error) {
	if err := validateID(sessionID); err != nil {
		return RPCastReport{}, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()

	var sess model.RPSession
	if err := readJSON(filepath.Join(s.dir, "rp", sessionID+".json"), &sess); err != nil {
		return RPCastReport{}, err
	}
	report := RPCastReport{
		SessionID:       sess.ID,
		Revision:        sess.Revision,
		Pinned:          sess.Pinned,
		SourceNovelID:   sess.SourceNovelID,
		SourceChapterID: sess.SourceChapterID,
		SourceChapterNo: sess.SourceChapterNo,
		Characters:      []CastEntryReport{},
	}

	if sess.Pinned {
		for _, fc := range sess.FixedCharacters {
			entry := CastEntryReport{
				ID:             fc.ID,
				Kind:           "character",
				Mode:           "pinned",
				SourceID:       fc.ID,
				SourceRevision: fc.Revision,
				Name:           fc.Name,
				Description:    fc.Description,
				Personality:    fc.Personality,
				Health:         "ok",
			}
			var live model.CharacterCard
			if err := readJSON(filepath.Join(s.dir, "characters", fc.ID+".json"), &live); err == nil {
				entry.CurrentRevision = live.Revision
				if live.Revision != fc.Revision {
					entry.Health = "outdated"
					entry.Message = fmt.Sprintf("共享卡已更新至 v%d，固定会话不受影响", live.Revision)
				}
			}
			report.Characters = append(report.Characters, entry)
		}
		if sess.FixedWorld != nil {
			report.World = &CastEntryReport{
				ID:             sess.FixedWorld.ID,
				Kind:           "world",
				Mode:           "pinned",
				SourceID:       sess.FixedWorld.ID,
				SourceRevision: sess.FixedWorld.Revision,
				Name:           sess.FixedWorld.Name,
				Description:    sess.FixedWorld.GlobalRules,
				Health:         "ok",
			}
		}
	} else {
		for _, cid := range sess.CharacterIDs {
			entry := CastEntryReport{ID: cid, Kind: "character", Mode: "linked", SourceID: cid}
			var live model.CharacterCard
			if err := readJSON(filepath.Join(s.dir, "characters", cid+".json"), &live); err != nil {
				entry.Name = cid
				entry.Health = "missing"
				entry.Message = "共享角色卡已缺失"
				report.MissingCount++
			} else {
				entry.Name = live.Name
				entry.Description = live.Description
				entry.Personality = live.Personality
				entry.CurrentRevision = live.Revision
				entry.SourceRevision = live.Revision
				entry.Health = "ok"
			}
			report.Characters = append(report.Characters, entry)
		}
		if sess.WorldID != "" {
			wEntry := &CastEntryReport{ID: sess.WorldID, Kind: "world", Mode: "linked", SourceID: sess.WorldID}
			var live model.WorldBible
			if err := readJSON(filepath.Join(s.dir, "worlds", sess.WorldID+".json"), &live); err != nil {
				wEntry.Name = sess.WorldID
				wEntry.Health = "missing"
				wEntry.Message = "共享世界观已缺失"
				report.MissingCount++
			} else {
				wEntry.Name = live.Name
				wEntry.Description = live.GlobalRules
				wEntry.CurrentRevision = live.Revision
				wEntry.SourceRevision = live.Revision
				wEntry.Health = "ok"
			}
			report.World = wEntry
		}
	}

	// Timeline reorder check if derived from a novel chapter (ISO-04)
	if sess.SourceNovelID != "" && sess.SourceChapterID != "" {
		chPath := filepath.Join(s.dir, "novels", sess.SourceNovelID, "chapters", sess.SourceChapterID+".json")
		var ch model.NovelChapter
		if err := readJSON(chPath, &ch); err != nil {
			report.NeedsReview = true
			report.ReviewReason = "来源小说章节已删除，建议重新确认截点"
		} else if ch.ChapterNo != sess.SourceChapterNo {
			report.NeedsReview = true
			report.ReviewReason = fmt.Sprintf("来源章节序号已由第%d章变更为第%d章，请复核时间线截点", sess.SourceChapterNo, ch.ChapterNo)
		}
	}

	return report, nil
}

// CreateRPSessionAtomic atomically writes both turns and session metadata under lock,
// with optional idempotency key deduplication and source-novel revision check.
func (s *Store) CreateRPSessionAtomic(sess model.RPSession, turns []model.RPTurn, novelID string, expectedNovelRev int64) (model.RPSessionDetail, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	// 1. Idempotency check
	if sess.IdempotencyKey != "" {
		rpDir := filepath.Join(s.dir, "rp")
		if entries, err := os.ReadDir(rpDir); err == nil {
			for _, e := range entries {
				if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
					continue
				}
				var existing model.RPSession
				if readJSON(filepath.Join(rpDir, e.Name()), &existing) == nil && existing.IdempotencyKey == sess.IdempotencyKey {
					existingTurns, err := s.readTurnsLocked(existing.ID)
					if err != nil {
						return model.RPSessionDetail{}, err
					}
					return model.RPSessionDetail{Session: existing, Turns: existingTurns}, nil
				}
			}
		}
	}

	// 2. Source novel revision check
	if novelID != "" && expectedNovelRev > 0 {
		var p model.NovelProject
		if err := readJSON(filepath.Join(s.dir, "novels", novelID, "project.json"), &p); err != nil {
			return model.RPSessionDetail{}, err
		}
		if p.Revision != expectedNovelRev {
			return model.RPSessionDetail{}, fmt.Errorf("%w：来源小说已更新，请重新预览截点", ErrConflict)
		}
	}

	if sess.ID == "" {
		sess.ID = NewID("rp")
	}
	if err := validateID(sess.ID); err != nil {
		return model.RPSessionDetail{}, err
	}
	now := time.Now().UTC()
	sess.Revision = 1
	if sess.CreatedAt.IsZero() {
		sess.CreatedAt = now
	}
	sess.UpdatedAt = now
	sess.TurnCount = len(turns)

	rpDir := filepath.Join(s.dir, "rp")
	if err := os.MkdirAll(rpDir, 0o700); err != nil {
		return model.RPSessionDetail{}, err
	}

	// 3. Stage both files to temporary paths first
	turnsTmp := filepath.Join(rpDir, "."+sess.ID+".turns.tmp")
	sessTmp := filepath.Join(rpDir, "."+sess.ID+".json.tmp")
	cleanup := func() {
		_ = os.Remove(turnsTmp)
		_ = os.Remove(sessTmp)
	}

	var buf strings.Builder
	for _, t := range turns {
		b, err := json.Marshal(t)
		if err != nil {
			cleanup()
			return model.RPSessionDetail{}, err
		}
		buf.Write(b)
		buf.WriteByte('\n')
	}
	if err := os.WriteFile(turnsTmp, []byte(buf.String()), 0o600); err != nil {
		cleanup()
		return model.RPSessionDetail{}, err
	}
	sessBytes, err := json.MarshalIndent(sess, "", "  ")
	if err != nil {
		cleanup()
		return model.RPSessionDetail{}, err
	}
	if err := os.WriteFile(sessTmp, sessBytes, 0o600); err != nil {
		cleanup()
		return model.RPSessionDetail{}, err
	}

	// 4. Atomic rename: turns first, then session manifest
	turnsFinal := filepath.Join(rpDir, sess.ID+".turns.jsonl")
	sessFinal := filepath.Join(rpDir, sess.ID+".json")
	if err := os.Rename(turnsTmp, turnsFinal); err != nil {
		cleanup()
		return model.RPSessionDetail{}, err
	}
	if err := os.Rename(sessTmp, sessFinal); err != nil {
		_ = os.Remove(turnsFinal)
		cleanup()
		return model.RPSessionDetail{}, err
	}

	return model.RPSessionDetail{Session: sess, Turns: turns}, nil
}
