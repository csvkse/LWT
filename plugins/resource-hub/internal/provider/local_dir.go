package provider

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

type LocalDirProvider struct {
	cfg     domain.SourceConfig
	rc      RuntimeContext
	rootDir string
	exts    map[string]bool
}

func NewLocalDirProvider(cfg domain.SourceConfig, rc RuntimeContext) (Provider, error) {
	subdir := strings.TrimSpace(cfg.Options["subdir"])
	if subdir == "" {
		subdir = "local"
	}
	baseRoot := rc.Layout.Sources
	if baseRoot == "" {
		return nil, domain.ErrBadRequest("MISSING_STATE_DIR", "未配置 stateDir")
	}
	rootDir, err := security.SafeJoin(baseRoot, subdir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(rootDir, 0o750); err != nil {
		return nil, err
	}
	return &LocalDirProvider{
		cfg:     cfg,
		rc:      rc,
		rootDir: rootDir,
		exts:    parseExtensions(cfg.Options["extensions"]),
	}, nil
}

func (p *LocalDirProvider) RootDir() string {
	return p.rootDir
}

func (p *LocalDirProvider) Info() domain.ProviderInfo {
	return domain.ProviderInfo{
		ID:            p.cfg.ID,
		Name:          p.cfg.Name,
		Description:   p.cfg.Description,
		Adapter:       p.cfg.Adapter,
		Enabled:       p.cfg.Enabled,
		Builtin:       p.cfg.Builtin,
		ResourceTypes: p.cfg.ResourceTypes,
		Capabilities:  p.cfg.Capabilities,
		RightsStatus:  p.cfg.RightsStatus,
		License:       p.cfg.License,
		Limits:        p.cfg.Limits.WithDefaults(),
	}
}

func (p *LocalDirProvider) Search(ctx context.Context, query domain.SearchQuery, cursor string) (domain.SearchPage, error) {
	kw := strings.ToLower(strings.TrimSpace(query.Keyword))
	offset, _ := strconv.Atoi(cursor)
	if offset < 0 {
		offset = 0
	}
	limit := query.Limit
	if limit <= 0 || limit > 100 {
		limit = 20
	}

	var matched []domain.Resource
	err := filepath.WalkDir(p.rootDir, func(fullPath string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(p.rootDir, fullPath)
		if err != nil {
			return nil
		}
		// Reject symlinks escaping rootDir.
		if _, err := security.SafeJoin(p.rootDir, rel); err != nil {
			return nil
		}
		if len(p.exts) > 0 && !hasAllowedExt(rel, p.exts) {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		title := strings.TrimSuffix(filepath.Base(rel), filepath.Ext(rel))
		if kw != "" {
			hay := strings.ToLower(title + " " + filepath.ToSlash(rel))
			if !strings.Contains(hay, kw) {
				return nil
			}
		}
		ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(rel)), ".")
		if query.Format != "" && !strings.EqualFold(query.Format, ext) {
			return nil
		}
		matched = append(matched, p.toResource(filepath.ToSlash(rel), title, ext, info.Size()))
		return nil
	})
	if err != nil {
		return domain.SearchPage{}, err
	}

	total := len(matched)
	if offset >= total {
		return domain.SearchPage{Items: []domain.Resource{}, Total: total}, nil
	}
	end := offset + limit
	nextCursor := ""
	if end < total {
		nextCursor = strconv.Itoa(end)
	} else {
		end = total
	}
	return domain.SearchPage{
		Items:      matched[offset:end],
		NextCursor: nextCursor,
		Total:      total,
	}, nil
}

func (p *LocalDirProvider) Detail(ctx context.Context, externalID string) (domain.Resource, error) {
	fullPath, err := security.SafeJoin(p.rootDir, filepath.FromSlash(externalID))
	if err != nil {
		return domain.Resource{}, err
	}
	info, err := os.Stat(fullPath)
	if err != nil {
		if os.IsNotExist(err) {
			return domain.Resource{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "本地文件不存在")
		}
		return domain.Resource{}, err
	}
	if info.IsDir() {
		return domain.Resource{}, domain.ErrBadRequest("INVALID_RESOURCE", "目标为目录而非文件")
	}
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(fullPath)), ".")
	title := strings.TrimSuffix(filepath.Base(fullPath), filepath.Ext(fullPath))
	return p.toResource(filepath.ToSlash(externalID), title, ext, info.Size()), nil
}

func (p *LocalDirProvider) Resolve(ctx context.Context, externalID string, formatID string) (domain.DownloadPlan, error) {
	fullPath, err := security.SafeJoin(p.rootDir, filepath.FromSlash(externalID))
	if err != nil {
		return domain.DownloadPlan{}, err
	}
	info, err := os.Stat(fullPath)
	if err != nil {
		if os.IsNotExist(err) {
			return domain.DownloadPlan{}, domain.ErrNotFound("RESOURCE_NOT_FOUND", "本地文件不存在")
		}
		return domain.DownloadPlan{}, err
	}
	if info.IsDir() {
		return domain.DownloadPlan{}, domain.ErrBadRequest("INVALID_RESOURCE", "目标为目录而非文件")
	}
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(fullPath)), ".")
	return domain.DownloadPlan{
		Kind:         "local-file",
		LocalPath:    fullPath,
		Filename:     security.SanitizeFilename(filepath.Base(fullPath)),
		MIME:         mimeByExt(ext),
		ExpectedSize: info.Size(),
		MaxBytes:     p.cfg.Limits.WithDefaults().MaxFileBytes,
	}, nil
}

func (p *LocalDirProvider) HealthCheck(ctx context.Context) domain.HealthStatus {
	start := time.Now()
	info, err := os.Stat(p.rootDir)
	if err != nil || !info.IsDir() {
		return domain.HealthStatus{
			Healthy:   false,
			Status:    "error",
			Message:   "授权本地目录不可访问",
			LatencyMs: time.Since(start).Milliseconds(),
			CheckedAt: time.Now().UTC(),
		}
	}
	return domain.HealthStatus{
		Healthy:   true,
		Status:    "ok",
		Message:   fmt.Sprintf("授权本地目录就绪 (%s)", filepath.Base(p.rootDir)),
		LatencyMs: time.Since(start).Milliseconds(),
		CheckedAt: time.Now().UTC(),
	}
}

func (p *LocalDirProvider) toResource(rel, title, ext string, size int64) domain.Resource {
	resType := "document"
	if len(p.cfg.ResourceTypes) > 0 {
		resType = p.cfg.ResourceTypes[0]
	}
	previewable := ext == "txt" || ext == "md" || ext == "xml"
	return domain.Resource{
		ID:         MakeResourceID(p.cfg.ID, rel),
		SourceID:   p.cfg.ID,
		ExternalID: rel,
		Type:       resType,
		Title:      title,
		Authors:    []string{},
		Language:   "zh",
		Edition:    filepath.ToSlash(filepath.Dir(rel)),
		GroupKey:   MakeGroupKey(title, nil, ""),
		Formats: []domain.Format{
			{
				FormatID:     ext,
				Label:        strings.ToUpper(ext),
				MIME:         mimeByExt(ext),
				Size:         size,
				Downloadable: true,
				Previewable:  previewable,
			},
		},
		RightsStatus: p.cfg.RightsStatus,
		License:      p.cfg.License,
		Capabilities: p.cfg.Capabilities,
		Metadata: map[string]string{
			"relativePath": rel,
		},
	}
}

func mimeByExt(ext string) string {
	switch strings.ToLower(ext) {
	case "txt", "md":
		return "text/plain"
	case "epub":
		return "application/epub+zip"
	case "xml":
		return "application/xml"
	default:
		return "application/octet-stream"
	}
}
