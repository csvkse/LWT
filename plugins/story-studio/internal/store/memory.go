package store

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"linuxwebtool.local/story-studio/internal/model"
)

type MemorySnapshot struct {
	Path    string            `json:"path"`
	Files   map[string]string `json:"files"`
	KB      string            `json:"kb"`
	Token   string            `json:"token"`
	Indexed bool              `json:"indexed"`
}

// Only a dedicated, single-connector library is eligible for story recall.
func (s *Store) Memory(id string, acknowledge string) (MemorySnapshot, error) {
	var m MemorySnapshot
	if validateID(id) != nil {
		return m, ErrInvalidID
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	dir := s.bookDir(id)
	if err := s.recoverBook(id); err != nil {
		return m, err
	}
	if err := checkBook(dir); err != nil {
		return m, err
	}
	var p model.NovelProject
	if err := readJSON(filepath.Join(dir, "project.json"), &p); err != nil {
		return m, err
	}
	for _, b := range p.RAGBindings {
		if b.Role == "story_memory" {
			if m.KB != "" {
				return m, errors.New("invalid: 每本作品只能关联一个作品记忆库")
			}
			m.KB = b.KBID
		}
	}
	m.Path = filepath.Join(dir, "memory")
	m.Files = map[string]string{}
	docs, err := projectFiles(&p)
	if err != nil {
		return m, err
	}
	for key := range docs {
		if p.MemoryDocuments[key] {
			b, err := readRegular(documentPath(dir, key, true))
			if err != nil {
				return m, err
			}
			m.Files[key] = digest(b)
		}
	}
	list, err := s.listChaptersLocked(id, false)
	if err != nil {
		return m, err
	}
	for _, ch := range list {
		if ch.InMemory {
			if err := loadBody(dir, &ch); err != nil {
				return m, err
			}
			m.Files["chapters/"+ch.ID+".md"] = ch.BodyHash
		}
	}
	err = filepath.WalkDir(m.Path, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Type()&os.ModeSymlink != 0 {
			return ErrInvalidID
		}
		if !d.IsDir() && strings.EqualFold(filepath.Ext(path), ".md") {
			key, err := filepath.Rel(m.Path, path)
			if err != nil {
				return err
			}
			if m.Files[filepath.ToSlash(key)] == "" {
				return errors.New("invalid: 记忆目录存在未授权文件，已停止索引")
			}
		}
		return nil
	})
	if err != nil {
		return m, err
	}
	b, _ := json.Marshal(m)
	m.Token = digest(b)
	path := filepath.Join(dir, ".story-studio", "index-state.json")
	if acknowledge != "" {
		if acknowledge != m.Token || m.KB == "" {
			return m, ErrConflict
		}
		if err := writeJSON(path, m.Token, 0600); err != nil {
			return m, err
		}
	}
	var last string
	m.Indexed = readJSON(path, &last) == nil && last == m.Token
	return m, nil
}
