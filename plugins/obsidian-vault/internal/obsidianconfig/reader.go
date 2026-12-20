package obsidianconfig

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"lwt/obsidian-vault/internal/model"
)

// Read 只读解析 Vault 内的 .obsidian/app.json 与 obsidian-folder-notes/data.json。
// 任何文件缺失或解析失败均平滑降级，绝不向 .obsidian/ 写入任何内容。
func Read(vaultRoot string) model.ObsidianConfig {
	cfg := model.ObsidianConfig{
		NewLinkFormat: "shortest",
	}

	obsDir := filepath.Join(vaultRoot, ".obsidian")
	if fi, err := os.Stat(obsDir); err != nil || !fi.IsDir() {
		return cfg
	}
	cfg.HasObsidianDir = true

	// 1. 解析 .obsidian/app.json
	if raw, err := os.ReadFile(filepath.Join(obsDir, "app.json")); err == nil {
		var app struct {
			AttachmentFolderPath string   `json:"attachmentFolderPath"`
			NewFileFolderPath    string   `json:"newFileFolderPath"`
			NewLinkFormat        string   `json:"newLinkFormat"`
			UseMarkdownLinks     bool     `json:"useMarkdownLinks"`
			UserIgnoreFilters    []string `json:"userIgnoreFilters"`
		}
		if json.Unmarshal(raw, &app) == nil {
			cfg.AttachmentFolderPath = strings.TrimSpace(app.AttachmentFolderPath)
			cfg.NewFileFolderPath = strings.TrimSpace(app.NewFileFolderPath)
			if v := strings.ToLower(strings.TrimSpace(app.NewLinkFormat)); v == "shortest" || v == "relative" || v == "absolute" {
				cfg.NewLinkFormat = v
			}
			cfg.UseMarkdownLinks = app.UseMarkdownLinks
			for _, f := range app.UserIgnoreFilters {
				f = strings.TrimSpace(f)
				if f != "" {
					cfg.UserIgnoreFilters = append(cfg.UserIgnoreFilters, f)
				}
			}
		}
	}

	// 2. 解析 LostPaul obsidian-folder-notes（兼容两种常见目录名）
	candidates := []string{
		filepath.Join(obsDir, "plugins", "obsidian-folder-notes", "data.json"),
		filepath.Join(obsDir, "plugins", "folder-notes", "data.json"),
	}
	for _, p := range candidates {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var fn map[string]any
		if json.Unmarshal(raw, &fn) != nil {
			continue
		}
		cfg.HasFolderNotesPlugin = true
		if v, ok := fn["storageLocation"].(string); ok {
			cfg.FolderNoteStorage = mapStorageLocation(v)
		} else if v, ok := fn["storage"].(string); ok {
			cfg.FolderNoteStorage = mapStorageLocation(v)
		}
		if v, ok := fn["indexFileName"].(string); ok && strings.TrimSpace(v) != "" {
			cfg.FolderNoteName = strings.TrimSuffix(strings.TrimSpace(v), ".md")
		} else if v, ok := fn["folderNoteName"].(string); ok && strings.TrimSpace(v) != "" {
			cfg.FolderNoteName = strings.TrimSuffix(strings.TrimSpace(v), ".md")
		}
		if v, ok := fn["hideFolderNote"].(bool); ok {
			cfg.HideFolderNote = v
		} else if v, ok := fn["hideNoteInExplorer"].(bool); ok {
			cfg.HideFolderNote = v
		}
		break
	}

	// 3. 解析 hidden-folder-obsidian 隐藏目录正则（若启用）
	if raw, err := os.ReadFile(filepath.Join(obsDir, "plugins", "hidden-folder-obsidian", "data.json")); err == nil {
		var hf struct {
			Folders string `json:"folders"`
			Enable  bool   `json:"enable"`
		}
		if json.Unmarshal(raw, &hf) == nil && hf.Enable && strings.TrimSpace(hf.Folders) != "" {
			cfg.HiddenFolderRegex = strings.TrimSpace(hf.Folders)
		}
	}

	return cfg
}

func mapStorageLocation(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "outside":
		return "external"
	case "index":
		return "index"
	case "inside", "folder", "subfolder":
		return "same-name"
	default:
		return strings.ToLower(strings.TrimSpace(raw))
	}
}

// ReadBookmarks 只读解析 .obsidian/bookmarks.json，扁平化提取 file/folder 书签。
func ReadBookmarks(vaultRoot string) []model.BookmarkItem {
	raw, err := os.ReadFile(filepath.Join(vaultRoot, ".obsidian", "bookmarks.json"))
	if err != nil {
		return []model.BookmarkItem{}
	}
	var root struct {
		Items []map[string]any `json:"items"`
	}
	if json.Unmarshal(raw, &root) != nil {
		return []model.BookmarkItem{}
	}
	var out []model.BookmarkItem
	var walk func(items []map[string]any)
	walk = func(items []map[string]any) {
		for _, it := range items {
			typ, _ := it["type"].(string)
			p, _ := it["path"].(string)
			title, _ := it["title"].(string)
			if typ == "group" {
				if sub, ok := it["items"].([]any); ok {
					var conv []map[string]any
					for _, s := range sub {
						if m, ok := s.(map[string]any); ok {
							conv = append(conv, m)
						}
					}
					walk(conv)
				}
				continue
			}
			if (typ == "file" || typ == "folder") && strings.TrimSpace(p) != "" {
				if title == "" {
					title = strings.TrimSuffix(filepath.Base(p), ".md")
				}
				out = append(out, model.BookmarkItem{Type: typ, Title: title, Path: p})
			}
		}
	}
	walk(root.Items)
	return out
}
