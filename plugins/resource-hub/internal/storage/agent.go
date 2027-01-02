package storage

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

const putAgent = `INSERT INTO agent_records(kind,id,payload) VALUES(?,?,?)
 ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload`

func (s *Store) AgentPut(kind, id string, data []byte) error {
	if kind == "" || id == "" || !json.Valid(data) {
		return errors.New("invalid agent record")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(putAgent, kind, id, string(data))
	return err
}

func (s *Store) AgentList(kind string) ([][]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.Query("SELECT payload FROM agent_records WHERE kind=? ORDER BY id", kind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result [][]byte
	for rows.Next() {
		var b []byte
		if err := rows.Scan(&b); err != nil {
			return nil, err
		}
		result = append(result, b)
	}
	return result, rows.Err()
}

var agentComponent = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)

// CommitAgentArchive publishes files before indexing them. A retry after a crash
// between rename and commit reuses the directory only if all bytes match.
func (s *Store) CommitAgentArchive(id string, jobJSON []byte, title string, artifacts map[string][]byte) error {
	if !agentComponent.MatchString(id) || !json.Valid(jobJSON) || len(artifacts) == 0 {
		return errors.New("invalid agent archive")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var job struct {
		SourceID string `json:"sourceId"`
	}
	if err := json.Unmarshal(jobJSON, &job); err != nil {
		return err
	}
	now := time.Now().UTC()
	rel := filepath.Join("exports", "agent", id)
	dir, err := security.SafeJoin(s.layout.Root, rel)
	if err != nil {
		return err
	}
	files := make([]domain.StoredFile, 0, len(artifacts))
	for name, b := range artifacts {
		mime := map[string]string{".txt": "text/plain", ".md": "text/markdown", ".json": "application/json", ".srt": "text/plain", ".vtt": "text/vtt"}[filepath.Ext(name)]
		if !agentComponent.MatchString(name) || mime == "" {
			return errors.New("invalid agent artifact name")
		}
		files = append(files, domain.StoredFile{ID: id + "-" + name, TaskID: id, ResourceID: "agent::" + id, SourceID: job.SourceID, Title: title, Kind: "export", Filename: name, RelativePath: filepath.ToSlash(filepath.Join(rel, name)), MIME: mime, Encoding: "utf-8", Size: int64(len(b)), SHA256: fmt.Sprintf("%x", sha256.Sum256(b)), CreatedAt: now})
	}
	if err := publishAgentDir(dir, files, artifacts); err != nil {
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, f := range files {
		var task, digest string
		err = tx.QueryRow("SELECT task_id,sha256 FROM files WHERE id=?", f.ID).Scan(&task, &digest)
		if err == nil {
			if task != id || digest != f.SHA256 {
				return errors.New("agent artifact conflict")
			}
			continue
		}
		if err != sql.ErrNoRows {
			return err
		}
		data, err := json.Marshal(f)
		if err != nil {
			return err
		}
		if _, err = tx.Exec("INSERT INTO files(id,task_id,kind,sha256,size,created_at,payload) VALUES(?,?,?,?,?,?,?)", f.ID, id, f.Kind, f.SHA256, f.Size, now.Format(time.RFC3339Nano), string(data)); err != nil {
			return err
		}
	}
	if _, err = tx.Exec(putAgent, "jobs", id, string(jobJSON)); err != nil {
		return err
	}
	return tx.Commit()
}

func publishAgentDir(dir string, files []domain.StoredFile, artifacts map[string][]byte) error {
	info, err := os.Lstat(dir)
	if err == nil {
		if !info.IsDir() {
			return errors.New("unsafe archive directory")
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return err
		}
		if len(entries) != len(files) {
			return errors.New("agent archive mismatch")
		}
		for _, f := range files {
			path := filepath.Join(dir, f.Filename)
			info, err := os.Lstat(path)
			if err != nil || !info.Mode().IsRegular() || info.Size() != f.Size {
				return errors.New("unexpected archive file")
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			if fmt.Sprintf("%x", sha256.Sum256(data)) != f.SHA256 {
				return errors.New("agent archive content conflict")
			}
		}
		return nil
	}
	if !os.IsNotExist(err) {
		return err
	}
	parent := filepath.Dir(dir)
	if err = os.MkdirAll(parent, 0750); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(parent, ".stage-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	for name, b := range artifacts {
		if err = os.WriteFile(filepath.Join(tmp, name), b, 0600); err != nil {
			return err
		}
	}
	return os.Rename(tmp, dir)
}
