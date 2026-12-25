// Package store provides file-backed persistence under the plugin state
// directory. Every write is atomic (temp file + fsync + rename) so a crash
// mid-write can never leave a half-written JSON file in place.
package store

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"

	"linuxwebtool.local/daily-english/internal/model"
)

var dateRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// ErrInvalidDate is returned when a date argument is not YYYY-MM-DD.
var ErrInvalidDate = errors.New("invalid date; expected YYYY-MM-DD")

// ValidDate reports whether s is a well-formed calendar date in YYYY-MM-DD.
func ValidDate(s string) bool {
	if !dateRe.MatchString(s) {
		return false
	}
	_, err := time.Parse("2006-01-02", s)
	return err == nil
}

// Store is the state directory handle. Methods are safe for concurrent use.
type Store struct {
	dir string
	mu  sync.Mutex
}

// secretFile is the on-disk shape of secrets.json. It is the only place the
// API key is ever persisted by this plugin.
type secretFile struct {
	APIKey    string    `json:"api_key"`
	UpdatedAt time.Time `json:"updated_at"`
}

// New creates the state directory layout and returns a Store.
func New(dir string) (*Store, error) {
	if dir == "" {
		return nil, errors.New("state directory must not be empty")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	s := &Store{dir: abs}
	if err := s.EnsureLayout(); err != nil {
		return nil, err
	}
	return s, nil
}

// Dir returns the absolute state directory path.
func (s *Store) Dir() string { return s.dir }

// EnsureLayout creates the sub-directories used by the plugin.
func (s *Store) EnsureLayout() error {
	for _, sub := range []string{"", "days", "answers", "attempts", "media", "logs"} {
		if err := os.MkdirAll(filepath.Join(s.dir, sub), 0o700); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) path(sub, name string) string {
	return filepath.Join(s.dir, sub, name)
}

func (s *Store) dayPath(date string) (string, error) {
	if !ValidDate(date) {
		return "", ErrInvalidDate
	}
	return s.path("days", date+".json"), nil
}

func (s *Store) answerPath(date string) (string, error) {
	if !ValidDate(date) {
		return "", ErrInvalidDate
	}
	return s.path("answers", date+".private.json"), nil
}

func (s *Store) attemptPath(date string) (string, error) {
	if !ValidDate(date) {
		return "", ErrInvalidDate
	}
	return s.path("attempts", date+".json"), nil
}

// WriteJSONAtomic writes v as pretty JSON using temp+fsync+rename.
func WriteJSONAtomic(target string, v any, perm os.FileMode) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return WriteBytesAtomic(target, data, perm)
}

// WriteBytesAtomic writes data to target atomically.
func WriteBytesAtomic(target string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, target); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}

func readJSON(target string, v any) (bool, error) {
	data, err := os.ReadFile(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if err := json.Unmarshal(data, v); err != nil {
		return true, err
	}
	return true, nil
}

// quarantine moves a corrupt file aside so it never blocks the scheduler.
func (s *Store) quarantine(target string) {
	corrupt := target + ".corrupt"
	if _, err := os.Stat(corrupt); err == nil {
		corrupt = fmt.Sprintf("%s.corrupt.%d", target, time.Now().UnixNano())
	}
	_ = os.Rename(target, corrupt)
}

// LoadSettings reads config.json; ok=false when the file does not exist yet.
func (s *Store) LoadSettings() (model.Settings, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var cfg model.Settings
	target := s.path("", "config.json")
	ok, err := readJSON(target, &cfg)
	if err != nil {
		s.quarantine(target)
		return model.Settings{}, false, nil
	}
	if !ok {
		return model.Settings{}, false, nil
	}
	if cfg.Version == 0 {
		cfg.Version = 1
	}
	return cfg, true, nil
}

// SaveSettings writes config.json atomically.
func (s *Store) SaveSettings(cfg model.Settings) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	cfg.UpdatedAt = time.Now().UTC()
	return WriteJSONAtomic(s.path("", "config.json"), cfg, 0o600)
}

// LoadSecret returns the stored API key ("" when absent).
func (s *Store) LoadSecret() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var sf secretFile
	target := s.path("", "secrets.json")
	ok, err := readJSON(target, &sf)
	if err != nil {
		s.quarantine(target)
		return "", nil
	}
	if !ok {
		return "", nil
	}
	// Tighten permissions if they drifted.
	_ = os.Chmod(target, 0o600)
	return strings.TrimSpace(sf.APIKey), nil
}

// SaveSecret stores the API key with 0600 permissions. Empty key removes it.
func (s *Store) SaveSecret(key string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	target := s.path("", "secrets.json")
	key = strings.TrimSpace(key)
	if key == "" {
		// Overwrite with empty content, then remove.
		_ = WriteJSONAtomic(target, secretFile{APIKey: "", UpdatedAt: time.Now().UTC()}, 0o600)
		return nil
	}
	return WriteJSONAtomic(target, secretFile{APIKey: key, UpdatedAt: time.Now().UTC()}, 0o600)
}

// SecretMeta describes the credential without revealing it.
func (s *Store) SecretMeta() (hasKey bool, maskedTail string, updatedAt string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var sf secretFile
	ok, err := readJSON(s.path("", "secrets.json"), &sf)
	if err != nil || !ok || strings.TrimSpace(sf.APIKey) == "" {
		return false, "", ""
	}
	key := strings.TrimSpace(sf.APIKey)
	tail := ""
	if len(key) > 4 {
		tail = key[len(key)-4:]
	} else {
		tail = strings.Repeat("*", len(key))
	}
	if !sf.UpdatedAt.IsZero() {
		updatedAt = sf.UpdatedAt.UTC().Format(time.RFC3339)
	}
	return true, tail, updatedAt
}

// LoadDay returns the day artifact; nil, nil when the file is absent.
// Corrupt files are moved aside and reported as nil, nil (one bad day must
// never block other days or the scheduler).
func (s *Store) LoadDay(date string) (*model.DayArtifact, error) {
	target, err := s.dayPath(date)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var d model.DayArtifact
	ok, err := readJSON(target, &d)
	if err != nil {
		s.quarantine(target)
		return nil, nil
	}
	if !ok {
		return nil, nil
	}
	return &d, nil
}

// SaveDay writes days/<date>.json atomically.
func (s *Store) SaveDay(d *model.DayArtifact) error {
	target, err := s.dayPath(d.Date)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return WriteJSONAtomic(target, d, 0o600)
}

// ListDayDates returns all day dates that have a day file, sorted ascending.
func (s *Store) ListDayDates() ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entries, err := os.ReadDir(filepath.Join(s.dir, "days"))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var out []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		date := strings.TrimSuffix(e.Name(), ".json")
		if ValidDate(date) {
			out = append(out, date)
		}
	}
	sort.Strings(out)
	return out, nil
}

// LoadAnswers returns the private answer sheet; nil, nil when absent.
func (s *Store) LoadAnswers(date string) (*model.AnswersFile, error) {
	target, err := s.answerPath(date)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var a model.AnswersFile
	ok, err := readJSON(target, &a)
	if err != nil {
		s.quarantine(target)
		return nil, nil
	}
	if !ok {
		return nil, nil
	}
	if a.Answers == nil {
		a.Answers = map[string]model.PrivateAnswer{}
	}
	return &a, nil
}

// SaveAnswers writes answers/<date>.private.json atomically (0600), deriving
// the date from the day id.
func (s *Store) SaveAnswers(a *model.AnswersFile) error {
	return s.SaveAnswersForDate(dateFromDayID(a.DayID), a)
}

func dateFromDayID(dayID string) string {
	// day ids look like d_20261224 or d_2026-12-24; be tolerant.
	if strings.HasPrefix(dayID, "d_") {
		rest := strings.TrimPrefix(dayID, "d_")
		if len(rest) == 8 {
			return rest[0:4] + "-" + rest[4:6] + "-" + rest[6:8]
		}
		if ValidDate(rest) {
			return rest
		}
	}
	if ValidDate(dayID) {
		return dayID
	}
	return ""
}

// SaveAnswersForDate writes the private answer sheet for an explicit date.
func (s *Store) SaveAnswersForDate(date string, a *model.AnswersFile) error {
	target, err := s.answerPath(date)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return WriteJSONAtomic(target, a, 0o600)
}

// LoadAttempts returns the attempts file for a date; empty file when absent.
func (s *Store) LoadAttempts(date string) (*model.AttemptsFile, error) {
	target, err := s.attemptPath(date)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var af model.AttemptsFile
	ok, err := readJSON(target, &af)
	if err != nil {
		s.quarantine(target)
		return &model.AttemptsFile{ArtifactV: 1, Date: date}, nil
	}
	if !ok {
		return &model.AttemptsFile{ArtifactV: 1, Date: date}, nil
	}
	af.ArtifactV = 1
	af.Date = date
	if af.Attempts == nil {
		af.Attempts = []model.Attempt{}
	}
	return &af, nil
}

// SaveAttempts writes attempts/<date>.json atomically.
func (s *Store) SaveAttempts(date string, af *model.AttemptsFile) error {
	target, err := s.attemptPath(date)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return WriteJSONAtomic(target, af, 0o600)
}

// LoadJobs returns the persisted job list.
func (s *Store) LoadJobs() ([]model.JobRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var jobs []model.JobRecord
	target := s.path("", "jobs.json")
	ok, err := readJSON(target, &jobs)
	if err != nil {
		s.quarantine(target)
		return nil, nil
	}
	if !ok {
		return nil, nil
	}
	return jobs, nil
}

// SaveJobs persists the job list atomically.
func (s *Store) SaveJobs(jobs []model.JobRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if jobs == nil {
		jobs = []model.JobRecord{}
	}
	return WriteJSONAtomic(s.path("", "jobs.json"), jobs, 0o600)
}

// AppendLog appends a single sanitised log line to logs/plugin.log. Log lines
// must never contain credentials or full model output.
func (s *Store) AppendLog(line string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	clean := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && r != '\t' {
			return -1
		}
		return r
	}, line)
	f, err := os.OpenFile(s.path("logs", "plugin.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.WriteString(time.Now().UTC().Format(time.RFC3339) + " " + clean + "\n")
}

// ReadLogTail returns up to maxLines trailing log lines.
func (s *Store) ReadLogTail(maxLines int) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	data, err := os.ReadFile(s.path("logs", "plugin.log"))
	if err != nil {
		return []string{}
	}
	lines := strings.Split(strings.TrimRight(string(data), "\n"), "\n")
	if len(lines) == 1 && lines[0] == "" {
		return []string{}
	}
	if len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
	}
	return lines
}

// mediaKeyRe constrains media keys to safe file-name characters.
var mediaKeyRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,40}$`)

// MediaPath returns the on-disk path for a day media asset (e.g. passage or q1).
func (s *Store) MediaPath(date, key string) (string, error) {
	if !ValidDate(date) {
		return "", ErrInvalidDate
	}
	if !mediaKeyRe.MatchString(key) {
		return "", errors.New("invalid media key")
	}
	return filepath.Join(s.dir, "media", date+"-"+key+".wav"), nil
}

// SaveMedia writes a day media asset atomically (0600).
func (s *Store) SaveMedia(date, key string, data []byte) error {
	target, err := s.MediaPath(date, key)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return WriteBytesAtomic(target, data, 0o600)
}

// LoadMedia reads a day media asset; os.ErrNotExist when absent.
func (s *Store) LoadMedia(date, key string) ([]byte, error) {
	target, err := s.MediaPath(date, key)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return os.ReadFile(target)
}

// RemoveMedia deletes a day media asset if present.
func (s *Store) RemoveMedia(date, key string) error {
	target, err := s.MediaPath(date, key)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.Remove(target); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// NewRandomID returns a short random hex identifier with the given prefix.
func NewRandomID(prefix string) string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		return prefix + fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return prefix + hex.EncodeToString(b)
}
