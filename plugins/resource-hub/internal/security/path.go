package security

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"linuxwebtool.local/resource-hub/internal/domain"
)

// SafeJoin resolves relPath inside rootDir and rejects absolute paths,
// NUL bytes, path traversal (".."), and symlink escapes outside rootDir.
func SafeJoin(rootDir, relPath string) (string, error) {
	if strings.TrimSpace(rootDir) == "" {
		return "", domain.ErrBadRequest("INVALID_ROOT", "根目录不能为空")
	}
	if strings.ContainsRune(relPath, '\x00') {
		return "", domain.ErrBadRequest("INVALID_PATH", "路径包含非法空字节")
	}
	cleaned := filepath.Clean(relPath)
	if filepath.IsAbs(relPath) || filepath.IsAbs(cleaned) {
		return "", domain.ErrForbidden("PATH_ABSOLUTE_FORBIDDEN", "禁止使用绝对路径")
	}
	if cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(filepath.Separator)) {
		return "", domain.ErrForbidden("PATH_TRAVERSAL_FORBIDDEN", "禁止路径穿越")
	}

	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return "", err
	}
	realRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		if os.IsNotExist(err) {
			realRoot = absRoot
		} else {
			return "", err
		}
	}

	target := filepath.Join(realRoot, cleaned)
	if !isWithin(realRoot, target) {
		return "", domain.ErrForbidden("PATH_OUTSIDE_ROOT", "目标路径超出允许目录")
	}

	// If target or any existing ancestor is a symlink, verify resolved path stays within realRoot.
	resolvedTarget, err := resolveExistingPath(target)
	if err != nil {
		return "", err
	}
	if !isWithin(realRoot, resolvedTarget) {
		return "", domain.ErrForbidden("SYMLINK_ESCAPE_FORBIDDEN", "检测到符号链接逃逸，已拒绝访问")
	}
	return target, nil
}

func resolveExistingPath(path string) (string, error) {
	if real, err := filepath.EvalSymlinks(path); err == nil {
		return real, nil
	} else if !os.IsNotExist(err) {
		return "", err
	}
	// Walk up until an existing parent is found, then re-append the non-existent suffix.
	var suffix []string
	cur := path
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return path, nil
		}
		suffix = append([]string{filepath.Base(cur)}, suffix...)
		cur = parent
		if real, err := filepath.EvalSymlinks(cur); err == nil {
			parts := append([]string{real}, suffix...)
			return filepath.Join(parts...), nil
		} else if !os.IsNotExist(err) {
			return "", err
		}
	}
}

func isWithin(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// SanitizeFilename produces a safe single-segment filename.
func SanitizeFilename(name string) string {
	name = strings.TrimSpace(name)
	name = strings.ReplaceAll(name, "\x00", "")
	name = strings.ReplaceAll(name, "/", "_")
	name = strings.ReplaceAll(name, "\\", "_")
	name = strings.ReplaceAll(name, "..", "_")
	name = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		switch r {
		case ':', '*', '?', '"', '<', '>', '|':
			return '_'
		}
		return r
	}, name)
	name = strings.Trim(name, ". ")
	if name == "" {
		return "resource.txt"
	}
	if len(name) > 180 {
		ext := filepath.Ext(name)
		base := strings.TrimSuffix(name, ext)
		runes := []rune(base)
		if len(runes) > 60 {
			base = string(runes[:60])
		}
		name = base + ext
	}
	return name
}

// CheckFreeDiskSpace verifies that at least minFreeBytes are available on dir's filesystem.
func CheckFreeDiskSpace(dir string, minFreeBytes int64) error {
	if minFreeBytes <= 0 {
		return nil
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return fmt.Errorf("statfs %s: %w", dir, err)
	}
	avail := uint64(st.Bavail) * uint64(st.Bsize)
	if avail < uint64(minFreeBytes) {
		return domain.NewError("INSUFFICIENT_DISK_SPACE", 507, false,
			fmt.Sprintf("剩余磁盘空间不足（可用 %d 字节，要求至少 %d 字节）", avail, minFreeBytes), nil)
	}
	return nil
}
