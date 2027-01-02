package security

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
)

var (
	ErrInvalidPath       = errors.New("invalid relative path")
	ErrPathEscape        = errors.New("path escapes vault root")
	ErrSymlinkTarget     = errors.New("refusing to write through symlink")
	ErrObsidianProtected = errors.New(".obsidian configuration directory is read-only")
	ErrSystemProtected   = errors.New("protected system path is read-only")
	ErrRestrictedRoot    = errors.New("system directory is restricted from mounting as a vault")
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

// CheckEncodedTraversal 拦截二次/单次 URL 编码路径穿越字符（%2e%2e / %2f / %5c / %00 / \x00）。
func CheckEncodedTraversal(raw string) error {
	if strings.ContainsRune(raw, '\x00') {
		return ErrInvalidPath
	}
	cur := raw
	for round := 0; round < 3; round++ {
		lower := strings.ToLower(cur)
		if strings.Contains(lower, "%2e%2e") ||
			strings.Contains(lower, "%2f") ||
			strings.Contains(lower, "%5c") ||
			strings.Contains(lower, "%00") {
			return ErrPathEscape
		}
		unescaped, err := url.PathUnescape(cur)
		if err != nil {
			return ErrInvalidPath
		}
		if unescaped == cur {
			break
		}
		cur = unescaped
		if strings.ContainsRune(cur, '\x00') {
			return ErrInvalidPath
		}
		for _, seg := range strings.Split(strings.ReplaceAll(cur, "\\", "/"), "/") {
			if seg == ".." {
				return ErrPathEscape
			}
		}
	}
	return nil
}

// NormalizeRelPath 清洗 Vault 内部相对路径，统一使用 POSIX '/' 分隔符，拒绝 '..'、绝对路径与编码穿越。
func NormalizeRelPath(raw string) (string, error) {
	if err := CheckEncodedTraversal(raw); err != nil {
		return "", err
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

// IsProtectedSystemPath 判断相对路径是否命中系统强制受保护路径（.obsidian/、.git/、.lwt-binding.json）。
func IsProtectedSystemPath(rel string) bool {
	norm := strings.ToLower(strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(rel), "\\", "/"), "/"))
	if norm == "" {
		return false
	}
	if norm == ".obsidian" || strings.HasPrefix(norm, ".obsidian/") {
		return true
	}
	if norm == ".git" || strings.HasPrefix(norm, ".git/") {
		return true
	}
	if norm == ".lwt-binding.json" || strings.HasSuffix(norm, "/.lwt-binding.json") {
		return true
	}
	return false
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

// WriteFileAtomic 通过写前 Lstat 软链拦截 + 同目录临时文件 + fsync + os.Rename 实现安全原子写盘。
func WriteFileAtomic(targetPath string, data []byte, perm os.FileMode) error {
	cleanTarget := filepath.Clean(targetPath)
	dir := filepath.Dir(cleanTarget)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	// 写前使用 Lstat 检查目标自身是否为符号链接，防止 TOCTOU 软链覆盖逃逸
	if fi, err := os.Lstat(cleanTarget); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			return ErrSymlinkTarget
		}
		if fi.IsDir() {
			return ErrInvalidPath
		}
		if perm == 0 {
			perm = fi.Mode().Perm()
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	if perm == 0 {
		perm = 0o644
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
	if err := os.Chmod(tmpName, perm); err != nil {
		return err
	}
	// Rename 前再次 Lstat 确认目标未被并发替换为符号链接
	if fi, err := os.Lstat(cleanTarget); err == nil && fi.Mode()&os.ModeSymlink != 0 {
		return ErrSymlinkTarget
	}
	if err := os.Rename(tmpName, cleanTarget); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// WriteFileAtomicInVault 在 Vault 边界内执行安全原子写：
// 1. 校验编码穿越与相对路径；
// 2. EvalSymlinks 锚定 Vault 真实根目录，逐级 Lstat 拦截中间目录与目标文件的符号链接逃逸；
// 3. 确保父目录真实路径仍位于 Vault 内；
// 4. 通过 WriteFileAtomic 写临时文件 + fsync + rename 原子替换。
func WriteFileAtomicInVault(vaultRoot, relPath string, data []byte, perm os.FileMode) (string, string, error) {
	abs, norm, err := ResolveInsideVault(vaultRoot, relPath)
	if err != nil {
		return "", "", err
	}
	if norm == "" {
		return "", "", ErrInvalidPath
	}
	realRoot, err := filepath.EvalSymlinks(filepath.Clean(vaultRoot))
	if err != nil {
		return "", "", fmt.Errorf("vault root unavailable: %w", err)
	}

	// 逐级检查从 realRoot 到目标文件的每一段路径，拒绝指向外部或最终目标为软链
	parts := strings.Split(norm, "/")
	cur := realRoot
	for i, seg := range parts {
		cur = filepath.Join(cur, seg)
		fi, lErr := os.Lstat(cur)
		if lErr != nil {
			if os.IsNotExist(lErr) {
				break
			}
			return "", "", lErr
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			if i == len(parts)-1 {
				return "", "", ErrPathEscape
			}
			resolved, rErr := filepath.EvalSymlinks(cur)
			if rErr != nil || !hasPathPrefix(resolved, realRoot) {
				return "", "", ErrPathEscape
			}
		}
	}

	parentDir := filepath.Dir(abs)
	if err := os.MkdirAll(parentDir, 0o755); err != nil {
		return "", "", err
	}
	realParent, err := filepath.EvalSymlinks(parentDir)
	if err != nil {
		return "", "", err
	}
	if !hasPathPrefix(realParent, realRoot) {
		return "", "", ErrPathEscape
	}

	safeTarget := filepath.Join(realParent, filepath.Base(abs))
	if !hasPathPrefix(safeTarget, realRoot) {
		return "", "", ErrPathEscape
	}
	if err := WriteFileAtomic(safeTarget, data, perm); err != nil {
		if errors.Is(err, ErrSymlinkTarget) {
			return "", "", ErrPathEscape
		}
		return "", "", err
	}
	return safeTarget, norm, nil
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
