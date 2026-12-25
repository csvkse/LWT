// Package cache implements a bounded on-disk LRU cache for synthesized WAV
// audio under {stateDir}/cache. Every file is keyed by a 64-char hex id and
// written atomically with mode 0600; the index is persisted so limits survive
// restarts.
package cache

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"sync"
	"time"
)

// ErrNotFound is returned when an audio id is absent from the cache.
var ErrNotFound = errors.New("audio not found")

// ErrTooLarge is returned when one audio exceeds the total cache budget.
var ErrTooLarge = errors.New("audio exceeds cache limit")

var idRe = regexp.MustCompile(`^[a-f0-9]{64}$`)

// ValidID reports whether id is a well-formed cache id.
func ValidID(id string) bool { return idRe.MatchString(id) }

// MaxEntries is the hard cap on cached audio files.
const MaxEntries = 512

// Entry is the metadata stored for one cached audio file.
type Entry struct {
	ID         string    `json:"id"`
	Size       int64     `json:"size"`
	Created    time.Time `json:"created"`
	LastAccess time.Time `json:"lastAccess"`
	Backend    string    `json:"backend"`
	Voice      string    `json:"voice"`
	Speed      float64   `json:"speed"`
	Format     string    `json:"format"`
	DurationMs int64     `json:"durationMs"`
	Chars      int       `json:"chars"`
	SHA256     string    `json:"sha256"`
}

// Stats is the public cache snapshot.
type Stats struct {
	Entries    int   `json:"entries"`
	Bytes      int64 `json:"bytes"`
	MaxBytes   int64 `json:"maxBytes"`
	MaxEntries int   `json:"maxEntries"`
}

// Cache is a concurrency-safe bounded disk cache.
type Cache struct {
	dir      string
	maxBytes int64
	mu       sync.Mutex
	entries  map[string]*Entry
	total    int64
	now      func() time.Time
}

type indexFile struct {
	Entries []*Entry `json:"entries"`
}

// New opens (or creates) a cache directory and loads the persisted index.
func New(dir string, maxBytes int64) (*Cache, error) {
	if dir == "" {
		return nil, errors.New("cache dir required")
	}
	if maxBytes < 1<<20 {
		maxBytes = 1 << 20
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	c := &Cache{
		dir:      dir,
		maxBytes: maxBytes,
		entries:  map[string]*Entry{},
		now:      time.Now,
	}
	c.load()
	c.mu.Lock()
	c.pruneLocked()
	c.mu.Unlock()
	return c, nil
}

// SetMaxBytes updates the cache budget and evicts as needed.
func (c *Cache) SetMaxBytes(maxBytes int64) {
	if maxBytes < 1<<20 {
		maxBytes = 1 << 20
	}
	c.mu.Lock()
	c.maxBytes = maxBytes
	c.pruneLocked()
	c.mu.Unlock()
}

// WithClock overrides the clock (tests only).
func (c *Cache) WithClock(fn func() time.Time) {
	c.mu.Lock()
	c.now = fn
	c.mu.Unlock()
}

func (c *Cache) indexPath() string { return filepath.Join(c.dir, "index.json") }

func (c *Cache) filePath(id string) string { return filepath.Join(c.dir, id+".wav") }

func (c *Cache) load() {
	raw, err := os.ReadFile(c.indexPath())
	if err != nil {
		return
	}
	var idx indexFile
	if err := json.Unmarshal(raw, &idx); err != nil {
		return
	}
	for _, e := range idx.Entries {
		if e == nil || !ValidID(e.ID) || e.Size <= 0 {
			continue
		}
		if st, err := os.Stat(c.filePath(e.ID)); err != nil || st.IsDir() {
			continue
		}
		c.entries[e.ID] = e
		c.total += e.Size
	}
}

func (c *Cache) persistLocked() {
	idx := indexFile{Entries: make([]*Entry, 0, len(c.entries))}
	for _, e := range c.entries {
		cp := *e
		idx.Entries = append(idx.Entries, &cp)
	}
	sort.Slice(idx.Entries, func(i, j int) bool { return idx.Entries[i].ID < idx.Entries[j].ID })
	raw, err := json.Marshal(idx)
	if err != nil {
		return
	}
	tmp := c.indexPath() + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, c.indexPath())
}

// Put stores data under id. If the audio alone exceeds the cache budget it
// returns ErrTooLarge and stores nothing.
func (c *Cache) Put(id string, data []byte, meta Entry) error {
	if !ValidID(id) {
		return ErrNotFound
	}
	size := int64(len(data))
	c.mu.Lock()
	defer c.mu.Unlock()
	if size > c.maxBytes {
		return ErrTooLarge
	}
	if _, ok := c.entries[id]; ok {
		return nil
	}
	tmp := c.filePath(id) + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, c.filePath(id)); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	now := c.now()
	meta.ID = id
	meta.Size = size
	if meta.Created.IsZero() {
		meta.Created = now
	}
	meta.LastAccess = now
	c.entries[id] = &meta
	c.total += size
	c.pruneLocked()
	c.persistLocked()
	return nil
}

// Open returns the audio bytes and metadata for id, refreshing last access.
func (c *Cache) Open(id string) ([]byte, Entry, error) {
	if !ValidID(id) {
		return nil, Entry{}, ErrNotFound
	}
	c.mu.Lock()
	e, ok := c.entries[id]
	if !ok {
		c.mu.Unlock()
		return nil, Entry{}, ErrNotFound
	}
	data, err := os.ReadFile(c.filePath(id))
	if err != nil {
		delete(c.entries, id)
		c.total -= e.Size
		c.persistLocked()
		c.mu.Unlock()
		return nil, Entry{}, ErrNotFound
	}
	e.LastAccess = c.now()
	cp := *e
	c.mu.Unlock()
	return data, cp, nil
}

// Get returns the audio bytes for id.
func (c *Cache) Get(id string) ([]byte, error) {
	data, _, err := c.Open(id)
	return data, err
}

// Has reports whether id is cached.
func (c *Cache) Has(id string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	_, ok := c.entries[id]
	return ok
}

// Stats returns the current cache usage.
func (c *Cache) Stats() Stats {
	c.mu.Lock()
	defer c.mu.Unlock()
	return Stats{Entries: len(c.entries), Bytes: c.total, MaxBytes: c.maxBytes, MaxEntries: MaxEntries}
}

// Clear removes all cached audio files and resets the index.
func (c *Cache) Clear() (removed int, freed int64, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for id, e := range c.entries {
		_ = os.Remove(c.filePath(id))
		freed += e.Size
		removed++
	}
	c.entries = map[string]*Entry{}
	c.total = 0
	_ = os.Remove(c.indexPath())
	return removed, freed, nil
}

func (c *Cache) pruneLocked() {
	if len(c.entries) == 0 {
		return
	}
	changed := false
	// Drop entries whose files disappeared.
	for id, e := range c.entries {
		if _, err := os.Stat(c.filePath(id)); err != nil {
			delete(c.entries, id)
			c.total -= e.Size
			changed = true
		}
	}
	for len(c.entries) > 0 && (c.total > c.maxBytes || len(c.entries) > MaxEntries) {
		var oldest *Entry
		for _, e := range c.entries {
			if oldest == nil || e.LastAccess.Before(oldest.LastAccess) ||
				(e.LastAccess.Equal(oldest.LastAccess) && e.ID < oldest.ID) {
				oldest = e
			}
		}
		if oldest == nil {
			break
		}
		delete(c.entries, oldest.ID)
		c.total -= oldest.Size
		_ = os.Remove(c.filePath(oldest.ID))
		changed = true
	}
	if c.total < 0 {
		c.total = 0
	}
	if changed {
		c.persistLocked()
	}
}
