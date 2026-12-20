package security

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
)

var (
	ErrInvalidPath     = errors.New("invalid relative path")
	ErrPathEscape      = errors.New("path escapes vault root")
	ErrObsidianProtected = errors.New(".obsidian configuration directory is read-only")
	ErrRestrictedRoot  = errors.New("system directory is restricted from mounting as a vault")
)

var restrictedExactRoots = map[string]bool{
	"/":         true,
	"/bin":      true,
	"/boot":     true,
	"/dev":      true,
	"/etc":      true,
	"/lib":      true,
	"/lib64":    true,
	"/proc":     true,
	"/run":      true,
	"/sbin":     true,
	"/sys":      true,
	"/usr":      true,
	"/var":      true,
	"/app":      true,
	"/app/data": true,
}

var restrictedPrefixes = []string{
	"/proc/",
	"/sys/",
	"/dev/",
	"/etc/",
	"/bin/",
	"/sbin/",
	"/usr/bin/",
	"/usr/sbin/",
	"/usr/lib/",
	"/app/data/plugins_data/",
}

// IsRestrictedVaultRoot 判断给定绝对路径是否属于高危系统根目录。
func IsRestrictedVaultRoot(absPath string) bool {
	cleaned := filepath.Clean(absPath)
	if cleaned == "/" {
		return true
	}
	if restrictedExactRoots[cleaned] {
		return true
	}
	for _, p := range restrictedPrefixes {
		if strings.HasPrefix(cleaned+string(os.PathSeparator), p) {
			return true
		}
	}
	return false
}

// IsVirtualPseudoFS 仅用于在目录选择器中禁止深入虚拟伪文件系统。
func IsVirtualPseudoFS(absPath string) bool {
	cleaned := filepath.Clean(absPath)
	return cleaned == "/proc" || strings.HasPrefix(cleaned, "/proc/") ||
		cleaned == "/sys" || strings.HasPrefix(cleaned, "/sys/") ||
		cleaned == "/dev" || strings.HasPrefix(cleaned, "/dev/")
}

// NormalizeRelPath 清洗 Vault 内部相对路径，统一使用 POSIX '/' 分隔符，拒绝 '..' 与绝对路径。
func NormalizeRelPath(raw string) (string, error) {
	if strings.ContainsRune(raw, '\x00') {
		return "", ErrInvalidPath
	}
	s := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	if s == "" || s == "." || s == "/" {
		return "", nil
	}
	if strings.HasPrefix(s, "/") {
		return "", ErrInvalidPath
	}
	for _, seg := range strings.Split(s, "/") {
		if seg == ".." {
			return "", ErrPathEscape
		}
	}
	cleaned := path.Clean(s)
	if cleaned == "." {
		return "", nil
	}
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", ErrPathEscape
	}
	return cleaned, nil
}

// IsObsidianConfigPath 判断相对路径是否位于 .obsidian 配置目录内。
func IsObsidianConfigPath(rel string) bool {
	norm := strings.ToLower(strings.TrimPrefix(strings.ReplaceAll(rel, "\\", "/"), "/"))
	return norm == ".obsidian" || strings.HasPrefix(norm, ".obsidian/")
}

// IsTrashPath 判断相对路径是否位于 .trash 回收站内。
func IsTrashPath(rel string) bool {
	norm := strings.ToLower(strings.TrimPrefix(strings.ReplaceAll(rel, "\\", "/"), "/"))
	return norm == ".trash" || strings.HasPrefix(norm, ".trash/")
}

// ResolveInsideVault 将相对路径安全解析至 Vault 根目录内，并通过 EvalSymlinks 防止软链逃逸。
func ResolveInsideVault(vaultRoot, rel string) (string, string, error) {
	norm, err := NormalizeRelPath(rel)
	if err != nil {
		return "", "", err
	}
	realRoot, err := filepath.EvalSymlinks(filepath.Clean(vaultRoot))
	if err != nil {
		return "", "", fmt.Errorf("vault root unavailable: %w", err)
	}
	if norm == "" {
		return realRoot, "", nil
	}

	joined := filepath.Join(realRoot, filepath.FromSlash(norm))
	// 先做词法前缀检查
	if !hasPathPrefix(joined, realRoot) {
		return "", "", ErrPathEscape
	}

	// 若目标已存在，必须解析真实软链路径防逃逸
	if resolved, err := filepath.EvalSymlinks(joined); err == nil {
		if !hasPathPrefix(resolved, realRoot) {
			return "", "", ErrPathEscape
		}
		return resolved, norm, nil
	} else if !os.IsNotExist(err) {
		return "", "", err
	}

	// 目标不存在时（如新建文件），逐级向上解析最近的已存在父目录
	cur := filepath.Dir(joined)
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			if !hasPathPrefix(resolved, realRoot) {
				return "", "", ErrPathEscape
			}
			break
		} else if !os.IsNotExist(err) {
			return "", "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", "", ErrPathEscape
		}
		cur = parent
	}

	return joined, norm, nil
}

func hasPathPrefix(target, root string) bool {
	cleanTarget := filepath.Clean(target)
	cleanRoot := filepath.Clean(root)
	if cleanTarget == cleanRoot {
		return true
	}
	if cleanRoot == string(os.PathSeparator) {
		return strings.HasPrefix(cleanTarget, cleanRoot)
	}
	return strings.HasPrefix(cleanTarget, cleanRoot+string(os.PathSeparator))
}

// ComputeETag 计算字节内容 SHA256 短哈希用作乐观锁 ETag。
func ComputeETag(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// WriteFileAtomic 通过同目录临时文件 + fsync + os.Rename 实现原子写盘。
func WriteFileAtomic(targetPath string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if perm == 0 {
		perm = 0o644
	}
	if fi, err := os.Stat(targetPath); err == nil {
		perm = fi.Mode().Perm()
	}
	tmp, err := os.CreateTemp(dir, ".lwt-tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	_ = os.Chmod(tmpName, perm)
	if err := os.Rename(tmpName, targetPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// IsMarkdownFile 判断文件名是否为 Markdown 笔记。
func IsMarkdownFile(name string) bool {
	ext := strings.ToLower(filepath.Ext(name))
	return ext == ".md" || ext == ".markdown"
}

// SafeAssetContentType 返回附件白名单 MIME 与是否强制作为附件下载（防 SVG/HTML 脚本执行）。
func SafeAssetContentType(fileName string) (contentType string, forceDownload bool) {
	switch strings.ToLower(filepath.Ext(fileName)) {
	case ".png":
		return "image/png", false
	case ".jpg", ".jpeg":
		return "image/jpeg", false
	case ".gif":
		return "image/gif", false
	case ".webp":
		return "image/webp", false
	case ".avif":
		return "image/avif", false
	case ".bmp":
		return "image/bmp", false
	case ".ico":
		return "image/x-icon", false
	case ".pdf":
		return "application/pdf", false
	case ".mp3":
		return "audio/mpeg", false
	case ".wav":
		return "audio/wav", false
	case ".ogg":
		return "audio/ogg", false
	case ".m4a":
		return "audio/mp4", false
	case ".mp4":
		return "video/mp4", false
	case ".webm":
		return "video/webm", false
	case ".svg":
		// SVG 可能包含脚本，强制 attachment + nosniff
		return "image/svg+xml", true
	case ".html", ".htm":
		return "text/plain; charset=utf-8", true
	default:
		return "application/octet-stream", true
	}
}
