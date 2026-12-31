package store

import (
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"

	"linuxwebtool.local/story-studio/internal/model"
)

// The JSON commit marker contains only management data for these documents.
func projectFiles(p *model.NovelProject) (map[string]*string, error) {
	files := map[string]*string{"outline.md": &p.OutlineMD, "world.md": &p.Bible}
	for i := range p.Cast {
		person := &p.Cast[i]
		if validateID(person.ID) != nil {
			return nil, ErrInvalidID
		}
		key := "cast/" + person.ID + ".md"
		if files[key] != nil {
			return nil, ErrInvalidID
		}
		files[key] = &person.Description
	}
	return files, nil
}
func projectHash(files map[string]*string) string {
	keys := make([]string, 0, len(files))
	for key := range files {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, key := range keys {
		b.WriteString(key)
		b.WriteString(digest([]byte(*files[key])))
	}
	return digest([]byte(b.String()))
}
func documentPath(dir, key string, shared bool) string {
	zone := "private"
	if shared {
		zone = "memory"
	}
	return filepath.Join(dir, zone, key)
}
func readProject(dir string, p *model.NovelProject) error {
	if err := readJSON(filepath.Join(dir, "project.json"), p); err != nil {
		return err
	}
	if p.DocumentsHash == "" {
		return errors.New("invalid: 请使用新的 Markdown 工作区，已有作品保留在原目录")
	}
	if err := checkBook(dir); err != nil {
		return err
	}
	files, err := projectFiles(p)
	if err != nil {
		return err
	}
	for key, field := range files {
		b, err := readRegular(documentPath(dir, key, p.MemoryDocuments[key]))
		if err != nil {
			return err
		}
		if !utf8.Valid(b) {
			return errors.New("invalid: 作品文件必须为 UTF-8")
		}
		*field = string(b)
	}
	p.DocumentsHash = projectHash(files)
	return nil
}
func writeProject(dir string, p *model.NovelProject) error {
	if err := prepareBook(dir); err != nil {
		return err
	}
	meta := *p
	meta.Cast = append([]model.NovelPerson(nil), p.Cast...)
	files, err := projectFiles(&meta)
	if err != nil {
		return err
	}
	meta.DocumentsHash = projectHash(files)
	for key, field := range files {
		path := documentPath(dir, key, p.MemoryDocuments[key])
		other := documentPath(dir, key, !p.MemoryDocuments[key])
		b, err := readRegular(path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if err != nil || string(b) != *field {
			if err := writeAtomic(path, []byte(*field), 0600); err != nil {
				return err
			}
			if err := syncDir(filepath.Dir(path)); err != nil {
				return err
			}
		}
		if err := os.Remove(other); err == nil {
			if err = syncDir(filepath.Dir(other)); err != nil {
				return err
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		*field = ""
	}
	p.DocumentsHash = meta.DocumentsHash
	return writeJSON(filepath.Join(dir, "project.json"), meta, 0600)
}

func (s *Store) currentProject(id string) (model.NovelProject, error) {
	var p model.NovelProject
	if validateID(id) != nil {
		return p, ErrInvalidID
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.recoverBook(id); err != nil {
		return p, err
	}
	err := readProject(s.bookDir(id), &p)
	return p, err
}
