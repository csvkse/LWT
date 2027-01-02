package obsidian

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"lwt/shared/lwtkit/obsidianbind"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/store"
)

const (
	PluginID      = "story-studio"
	PluginName    = "AI 故事工坊"
	AdapterType   = "story-studio-novel"
	DefaultSlotID = "novels:all"
	DefaultSubdir = "StoryStudio"
)

var (
	// ErrConflict is returned when ApplyBack detects a baseHash mismatch.
	ErrConflict = errors.New("story-studio: base hash conflict; chapter has been modified")
	// ErrReadOnlyEntry is returned when ApplyBack targets a non-chapter read-only document.
	ErrReadOnlyEntry = errors.New("story-studio: only chapter markdown entries support bidirectional write-back")
)

// StoryStudioObsidianAdapter implements obsidianbind.ObsidianPathAdapter for story-studio.
// All reads and writes go strictly through store.Store (never touching novels/<id>/memory/ directly).
type StoryStudioObsidianAdapter struct {
	store *store.Store
}

// NewStoryStudioObsidianAdapter constructs an adapter backed by story-studio's Store.
func NewStoryStudioObsidianAdapter(st *store.Store) *StoryStudioObsidianAdapter {
	return &StoryStudioObsidianAdapter{store: st}
}

// Compile-time interface check.
var _ obsidianbind.ObsidianPathAdapter = (*StoryStudioObsidianAdapter)(nil)

// Type returns the adapter identifier.
func (a *StoryStudioObsidianAdapter) Type() string {
	return AdapterType
}

// Capabilities declares bidirectional sync support for story-studio novels/chapters.
func (a *StoryStudioObsidianAdapter) Capabilities() obsidianbind.AdapterCapabilities {
	return obsidianbind.AdapterCapabilities{
		SupportsBiDir:  true,
		SupportsAssets: false,
		SupportedStrategies: []obsidianbind.SyncStrategy{
			obsidianbind.StrategyBidirIncremental,
			obsidianbind.StrategyMirrorOneWay,
			obsidianbind.StrategyOnDemandSnapshot,
		},
		DefaultConflictPolicy: obsidianbind.ConflictKeepBothRename,
	}
}

// ExportDir returns the store's novels root directory.
func (a *StoryStudioObsidianAdapter) ExportDir() string {
	if a == nil || a.store == nil {
		return ""
	}
	return a.store.Dir()
}

// ExportSpec returns the self-describing PluginExportSpec with workspace + per-novel slots.
func (a *StoryStudioObsidianAdapter) ExportSpec() obsidianbind.PluginExportSpec {
	caps := a.Capabilities()
	slots := []obsidianbind.ExportSlot{
		{
			SlotID:                DefaultSlotID,
			Label:                 "故事工坊全部作品工作区",
			Description:           "同步 story-studio 全部小说作品的大纲、世界观、人物设定与章节正文（支持双向增量回写）",
			DefaultSubdir:         DefaultSubdir,
			SupportedStrategies:   caps.SupportedStrategies,
			DefaultStrategy:       obsidianbind.StrategyBidirIncremental,
			DefaultConflictPolicy: caps.DefaultConflictPolicy,
			SupportsWebhookPush:   true,
			Metadata: map[string]string{
				"exportDir": a.ExportDir(),
			},
		},
	}

	if a != nil && a.store != nil {
		if novels, err := a.store.ListNovels(); err == nil {
			for _, nv := range novels {
				title := strings.TrimSpace(nv.Title)
				if title == "" {
					title = nv.ID
				}
				sub := safeSegment(title)
				if sub == "" {
					sub = nv.ID
				}
				slots = append(slots, obsidianbind.ExportSlot{
					SlotID:                "novel:" + nv.ID,
					Label:                 fmt.Sprintf("《%s》作品工作区", title),
					Description:           fmt.Sprintf("同步作品《%s》的大纲、世界观、人物卡与章节（支持双向编辑回写）", title),
					DefaultSubdir:         DefaultSubdir + "/" + sub,
					SupportedStrategies:   caps.SupportedStrategies,
					DefaultStrategy:       obsidianbind.StrategyBidirIncremental,
					DefaultConflictPolicy: caps.DefaultConflictPolicy,
					SupportsWebhookPush:   true,
					Metadata: map[string]string{
						"novelId": nv.ID,
						"title":   title,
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

// ValidateSource verifies the store directory, strategy, and target novel slot.
func (a *StoryStudioObsidianAdapter) ValidateSource(ctx context.Context, spec obsidianbind.BindingSpec) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if a == nil || a.store == nil {
		return errors.New("story-studio store is not initialized")
	}
	if spec.Strategy != "" && !a.supportsStrategy(spec.Strategy) {
		return fmt.Errorf("strategy %q is not supported by %s", spec.Strategy, AdapterType)
	}
	fi, err := os.Stat(a.store.Dir())
	if err != nil {
		return fmt.Errorf("stat story-studio dir: %w", err)
	}
	if !fi.IsDir() {
		return fmt.Errorf("story-studio path %s is not a directory", a.store.Dir())
	}

	slotID := strings.TrimSpace(spec.SlotID)
	if slotID == "" || slotID == DefaultSlotID {
		return nil
	}
	if strings.HasPrefix(slotID, "novel:") {
		novelID := strings.TrimPrefix(slotID, "novel:")
		if _, err := a.store.GetNovelMeta(novelID); err != nil {
			return fmt.Errorf("validate novel slot %q: %w", slotID, err)
		}
		return nil
	}
	return fmt.Errorf("unsupported slotId %q", spec.SlotID)
}

// Scan enumerates logical Markdown entries (outline, world, cast, chapters) for the target slot.
func (a *StoryStudioObsidianAdapter) Scan(ctx context.Context, spec obsidianbind.BindingSpec, sinceCursor string) ([]obsidianbind.SourceEntry, string, error) {
	if err := a.ValidateSource(ctx, spec); err != nil {
		return nil, "", err
	}

	var sinceTime time.Time
	if strings.TrimSpace(sinceCursor) != "" {
		if parsed, perr := time.Parse(time.RFC3339Nano, strings.TrimSpace(sinceCursor)); perr == nil {
			sinceTime = parsed.UTC()
		}
	}

	novelIDs, multiNovel, err := a.resolveSlotNovels(spec.SlotID)
	if err != nil {
		return nil, "", err
	}

	var entries []obsidianbind.SourceEntry
	var maxMod time.Time

	for _, novelID := range novelIDs {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
		detail, err := a.store.GetNovel(novelID)
		if err != nil {
			return nil, "", err
		}
		prefix := ""
		if multiNovel {
			seg := safeSegment(detail.Project.Title)
			if seg == "" {
				seg = detail.Project.ID
			} else {
				seg = seg + "-" + detail.Project.ID
			}
			prefix = seg + "/"
		}

		projMod := detail.Project.UpdatedAt.UTC()
		if projMod.IsZero() {
			projMod = time.Now().UTC()
		}

		// 1. Outline (大纲.md)
		if strings.TrimSpace(detail.Project.OutlineMD) != "" || strings.TrimSpace(detail.Project.Premise) != "" {
			if projMod.After(maxMod) {
				maxMod = projMod
			}
			if sinceTime.IsZero() || projMod.After(sinceTime) {
				doc := renderOutline(detail.Project)
				entries = append(entries, obsidianbind.SourceEntry{
					LogicalPath: prefix + "大纲.md",
					SourceKey:   fmt.Sprintf("novel:%s:outline", detail.Project.ID),
					Kind:        "markdown",
					ContentHash: sha256Hex(doc),
					ModifiedAt:  projMod,
					ReadOnly:    true,
					Frontmatter: map[string]any{
						"lwt_source": PluginID,
						"novel_id":   detail.Project.ID,
						"entity_id":  "outline",
					},
				})
			}
		}

		// 2. World (世界观.md)
		if detail.Project.FixedWorld != nil || strings.TrimSpace(detail.Project.Bible) != "" {
			if projMod.After(maxMod) {
				maxMod = projMod
			}
			if sinceTime.IsZero() || projMod.After(sinceTime) {
				doc := renderWorld(detail.Project)
				entries = append(entries, obsidianbind.SourceEntry{
					LogicalPath: prefix + "世界观.md",
					SourceKey:   fmt.Sprintf("novel:%s:world", detail.Project.ID),
					Kind:        "markdown",
					ContentHash: sha256Hex(doc),
					ModifiedAt:  projMod,
					ReadOnly:    true,
					Frontmatter: map[string]any{
						"lwt_source": PluginID,
						"novel_id":   detail.Project.ID,
						"entity_id":  "world",
					},
				})
			}
		}

		// 3. Cast (人物/<name>.md)
		for _, person := range detail.Project.Cast {
			if projMod.After(maxMod) {
				maxMod = projMod
			}
			if !sinceTime.IsZero() && !projMod.After(sinceTime) {
				continue
			}
			name := safeSegment(person.Name)
			if name == "" {
				name = person.ID
			}
			doc := renderPerson(detail.Project.ID, person)
			entries = append(entries, obsidianbind.SourceEntry{
				LogicalPath: path.Join(prefix+"人物", name+".md"),
				SourceKey:   fmt.Sprintf("novel:%s:cast:%s", detail.Project.ID, person.ID),
				Kind:        "markdown",
				ContentHash: sha256Hex(doc),
				ModifiedAt:  projMod,
				ReadOnly:    true,
				Frontmatter: map[string]any{
					"lwt_source": PluginID,
					"novel_id":   detail.Project.ID,
					"entity_id":  person.ID,
				},
			})
		}

		// 4. Chapters (章节/<001-title>.md) - bidirectional writable!
		for _, ch := range detail.Chapters {
			chMod := ch.UpdatedAt.UTC()
			if chMod.IsZero() {
				chMod = projMod
			}
			if chMod.After(maxMod) {
				maxMod = chMod
			}
			if !sinceTime.IsZero() && !chMod.After(sinceTime) {
				continue
			}
			doc := renderChapter(detail.Project.ID, ch)
			entries = append(entries, obsidianbind.SourceEntry{
				LogicalPath: path.Join(prefix+"章节", chapterFilename(ch)),
				SourceKey:   fmt.Sprintf("novel:%s:chapter:%s", detail.Project.ID, ch.ID),
				Kind:        "markdown",
				ContentHash: sha256Hex(doc),
				ModifiedAt:  chMod,
				ReadOnly:    false,
				Frontmatter: map[string]any{
					"lwt_source": PluginID,
					"novel_id":   detail.Project.ID,
					"entity_id":  ch.ID,
					"body_hash":  ch.BodyHash,
					"chapter_no": ch.ChapterNo,
				},
			})
		}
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

// RenderMarkdown renders the requested SourceEntry into final Markdown bytes with YAML frontmatter.
func (a *StoryStudioObsidianAdapter) RenderMarkdown(ctx context.Context, spec obsidianbind.BindingSpec, entry obsidianbind.SourceEntry) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if a == nil || a.store == nil {
		return nil, errors.New("story-studio store is not initialized")
	}

	parts := strings.Split(entry.SourceKey, ":")
	if len(parts) < 3 || parts[0] != "novel" {
		return nil, fmt.Errorf("invalid sourceKey %q", entry.SourceKey)
	}
	novelID := parts[1]
	kind := parts[2]

	detail, err := a.store.GetNovel(novelID)
	if err != nil {
		return nil, err
	}

	switch kind {
	case "outline":
		return renderOutline(detail.Project), nil
	case "world":
		return renderWorld(detail.Project), nil
	case "cast":
		if len(parts) < 4 {
			return nil, fmt.Errorf("missing cast id in sourceKey %q", entry.SourceKey)
		}
		for _, p := range detail.Project.Cast {
			if p.ID == parts[3] {
				return renderPerson(novelID, p), nil
			}
		}
		return nil, store.ErrNotFound
	case "chapter":
		if len(parts) < 4 {
			return nil, fmt.Errorf("missing chapter id in sourceKey %q", entry.SourceKey)
		}
		for _, ch := range detail.Chapters {
			if ch.ID == parts[3] {
				return renderChapter(novelID, ch), nil
			}
		}
		return nil, store.ErrNotFound
	default:
		return nil, fmt.Errorf("unknown sourceKey kind %q", kind)
	}
}

// ApplyBack writes an edited chapter Markdown back into story-studio via Store.Commit.
// Frontmatter is stripped, `# 标题\n\n正文` structure is strictly validated, and baseHash is checked.
func (a *StoryStudioObsidianAdapter) ApplyBack(ctx context.Context, spec obsidianbind.BindingSpec, relPath string, content []byte, baseHash string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if a == nil || a.store == nil {
		return errors.New("story-studio store is not initialized")
	}
	if !utf8.Valid(content) {
		return errors.New("invalid: content must be valid UTF-8")
	}

	fm, body := splitFrontmatter(strings.ReplaceAll(string(content), "\r\n", "\n"))
	titleLine, chapterBody, ok := strings.Cut(strings.TrimLeft(body, "\n"), "\n\n")
	if !ok || !strings.HasPrefix(titleLine, "# ") || strings.ContainsAny(titleLine, "\r\n") {
		return errors.New("invalid: 章节应以 # 标题和空行开头")
	}
	newTitle := strings.TrimSpace(titleLine[2:])
	if newTitle == "" {
		return errors.New("invalid: 章节标题不能为空")
	}

	novelID := strings.TrimSpace(fm["novel_id"])
	chapterID := strings.TrimSpace(fm["entity_id"])

	if novelID == "" && strings.HasPrefix(strings.TrimSpace(spec.SlotID), "novel:") {
		novelID = strings.TrimPrefix(strings.TrimSpace(spec.SlotID), "novel:")
	}
	if novelID == "" {
		return fmt.Errorf("cannot resolve novel_id for %q (missing frontmatter novel_id and slotId)", relPath)
	}

	detail, err := a.store.GetNovel(novelID)
	if err != nil {
		return err
	}

	var target *model.NovelChapter
	for i := range detail.Chapters {
		ch := &detail.Chapters[i]
		if chapterID != "" && ch.ID == chapterID {
			target = ch
			break
		}
		if chapterID == "" && strings.HasSuffix(relPath, "/"+chapterFilename(*ch)) || relPath == path.Join("章节", chapterFilename(*ch)) {
			target = ch
			break
		}
	}
	if target == nil {
		if !strings.Contains(relPath, "章节/") {
			return ErrReadOnlyEntry
		}
		return store.ErrNotFound
	}

	// Optimistic concurrency guard: compare baseHash against rendered hash or raw BodyHash.
	if expected := strings.TrimSpace(baseHash); expected != "" {
		currentRenderedHash := sha256Hex(renderChapter(novelID, *target))
		if expected != currentRenderedHash && expected != target.BodyHash {
			return ErrConflict
		}
	}

	updated := *target
	updated.Title = newTitle
	updated.ContentMD = chapterBody
	updated.Status = "revised"

	_, _, err = a.store.Commit(detail.Project, []model.NovelChapter{updated}, nil)
	return err
}

func (a *StoryStudioObsidianAdapter) supportsStrategy(st obsidianbind.SyncStrategy) bool {
	for _, s := range a.Capabilities().SupportedStrategies {
		if s == st {
			return true
		}
	}
	return false
}

func (a *StoryStudioObsidianAdapter) resolveSlotNovels(slotID string) ([]string, bool, error) {
	slotID = strings.TrimSpace(slotID)
	if strings.HasPrefix(slotID, "novel:") {
		return []string{strings.TrimPrefix(slotID, "novel:")}, false, nil
	}
	novels, err := a.store.ListNovels()
	if err != nil {
		return nil, false, err
	}
	ids := make([]string, 0, len(novels))
	for _, n := range novels {
		ids = append(ids, n.ID)
	}
	sort.Strings(ids)
	return ids, true, nil
}

func renderOutline(p model.NovelProject) []byte {
	var b strings.Builder
	b.WriteString("---\n")
	b.WriteString("lwt_source: story-studio\n")
	fmt.Fprintf(&b, "novel_id: %s\n", p.ID)
	b.WriteString("entity_id: outline\n")
	fmt.Fprintf(&b, "title: %q\n", p.Title)
	b.WriteString("---\n\n")
	fmt.Fprintf(&b, "# %s · 大纲\n\n", p.Title)
	if strings.TrimSpace(p.Premise) != "" {
		b.WriteString("## 故事核心设定\n\n")
		b.WriteString(strings.TrimSpace(p.Premise) + "\n\n")
	}
	if strings.TrimSpace(p.OutlineMD) != "" {
		b.WriteString(strings.TrimRight(strings.ReplaceAll(p.OutlineMD, "\r\n", "\n"), "\n") + "\n")
	}
	return []byte(b.String())
}

func renderWorld(p model.NovelProject) []byte {
	var b strings.Builder
	b.WriteString("---\n")
	b.WriteString("lwt_source: story-studio\n")
	fmt.Fprintf(&b, "novel_id: %s\n", p.ID)
	b.WriteString("entity_id: world\n")
	fmt.Fprintf(&b, "title: %q\n", p.Title+" · 世界观")
	b.WriteString("---\n\n")
	fmt.Fprintf(&b, "# %s · 世界观\n\n", p.Title)
	if p.FixedWorld != nil {
		fmt.Fprintf(&b, "## %s\n\n", p.FixedWorld.Name)
		if strings.TrimSpace(p.FixedWorld.GlobalRules) != "" {
			b.WriteString(strings.TrimSpace(p.FixedWorld.GlobalRules) + "\n\n")
		}
	}
	if strings.TrimSpace(p.Bible) != "" {
		b.WriteString(strings.TrimRight(strings.ReplaceAll(p.Bible, "\r\n", "\n"), "\n") + "\n")
	}
	return []byte(b.String())
}

func renderPerson(novelID string, p model.NovelPerson) []byte {
	var b strings.Builder
	b.WriteString("---\n")
	b.WriteString("lwt_source: story-studio\n")
	fmt.Fprintf(&b, "novel_id: %s\n", novelID)
	fmt.Fprintf(&b, "entity_id: %s\n", p.ID)
	fmt.Fprintf(&b, "title: %q\n", p.Name)
	b.WriteString("---\n\n")
	fmt.Fprintf(&b, "# %s\n\n", p.Name)
	if strings.TrimSpace(p.Description) != "" {
		b.WriteString("## 人物简介\n\n" + strings.TrimSpace(p.Description) + "\n\n")
	}
	if strings.TrimSpace(p.Personality) != "" {
		b.WriteString("## 性格特征\n\n" + strings.TrimSpace(p.Personality) + "\n")
	}
	return []byte(b.String())
}

func renderChapter(novelID string, ch model.NovelChapter) []byte {
	var b strings.Builder
	b.WriteString("---\n")
	b.WriteString("lwt_source: story-studio\n")
	fmt.Fprintf(&b, "novel_id: %s\n", novelID)
	fmt.Fprintf(&b, "entity_id: %s\n", ch.ID)
	fmt.Fprintf(&b, "chapter_no: %d\n", ch.ChapterNo)
	if ch.BodyHash != "" {
		fmt.Fprintf(&b, "body_hash: %s\n", ch.BodyHash)
	}
	b.WriteString("---\n\n")
	fmt.Fprintf(&b, "# %s\n\n", ch.Title)
	b.WriteString(strings.ReplaceAll(ch.ContentMD, "\r\n", "\n"))
	if !strings.HasSuffix(ch.ContentMD, "\n") {
		b.WriteByte('\n')
	}
	return []byte(b.String())
}

func chapterFilename(ch model.NovelChapter) string {
	seg := safeSegment(ch.Title)
	if seg == "" {
		seg = ch.ID
	}
	return fmt.Sprintf("%03d-%s.md", ch.ChapterNo, seg)
}

func safeSegment(s string) string {
	s = strings.TrimSpace(s)
	var b strings.Builder
	prevDash := false
	count := 0
	for _, r := range s {
		if count >= 48 {
			break
		}
		if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' {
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

func splitFrontmatter(doc string) (map[string]string, string) {
	fm := make(map[string]string)
	if !strings.HasPrefix(doc, "---\n") {
		return fm, doc
	}
	rest := doc[4:]
	endIdx := strings.Index(rest, "\n---\n")
	if endIdx < 0 {
		return fm, doc
	}
	rawFM := rest[:endIdx]
	body := rest[endIdx+5:]
	for _, line := range strings.Split(rawFM, "\n") {
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.Trim(strings.TrimSpace(v), `"'`)
		if k != "" {
			fm[k] = v
		}
	}
	return fm, body
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}
