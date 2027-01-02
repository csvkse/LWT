package obsidian

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"lwt/shared/lwtkit/obsidianbind"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/storage"
)

const (
	PluginID          = "resource-hub"
	PluginName        = "资源中心"
	AdapterType       = "resource-hub"
	DefaultSlotID     = "library:cards"
	DefaultSubdir     = "ResourceHub"
	maxInlineTextSize = 2 * 1024 * 1024 // 2 MiB
)

// ErrReadOnly is returned when attempting bidirectional write-back against resource-hub.
var ErrReadOnly = errors.New("resource-hub is read-only; bidirectional write-back is not supported")

// ResourceHubObsidianAdapter implements obsidianbind.ObsidianPathAdapter for resource-hub.
type ResourceHubObsidianAdapter struct {
	store *storage.Store
}

// NewResourceHubObsidianAdapter constructs an adapter backed by storage.Store.
func NewResourceHubObsidianAdapter(store *storage.Store) *ResourceHubObsidianAdapter {
	return &ResourceHubObsidianAdapter{store: store}
}

// Compile-time interface check.
var _ obsidianbind.ObsidianPathAdapter = (*ResourceHubObsidianAdapter)(nil)

// Type returns the adapter identifier.
func (a *ResourceHubObsidianAdapter) Type() string {
	return AdapterType
}

// Capabilities declares resource-hub's supported sync strategies.
func (a *ResourceHubObsidianAdapter) Capabilities() obsidianbind.AdapterCapabilities {
	return obsidianbind.AdapterCapabilities{
		SupportsBiDir:  false,
		SupportsAssets: true,
		SupportedStrategies: []obsidianbind.SyncStrategy{
			obsidianbind.StrategyMirrorOneWay,
			obsidianbind.StrategyOnDemandSnapshot,
		},
		DefaultConflictPolicy: obsidianbind.ConflictSourceWins,
	}
}

// ExportDir returns the local Markdown knowledge-card export directory.
func (a *ResourceHubObsidianAdapter) ExportDir() string {
	if a == nil || a.store == nil {
		return ""
	}
	return filepath.Join(a.store.Layout().Exports, "obsidian")
}

// ExportSpec returns the self-describing PluginExportSpec for resource-hub.
func (a *ResourceHubObsidianAdapter) ExportSpec() obsidianbind.PluginExportSpec {
	caps := a.Capabilities()
	return obsidianbind.PluginExportSpec{
		SchemaVersion: obsidianbind.SchemaVersion,
		PluginID:      PluginID,
		PluginName:    PluginName,
		AdapterType:   AdapterType,
		Slots: []obsidianbind.ExportSlot{
			{
				SlotID:                DefaultSlotID,
				Label:                 "资源中心知识卡片与摘要库",
				Description:           "将已下载与导出的本地资源生成含 YAML Frontmatter 的 Markdown 知识卡片及目录索引 index.md",
				DefaultSubdir:         DefaultSubdir,
				SupportedStrategies:   caps.SupportedStrategies,
				DefaultStrategy:       obsidianbind.StrategyMirrorOneWay,
				DefaultConflictPolicy: caps.DefaultConflictPolicy,
				ReadOnly:              true,
				Metadata: map[string]string{
					"exportDir": a.ExportDir(),
				},
			},
			{
				SlotID:                "library:exports",
				Label:                 "仅 UTF-8 导出文本与合并文档",
				Description:           "仅同步 resource-hub 已转换的 export / merged 文本资源卡片",
				DefaultSubdir:         DefaultSubdir + "/Exports",
				SupportedStrategies:   caps.SupportedStrategies,
				DefaultStrategy:       obsidianbind.StrategyMirrorOneWay,
				DefaultConflictPolicy: caps.DefaultConflictPolicy,
				ReadOnly:              true,
				Metadata: map[string]string{
					"exportDir": a.ExportDir(),
					"kindOnly":  "export,merged",
				},
			},
		},
	}
}

// ValidateSource verifies the export directory is usable and the slot/strategy are valid.
func (a *ResourceHubObsidianAdapter) ValidateSource(ctx context.Context, spec obsidianbind.BindingSpec) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if a == nil || a.store == nil {
		return errors.New("resource-hub store is not initialized")
	}
	if spec.Strategy != "" && !a.supportsStrategy(spec.Strategy) {
		return fmt.Errorf("strategy %q is not supported by %s (supported: mirror_one_way, on_demand_snapshot)", spec.Strategy, AdapterType)
	}
	if slot := strings.TrimSpace(spec.SlotID); slot != "" && slot != DefaultSlotID && slot != "library:exports" {
		return fmt.Errorf("unsupported slotId %q", spec.SlotID)
	}
	dir := a.ExportDir()
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return fmt.Errorf("ensure export directory %s: %w", dir, err)
	}
	fi, err := os.Stat(dir)
	if err != nil {
		return fmt.Errorf("stat export directory: %w", err)
	}
	if !fi.IsDir() {
		return fmt.Errorf("export path %s is not a directory", dir)
	}
	return nil
}

// PrepareExport generates/refreshes Markdown knowledge cards and index.md under {exportsDir}/obsidian/.
func (a *ResourceHubObsidianAdapter) PrepareExport(ctx context.Context, spec obsidianbind.BindingSpec) (int, error) {
	if err := a.ValidateSource(ctx, spec); err != nil {
		return 0, err
	}
	exportDir := a.ExportDir()
	files := a.filterFiles(spec.SlotID, a.store.ListFiles())
	sort.Slice(files, func(i, j int) bool {
		if files[i].Kind != files[j].Kind {
			return files[i].Kind < files[j].Kind
		}
		return files[i].ID < files[j].ID
	})

	var indexBuf strings.Builder
	indexBuf.WriteString("---\n")
	indexBuf.WriteString("lwt_source: resource-hub\n")
	indexBuf.WriteString("lwt_id: index\n")
	indexBuf.WriteString("title: \"资源中心索引\"\n")
	fmt.Fprintf(&indexBuf, "total_items: %d\n", len(files))
	indexBuf.WriteString("---\n\n")
	indexBuf.WriteString("# 资源中心知识卡片索引\n\n")

	written := 0
	for _, f := range files {
		if err := ctx.Err(); err != nil {
			return written, err
		}
		relPath := cardRelativePath(f)
		cardBytes := a.renderFileCard(f)
		fullPath := filepath.Join(exportDir, filepath.FromSlash(relPath))
		if err := writeIfChanged(fullPath, cardBytes); err != nil {
			return written, err
		}
		written++
		linkTarget := strings.TrimSuffix(relPath, ".md")
		title := strings.TrimSpace(f.Title)
		if title == "" {
			title = f.Filename
		}
		fmt.Fprintf(&indexBuf, "- [[%s|%s]] (`%s`, %d bytes)\n", linkTarget, title, f.Kind, f.Size)
	}
	if len(files) == 0 {
		indexBuf.WriteString("_暂无已入库资源。_\n")
	}
	if err := writeIfChanged(filepath.Join(exportDir, "index.md"), []byte(indexBuf.String())); err != nil {
		return written, err
	}
	return written, nil
}

// Scan ensures cards are prepared and returns Markdown entries changed after sinceCursor.
func (a *ResourceHubObsidianAdapter) Scan(ctx context.Context, spec obsidianbind.BindingSpec, sinceCursor string) ([]obsidianbind.SourceEntry, string, error) {
	if _, err := a.PrepareExport(ctx, spec); err != nil {
		return nil, "", err
	}
	exportDir := a.ExportDir()

	var sinceTime time.Time
	if strings.TrimSpace(sinceCursor) != "" {
		if parsed, perr := time.Parse(time.RFC3339Nano, strings.TrimSpace(sinceCursor)); perr == nil {
			sinceTime = parsed.UTC()
		}
	}

	var entries []obsidianbind.SourceEntry
	var maxMod time.Time

	err := filepath.WalkDir(exportDir, func(p string, d fs.DirEntry, werr error) error {
		if werr != nil {
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if d.IsDir() {
			if strings.HasPrefix(d.Name(), ".") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(strings.ToLower(d.Name()), ".md") {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil {
			return nil
		}
		modUTC := info.ModTime().UTC()
		if modUTC.After(maxMod) {
			maxMod = modUTC
		}
		if !sinceTime.IsZero() && !modUTC.After(sinceTime) {
			return nil
		}

		rel, rerr := filepath.Rel(exportDir, p)
		if rerr != nil {
			return nil
		}
		logicalPath := path.Clean(filepath.ToSlash(rel))
		if strings.HasPrefix(logicalPath, "../") || logicalPath == "." {
			return nil
		}

		raw, readErr := os.ReadFile(p)
		if readErr != nil {
			return readErr
		}
		sum := sha256.Sum256(raw)

		kind := "markdown"
		if logicalPath == "index.md" {
			kind = "folder_note"
		}
		entries = append(entries, obsidianbind.SourceEntry{
			LogicalPath: logicalPath,
			SourceKey:   logicalPath,
			Kind:        kind,
			ContentHash: hex.EncodeToString(sum[:]),
			ModifiedAt:  modUTC,
			ReadOnly:    true,
			Frontmatter: map[string]any{
				"lwt_source": PluginID,
				"lwt_id":     logicalPath,
			},
		})
		return nil
	})
	if err != nil {
		return nil, "", err
	}

	sort.Slice(entries, func(i, j int) bool {
		return entries[i].LogicalPath < entries[j].LogicalPath
	})

	nextCursor := sinceCursor
	if !maxMod.IsZero() {
		nextCursor = maxMod.Format(time.RFC3339Nano)
	}
	return entries, nextCursor, nil
}

// RenderMarkdown reads the prepared Markdown card safely inside ExportDir.
func (a *ResourceHubObsidianAdapter) RenderMarkdown(ctx context.Context, spec obsidianbind.BindingSpec, entry obsidianbind.SourceEntry) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if a == nil || a.store == nil {
		return nil, errors.New("resource-hub store is not initialized")
	}
	rel := strings.TrimSpace(entry.LogicalPath)
	if rel == "" {
		rel = strings.TrimSpace(entry.SourceKey)
	}
	exportDir := a.ExportDir()
	full := filepath.Clean(filepath.Join(exportDir, filepath.FromSlash(rel)))
	if !strings.HasPrefix(full, exportDir+string(os.PathSeparator)) {
		return nil, fmt.Errorf("invalid logical path %q", rel)
	}
	return os.ReadFile(full)
}

// ApplyBack is unsupported because resource-hub is a read-only asset archive.
func (a *ResourceHubObsidianAdapter) ApplyBack(ctx context.Context, spec obsidianbind.BindingSpec, relPath string, content []byte, baseHash string) error {
	return ErrReadOnly
}

func (a *ResourceHubObsidianAdapter) supportsStrategy(st obsidianbind.SyncStrategy) bool {
	for _, s := range a.Capabilities().SupportedStrategies {
		if s == st {
			return true
		}
	}
	return false
}

func (a *ResourceHubObsidianAdapter) filterFiles(slotID string, files []domain.StoredFile) []domain.StoredFile {
	if strings.TrimSpace(slotID) != "library:exports" {
		return files
	}
	out := make([]domain.StoredFile, 0, len(files))
	for _, f := range files {
		if f.Kind == "export" || f.Kind == "merged" {
			out = append(out, f)
		}
	}
	return out
}

func (a *ResourceHubObsidianAdapter) renderFileCard(f domain.StoredFile) []byte {
	title := strings.TrimSpace(f.Title)
	if title == "" {
		title = f.Filename
	}
	var b strings.Builder
	b.WriteString("---\n")
	b.WriteString("lwt_source: resource-hub\n")
	fmt.Fprintf(&b, "file_id: %q\n", f.ID)
	fmt.Fprintf(&b, "title: %q\n", title)
	fmt.Fprintf(&b, "kind: %q\n", safeKind(f.Kind))
	if f.SHA256 != "" {
		fmt.Fprintf(&b, "sha256: %q\n", f.SHA256)
	}
	if len(f.Authors) > 0 {
		fmt.Fprintf(&b, "authors: %q\n", strings.Join(f.Authors, ", "))
	}
	if f.License != "" {
		fmt.Fprintf(&b, "license: %q\n", f.License)
	}
	if f.DetailURL != "" {
		fmt.Fprintf(&b, "detail_url: %q\n", f.DetailURL)
	}
	if f.SourceID != "" {
		fmt.Fprintf(&b, "source_id: %q\n", f.SourceID)
	}
	b.WriteString("---\n\n")
	fmt.Fprintf(&b, "# %s\n\n", title)
	fmt.Fprintf(&b, "- **文件 ID**: `%s`\n", f.ID)
	fmt.Fprintf(&b, "- **类型**: `%s` | **MIME**: `%s` | **大小**: %d bytes\n", safeKind(f.Kind), f.MIME, f.Size)
	if len(f.Authors) > 0 {
		fmt.Fprintf(&b, "- **作者**: %s\n", strings.Join(f.Authors, ", "))
	}
	if f.License != "" {
		fmt.Fprintf(&b, "- **许可协议**: %s\n", f.License)
	}
	if f.DetailURL != "" {
		fmt.Fprintf(&b, "- **详情链接**: %s\n", f.DetailURL)
	}
	if f.SHA256 != "" {
		fmt.Fprintf(&b, "- **SHA-256**: `%s`\n", f.SHA256)
	}

	if body, ok := a.tryReadInlineText(f); ok {
		b.WriteString("\n## 正文内容\n\n")
		b.WriteString(strings.TrimRight(body, "\n"))
		b.WriteString("\n")
	} else if f.RelativePath != "" {
		fmt.Fprintf(&b, "\n> 原始附件未内联（体积超限或非纯文本）：`%s`\n", f.RelativePath)
	}
	return []byte(b.String())
}

func (a *ResourceHubObsidianAdapter) tryReadInlineText(f domain.StoredFile) (string, bool) {
	if f.RelativePath == "" || f.Size > maxInlineTextSize {
		return "", false
	}
	mimeLower := strings.ToLower(f.MIME)
	extLower := strings.ToLower(filepath.Ext(f.Filename))
	isText := strings.HasPrefix(mimeLower, "text/") || extLower == ".txt" || extLower == ".md" || extLower == ".markdown"
	if !isText {
		return "", false
	}
	root := a.store.Layout().Root
	full := filepath.Clean(filepath.Join(root, filepath.FromSlash(f.RelativePath)))
	if !strings.HasPrefix(full, root+string(os.PathSeparator)) {
		return "", false
	}
	raw, err := os.ReadFile(full)
	if err != nil || len(raw) > maxInlineTextSize || !utf8.Valid(raw) {
		return "", false
	}
	return strings.ReplaceAll(string(raw), "\r\n", "\n"), true
}

func safeKind(kind string) string {
	k := strings.TrimSpace(strings.ToLower(kind))
	if k == "" {
		return "misc"
	}
	var out strings.Builder
	for _, r := range k {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			out.WriteRune(r)
		}
	}
	if out.Len() == 0 {
		return "misc"
	}
	return out.String()
}

func cardRelativePath(f domain.StoredFile) string {
	slug := slugify(f.Title)
	if slug == "" {
		slug = slugify(strings.TrimSuffix(f.Filename, filepath.Ext(f.Filename)))
	}
	if slug == "" {
		slug = "resource"
	}
	idPart := slugify(f.ID)
	if idPart == "" {
		idPart = "item"
	}
	return path.Join(safeKind(f.Kind), fmt.Sprintf("%s-%s.md", slug, idPart))
}

func slugify(s string) string {
	s = strings.TrimSpace(s)
	var b strings.Builder
	prevDash := false
	count := 0
	for _, r := range s {
		if count >= 48 {
			break
		}
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
			prevDash = false
			count++
		} else if !prevDash && b.Len() > 0 {
			b.WriteByte('-')
			prevDash = true
			count++
		}
	}
	return strings.Trim(b.String(), "-")
}

func writeIfChanged(fullPath string, data []byte) error {
	if existing, err := os.ReadFile(fullPath); err == nil && bytes.Equal(existing, data) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(fullPath), 0o750); err != nil {
		return err
	}
	tmp := fullPath + ".tmp"
	if err := os.WriteFile(tmp, data, 0o640); err != nil {
		return err
	}
	return os.Rename(tmp, fullPath)
}
