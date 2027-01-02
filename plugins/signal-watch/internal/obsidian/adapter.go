package obsidian

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"lwt/shared/lwtkit/obsidianbind"

	"lwt/plugins/signal-watch/internal/archive"
	"lwt/plugins/signal-watch/internal/model"
)

const (
	PluginID      = "signal-watch"
	PluginName    = "风向哨兵"
	AdapterType   = "signal-watch"
	DefaultSlotID = "archives:all"
	DefaultSubdir = "SignalWatch"
)

// ErrReadOnly is returned when attempting bidirectional write-back against signal-watch.
var ErrReadOnly = errors.New("signal-watch archive is read-only; bidirectional write-back is not supported")

var rawBodyRefRe = regexp.MustCompile("`([^`\\n]*/raw/([a-zA-Z0-9_-]+)\\.md)`")

// SignalWatchObsidianAdapter implements obsidianbind.ObsidianPathAdapter for signal-watch archives.
type SignalWatchObsidianAdapter struct {
	arch *archive.Manager
}

// NewSignalWatchObsidianAdapter constructs an adapter backed by the archive.Manager.
func NewSignalWatchObsidianAdapter(arch *archive.Manager) *SignalWatchObsidianAdapter {
	return &SignalWatchObsidianAdapter{arch: arch}
}

// Compile-time interface check.
var _ obsidianbind.ObsidianPathAdapter = (*SignalWatchObsidianAdapter)(nil)

// Type returns the adapter identifier.
func (a *SignalWatchObsidianAdapter) Type() string {
	return AdapterType
}

// Capabilities declares signal-watch's supported sync strategies and read-only nature.
func (a *SignalWatchObsidianAdapter) Capabilities() obsidianbind.AdapterCapabilities {
	return obsidianbind.AdapterCapabilities{
		SupportsBiDir: false,
		SupportsAssets: false,
		SupportedStrategies: []obsidianbind.SyncStrategy{
			obsidianbind.StrategyMirrorOneWay,
			obsidianbind.StrategyOnDemandSnapshot,
		},
		DefaultConflictPolicy: obsidianbind.ConflictSourceWins,
	}
}

// ExportDir returns the local Markdown archive root directory.
func (a *SignalWatchObsidianAdapter) ExportDir() string {
	if a == nil || a.arch == nil {
		return ""
	}
	return a.arch.ArchivesDir()
}

// ExportSpec returns the self-describing PluginExportSpec for signal-watch.
func (a *SignalWatchObsidianAdapter) ExportSpec() obsidianbind.PluginExportSpec {
	caps := a.Capabilities()
	slots := []obsidianbind.ExportSlot{
		{
			SlotID:                DefaultSlotID,
			Label:                 "风向哨兵全部归档（每日摘要与原文）",
			Description:           "同步 signal-watch 按分类与日期生成的 digest.md 及 raw/*.md Markdown 归档目录",
			DefaultSubdir:         DefaultSubdir,
			SupportedStrategies:   caps.SupportedStrategies,
			DefaultStrategy:       obsidianbind.StrategyMirrorOneWay,
			DefaultConflictPolicy: caps.DefaultConflictPolicy,
			SupportsWebhookPush:   true,
			ReadOnly:              true,
			Metadata: map[string]string{
				"exportDir": a.ExportDir(),
			},
		},
	}

	if a != nil && a.arch != nil {
		if tree, err := a.arch.ListTree(); err == nil {
			for _, cat := range tree {
				if cat.Category == "" {
					continue
				}
				slots = append(slots, obsidianbind.ExportSlot{
					SlotID:                "category:" + cat.Category,
					Label:                 fmt.Sprintf("分类归档：%s", cat.Category),
					Description:           fmt.Sprintf("仅同步 %s 分类下的每日摘要与原文 Markdown", cat.Category),
					DefaultSubdir:         DefaultSubdir + "/" + cat.Category,
					SupportedStrategies:   caps.SupportedStrategies,
					DefaultStrategy:       obsidianbind.StrategyMirrorOneWay,
					DefaultConflictPolicy: caps.DefaultConflictPolicy,
					SupportsWebhookPush:   true,
					ReadOnly:              true,
					Metadata: map[string]string{
						"category":  cat.Category,
						"exportDir": filepath.Join(a.ExportDir(), cat.Category),
					},
				})
			}
		}
	}

	return obsidianbind.PluginExportSpec{
		SchemaVersion: obsidianbind.SchemaVersion,
		PluginID:      PluginID,
		PluginName:    PluginName,
		AdapterType:   AdapterType,
		Slots:         slots,
	}
}

// ValidateSource verifies the archive directory exists/is accessible and the strategy/slot are supported.
func (a *SignalWatchObsidianAdapter) ValidateSource(ctx context.Context, spec obsidianbind.BindingSpec) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if a == nil || a.arch == nil {
		return errors.New("signal-watch archive manager is not initialized")
	}
	if spec.Strategy != "" && !a.supportsStrategy(spec.Strategy) {
		return fmt.Errorf("strategy %q is not supported by %s (supported: mirror_one_way, on_demand_snapshot)", spec.Strategy, AdapterType)
	}
	root, err := a.resolveSlotRoot(spec.SlotID)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		return fmt.Errorf("ensure export directory %s: %w", root, err)
	}
	fi, err := os.Stat(root)
	if err != nil {
		return fmt.Errorf("stat export directory: %w", err)
	}
	if !fi.IsDir() {
		return fmt.Errorf("export path %s is not a directory", root)
	}
	return nil
}

// PrepareExport ensures all category/day buckets have up-to-date digest.md files before sync.
func (a *SignalWatchObsidianAdapter) PrepareExport(ctx context.Context, spec obsidianbind.BindingSpec) (int, error) {
	if err := a.ValidateSource(ctx, spec); err != nil {
		return 0, err
	}
	tree, err := a.arch.ListTree()
	if err != nil {
		return 0, err
	}
	targetCat := slotCategory(spec.SlotID)
	rebuilt := 0
	for _, cat := range tree {
		if targetCat != "" && cat.Category != targetCat {
			continue
		}
		for _, day := range cat.Days {
			if err := ctx.Err(); err != nil {
				return rebuilt, err
			}
			if !day.HasDigest {
				if err := a.arch.RebuildDailyDigest(cat.Category, day.Date); err == nil {
					rebuilt++
				}
			}
		}
	}
	return rebuilt, nil
}

// Scan enumerates Markdown archive files changed after sinceCursor (RFC3339Nano).
func (a *SignalWatchObsidianAdapter) Scan(ctx context.Context, spec obsidianbind.BindingSpec, sinceCursor string) ([]obsidianbind.SourceEntry, string, error) {
	if err := a.ValidateSource(ctx, spec); err != nil {
		return nil, "", err
	}
	root, err := a.resolveSlotRoot(spec.SlotID)
	if err != nil {
		return nil, "", err
	}

	var sinceTime time.Time
	if strings.TrimSpace(sinceCursor) != "" {
		if parsed, perr := time.Parse(time.RFC3339Nano, strings.TrimSpace(sinceCursor)); perr == nil {
			sinceTime = parsed.UTC()
		}
	}

	var entries []obsidianbind.SourceEntry
	var maxMod time.Time

	walkErr := filepath.WalkDir(root, func(p string, d fs.DirEntry, werr error) error {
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

		relFromSlot, err := filepath.Rel(root, p)
		if err != nil {
			return nil
		}
		logicalPath := path.Clean(filepath.ToSlash(relFromSlot))
		if strings.HasPrefix(logicalPath, "../") || logicalPath == "." {
			return nil
		}

		relFromArch, err := filepath.Rel(a.arch.ArchivesDir(), p)
		if err != nil {
			return nil
		}
		archRel := path.Clean(filepath.ToSlash(relFromArch))
		category := strings.Split(archRel, "/")[0]

		entry := obsidianbind.SourceEntry{
			LogicalPath: logicalPath,
			SourceKey:   archRel,
			Kind:        "markdown",
			ModifiedAt:  modUTC,
			ReadOnly:    true,
			Frontmatter: map[string]any{
				"lwt_source": PluginID,
				"lwt_id":     archRel,
				"category":   category,
				"tags":       []string{"signal/" + category},
			},
		}

		rendered, rerr := a.RenderMarkdown(ctx, spec, entry)
		if rerr != nil {
			return rerr
		}
		sum := sha256.Sum256(rendered)
		entry.ContentHash = hex.EncodeToString(sum[:])
		entries = append(entries, entry)
		return nil
	})
	if walkErr != nil {
		return nil, "", walkErr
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

// RenderMarkdown reads the archive markdown file, enriches YAML frontmatter, and rewrites BodyRef links as Obsidian WikiLinks.
func (a *SignalWatchObsidianAdapter) RenderMarkdown(ctx context.Context, spec obsidianbind.BindingSpec, entry obsidianbind.SourceEntry) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if a == nil || a.arch == nil {
		return nil, errors.New("signal-watch archive manager is not initialized")
	}

	archRel := strings.TrimSpace(entry.SourceKey)
	if archRel == "" {
		cat := slotCategory(spec.SlotID)
		if cat != "" {
			archRel = path.Join(cat, entry.LogicalPath)
		} else {
			archRel = entry.LogicalPath
		}
	}
	fullPath, err := a.arch.SafeResolveRel(filepath.FromSlash(archRel))
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(fullPath)
	if err != nil {
		return nil, err
	}

	content := strings.ReplaceAll(string(raw), "\r\n", "\n")
	if strings.HasSuffix(strings.ToLower(archRel), "/digest.md") || strings.ToLower(archRel) == "digest.md" {
		content = rawBodyRefRe.ReplaceAllString(content, "[[raw/$2|原文]]")
	}

	category := strings.Split(archRel, "/")[0]
	content = ensureFrontmatter(content, map[string]string{
		"lwt_source": PluginID,
		"lwt_id":     archRel,
		"tags":       fmt.Sprintf("[signal/%s]", category),
	})
	return []byte(content), nil
}

// ApplyBack is unsupported because signal-watch archives are immutable fact records.
func (a *SignalWatchObsidianAdapter) ApplyBack(ctx context.Context, spec obsidianbind.BindingSpec, relPath string, content []byte, baseHash string) error {
	return ErrReadOnly
}

func (a *SignalWatchObsidianAdapter) supportsStrategy(st obsidianbind.SyncStrategy) bool {
	for _, s := range a.Capabilities().SupportedStrategies {
		if s == st {
			return true
		}
	}
	return false
}

func slotCategory(slotID string) string {
	slotID = strings.TrimSpace(slotID)
	if strings.HasPrefix(slotID, "category:") {
		return strings.TrimPrefix(slotID, "category:")
	}
	return ""
}

func (a *SignalWatchObsidianAdapter) resolveSlotRoot(slotID string) (string, error) {
	slotID = strings.TrimSpace(slotID)
	if slotID == "" || slotID == DefaultSlotID {
		return a.arch.ArchivesDir(), nil
	}
	if strings.HasPrefix(slotID, "category:") {
		cat := strings.TrimPrefix(slotID, "category:")
		if err := model.ValidateCategory(cat); err != nil {
			return "", fmt.Errorf("invalid category slot %q: %w", slotID, err)
		}
		return filepath.Join(a.arch.ArchivesDir(), cat), nil
	}
	return "", fmt.Errorf("unsupported slotId %q", slotID)
}

func ensureFrontmatter(doc string, extras map[string]string) string {
	keys := make([]string, 0, len(extras))
	for k := range extras {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	if strings.HasPrefix(doc, "---\n") {
		rest := doc[4:]
		if endIdx := strings.Index(rest, "\n---\n"); endIdx >= 0 {
			fm := rest[:endIdx]
			body := rest[endIdx+5:]
			var add strings.Builder
			for _, k := range keys {
				if !strings.Contains(fm, "\n"+k+":") && !strings.HasPrefix(fm, k+":") {
					fmt.Fprintf(&add, "%s: %s\n", k, extras[k])
				}
			}
			if add.Len() == 0 {
				return doc
			}
			return "---\n" + fm + "\n" + strings.TrimRight(add.String(), "\n") + "\n---\n" + body
		}
	}

	var b strings.Builder
	b.WriteString("---\n")
	for _, k := range keys {
		fmt.Fprintf(&b, "%s: %s\n", k, extras[k])
	}
	b.WriteString("---\n\n")
	b.WriteString(doc)
	return b.String()
}
