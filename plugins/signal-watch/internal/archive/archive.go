package archive

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"lwt/plugins/signal-watch/internal/model"
)

const (
	ExternalBodyThreshold = 4 * 1024
	MaxBodyBytes          = 512 * 1024
	DefaultDailyWriteCap  = 200 * 1024 * 1024
)

var ErrPathTraversal = errors.New("archive: path traversal or invalid segment")

// Manager owns the authoritative text archive under {stateDir}/archives/.
type Manager struct {
	stateDir    string
	archivesDir string
	stateSubdir string

	mu              sync.Mutex
	dailyWriteDate  string
	dailyWriteBytes int64
	dailyWriteCap   int64
}

func NewManager(stateDir string) (*Manager, error) {
	absState, err := filepath.Abs(stateDir)
	if err != nil {
		return nil, err
	}
	archivesDir := filepath.Join(absState, "archives")
	stateSubdir := filepath.Join(absState, "state")
	if err := os.MkdirAll(archivesDir, 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(stateSubdir, 0o755); err != nil {
		return nil, err
	}
	return &Manager{
		stateDir:      absState,
		archivesDir:   archivesDir,
		stateSubdir:   stateSubdir,
		dailyWriteCap: DefaultDailyWriteCap,
	}, nil
}

func (m *Manager) ArchivesDir() string { return m.archivesDir }
func (m *Manager) StateDir() string    { return m.stateDir }

func (m *Manager) DailyWriteUsage() (used int64, capBytes int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	today := time.Now().UTC().Format("2006-01-02")
	if m.dailyWriteDate != today {
		m.dailyWriteDate = today
		m.dailyWriteBytes = 0
	}
	return m.dailyWriteBytes, m.dailyWriteCap
}

func (m *Manager) QuotaExceeded() bool {
	used, capBytes := m.DailyWriteUsage()
	return capBytes > 0 && used >= capBytes
}

func (m *Manager) addWriteBytes(n int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	today := time.Now().UTC().Format("2006-01-02")
	if m.dailyWriteDate != today {
		m.dailyWriteDate = today
		m.dailyWriteBytes = 0
	}
	m.dailyWriteBytes += n
}

// SafeDayDir resolves and validates archives/<category>/<YYYY>/<MM>/<YYYY-MM-DD> inside archivesDir.
func (m *Manager) SafeDayDir(category, dateStr string) (string, error) {
	if err := model.ValidateCategory(category); err != nil {
		return "", fmt.Errorf("%w: %v", ErrPathTraversal, err)
	}
	if err := model.ValidateDate(dateStr); err != nil {
		return "", fmt.Errorf("%w: %v", ErrPathTraversal, err)
	}
	parts := strings.Split(dateStr, "-")
	dir := filepath.Clean(filepath.Join(m.archivesDir, category, parts[0], parts[1], dateStr))
	if !strings.HasPrefix(dir, m.archivesDir+string(os.PathSeparator)) {
		return "", ErrPathTraversal
	}
	return dir, nil
}

// SafeRawPath resolves raw/<item_id>.md inside a validated day directory.
func (m *Manager) SafeRawPath(category, dateStr, itemID string) (string, error) {
	if err := model.ValidateID(itemID); err != nil {
		return "", fmt.Errorf("%w: %v", ErrPathTraversal, err)
	}
	dayDir, err := m.SafeDayDir(category, dateStr)
	if err != nil {
		return "", err
	}
	p := filepath.Clean(filepath.Join(dayDir, "raw", itemID+".md"))
	if !strings.HasPrefix(p, dayDir+string(os.PathSeparator)) {
		return "", ErrPathTraversal
	}
	return p, nil
}

// SafeResolveRel resolves a relative path inside archivesDir and rejects escapes.
func (m *Manager) SafeResolveRel(rel string) (string, error) {
	clean := filepath.Clean(filepath.Join(m.archivesDir, rel))
	if !strings.HasPrefix(clean, m.archivesDir+string(os.PathSeparator)) {
		return "", ErrPathTraversal
	}
	return clean, nil
}

// AppendItems performs Write-Ahead Archive persistence:
// Step A: write external raw/<item_id>.md atomically (tmp -> fsync -> rename) if body > 4KiB or BodyText present.
// Step B: append JSON line with entry_sha256 to items.jsonl (O_APPEND + fsync).
// Also refreshes digest.md for affected category/day buckets.
func (m *Manager) AppendItems(items []*model.SignalItem) error {
	if len(items) == 0 {
		return nil
	}
	type bucketKey struct {
		category string
		date     string
	}
	grouped := make(map[bucketKey][]*model.SignalItem)
	for _, it := range items {
		dateStr := it.BucketTime().Format("2006-01-02")
		k := bucketKey{category: it.Category, date: dateStr}
		grouped[k] = append(grouped[k], it)
	}

	for k, batch := range grouped {
		dayDir, err := m.SafeDayDir(k.category, k.date)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(dayDir, 0o755); err != nil {
			return err
		}

		// Step A: externalize long body to raw/<item_id>.md atomically.
		for _, it := range batch {
			body := it.BodyText
			if len(body) > MaxBodyBytes {
				body = body[:MaxBodyBytes]
				it.BodyTruncated = true
			}
			if len(body) > ExternalBodyThreshold || (len(body) > 0 && it.BodyRef == "" && len(body) > len(it.Summary)+200) {
				rawPath, err := m.SafeRawPath(k.category, k.date, it.ItemID)
				if err != nil {
					return err
				}
				if err := os.MkdirAll(filepath.Dir(rawPath), 0o755); err != nil {
					return err
				}
				doc := formatRawArticleMarkdown(it, k.date, body)
				if err := writeAtomicFsync(rawPath, []byte(doc)); err != nil {
					return fmt.Errorf("write raw body %s: %w", it.ItemID, err)
				}
				rel, err := filepath.Rel(m.archivesDir, rawPath)
				if err == nil {
					it.BodyRef = filepath.ToSlash(rel)
				}
				m.addWriteBytes(int64(len(body)))
			}
		}

		// Step B: O_APPEND JSONL lines with entry_sha256 + fsync.
		jsonlPath := filepath.Join(dayDir, "items.jsonl")
		f, err := os.OpenFile(jsonlPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err != nil {
			return err
		}
		var writtenBytes int64
		for _, it := range batch {
			it.EntrySHA256 = ""
			rawPayload, err := json.Marshal(it)
			if err != nil {
				_ = f.Close()
				return err
			}
			sum := sha256.Sum256(rawPayload)
			it.EntrySHA256 = hex.EncodeToString(sum[:])
			line, err := json.Marshal(it)
			if err != nil {
				_ = f.Close()
				return err
			}
			line = append(line, '\n')
			n, err := f.Write(line)
			if err != nil {
				_ = f.Close()
				return err
			}
			writtenBytes += int64(n)
		}
		if err := f.Sync(); err != nil {
			_ = f.Close()
			return err
		}
		if err := f.Close(); err != nil {
			return err
		}
		m.addWriteBytes(writtenBytes)

		// Update daily digest.md best-effort.
		_ = m.RebuildDailyDigest(k.category, k.date)
	}
	return nil
}

func writeAtomicFsync(path string, data []byte) error {
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

// ReadBody reads the externalized Markdown body referenced by body_ref.
func (m *Manager) ReadBody(bodyRef string, offset, maxChars int) (string, bool, error) {
	if strings.TrimSpace(bodyRef) == "" {
		return "", false, nil
	}
	fullPath, err := m.SafeResolveRel(filepath.FromSlash(bodyRef))
	if err != nil {
		return "", false, err
	}
	data, err := os.ReadFile(fullPath)
	if err != nil {
		return "", false, err
	}
	runes := []rune(string(data))
	if offset < 0 {
		offset = 0
	}
	if offset >= len(runes) {
		return "", false, nil
	}
	end := len(runes)
	truncated := false
	if maxChars > 0 && offset+maxChars < end {
		end = offset + maxChars
		truncated = true
	}
	return string(runes[offset:end]), truncated, nil
}

// RecoverRecentTails scans recent days of items.jsonl for truncated/corrupt trailing lines.
// Any corrupt tail is backed up to state/corrupt_tails.log and truncated to the last valid newline.
// Returns the number of repaired files and all valid items from scanned files for index catch-up.
func (m *Manager) RecoverRecentTails(days int) (repaired int, recoveredItems []*model.SignalItem, err error) {
	if days <= 0 {
		days = 2
	}
	cutoff := time.Now().UTC().AddDate(0, 0, -days)
	var files []string
	walkErr := filepath.WalkDir(m.archivesDir, func(path string, d os.DirEntry, werr error) error {
		if werr != nil || d.IsDir() || d.Name() != "items.jsonl" {
			return nil
		}
		dayDir := filepath.Base(filepath.Dir(path))
		if t, perr := time.Parse("2006-01-02", dayDir); perr == nil {
			if !t.Before(cutoff.Truncate(24 * time.Hour)) {
				files = append(files, path)
			}
		} else {
			files = append(files, path)
		}
		return nil
	})
	if walkErr != nil {
		return 0, nil, walkErr
	}

	for _, p := range files {
		fixed, items, rerr := m.recoverSingleJSONL(p)
		if rerr != nil {
			return repaired, recoveredItems, rerr
		}
		if fixed {
			repaired++
		}
		recoveredItems = append(recoveredItems, items...)
	}
	return repaired, recoveredItems, nil
}

func (m *Manager) recoverSingleJSONL(path string) (bool, []*model.SignalItem, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return false, nil, err
	}
	if len(raw) == 0 {
		return false, nil, nil
	}

	var validOffset int64
	var pos int64
	var items []*model.SignalItem
	var corruptTail []byte
	needsTruncate := false

	for pos < int64(len(raw)) {
		nlIdx := bytes.IndexByte(raw[pos:], '\n')
		var line []byte
		var nextPos int64
		hasNewline := false
		if nlIdx >= 0 {
			line = raw[pos : pos+int64(nlIdx)]
			nextPos = pos + int64(nlIdx) + 1
			hasNewline = true
		} else {
			line = raw[pos:]
			nextPos = int64(len(raw))
		}

		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 && hasNewline {
			validOffset = nextPos
			pos = nextPos
			continue
		}

		var it model.SignalItem
		if !hasNewline || json.Unmarshal(trimmed, &it) != nil || it.ItemID == "" {
			corruptTail = raw[validOffset:]
			needsTruncate = true
			break
		}
		items = append(items, &it)
		validOffset = nextPos
		pos = nextPos
	}

	if needsTruncate {
		logPath := filepath.Join(m.stateSubdir, "corrupt_tails.log")
		lf, lerr := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		if lerr == nil {
			header := fmt.Sprintf("\n--- %s %s (offset=%d bytes=%d) ---\n", time.Now().UTC().Format(time.RFC3339), path, validOffset, len(corruptTail))
			_, _ = lf.WriteString(header)
			_, _ = lf.Write(corruptTail)
			_, _ = lf.WriteString("\n")
			_ = lf.Close()
		}
		if err := os.Truncate(path, validOffset); err != nil {
			return false, items, fmt.Errorf("truncate corrupt tail %s: %w", path, err)
		}
		return true, items, nil
	}
	return false, items, nil
}

// WalkAllItems streams every valid SignalItem across all archives/<category>/<YYYY>/<MM>/<YYYY-MM-DD>/items.jsonl.
func (m *Manager) WalkAllItems(fn func(*model.SignalItem) error) error {
	var files []string
	err := filepath.WalkDir(m.archivesDir, func(path string, d os.DirEntry, werr error) error {
		if werr != nil || d.IsDir() || d.Name() != "items.jsonl" {
			return nil
		}
		files = append(files, path)
		return nil
	})
	if err != nil {
		return err
	}
	sort.Strings(files)
	for _, p := range files {
		if err := streamJSONL(p, fn); err != nil {
			return err
		}
	}
	return nil
}

func streamJSONL(path string, fn func(*model.SignalItem) error) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	reader := bufio.NewReaderSize(f, 256*1024)
	for {
		line, rerr := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			var it model.SignalItem
			if uerr := json.Unmarshal(trimmed, &it); uerr == nil && it.ItemID != "" {
				if cbErr := fn(&it); cbErr != nil {
					return cbErr
				}
			}
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				break
			}
			return rerr
		}
	}
	return nil
}

// RebuildDailyDigest generates a human/LLM readable digest.md for a category/date bucket.
func (m *Manager) RebuildDailyDigest(category, dateStr string) error {
	dayDir, err := m.SafeDayDir(category, dateStr)
	if err != nil {
		return err
	}
	jsonlPath := filepath.Join(dayDir, "items.jsonl")
	var items []*model.SignalItem
	if _, err := os.Stat(jsonlPath); err == nil {
		_ = streamJSONL(jsonlPath, func(it *model.SignalItem) error {
			items = append(items, it)
			return nil
		})
	}

	clusters := make(map[string]int)
	sourceSet := make(map[string]bool)
	for _, it := range items {
		cid := it.Dedup.ClusterID
		if cid == "" {
			cid = it.ItemID
		}
		clusters[cid]++
		if it.SourceID != "" {
			sourceSet[it.SourceID] = true
		}
	}
	sources := make([]string, 0, len(sourceSet))
	for sid := range sourceSet {
		sources = append(sources, sid)
	}
	sort.Strings(sources)

	var b strings.Builder
	// YAML Frontmatter for ReferenceRAG chunking & knowledge graph metadata extraction.
	b.WriteString("---\n")
	fmt.Fprintf(&b, "title: %q\n", fmt.Sprintf("%s 每日归档摘要 (%s)", category, dateStr))
	fmt.Fprintf(&b, "type: signal_watch_digest\n")
	fmt.Fprintf(&b, "category: %s\n", category)
	fmt.Fprintf(&b, "date: %s\n", dateStr)
	fmt.Fprintf(&b, "item_count: %d\n", len(items))
	fmt.Fprintf(&b, "cluster_count: %d\n", len(clusters))
	if len(sources) > 0 {
		fmt.Fprintf(&b, "sources: [%s]\n", strings.Join(sources, ", "))
	}
	b.WriteString("---\n\n")

	fmt.Fprintf(&b, "# %s 每日归档摘要 (%s UTC)\n\n", category, dateStr)
	fmt.Fprintf(&b, "- **分类**: `%s` | **日期**: `%s` | **条目总数**: %d | **独立事件簇**: %d\n\n", category, dateStr, len(items), len(clusters))

	seenCluster := make(map[string]bool)
	for _, it := range items {
		cid := it.Dedup.ClusterID
		if cid == "" {
			cid = it.ItemID
		}
		if seenCluster[cid] {
			continue
		}
		seenCluster[cid] = true
		fmt.Fprintf(&b, "## %s\n\n", it.Title)
		fmt.Fprintf(&b, "- **来源**: `%s` (%s)\n", it.SourceID, it.Domain)
		if it.SourceFamily != "" {
			fmt.Fprintf(&b, "- **信源族**: `%s`\n", it.SourceFamily)
		}
		fmt.Fprintf(&b, "- **发布时间**: `%s` | **簇成员**: %d\n", it.PublishedAt.UTC().Format(time.RFC3339), clusters[cid])
		if len(it.Authors) > 0 {
			fmt.Fprintf(&b, "- **作者**: %s\n", strings.Join(it.Authors, ", "))
		}
		if it.CanonicalURL != "" {
			fmt.Fprintf(&b, "- **原文链接**: %s\n", it.CanonicalURL)
		}
		if it.BodyRef != "" {
			fmt.Fprintf(&b, "- **原文归档**: `%s`\n", it.BodyRef)
		}
		if strings.TrimSpace(it.Summary) != "" {
			fmt.Fprintf(&b, "\n### 核心摘要\n\n%s\n\n", strings.TrimSpace(it.Summary))
		} else {
			b.WriteString("\n")
		}
	}

	return writeAtomicFsync(filepath.Join(dayDir, "digest.md"), []byte(b.String()))
}

func formatRawArticleMarkdown(it *model.SignalItem, dateStr, body string) string {
	var b strings.Builder
	b.WriteString("---\n")
	fmt.Fprintf(&b, "item_id: %s\n", it.ItemID)
	fmt.Fprintf(&b, "title: %q\n", it.Title)
	fmt.Fprintf(&b, "type: signal_watch_article\n")
	fmt.Fprintf(&b, "category: %s\n", it.Category)
	fmt.Fprintf(&b, "date: %s\n", dateStr)
	fmt.Fprintf(&b, "source_id: %s\n", it.SourceID)
	if it.SourceFamily != "" {
		fmt.Fprintf(&b, "source_family: %s\n", it.SourceFamily)
	}
	fmt.Fprintf(&b, "published_at: %s\n", it.PublishedAt.UTC().Format(time.RFC3339))
	if it.CanonicalURL != "" {
		fmt.Fprintf(&b, "url: %q\n", it.CanonicalURL)
	}
	b.WriteString("---\n\n")
	fmt.Fprintf(&b, "# %s\n\n", it.Title)
	b.WriteString(body)
	if !strings.HasSuffix(body, "\n") {
		b.WriteByte('\n')
	}
	return b.String()
}

// ReadDailyDigest returns the Markdown digest for category/date.
func (m *Manager) ReadDailyDigest(category, dateStr string) (string, error) {
	dayDir, err := m.SafeDayDir(category, dateStr)
	if err != nil {
		return "", err
	}
	digestPath := filepath.Join(dayDir, "digest.md")
	data, err := os.ReadFile(digestPath)
	if err != nil {
		if os.IsNotExist(err) {
			return "", os.ErrNotExist
		}
		return "", err
	}
	return string(data), nil
}

type ArchiveDayNode struct {
	Date      string `json:"date"`
	ItemCount int    `json:"itemCount"`
	HasDigest bool   `json:"hasDigest"`
	SizeBytes int64  `json:"sizeBytes"`
}

type ArchiveCategoryNode struct {
	Category string           `json:"category"`
	Days     []ArchiveDayNode `json:"days"`
}

// ListTree builds the category -> date archive tree for UI & API.
func (m *Manager) ListTree() ([]ArchiveCategoryNode, error) {
	catEntries, err := os.ReadDir(m.archivesDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var out []ArchiveCategoryNode
	for _, ce := range catEntries {
		if !ce.IsDir() || model.ValidateCategory(ce.Name()) != nil {
			continue
		}
		catName := ce.Name()
		catDir := filepath.Join(m.archivesDir, catName)
		var days []ArchiveDayNode
		_ = filepath.WalkDir(catDir, func(path string, d os.DirEntry, werr error) error {
			if werr != nil || !d.IsDir() {
				return nil
			}
			if model.ValidateDate(d.Name()) != nil {
				return nil
			}
			jsonlPath := filepath.Join(path, "items.jsonl")
			fi, serr := os.Stat(jsonlPath)
			if serr != nil {
				return nil
			}
			cnt := countLines(jsonlPath)
			_, derr := os.Stat(filepath.Join(path, "digest.md"))
			days = append(days, ArchiveDayNode{
				Date:      d.Name(),
				ItemCount: cnt,
				HasDigest: derr == nil,
				SizeBytes: fi.Size(),
			})
			return filepath.SkipDir
		})
		sort.Slice(days, func(i, j int) bool { return days[i].Date > days[j].Date })
		if len(days) > 0 {
			out = append(out, ArchiveCategoryNode{Category: catName, Days: days})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Category < out[j].Category })
	return out, nil
}

func countLines(path string) int {
	f, err := os.Open(path)
	if err != nil {
		return 0
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	n := 0
	for sc.Scan() {
		if len(bytes.TrimSpace(sc.Bytes())) > 0 {
			n++
		}
	}
	return n
}

// ScanDiskUsage walks archivesDir and returns total bytes and file count.
func (m *Manager) ScanDiskUsage() (totalBytes int64, totalFiles int64) {
	_ = filepath.WalkDir(m.archivesDir, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if info, serr := d.Info(); serr == nil {
			totalBytes += info.Size()
			totalFiles++
		}
		return nil
	})
	return totalBytes, totalFiles
}
