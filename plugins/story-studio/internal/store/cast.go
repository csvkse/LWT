package store

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"

	"linuxwebtool.local/story-studio/internal/model"
)

// Sources is kept with the proposal, never accepted from the client.
type Sources map[string]int64

func (s *Store) sourceLocked(kind, id string, out any) error {
	if validateID(id) != nil {
		return ErrInvalidID
	}
	err := readJSON(filepath.Join(s.dir, kind, id+".json"), out)
	if errors.Is(err, ErrNotFound) {
		return fmt.Errorf("%w：共享资料缺失，请解除关联或重新选择", ErrConflict)
	}
	return err
}

func (s *Store) resolveLocked(worldID string, ids []string) (*model.WorldBible, []model.CharacterCard, Sources, error) {
	refs := Sources{}
	var world *model.WorldBible
	if worldID != "" {
		world = new(model.WorldBible)
		if err := s.sourceLocked("worlds", worldID, world); err != nil {
			return nil, nil, nil, err
		}
		refs["worlds/"+worldID] = world.Revision
	}
	var chars []model.CharacterCard
	for _, id := range ids {
		var c model.CharacterCard
		if err := s.sourceLocked("characters", id, &c); err != nil {
			return nil, nil, nil, err
		}
		refs["characters/"+id] = c.Revision
		chars = append(chars, c)
	}
	return world, chars, refs, nil
}

func (s *Store) Resolve(worldID string, ids []string) (*model.WorldBible, []model.CharacterCard, Sources, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.resolveLocked(worldID, ids)
}

func (s *Store) checkSourcesLocked(refs Sources) error {
	for key, version := range refs {
		kind, id, _ := strings.Cut(key, "/")
		var source struct {
			Revision int64 `json:"revision"`
		}
		if kind != "characters" && kind != "worlds" {
			return ErrInvalidID
		}
		if err := s.sourceLocked(kind, id, &source); err != nil {
			return err
		}
		if source.Revision != version {
			return fmt.Errorf("%w：共享设定已经更新，请重新预览", ErrConflict)
		}
	}
	return nil
}

func sameCast(a, b model.NovelProject) bool {
	return slices.Equal(a.CharacterIDs, b.CharacterIDs) && a.WorldID == b.WorldID && reflect.DeepEqual(a.Cast, b.Cast) && reflect.DeepEqual(a.FixedWorld, b.FixedWorld)
}

type Usage struct {
	Books    int `json:"books"`
	Sessions int `json:"sessions"`
}

func (s *Store) Usage(kind, id string) (Usage, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.usageLocked(kind, id)
}
func (s *Store) usageLocked(kind, id string) (Usage, error) {
	var usage Usage
	if validateID(id) != nil {
		return usage, ErrInvalidID
	}
	matches := func(world string, chars []string) bool {
		if kind == "worlds" {
			return world == id
		}
		return slices.Contains(chars, id)
	}
	for _, group := range []string{"novels", "rp"} {
		dir := filepath.Join(s.dir, group)
		entries, err := os.ReadDir(dir)
		if err != nil {
			return usage, err
		}
		for _, e := range entries {
			if group == "novels" {
				if !e.IsDir() {
					continue
				}
				var p model.NovelProject
				err = readJSON(filepath.Join(dir, e.Name(), "project.json"), &p)
				if errors.Is(err, ErrNotFound) {
					continue
				}
				if err != nil {
					return usage, err
				}
				if matches(p.WorldID, p.CharacterIDs) {
					usage.Books++
				} else if kind == "characters" {
					for _, cp := range p.Cast {
						if cp.EffectiveMode() == "linked" && cp.SourceID == id {
							usage.Books++
							break
						}
					}
				}
			} else {
				if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
					continue
				}
				var r model.RPSession
				if err = readJSON(filepath.Join(dir, e.Name()), &r); err != nil {
					return usage, err
				}
				if !r.Pinned && matches(r.WorldID, r.CharacterIDs) {
					usage.Sessions++
				}
			}
		}
	}
	return usage, nil
}
func (s *Store) guardDeleteLocked(kind, id string) error {
	u, err := s.usageLocked(kind, id)
	if err != nil {
		return err
	}
	if u.Books+u.Sessions > 0 {
		return fmt.Errorf("%w：仍有 %d 部小说、%d 个 RP 会话引用，不能删除", ErrConflict, u.Books, u.Sessions)
	}
	return nil
}
