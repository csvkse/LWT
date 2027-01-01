package storage

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
)

// Revision records an observed catalog entry, not legal validity or a text diff.
type Revision struct {
	ObservedAt string          `json:"observedAt"`
	Resource   domain.Resource `json:"resource"`
}

func (s *Store) RecordCatalog(items []domain.Resource) error {
	if len(items) == 0 {
		return nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, r := range items {
		raw, err := json.Marshal(r)
		if err != nil {
			return err
		}
		hash := fmt.Sprintf("%x", sha256.Sum256(raw))
		_, err = tx.Exec(`INSERT INTO catalog_revisions(resource_id, digest, observed_at, payload)
 SELECT ?,?,?,? WHERE COALESCE((SELECT digest FROM catalog_revisions WHERE resource_id=? ORDER BY rowid DESC LIMIT 1),'')<>?`, r.ID, hash, time.Now().UTC().Format(time.RFC3339Nano), string(raw), r.ID, hash)
		if err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) Revisions(id string) ([]Revision, error) {
	rows, err := s.db.Query("SELECT observed_at,payload FROM catalog_revisions WHERE resource_id=? ORDER BY rowid DESC LIMIT 20", id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Revision{}
	for rows.Next() {
		var r Revision
		var raw string
		if err := rows.Scan(&r.ObservedAt, &raw); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(raw), &r.Resource); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
