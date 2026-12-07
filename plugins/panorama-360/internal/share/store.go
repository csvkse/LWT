package share

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

var (
	ErrShareNotFound = errors.New("share link not found")
	ErrShareRevoked  = errors.New("share link has been revoked")
	ErrShareExpired  = errors.New("share link has expired")
	ErrShareInvalid  = errors.New("invalid share request")
)

// ShareLink is the persisted share record (passwordHash is never serialized to API DTOs).
type ShareLink struct {
	ID             string     `json:"id"`
	Token          string     `json:"token"`
	ItemID         string     `json:"itemId"`
	HasPassword    bool       `json:"hasPassword"`
	PasswordHash   string     `json:"passwordHash,omitempty"`
	ExpiresAt      *time.Time `json:"expiresAt,omitempty"`
	Revoked        bool       `json:"revoked"`
	AccessCount    int64      `json:"accessCount"`
	LastAccessedAt *time.Time `json:"lastAccessedAt,omitempty"`
	CreatedAt      time.Time  `json:"createdAt"`
	UpdatedAt      time.Time  `json:"updatedAt"`
}

// ShareDTO is the sanitized admin-facing representation of a ShareLink.
type ShareDTO struct {
	ID             string     `json:"id"`
	Token          string     `json:"token"`
	SharePath      string     `json:"sharePath"`
	ItemID         string     `json:"itemId"`
	HasPassword    bool       `json:"hasPassword"`
	ExpiresAt      *time.Time `json:"expiresAt,omitempty"`
	Revoked        bool       `json:"revoked"`
	Expired        bool       `json:"expired"`
	AccessCount    int64      `json:"accessCount"`
	LastAccessedAt *time.Time `json:"lastAccessedAt,omitempty"`
	CreatedAt      time.Time  `json:"createdAt"`
	UpdatedAt      time.Time  `json:"updatedAt"`
}

// CreateInput defines parameters for creating a share link.
type CreateInput struct {
	ItemID         string
	Password       string
	ExpiresInHours *float64
	ExpiresAt      *time.Time
}

// PatchInput defines mutable fields for updating a share link.
type PatchInput struct {
	Password      *string
	ClearPassword bool
	ExpiresAt     *time.Time
	ClearExpiry   bool
	Revoked       *bool
}

type sharesFile struct {
	Version int         `json:"version"`
	Shares  []ShareLink `json:"shares"`
}

// Store manages ShareLink persistence in LWT_VOLUME_DIR/shares.json.
type Store struct {
	mu         sync.RWMutex
	sharesPath string
	hmacKey    []byte
	byID       map[string]ShareLink
	byToken    map[string]string // token -> shareID
}

// NewStore initializes ShareStore and loads existing shares.json.
func NewStore(volumeDir string) (*Store, error) {
	if strings.TrimSpace(volumeDir) == "" {
		return nil, fmt.Errorf("%w: empty volume directory", ErrShareInvalid)
	}
	if err := os.MkdirAll(volumeDir, 0755); err != nil {
		return nil, err
	}
	hmacKey, err := LoadOrCreateHMACKey(volumeDir)
	if err != nil {
		return nil, err
	}

	s := &Store{
		sharesPath: filepath.Join(volumeDir, "shares.json"),
		hmacKey:    hmacKey,
		byID:       make(map[string]ShareLink),
		byToken:    make(map[string]string),
	}
	if err := s.load(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) HMACKey() []byte {
	return s.hmacKey
}

func (s *Store) load() error {
	raw, err := os.ReadFile(s.sharesPath)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var f sharesFile
	if err := json.Unmarshal(raw, &f); err != nil {
		return err
	}
	for _, sh := range f.Shares {
		if sh.ID != "" && sh.Token != "" {
			s.byID[sh.ID] = sh
			s.byToken[sh.Token] = sh.ID
		}
	}
	return nil
}

func (s *Store) persistLocked() error {
	list := make([]ShareLink, 0, len(s.byID))
	for _, sh := range s.byID {
		list = append(list, sh)
	}
	sort.Slice(list, func(i, j int) bool {
		return list[i].CreatedAt.After(list[j].CreatedAt)
	})
	payload, err := json.MarshalIndent(sharesFile{Version: 1, Shares: list}, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.sharesPath + ".tmp"
	if err := os.WriteFile(tmp, payload, 0644); err != nil {
		return err
	}
	return os.Rename(tmp, s.sharesPath)
}

// Create creates a new ShareLink with optional password and expiration.
func (s *Store) Create(in CreateInput) (ShareDTO, error) {
	if strings.TrimSpace(in.ItemID) == "" {
		return ShareDTO{}, fmt.Errorf("%w: itemId is required", ErrShareInvalid)
	}

	now := time.Now().UTC()
	var exp *time.Time
	if in.ExpiresAt != nil {
		t := in.ExpiresAt.UTC()
		exp = &t
	} else if in.ExpiresInHours != nil && *in.ExpiresInHours > 0 {
		t := now.Add(time.Duration(*in.ExpiresInHours * float64(time.Hour)))
		exp = &t
	}

	pwd := strings.TrimSpace(in.Password)
	hasPwd := pwd != ""
	var pwdHash string
	if hasPwd {
		pwdHash = HashPassword(pwd)
	}

	var randBuf [6]byte
	_, _ = rand.Read(randBuf[:])
	id := fmt.Sprintf("shr-%d-%s", now.Unix(), hex.EncodeToString(randBuf[:]))

	sh := ShareLink{
		ID:           id,
		Token:        GenerateToken(),
		ItemID:       in.ItemID,
		HasPassword:  hasPwd,
		PasswordHash: pwdHash,
		ExpiresAt:    exp,
		Revoked:      false,
		CreatedAt:    now,
		UpdatedAt:    now,
	}

	s.mu.Lock()
	s.byID[sh.ID] = sh
	s.byToken[sh.Token] = sh.ID
	if err := s.persistLocked(); err != nil {
		delete(s.byID, sh.ID)
		delete(s.byToken, sh.Token)
		s.mu.Unlock()
		return ShareDTO{}, err
	}
	s.mu.Unlock()

	return ToDTO(sh, now), nil
}

// List returns share links optionally filtered by itemID.
func (s *Store) List(itemID string) []ShareDTO {
	now := time.Now().UTC()
	s.mu.RLock()
	out := make([]ShareDTO, 0, len(s.byID))
	for _, sh := range s.byID {
		if itemID != "" && sh.ItemID != itemID {
			continue
		}
		out = append(out, ToDTO(sh, now))
	}
	s.mu.RUnlock()

	sort.Slice(out, func(i, j int) bool {
		return out[i].CreatedAt.After(out[j].CreatedAt)
	})
	return out
}

// GetByToken resolves a ShareLink by its public token.
func (s *Store) GetByToken(token string) (ShareLink, error) {
	if strings.TrimSpace(token) == "" {
		return ShareLink{}, ErrShareNotFound
	}
	s.mu.RLock()
	id, ok := s.byToken[token]
	if !ok {
		s.mu.RUnlock()
		return ShareLink{}, ErrShareNotFound
	}
	sh, exists := s.byID[id]
	s.mu.RUnlock()
	if !exists {
		return ShareLink{}, ErrShareNotFound
	}
	return sh, nil
}

// Update modifies password, expiration, or revocation on an existing share link.
func (s *Store) Update(id string, in PatchInput) (ShareDTO, error) {
	now := time.Now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()

	sh, ok := s.byID[id]
	if !ok {
		return ShareDTO{}, ErrShareNotFound
	}
	prev := sh

	if in.ClearPassword {
		sh.HasPassword = false
		sh.PasswordHash = ""
	} else if in.Password != nil {
		pwd := strings.TrimSpace(*in.Password)
		if pwd == "" {
			sh.HasPassword = false
			sh.PasswordHash = ""
		} else {
			sh.HasPassword = true
			sh.PasswordHash = HashPassword(pwd)
		}
	}

	if in.ClearExpiry {
		sh.ExpiresAt = nil
	} else if in.ExpiresAt != nil {
		t := in.ExpiresAt.UTC()
		sh.ExpiresAt = &t
	}

	if in.Revoked != nil {
		sh.Revoked = *in.Revoked
	}

	sh.UpdatedAt = now
	s.byID[id] = sh
	if err := s.persistLocked(); err != nil {
		s.byID[id] = prev
		return ShareDTO{}, err
	}
	return ToDTO(sh, now), nil
}

// Delete removes a share link permanently.
func (s *Store) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	sh, ok := s.byID[id]
	if !ok {
		return ErrShareNotFound
	}
	delete(s.byID, id)
	delete(s.byToken, sh.Token)
	if err := s.persistLocked(); err != nil {
		s.byID[id] = sh
		s.byToken[sh.Token] = id
		return err
	}
	return nil
}

// DeleteByItemID cascades deletion of all share links belonging to a deleted panorama item.
func (s *Store) DeleteByItemID(itemID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	for id, sh := range s.byID {
		if sh.ItemID == itemID {
			delete(s.byID, id)
			delete(s.byToken, sh.Token)
			changed = true
		}
	}
	if changed {
		_ = s.persistLocked()
	}
}

// RecordAccess increments access counter for a share link.
func (s *Store) RecordAccess(id string) {
	now := time.Now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	sh, ok := s.byID[id]
	if !ok {
		return
	}
	sh.AccessCount++
	sh.LastAccessedAt = &now
	s.byID[id] = sh
	_ = s.persistLocked()
}

// EvaluateAccess checks revocation and expiration against now.
func EvaluateAccess(sh ShareLink, now time.Time) error {
	if sh.Revoked {
		return ErrShareRevoked
	}
	if sh.ExpiresAt != nil && !now.Before(*sh.ExpiresAt) {
		return ErrShareExpired
	}
	return nil
}

// ToDTO converts a ShareLink to a sanitized ShareDTO.
func ToDTO(sh ShareLink, now time.Time) ShareDTO {
	expired := sh.ExpiresAt != nil && !now.Before(*sh.ExpiresAt)
	return ShareDTO{
		ID:             sh.ID,
		Token:          sh.Token,
		SharePath:      "/plugins/panorama-360/s/" + sh.Token,
		ItemID:         sh.ItemID,
		HasPassword:    sh.HasPassword,
		ExpiresAt:      sh.ExpiresAt,
		Revoked:        sh.Revoked,
		Expired:        expired,
		AccessCount:    sh.AccessCount,
		LastAccessedAt: sh.LastAccessedAt,
		CreatedAt:      sh.CreatedAt,
		UpdatedAt:      sh.UpdatedAt,
	}
}
