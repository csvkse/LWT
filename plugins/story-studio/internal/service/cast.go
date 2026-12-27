package service

import (
	"errors"
	"fmt"
	"slices"
	"strings"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/store"
)

// castPlan is a data-only transition. No model is called and no shared card is written.
func (s *Service) castPlan(p model.NovelProject, r Request) (Proposal, error) {
	out := Proposal{Sources: store.Sources{}}
	if r.Kind == "world" {
		p.FixedWorld = nil
		p.WorldID = ""
		switch r.Mode {
		case "remove":
		case "linked", "pinned":
			w, err := s.Store.GetWorld(r.SourceID)
			if err != nil {
				return out, err
			}
			out.Sources["worlds/"+w.ID] = w.Revision
			if r.Mode == "linked" {
				p.WorldID = w.ID
			} else {
				p.FixedWorld = &w
			}
			out.Answer = fmt.Sprintf("世界观《%s》 · v%d，含 %d 条世界书。不会修改共享原件。", w.Name, w.Revision, len(w.Lorebook))
		default:
			return out, store.ErrInvalidID
		}
		out.Project = p
		return out, nil
	}
	id := r.SourceID
	var current *model.NovelPerson
	for i, v := range p.Cast {
		if v.ID == id {
			current = &v
			p.Cast = slices.Delete(p.Cast, i, i+1)
			break
		}
	}
	linked := slices.Contains(p.CharacterIDs, id)
	p.CharacterIDs = slices.DeleteFunc(p.CharacterIDs, func(v string) bool { return v == id })
	switch r.Mode {
	case "confirm_legacy":
		p.LegacyConfirmed = true
		out.Answer = "已确认存量作品的共享引用状态。"
		out.Project = p
		return out, nil
	case "remove":
		if !linked && current == nil {
			return out, store.ErrNotFound
		}
	case "local":
		if id != "" && current == nil && !linked {
			return out, store.ErrNotFound
		}
		if strings.TrimSpace(r.Person.Name) == "" {
			return out, errors.New("invalid: 请填写本书人物名称")
		}
		if current == nil || current.SourceID != "" {
			id = store.NewID("person")
		}
		p.Cast = append(p.Cast, model.NovelPerson{ID: id, Mode: "local", Name: strings.TrimSpace(r.Person.Name), Description: r.Person.Description, Personality: r.Person.Personality})
	case "override":
		c, err := s.Store.GetCharacter(id)
		if err != nil {
			return out, err
		}
		out.Sources["characters/"+c.ID] = c.Revision
		overrides := map[string]string{}
		for _, k := range []string{"name", "description", "personality"} {
			if v, ok := r.Person.Overrides[k]; ok {
				overrides[k] = v
			}
		}
		p.Cast = append(p.Cast, model.NovelPerson{
			ID:             c.ID,
			Mode:           "linked",
			SourceID:       c.ID,
			SourceRevision: c.Revision,
			Name:           c.Name,
			Description:    c.Description,
			Personality:    c.Personality,
			Overrides:      overrides,
		})
		out.Answer = fmt.Sprintf("继承共享角色《%s》 · v%d，并覆盖 %d 个本书专属字段。不会修改共享原件。", c.Name, c.Revision, len(overrides))
	case "resolve":
		if current == nil || current.SourceID == "" {
			return out, store.ErrNotFound
		}
		c, err := s.Store.GetCharacter(current.SourceID)
		if err != nil {
			return out, err
		}
		out.Sources["characters/"+c.ID] = c.Revision
		nextOverrides := map[string]string{}
		for k, v := range current.Overrides {
			nextOverrides[k] = v
		}
		for field, choice := range r.ResolveFields {
			if choice == "remote" {
				delete(nextOverrides, field)
			}
		}
		updated := *current
		updated.SourceRevision = c.Revision
		updated.Name = c.Name
		updated.Description = c.Description
		updated.Personality = c.Personality
		updated.Overrides = nextOverrides
		p.Cast = append(p.Cast, updated)
		out.Answer = fmt.Sprintf("已按字段完成《%s》与共享卡 v%d 的三方合并。", c.Name, c.Revision)
	case "pinned", "linked":
		if current != nil && current.SourceID == "" {
			return out, store.ErrInvalidID
		}
		c, err := s.Store.GetCharacter(id)
		if err != nil {
			return out, err
		}
		out.Sources["characters/"+c.ID] = c.Revision
		out.Answer = fmt.Sprintf("共享角色《%s》 · v%d\n简介：%s\n性格：%s\n不带入 RP 会话、开场白、角色指令或世界观。", c.Name, c.Revision, c.Description, c.Personality)
		if r.Mode == "linked" {
			p.CharacterIDs = append(p.CharacterIDs, c.ID)
		} else {
			p.Cast = append(p.Cast, model.NovelPerson{ID: c.ID, Mode: "pinned", SourceID: c.ID, SourceRevision: c.Revision, Name: c.Name, Description: c.Description, Personality: c.Personality})
		}
	default:
		return out, store.ErrInvalidID
	}
	out.Project = p
	return out, nil
}

// Resolve a novel's allowed fields independently of the RP prompt pipeline.
func (s *Service) novelSources(p model.NovelProject) (*model.WorldBible, []model.CharacterCard, store.Sources, error) {
	world, chars, refs, err := s.Store.Resolve(p.WorldID, p.CharacterIDs)
	if err != nil {
		return nil, nil, nil, err
	}
	if p.FixedWorld != nil {
		world = p.FixedWorld
	}
	for i, c := range chars {
		chars[i] = model.CharacterCard{ID: c.ID, Name: c.Name, Description: c.Description, Personality: c.Personality}
	}
	for _, c := range p.Cast {
		if c.EffectiveMode() == "linked" && c.SourceID != "" {
			_, liveCards, liveRefs, err := s.Store.Resolve("", []string{c.SourceID})
			if err != nil {
				return nil, nil, nil, err
			}
			for k, v := range liveRefs {
				refs[k] = v
			}
			live := liveCards[0]
			eff := model.CharacterCard{
				ID:          c.ID,
				Name:        live.Name,
				Description: live.Description,
				Personality: live.Personality,
			}
			if v, ok := c.Overrides["name"]; ok && strings.TrimSpace(v) != "" {
				eff.Name = v
			}
			if v, ok := c.Overrides["description"]; ok {
				eff.Description = v
			}
			if v, ok := c.Overrides["personality"]; ok {
				eff.Personality = v
			}
			chars = append(chars, eff)
			continue
		}
		chars = append(chars, model.CharacterCard{ID: c.ID, Name: c.Name, Description: c.Description, Personality: c.Personality})
	}
	return world, chars, refs, nil
}

func sourceNotes(world *model.WorldBible, chars []model.CharacterCard) string {
	var b strings.Builder
	if world != nil {
		fmt.Fprintf(&b, "世界观：%s %s\n", world.Name, world.GlobalRules)
	}
	for _, c := range chars {
		fmt.Fprintf(&b, "角色：%s %s %s\n", c.Name, c.Description, c.Personality)
	}
	return b.String()
}

func (s *Service) rpSources(session model.RPSession) (*model.WorldBible, []model.CharacterCard, error) {
	if session.Pinned {
		if len(session.FixedCharacters) != len(session.CharacterIDs) {
			return nil, nil, store.ErrConflict
		}
		return session.FixedWorld, session.FixedCharacters, nil
	}
	w, c, _, err := s.Store.Resolve(session.WorldID, session.CharacterIDs)
	return w, c, err
}
