package packer

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"linuxwebtool.local/remote-build/internal/ignore"
	"linuxwebtool.local/remote-build/internal/model"
	"linuxwebtool.local/remote-build/internal/wrapper"
)

// SnapshotFile records a file planned for sync along with metadata for dirty-snapshot detection.
type SnapshotFile struct {
	RelPath string
	AbsPath string
	Size    int64
	Mode    fs.FileMode
	ModTime time.Time
}

// PreparedPlan wraps a BuildPlan plus exact file snapshot list.
type PreparedPlan struct {
	Plan  model.BuildPlan
	Files []SnapshotFile
}

// Safety limits for opt-in non-Git direct_tar uploads.
const (
	MaxDirectTarFiles        = 20000
	MaxDirectTarBytes        = 128 << 20 // 128 MiB uncompressed
	MaxDirectTarArchiveBytes = 16 << 20  // 16 MiB compressed payload
)

// DirectTarResult holds the filtered tar.gz archive and traceability metadata for direct_tar mode.
type DirectTarResult struct {
	Archive        []byte
	SourceDigest   string
	FileCount      int
	TotalBytes     int64
	BlockedSecrets []string
	ExcludedCount  int
	Warnings       []string
}

// PackDirectTarGzip creates a deterministic, sensitive-filtered tar.gz archive for opt-in non-Git
// one-way transfers. It applies .gitignore, .lwtbuildignore, .dockerignore (moby/patternmatcher),
// DefaultDirectTarExcludes, IsSensitivePath hard-denies, symlink escape protection, and hard caps.
func PackDirectTarGzip(ctx context.Context, srcDir string, allowEnvFiles bool, extraExcludes []string, respectDockerIgnore bool) (*DirectTarResult, error) {
	absRoot, err := filepath.Abs(srcDir)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(absRoot)
	if err != nil || !info.IsDir() {
		return nil, fmt.Errorf("源码目录不存在或不可访问: %s", absRoot)
	}
	if ignore.IsProtectedSourceDir(absRoot) {
		return nil, fmt.Errorf("禁止将系统保护目录作为远程构建源码根目录: %s", absRoot)
	}

	rules := ignore.ParseRuleSet(ignore.DefaultDirectTarExcludes, "")
	if gi, err := ignore.LoadRuleFile(filepath.Join(absRoot, ".gitignore"), ""); err == nil {
		rules.Append(gi)
	}
	if li, err := ignore.LoadRuleFile(filepath.Join(absRoot, ".lwtbuildignore"), ""); err == nil {
		rules.Append(li)
	}
	if len(extraExcludes) > 0 {
		rules.Append(ignore.ParseRuleSet(extraExcludes, ""))
	}

	var dockerMatcher *ignore.DockerIgnoreMatcher
	hasDockerIgnore := false
	if respectDockerIgnore {
		if m, ok, derr := ignore.LoadDockerIgnoreFile(filepath.Join(absRoot, ".dockerignore")); derr == nil && ok {
			dockerMatcher = m
			hasDockerIgnore = true
		}
	}

	var files []SnapshotFile
	var blockedSecrets []string
	var warnings []string
	excludedCount := 0
	var totalBytes int64

	walkErr := filepath.WalkDir(absRoot, func(p string, d fs.DirEntry, werr error) error {
		if werr != nil {
			return werr
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if p == absRoot {
			return nil
		}
		relFS, err := filepath.Rel(absRoot, p)
		if err != nil {
			return nil
		}
		rel, ok := ignore.NormalizeRelPath(filepath.ToSlash(relFS))
		if !ok || rel == "" {
			return nil
		}

		// Reject symlinks to avoid escaping source root.
		if d.Type()&os.ModeSymlink != 0 {
			excludedCount++
			warnings = append(warnings, "跳过符号链接: "+rel)
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}

		isDir := d.IsDir()
		if ex, _ := rules.Match(rel, isDir); ex {
			excludedCount++
			if isDir {
				return filepath.SkipDir
			}
			return nil
		}
		if hasDockerIgnore && dockerMatcher.Matches(rel) {
			excludedCount++
			if isDir {
				return filepath.SkipDir
			}
			return nil
		}
		if isDir {
			return nil
		}
		if sens, pat := ignore.IsSensitivePath(rel, allowEnvFiles); sens {
			blockedSecrets = append(blockedSecrets, fmt.Sprintf("%s (规则: %s)", rel, pat))
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		st, err := d.Info()
		if err != nil {
			return nil
		}
		if len(files)+1 > MaxDirectTarFiles {
			return fmt.Errorf("direct_tar 文件数超过安全上限 (%d)，请补充 .gitignore/.lwtbuildignore 或改用 Git 模式", MaxDirectTarFiles)
		}
		if totalBytes+st.Size() > MaxDirectTarBytes {
			return fmt.Errorf("direct_tar 总大小超过安全上限 (%d MiB)，请补充 .gitignore/.lwtbuildignore 或改用 Git 模式", MaxDirectTarBytes>>20)
		}
		totalBytes += st.Size()
		files = append(files, SnapshotFile{
			RelPath: rel,
			AbsPath: p,
			Size:    st.Size(),
			Mode:    st.Mode().Perm(),
			ModTime: st.ModTime(),
		})
		return nil
	})
	if walkErr != nil {
		return nil, walkErr
	}

	sort.Slice(files, func(i, j int) bool { return files[i].RelPath < files[j].RelPath })
	digestHasher := sha256.New()
	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)

	for _, f := range files {
		data, err := os.ReadFile(f.AbsPath)
		if err != nil {
			_ = tw.Close()
			_ = gzw.Close()
			return nil, fmt.Errorf("读取文件失败 %s: %w", f.RelPath, err)
		}
		fh := sha256.Sum256(data)
		fmt.Fprintf(digestHasher, "%s\t%d\t%s\n", f.RelPath, len(data), hex.EncodeToString(fh[:]))
		hdr := &tar.Header{
			Name:     f.RelPath,
			Size:     int64(len(data)),
			Mode:     int64(f.Mode),
			ModTime:  f.ModTime,
			Typeflag: tar.TypeReg,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			_ = tw.Close()
			_ = gzw.Close()
			return nil, err
		}
		if _, err := tw.Write(data); err != nil {
			_ = tw.Close()
			_ = gzw.Close()
			return nil, err
		}
	}
	if err := tw.Close(); err != nil {
		_ = gzw.Close()
		return nil, err
	}
	if err := gzw.Close(); err != nil {
		return nil, err
	}
	archive := buf.Bytes()
	if len(archive) > MaxDirectTarArchiveBytes {
		return nil, fmt.Errorf("direct_tar 压缩包超过安全上限 (%d MiB，当前 %.1f MiB)", MaxDirectTarArchiveBytes>>20, float64(len(archive))/(1<<20))
	}
	return &DirectTarResult{
		Archive:        archive,
		SourceDigest:   "sha256:" + hex.EncodeToString(digestHasher.Sum(nil))[:16],
		FileCount:      len(files),
		TotalBytes:     totalBytes,
		BlockedSecrets: blockedSecrets,
		ExcludedCount:  excludedCount,
		Warnings:       warnings,
	}, nil
}

// BuildPlan computes a Dry-Run preview for remote builds.
// Git modes reject non-Git directories; opt-in direct_tar scans via ignore rules without Git.
func BuildPlan(ctx context.Context, proj model.ProjectConfig, host model.HostConfig) (*PreparedPlan, error) {
	wsDir := strings.TrimRight(host.RemoteBaseDir, "/") + "/" + sanitizeID(proj.ID)

	if proj.SourceMode == model.SourceModeDirectTar {
		artifactPolicy := proj.ArtifactPolicy
		if artifactPolicy == "" {
			artifactPolicy = model.ArtifactRemoteOnly
		}
		if strings.TrimSpace(proj.LocalSourceDir) == "" {
			return &PreparedPlan{
				Plan: model.BuildPlan{
					ProjectID:          proj.ID,
					ProjectName:        proj.Name,
					HostID:             host.ID,
					RemoteWorkspaceDir: wsDir,
					IgnoreStrategy:     "direct_tar_upload",
					SourceTreeHash:     "direct_tar:pending_upload",
					ArtifactPolicy:     artifactPolicy,
					CachePreset:        proj.CachePreset,
					CanProceed:         true,
					GeneratedAt:        time.Now().UTC(),
				},
			}, nil
		}
		res, err := PackDirectTarGzip(ctx, proj.LocalSourceDir, proj.AllowEnvFiles, proj.ExtraExcludes, proj.RespectDockerIgnore)
		if err != nil {
			return nil, err
		}
		return &PreparedPlan{
			Plan: model.BuildPlan{
				ProjectID:          proj.ID,
				ProjectName:        proj.Name,
				HostID:             host.ID,
				RemoteWorkspaceDir: wsDir,
				IgnoreStrategy:     "direct_tar+ignore_rules",
				FileCount:          res.FileCount,
				TotalBytes:         res.TotalBytes,
				ExcludedCount:      res.ExcludedCount,
				BlockedSecrets:     res.BlockedSecrets,
				SourceTreeHash:     res.SourceDigest,
				ArtifactPolicy:     artifactPolicy,
				CachePreset:        proj.CachePreset,
				Warnings:           res.Warnings,
				CanProceed:         true,
				GeneratedAt:        time.Now().UTC(),
			},
		}, nil
	}

	// Remote Git mode: no local source directory scan needed.
	if proj.SourceMode == model.SourceModeGitRemote && strings.TrimSpace(proj.GitRepoURL) != "" && strings.TrimSpace(proj.LocalSourceDir) == "" {
		ref := proj.GitRef
		if ref == "" {
			ref = "HEAD"
		}
		artifactPolicy := proj.ArtifactPolicy
		if artifactPolicy == "" {
			artifactPolicy = model.ArtifactRemoteOnly
		}
		return &PreparedPlan{
			Plan: model.BuildPlan{
				ProjectID:          proj.ID,
				ProjectName:        proj.Name,
				HostID:             host.ID,
				RemoteWorkspaceDir: wsDir,
				IgnoreStrategy:     "git_remote_fetch",
				GitBranch:          ref,
				SourceTreeHash:     "git:" + ref,
				ArtifactPolicy:     artifactPolicy,
				CachePreset:        proj.CachePreset,
				CanProceed:         true,
				GeneratedAt:        time.Now().UTC(),
			},
		}, nil
	}

	srcDir := strings.TrimSpace(proj.LocalSourceDir)
	if srcDir == "" {
		if strings.TrimSpace(proj.GitRepoURL) != "" {
			return &PreparedPlan{
				Plan: model.BuildPlan{
					ProjectID:          proj.ID,
					ProjectName:        proj.Name,
					HostID:             host.ID,
					RemoteWorkspaceDir: wsDir,
					IgnoreStrategy:     "git_remote_fetch",
					GitBranch:          proj.GitRef,
					SourceTreeHash:     "git:" + proj.GitRef,
					ArtifactPolicy:     model.ArtifactRemoteOnly,
					CachePreset:        proj.CachePreset,
					CanProceed:         true,
					GeneratedAt:        time.Now().UTC(),
				},
			}, nil
		}
		return nil, fmt.Errorf("项目必须配置 gitRepoUrl 或有效的本地 Git 仓库 localSourceDir")
	}
	absRoot, err := filepath.Abs(srcDir)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(absRoot)
	if err != nil || !info.IsDir() {
		return nil, fmt.Errorf("源码目录不存在或不可访问: %s", absRoot)
	}
	if ignore.IsProtectedSourceDir(absRoot) {
		return nil, fmt.Errorf("禁止将系统保护目录作为远程构建源码根目录: %s", absRoot)
	}

	// Hard Git dependency: reject non-Git directories explicitly.
	gitFiles, isRepo, gerr := ignore.GitListFiles(ctx, absRoot)
	if gerr != nil {
		return nil, fmt.Errorf("执行 git ls-files 失败（请确认已安装 git 且仓库正常）: %w", gerr)
	}
	if !isRepo {
		return nil, fmt.Errorf("远程构建强制依赖 Git：目录不是有效的 Git 仓库 (%s)。请先执行 git init 并提交至少一个 commit，或改用 gitRepoUrl 模式", absRoot)
	}
	commit, branch, dirty := ignore.GitMetadata(ctx, absRoot)
	if commit == "" {
		return nil, fmt.Errorf("远程构建强制依赖 Git：当前仓库尚未产生任何 commit (%s)，请先提交基准 commit", absRoot)
	}

	// Load layered ignore rules (.lwtbuildignore + extraExcludes).
	customRules, _ := ignore.LoadRuleFile(filepath.Join(absRoot, ".lwtbuildignore"), "")
	if len(proj.ExtraExcludes) > 0 {
		customRules.Append(ignore.ParseRuleSet(proj.ExtraExcludes, ""))
	}

	isDockerBuild := proj.CachePreset == model.CacheDockerBuildKit || wrapper.IsDockerBuildCommand(proj.BuildCommand)
	dockerIgnoreMatcher, hasDockerIgnore, dockerIgnoreErr := ignore.LoadDockerIgnoreFile(filepath.Join(absRoot, ".dockerignore"))
	if dockerIgnoreErr != nil {
		hasDockerIgnore = false
	}

	strategy := "git_ls_files+.lwtbuildignore"
	excludedCount := 0
	candidates := gitFiles

	sort.Strings(candidates)
	seen := make(map[string]struct{}, len(candidates))
	files := make([]SnapshotFile, 0, len(candidates))
	var blockedSecrets []string
	var warnings []string
	var totalBytes int64
	crlfWarnings := 0
	dockerIgnoreDrift := 0
	treeHasher := sha256.New()

	for _, rel := range candidates {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if _, dup := seen[rel]; dup {
			continue
		}
		seen[rel] = struct{}{}

		// In git_ls_files mode still apply .lwtbuildignore & extraExcludes.
		if strategy != "ignore_rules" && customRules != nil && !strings.HasPrefix(rel, ".git/") {
			if ex, _ := customRules.Match(rel, false); ex {
				excludedCount++
				continue
			}
		}

		if isDockerBuild && hasDockerIgnore && !strings.HasPrefix(rel, ".git/") {
			if dockerIgnoreMatcher.Matches(rel) {
				if proj.RespectDockerIgnore {
					excludedCount++
					continue
				}
				dockerIgnoreDrift++
			}
		}

		// Hard-deny secret files (except .git internals).
		if !strings.HasPrefix(rel, ".git/") {
			if sensitive, pat := ignore.IsSensitivePath(rel, proj.AllowEnvFiles); sensitive {
				blockedSecrets = append(blockedSecrets, fmt.Sprintf("%s (规则: %s)", rel, pat))
				excludedCount++
				continue
			}
		}

		absPath := filepath.Join(absRoot, filepath.FromSlash(rel))
		st, lerr := os.Lstat(absPath)
		if lerr != nil {
			continue
		}
		// Reject symlinks escaping source root.
		if st.Mode()&os.ModeSymlink != 0 {
			resolved, rerr := filepath.EvalSymlinks(absPath)
			if rerr != nil || !strings.HasPrefix(filepath.Clean(resolved), filepath.Clean(absRoot)+string(os.PathSeparator)) {
				excludedCount++
				continue
			}
			st, lerr = os.Stat(resolved)
			if lerr != nil || st.IsDir() {
				continue
			}
			absPath = resolved
		}
		if !st.Mode().IsRegular() {
			continue
		}

		// Lightweight CRLF warning for shell scripts.
		if strings.HasSuffix(rel, ".sh") && st.Size() < 1<<20 {
			if data, rerr := os.ReadFile(absPath); rerr == nil && bytes.Contains(data, []byte("\r\n")) {
				crlfWarnings++
			}
		}

		files = append(files, SnapshotFile{
			RelPath: rel,
			AbsPath: absPath,
			Size:    st.Size(),
			Mode:    st.Mode(),
			ModTime: st.ModTime(),
		})
		totalBytes += st.Size()
		fmt.Fprintf(treeHasher, "%s|%d|%d\n", rel, st.Size(), st.ModTime().UnixNano())
	}

	largest := computeTopLargest(files, 10)
	if crlfWarnings > 0 {
		warnings = append(warnings, fmt.Sprintf("检测到 %d 个 .sh 脚本包含 Windows CRLF 换行符，可能导致远端执行异常", crlfWarnings))
	}
	if dirty {
		warnings = append(warnings, "当前 Git 工作区存在未提交修改（WIP），本次将按当前磁盘快照同步构建")
	}
	if len(blockedSecrets) > 0 {
		warnings = append(warnings, fmt.Sprintf("已自动拦截 %d 个疑似敏感凭据文件，不会上传至远端", len(blockedSecrets)))
	}
	if totalBytes > 500<<20 {
		warnings = append(warnings, "待同步上下文超过 500 MB，建议检查 .gitignore / .lwtbuildignore 是否遗漏了大型缓存或构建产物")
	}
	if isDockerBuild {
		if !hasDockerIgnore {
			warnings = append(warnings, "检测到 Docker 构建任务但根目录缺少 .dockerignore，建议补充以避免远端构建上下文膨胀")
		} else if dockerIgnoreDrift > 0 {
			warnings = append(warnings, fmt.Sprintf("检测到 %d 个文件在 .dockerignore 中已排除但仍会被上传（可勾选 respectDockerIgnore 节省传输带宽）", dockerIgnoreDrift))
		}
	}

	artifactPolicy := proj.ArtifactPolicy
	if artifactPolicy == "" {
		artifactPolicy = model.ArtifactRemoteOnly
	}
	cachePreset := proj.CachePreset
	if cachePreset == "" {
		cachePreset = model.CacheNone
	}

	canProceed := len(files) > 0
	blockReason := ""
	if !canProceed {
		blockReason = "没有可同步的源码文件（目录为空或全部被排除）"
	}

	plan := model.BuildPlan{
		ProjectID:          proj.ID,
		ProjectName:        proj.Name,
		HostID:             host.ID,
		LocalSourceDir:     absRoot,
		RemoteWorkspaceDir: wsDir,
		IgnoreStrategy:     strategy,
		FileCount:          len(files),
		TotalBytes:         totalBytes,
		ExcludedCount:      excludedCount,
		BlockedSecrets:     blockedSecrets,
		LargestFiles:       largest,
		CRLFWarnings:       crlfWarnings,
		GitCommit:          commit,
		GitBranch:          branch,
		GitDirty:           dirty,
		SourceTreeHash:     hex.EncodeToString(treeHasher.Sum(nil))[:16],
		ArtifactPolicy:     artifactPolicy,
		CachePreset:        cachePreset,
		Warnings:           warnings,
		CanProceed:         canProceed,
		BlockReason:        blockReason,
		GeneratedAt:        time.Now().UTC(),
	}
	return &PreparedPlan{Plan: plan, Files: files}, nil
}

// PackTarGzip streams the prepared snapshot as a tar.gz archive and reports if any file changed mid-pack.
func PackTarGzip(ctx context.Context, prep *PreparedPlan, w io.Writer) (dirtyDuringSync bool, writtenBytes int64, err error) {
	cw := &countingWriter{w: w}
	gzw, err := gzip.NewWriterLevel(cw, gzip.BestSpeed)
	if err != nil {
		return false, 0, err
	}
	tw := tar.NewWriter(gzw)

	for _, sf := range prep.Files {
		if ctx.Err() != nil {
			_ = tw.Close()
			_ = gzw.Close()
			return dirtyDuringSync, cw.n, ctx.Err()
		}
		norm, ok := ignore.NormalizeRelPath(sf.RelPath)
		if !ok || norm == "" {
			continue
		}
		st, serr := os.Stat(sf.AbsPath)
		if serr != nil {
			dirtyDuringSync = true
			continue
		}
		if st.Size() != sf.Size || !st.ModTime().Equal(sf.ModTime) {
			dirtyDuringSync = true
		}

		hdr := &tar.Header{
			Name:     norm,
			Size:     st.Size(),
			Mode:     int64(st.Mode().Perm()),
			ModTime:  st.ModTime(),
			Typeflag: tar.TypeReg,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			_ = tw.Close()
			_ = gzw.Close()
			return dirtyDuringSync, cw.n, err
		}
		f, oerr := os.Open(sf.AbsPath)
		if oerr != nil {
			dirtyDuringSync = true
			return dirtyDuringSync, cw.n, oerr
		}
		copied, cerr := io.CopyN(tw, f, st.Size())
		_ = f.Close()
		if cerr != nil && cerr != io.EOF {
			_ = tw.Close()
			_ = gzw.Close()
			return dirtyDuringSync, cw.n, cerr
		}
		if copied != st.Size() {
			dirtyDuringSync = true
		}
	}

	if err := tw.Close(); err != nil {
		_ = gzw.Close()
		return dirtyDuringSync, cw.n, err
	}
	if err := gzw.Close(); err != nil {
		return dirtyDuringSync, cw.n, err
	}
	return dirtyDuringSync, cw.n, nil
}

// PackSingleBytesTarGzip wraps an in-memory file (e.g. git bundle) into a single-entry tar.gz stream.
func PackSingleBytesTarGzip(name string, data []byte, w io.Writer) error {
	norm, ok := ignore.NormalizeRelPath(name)
	if !ok || norm == "" {
		return fmt.Errorf("非法归档文件名: %s", name)
	}
	gzw, err := gzip.NewWriterLevel(w, gzip.BestSpeed)
	if err != nil {
		return err
	}
	tw := tar.NewWriter(gzw)
	hdr := &tar.Header{
		Name:     norm,
		Size:     int64(len(data)),
		Mode:     0o600,
		ModTime:  time.Now(),
		Typeflag: tar.TypeReg,
	}
	if err := tw.WriteHeader(hdr); err != nil {
		_ = tw.Close()
		_ = gzw.Close()
		return err
	}
	if _, err := tw.Write(data); err != nil {
		_ = tw.Close()
		_ = gzw.Close()
		return err
	}
	if err := tw.Close(); err != nil {
		_ = gzw.Close()
		return err
	}
	return gzw.Close()
}

// SafeExtractTarGzip extracts a tar.gz stream safely into destDir, rejecting traversal and symlinks.
func SafeExtractTarGzip(r io.Reader, destDir string) error {
	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(absDest, 0o755); err != nil {
		return err
	}
	gzr, err := gzip.NewReader(r)
	if err != nil {
		return err
	}
	defer gzr.Close()
	tr := tar.NewReader(gzr)
	prefix := filepath.Clean(absDest) + string(os.PathSeparator)

	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		norm, ok := ignore.NormalizeRelPath(hdr.Name)
		if !ok || norm == "" {
			return fmt.Errorf("检测到非法归档路径 (tar-slip): %s", hdr.Name)
		}
		target := filepath.Join(absDest, filepath.FromSlash(norm))
		if !strings.HasPrefix(filepath.Clean(target), prefix) {
			return fmt.Errorf("归档目标越界: %s", hdr.Name)
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			f, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, fs.FileMode(hdr.Mode)&0o755)
			if err != nil {
				return err
			}
			_, cerr := io.Copy(f, tr)
			_ = f.Close()
			if cerr != nil {
				return cerr
			}
		default:
			// Reject symlinks/devices/hardlinks for safety.
			continue
		}
	}
}

type countingWriter struct {
	w io.Writer
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

func computeTopLargest(files []SnapshotFile, limit int) []model.FileStatEntry {
	cp := make([]SnapshotFile, len(files))
	copy(cp, files)
	sort.Slice(cp, func(i, j int) bool { return cp[i].Size > cp[j].Size })
	if len(cp) > limit {
		cp = cp[:limit]
	}
	out := make([]model.FileStatEntry, len(cp))
	for i, f := range cp {
		out[i] = model.FileStatEntry{RelPath: f.RelPath, Size: f.Size}
	}
	return out
}

func sanitizeID(id string) string {
	var b strings.Builder
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "default"
	}
	return b.String()
}
