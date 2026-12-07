package store

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"lwt/panorama-360/internal/media"
	"lwt/panorama-360/internal/model"
)

// VolumeStore manages persistent panorama metadata and image files under LWT_VOLUME_DIR.
type VolumeStore struct {
	mu           sync.RWMutex
	rootDir      string
	originalsDir string
	thumbsDir    string
	indexPath    string
	items        map[string]model.PanoramaItem
}

type indexFile struct {
	Version int                  `json:"version"`
	Items   []model.PanoramaItem `json:"items"`
}

// NewVolumeStore initializes directories and loads existing metadata from disk.
func NewVolumeStore(rootDir string) (*VolumeStore, error) {
	if strings.TrimSpace(rootDir) == "" {
		return nil, fmt.Errorf("%w: empty volume directory", model.ErrInvalidInput)
	}
	originalsDir := filepath.Join(rootDir, "originals")
	thumbsDir := filepath.Join(rootDir, "thumbs")
	for _, dir := range []string{rootDir, originalsDir, thumbsDir} {
		if err := os.MkdirAll(dir, 0755); err != nil {
			return nil, err
		}
	}

	s := &VolumeStore{
		rootDir:      rootDir,
		originalsDir: originalsDir,
		thumbsDir:    thumbsDir,
		indexPath:    filepath.Join(rootDir, "index.json"),
		items:        make(map[string]model.PanoramaItem),
	}
	if err := s.loadIndex(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *VolumeStore) loadIndex() error {
	raw, err := os.ReadFile(s.indexPath)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var idx indexFile
	if err := json.Unmarshal(raw, &idx); err != nil {
		return err
	}
	for _, it := range idx.Items {
		if it.ID != "" {
			s.items[it.ID] = it
		}
	}
	return nil
}

func (s *VolumeStore) persistLocked() error {
	list := make([]model.PanoramaItem, 0, len(s.items))
	for _, it := range s.items {
		list = append(list, it)
	}
	sort.Slice(list, func(i, j int) bool {
		return list[i].CreatedAt.After(list[j].CreatedAt)
	})

	payload, err := json.MarshalIndent(indexFile{Version: 1, Items: list}, "", "  ")
	if err != nil {
		return err
	}

	tmpPath := s.indexPath + ".tmp"
	if err := os.WriteFile(tmpPath, payload, 0644); err != nil {
		return err
	}
	return os.Rename(tmpPath, s.indexPath)
}

// Create validates raw image bytes, stores original + thumbnail atomically, and updates index.
func (s *VolumeStore) Create(fileName, title, description, requestedProjection string, tags []string, data []byte) (model.PanoramaItem, error) {
	probe, thumb, err := media.ProbeAndThumbnail(data, requestedProjection)
	if err != nil {
		return model.PanoramaItem{}, err
	}

	id := newID()
	cleanBase := sanitizeFileName(fileName, probe.Extension)
	if strings.TrimSpace(title) == "" {
		title = strings.TrimSuffix(cleanBase, filepath.Ext(cleanBase))
	}

	origPath := filepath.Join(s.originalsDir, id+probe.Extension)
	if err := writeFileAtomic(origPath, data); err != nil {
		return model.PanoramaItem{}, err
	}

	hasThumb := false
	thumbPath := filepath.Join(s.thumbsDir, id+".jpg")
	if len(thumb) > 0 {
		if err := writeFileAtomic(thumbPath, thumb); err == nil {
			hasThumb = true
		}
	}

	now := time.Now().UTC()
	item := model.PanoramaItem{
		ID:           id,
		Title:        strings.TrimSpace(title),
		Description:  strings.TrimSpace(description),
		FileName:     cleanBase,
		MimeType:     probe.MimeType,
		SizeBytes:    int64(len(data)),
		Width:        probe.Width,
		Height:       probe.Height,
		Projection:   probe.Projection,
		HasThumbnail: hasThumb,
		InitialView:  model.DefaultInitialView(),
		Tags:         normalizeTags(tags),
		CreatedAt:    now,
		UpdatedAt:    now,
	}

	s.mu.Lock()
	s.items[id] = item
	err = s.persistLocked()
	if err != nil {
		delete(s.items, id)
		s.mu.Unlock()
		_ = os.Remove(origPath)
		_ = os.Remove(thumbPath)
		return model.PanoramaItem{}, err
	}
	s.mu.Unlock()

	return item, nil
}

// List returns filtered and paginated items sorted newest-first.
func (s *VolumeStore) List(query, projection string, page, pageSize int) model.ListResponse {
	if page < 1 {
		page = 1
	}
	if pageSize < 1 {
		pageSize = 24
	}
	if pageSize > 100 {
		pageSize = 100
	}

	q := strings.ToLower(strings.TrimSpace(query))
	proj := strings.ToLower(strings.TrimSpace(projection))

	s.mu.RLock()
	filtered := make([]model.PanoramaItem, 0, len(s.items))
	for _, it := range s.items {
		if proj != "" && proj != "all" && strings.ToLower(it.Projection) != proj {
			continue
		}
		if q != "" && !matchesQuery(it, q) {
			continue
		}
		filtered = append(filtered, it)
	}
	s.mu.RUnlock()

	sort.Slice(filtered, func(i, j int) bool {
		if filtered[i].CreatedAt.Equal(filtered[j].CreatedAt) {
			return filtered[i].ID < filtered[j].ID
		}
		return filtered[i].CreatedAt.After(filtered[j].CreatedAt)
	})

	total := len(filtered)
	start := (page - 1) * pageSize
	if start >= total {
		return model.ListResponse{Items: []model.PanoramaItem{}, Total: total, Page: page, PageSize: pageSize}
	}
	end := start + pageSize
	if end > total {
		end = total
	}

	return model.ListResponse{
		Items:    filtered[start:end],
		Total:    total,
		Page:     page,
		PageSize: pageSize,
	}
}

// Count returns total stored items.
func (s *VolumeStore) Count() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.items)
}

// Get returns a single item by ID.
func (s *VolumeStore) Get(id string) (model.PanoramaItem, error) {
	if !isValidID(id) {
		return model.PanoramaItem{}, model.ErrNotFound
	}
	s.mu.RLock()
	it, ok := s.items[id]
	s.mu.RUnlock()
	if !ok {
		return model.PanoramaItem{}, model.ErrNotFound
	}
	return it, nil
}

// Update mutates editable metadata fields and persists atomically.
func (s *VolumeStore) Update(id string, req model.PatchRequest) (model.PanoramaItem, error) {
	if !isValidID(id) {
		return model.PanoramaItem{}, model.ErrNotFound
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	it, ok := s.items[id]
	if !ok {
		return model.PanoramaItem{}, model.ErrNotFound
	}

	if req.Title != nil {
		t := strings.TrimSpace(*req.Title)
		if t == "" {
			return model.PanoramaItem{}, fmt.Errorf("%w: title cannot be empty", model.ErrInvalidInput)
		}
		it.Title = t
	}
	if req.Description != nil {
		it.Description = strings.TrimSpace(*req.Description)
	}
	if req.Projection != nil {
		p := strings.ToLower(strings.TrimSpace(*req.Projection))
		if !model.IsValidProjection(p) {
			return model.PanoramaItem{}, fmt.Errorf("%w: unsupported projection", model.ErrInvalidInput)
		}
		it.Projection = p
	}
	if req.Tags != nil {
		it.Tags = normalizeTags(*req.Tags)
	}
	if req.InitialView != nil {
		v := *req.InitialView
		if v.Fov < 20 || v.Fov > 120 {
			return model.PanoramaItem{}, fmt.Errorf("%w: fov must be within [20, 120]", model.ErrInvalidInput)
		}
		if v.Pitch < -89 || v.Pitch > 89 {
			return model.PanoramaItem{}, fmt.Errorf("%w: pitch must be within [-89, 89]", model.ErrInvalidInput)
		}
		it.InitialView = v
	}

	it.UpdatedAt = time.Now().UTC()
	prev := s.items[id]
	s.items[id] = it
	if err := s.persistLocked(); err != nil {
		s.items[id] = prev
		return model.PanoramaItem{}, err
	}
	return it, nil
}

// Delete removes the item from index and cleans up original and thumbnail files.
func (s *VolumeStore) Delete(id string) error {
	if !isValidID(id) {
		return model.ErrNotFound
	}

	s.mu.Lock()
	it, ok := s.items[id]
	if !ok {
		s.mu.Unlock()
		return model.ErrNotFound
	}
	delete(s.items, id)
	if err := s.persistLocked(); err != nil {
		s.items[id] = it
		s.mu.Unlock()
		return err
	}
	s.mu.Unlock()

	ext := extForMime(it.MimeType)
	_ = os.Remove(filepath.Join(s.originalsDir, id+ext))
	_ = os.Remove(filepath.Join(s.thumbsDir, id+".jpg"))
	return nil
}

// OriginalPath resolves the on-disk original image path for streaming.
func (s *VolumeStore) OriginalPath(id string) (string, model.PanoramaItem, error) {
	it, err := s.Get(id)
	if err != nil {
		return "", model.PanoramaItem{}, err
	}
	p := filepath.Join(s.originalsDir, id+extForMime(it.MimeType))
	if _, err := os.Stat(p); err != nil {
		return "", model.PanoramaItem{}, model.ErrNotFound
	}
	return p, it, nil
}

// ThumbPath resolves the on-disk thumbnail path (falls back to original if no thumbnail).
func (s *VolumeStore) ThumbPath(id string) (string, string, error) {
	it, err := s.Get(id)
	if err != nil {
		return "", "", err
	}
	tp := filepath.Join(s.thumbsDir, id+".jpg")
	if _, err := os.Stat(tp); err == nil {
		return tp, "image/jpeg", nil
	}
	op := filepath.Join(s.originalsDir, id+extForMime(it.MimeType))
	if _, err := os.Stat(op); err == nil {
		return op, it.MimeType, nil
	}
	return "", "", model.ErrNotFound
}

func matchesQuery(it model.PanoramaItem, q string) bool {
	if strings.Contains(strings.ToLower(it.Title), q) ||
		strings.Contains(strings.ToLower(it.Description), q) ||
		strings.Contains(strings.ToLower(it.FileName), q) {
		return true
	}
	for _, tag := range it.Tags {
		if strings.Contains(strings.ToLower(tag), q) {
			return true
		}
	}
	return false
}

func normalizeTags(tags []string) []string {
	seen := make(map[string]struct{}, len(tags))
	out := make([]string, 0, len(tags))
	for _, raw := range tags {
		t := strings.TrimSpace(raw)
		if t == "" {
			continue
		}
		key := strings.ToLower(t)
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, t)
	}
	return out
}

func sanitizeFileName(raw, fallbackExt string) string {
	base := filepath.Base(strings.TrimSpace(raw))
	if base == "" || base == "." || base == "/" || base == "\\" {
		return "panorama" + fallbackExt
	}
	return base
}

func extForMime(mime string) string {
	switch mime {
	case "image/png":
		return ".png"
	case "image/webp":
		return ".webp"
	default:
		return ".jpg"
	}
}

func isValidID(id string) bool {
	if len(id) < 8 || len(id) > 64 {
		return false
	}
	for _, r := range id {
		if !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_') {
			return false
		}
	}
	return true
}

func newID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("pano-%d-%s", time.Now().UTC().Unix(), hex.EncodeToString(b[:]))
}

func writeFileAtomic(target string, data []byte) error {
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, data, 0644); err != nil {
		return err
	}
	return os.Rename(tmp, target)
}
