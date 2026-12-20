package scanner

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"

	"linuxwebtool.local/system-cleaner/internal/model"
)

const sampleChunkBytes = 4096

// FindDuplicates performs an on-demand read-only two-stage duplicate large file scan:
//  1. Group by exact file size (skipping symlinks, cross-mount entries, and duplicate hardlinks via Dev+Ino).
//  2. Compute quick partial hash (first 4KB + last 4KB).
//  3. Compute full SHA-256 only for partial-hash collisions.
func FindDuplicates(ctx context.Context, req model.DuplicateRequest) model.DuplicateReport {
	started := time.Now()
	rep := model.DuplicateReport{
		StartedAt: started,
		Groups:    []model.DuplicateGroup{},
	}
	minSize := req.MinSizeBytes
	if minSize <= 0 {
		minSize = 50 * 1024 * 1024 // default 50MB
	}
	maxFiles := req.MaxFiles
	if maxFiles <= 0 || maxFiles > 200000 {
		maxFiles = 50000
	}
	roots := req.Roots
	if len(roots) == 0 {
		roots = []string{"/data/lwt", "/var/docker/save", "/root"}
	}

	seenInode := make(map[inodeKey]bool)
	bySize := make(map[int64][]model.DuplicateFile)

	for _, root := range roots {
		if ctx.Err() != nil || rep.Truncated {
			break
		}
		clean := filepath.Clean(strings.TrimSpace(root))
		if clean == "" || !filepath.IsAbs(clean) {
			continue
		}
		fi, err := os.Lstat(clean)
		if err != nil || !fi.IsDir() {
			continue
		}
		rootDev := statDev(fi)
		walkBounded(ctx, clean, rootDev, 0, 12, []string{"/.git/", "/proc/", "/sys/", "/dev/"}, func(p string, info os.FileInfo, _ int) bool {
			if ctx.Err() != nil {
				return false
			}
			if rep.ScannedFiles >= maxFiles {
				rep.Truncated = true
				return false
			}
			if info.IsDir() {
				return true
			}
			rep.ScannedFiles++
			if info.Size() < minSize {
				return false
			}
			var ino uint64
			if st, ok := info.Sys().(*syscall.Stat_t); ok {
				k := inodeKey{dev: uint64(st.Dev), ino: st.Ino}
				if seenInode[k] {
					rep.HardlinkSkipped++
					return false
				}
				seenInode[k] = true
				ino = st.Ino
			}
			bySize[info.Size()] = append(bySize[info.Size()], model.DuplicateFile{
				Path:       p,
				SizeBytes:  info.Size(),
				ModifiedAt: info.ModTime(),
				Inode:      ino,
			})
			return false
		})
	}

	// Stage 2: partial hash on same-size groups.
	byPartial := make(map[string][]model.DuplicateFile)
	for sz, files := range bySize {
		if len(files) < 2 || ctx.Err() != nil {
			continue
		}
		for _, f := range files {
			if ctx.Err() != nil {
				break
			}
			ph, err := partialHash(f.Path, sz)
			if err != nil {
				continue
			}
			rep.HashedCandidates++
			byPartial[ph] = append(byPartial[ph], f)
		}
	}

	// Stage 3: full SHA-256 on partial-hash collisions.
	byFull := make(map[string][]model.DuplicateFile)
	for _, files := range byPartial {
		if len(files) < 2 || ctx.Err() != nil {
			continue
		}
		for _, f := range files {
			if ctx.Err() != nil {
				break
			}
			fh, err := fullSHA256(ctx, f.Path)
			if err != nil {
				continue
			}
			byFull[fh] = append(byFull[fh], f)
		}
	}

	for hash, files := range byFull {
		if len(files) < 2 {
			continue
		}
		sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
		sz := files[0].SizeBytes
		wasted := int64(len(files)-1) * sz
		rep.TotalWastedBytes += wasted
		rep.Groups = append(rep.Groups, model.DuplicateGroup{
			Hash:        hash,
			SizeBytes:   sz,
			WastedBytes: wasted,
			Files:       files,
		})
	}

	sort.Slice(rep.Groups, func(i, j int) bool {
		return rep.Groups[i].WastedBytes > rep.Groups[j].WastedBytes
	})
	rep.FinishedAt = time.Now()
	rep.DurationMs = rep.FinishedAt.Sub(started).Milliseconds()
	return rep
}

func partialHash(path string, size int64) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	buf := make([]byte, sampleChunkBytes)
	n, err := io.ReadFull(f, buf)
	if err != nil && err != io.ErrUnexpectedEOF && err != io.EOF {
		return "", err
	}
	h.Write(buf[:n])
	if size > sampleChunkBytes {
		offset := size - sampleChunkBytes
		if offset > 0 {
			if _, err := f.Seek(offset, io.SeekStart); err == nil {
				n2, _ := io.ReadFull(f, buf)
				h.Write(buf[:n2])
			}
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func fullSHA256(ctx context.Context, path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	buf := make([]byte, 128*1024)
	for {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		n, err := f.Read(buf)
		if n > 0 {
			h.Write(buf[:n])
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", err
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
