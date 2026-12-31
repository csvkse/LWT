package store

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"linuxwebtool.local/story-studio/internal/model"
)

func chapterDir(dir string) string { return filepath.Join(dir, ".story-studio", "chapters") }
func chapterFile(dir, id string, shared bool) string {
	zone := "private"
	if shared {
		zone = "memory"
	}
	return filepath.Join(dir, zone, "chapters", id+".md")
}
func checkDirectory(path string) error {
	f, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !f.IsDir() {
		return ErrInvalidID
	}
	return nil
}
func checkBook(dir string) error {
	for _, sub := range []string{".", ".story-studio", ".story-studio/chapters", "private", "private/cast", "private/chapters", "memory", "memory/cast", "memory/chapters"} {
		if err := checkDirectory(filepath.Join(dir, sub)); err != nil {
			return err
		}
	}
	return nil
}
func prepareBook(dir string) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if err := checkDirectory(dir); err != nil {
		return err
	}
	for _, sub := range []string{".story-studio", ".story-studio/chapters", "private", "private/cast", "private/chapters", "memory", "memory/cast", "memory/chapters"} {
		path := filepath.Join(dir, sub)
		if err := os.MkdirAll(path, 0700); err != nil {
			return err
		}
		f, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if !f.IsDir() {
			return ErrInvalidID
		}
	}
	return nil
}
func digest(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }
func readRegular(path string) ([]byte, error) {
	f, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !f.Mode().IsRegular() {
		return nil, ErrInvalidID
	}
	return os.ReadFile(path)
}
func loadBody(dir string, ch *model.NovelChapter) error {
	if validateID(ch.ID) != nil {
		return ErrInvalidID
	}
	if err := checkDirectory(filepath.Dir(chapterFile(dir, ch.ID, ch.InMemory))); err != nil {
		return err
	}
	b, err := readRegular(chapterFile(dir, ch.ID, ch.InMemory))
	if err != nil {
		return err
	}
	title, body, ok := strings.Cut(strings.ReplaceAll(string(b), "\r\n", "\n"), "\n\n")
	if !ok || !strings.HasPrefix(title, "# ") || strings.ContainsAny(title, "\r\n") || !utf8.Valid(b) {
		return errors.New("invalid: 章节应以 # 标题和空行开头，请检查原稿")
	}
	hash := digest(b)
	if hash != ch.BodyHash {
		ch.SummaryStale = true
	}
	ch.BodyHash = hash
	ch.Title = title[2:]
	ch.ContentMD = body
	return nil
}
func writeChapter(dir string, ch *model.NovelChapter) error {
	if validateID(ch.ID) != nil || strings.ContainsAny(ch.Title, "\r\n") {
		return ErrInvalidID
	}
	if err := prepareBook(dir); err != nil {
		return err
	}
	if strings.TrimSpace(ch.ContentMD) == "" {
		ch.InMemory = false
	}
	ch.ContentMD = strings.ReplaceAll(ch.ContentMD, "\r\n", "\n")
	b := []byte("# " + ch.Title + "\n\n" + ch.ContentMD)
	path := chapterFile(dir, ch.ID, ch.InMemory)
	other := chapterFile(dir, ch.ID, !ch.InMemory)
	cur, err := readRegular(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	ch.BodyHash = digest(b)
	if errors.Is(err, os.ErrNotExist) {
		if src, e := readRegular(other); e == nil && digest(src) == ch.BodyHash {
			if err := os.Link(other, path); err != nil {
				return err
			}
			if err := syncDir(filepath.Dir(path)); err != nil {
				return err
			}
			cur = src
		}
	}
	if digest(cur) != ch.BodyHash {
		before, _ := os.Stat(path)
		if err := writeAtomic(path, b, 0600); err != nil {
			return err
		}
		if before != nil && before.Size() == int64(len(b)) {
			after, e := os.Stat(path)
			if e != nil {
				return e
			}
			if before.ModTime().UnixNano()/100 == after.ModTime().UnixNano()/100 {
				stamp := before.ModTime().Add(2 * time.Second)
				if e = os.Chtimes(path, stamp, stamp); e != nil {
					return e
				}
				after, e = os.Stat(path)
				if e != nil {
					return e
				}
				if before.ModTime().UnixNano()/100 == after.ModTime().UnixNano()/100 {
					return ErrConflict
				}
			}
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
	meta := *ch
	meta.ContentMD = ""
	return writeJSON(filepath.Join(chapterDir(dir), ch.ID+".json"), meta, 0600)
}
func removeChapter(dir, id string) error {
	if validateID(id) != nil {
		return ErrInvalidID
	}
	for _, shared := range []bool{false, true} {
		path := chapterFile(dir, id, shared)
		if err := removeFile(path); err != nil {
			return err
		}
		if err := syncDir(filepath.Dir(path)); err != nil {
			return err
		}
	}
	return removeFile(filepath.Join(chapterDir(dir), id+".json"))
}
