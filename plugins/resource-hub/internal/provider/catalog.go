package provider

import (
	"context"
	"encoding/csv"
	"fmt"
	"io"
	"linuxwebtool.local/resource-hub/internal/domain"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Cache the official daily feed on disk. Stream records to keep memory bounded.
func (p *RestJSONProvider) catalog(ctx context.Context, q domain.SearchQuery, id string) (domain.SearchPage, error) {
	if p.cfg.ID != "gutendex" || !p.cfg.Builtin {
		return domain.SearchPage{}, fmt.Errorf("仅允许内置 Gutenberg 书目")
	}
	path := filepath.Join(p.rc.Layout.Indexes, "pg_catalog.csv")
	p.catalogMu.Lock()
	info, err := os.Stat(path)
	if err != nil || time.Since(info.ModTime()) > 24*time.Hour {
		err = p.refreshCatalog(ctx, path)
	}
	p.catalogMu.Unlock()
	if err != nil && info == nil {
		return domain.SearchPage{}, err
	}
	f, err := os.Open(path)
	if err != nil {
		return domain.SearchPage{}, err
	}
	defer f.Close()
	return p.readCatalog(ctx, f, q, id)
}
func (p *RestJSONProvider) refreshCatalog(ctx context.Context, path string) error {
	req, err := http.NewRequestWithContext(ctx, "GET", p.cfg.BaseURL+p.cfg.Path, nil)
	if err != nil {
		return err
	}
	resp, err := p.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("Gutenberg HTTP %d", resp.StatusCode)
	}
	f, err := os.CreateTemp(filepath.Dir(path), "pg-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	max := p.cfg.Limits.WithDefaults().MaxResponseBytes
	n, err := io.Copy(f, io.LimitReader(resp.Body, max+1))
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if n > max {
		return fmt.Errorf("书目超限")
	}
	check, err := os.Open(f.Name())
	if err != nil {
		return err
	}
	defer check.Close()
	row, err := csv.NewReader(check).Read()
	if err != nil || len(row) < 6 || row[0] != "Text#" {
		return fmt.Errorf("书目格式错误")
	}
	return os.Rename(f.Name(), path)
}
func (p *RestJSONProvider) readCatalog(ctx context.Context, r io.Reader, q domain.SearchQuery, id string) (domain.SearchPage, error) {
	page := domain.SearchPage{Items: []domain.Resource{}}
	reader := csv.NewReader(r)
	reader.ReuseRecord = true
	keyword := strings.ToLower(strings.TrimSpace(q.Keyword))
	for len(page.Items) < 50 {
		if ctx.Err() != nil {
			return page, ctx.Err()
		}
		v, err := reader.Read()
		if err == io.EOF {
			break
		}
		if err != nil {
			return page, err
		}
		if len(v) < 6 || v[1] != "Text" || id != "" && v[0] != id || q.Language != "" && !strings.EqualFold(v[4], q.Language) {
			continue
		}
		if _, err := strconv.ParseUint(v[0], 10, 64); err != nil {
			continue
		}
		if !strings.Contains(strings.ToLower(v[3]+" "+v[5]), keyword) {
			continue
		}
		entry := map[string]any{"id": v[0], "title": v[3], "language": v[4], "authors": []any{map[string]any{"name": v[5]}}, "formats": map[string]any{"text/plain; charset=utf-8": "https://www.gutenberg.org/cache/epub/" + v[0] + "/pg" + v[0] + ".txt"}}
		item, urls, ok := p.mapItem(entry, "ebook")
		if !ok || q.Format != "" && !resourceHasFormat(item, q.Format) {
			continue
		}
		p.mu.Lock()
		p.cache[v[0]] = restCachedItem{Resource: item, FormatURLs: urls}
		p.mu.Unlock()
		page.Items = append(page.Items, item)
		if id != "" {
			break
		}
	}
	page.Total = len(page.Items)
	return page, nil
}
