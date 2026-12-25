package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"linuxwebtool.local/local-tts/internal/model"
	"linuxwebtool.local/local-tts/internal/ssrf"
)

// Model management limits.
const (
	MaxCatalogBytes      = 64 * 1024
	MaxCatalogEntries    = 64
	MaxCatalogFiles      = 4
	MaxModelFileBytes    = 512 << 20
	MaxModelStorageBytes = 2 << 30
	MaxModelIDLen        = 64
)

var modelIDRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// managedEngines lists engines that support catalog model management.
func managedEngines() []string { return []string{model.BackendPiper, model.BackendKokoro} }

func isManagedEngine(engine string) bool {
	return engine == model.BackendPiper || engine == model.BackendKokoro
}

func catalogPath(stDir, engine string) string {
	return filepath.Join(stDir, "catalogs", engine+".json")
}

// LoadCatalog reads and validates the admin-provided trusted catalog for
// engine. A missing file yields an empty catalog plus its expected path.
func LoadCatalog(stDir, engine string) (model.Catalog, string, error) {
	return loadCatalogWithLoop(stDir, engine, false)
}

func loadCatalogWithLoop(stDir, engine string, allowLoop bool) (model.Catalog, string, error) {
	var cat model.Catalog
	if !isManagedEngine(engine) {
		return cat, "", &model.ValidationError{Message: "该引擎不支持模型管理"}
	}
	path := catalogPath(stDir, engine)
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			// Built-in verified default catalog; an admin-provided file always
			// takes priority and fully overrides the built-in entries.
			cat = builtinCatalog(engine)
			if err := validateCatalog(engine, &cat, allowLoop); err != nil {
				return model.Catalog{}, path, &model.BackendError{Message: "内置模型目录校验失败"}
			}
			return cat, path, nil
		}
		return cat, path, &model.BackendError{Message: "无法读取模型目录文件"}
	}
	if len(raw) > MaxCatalogBytes {
		return cat, path, &model.ValidationError{Message: "模型目录文件过大"}
	}
	if err := json.Unmarshal(raw, &cat); err != nil {
		return cat, path, &model.ValidationError{Message: "模型目录 JSON 格式错误"}
	}
	if err := validateCatalog(engine, &cat, allowLoop); err != nil {
		return cat, path, err
	}
	return cat, path, nil
}

func validateCatalog(engine string, cat *model.Catalog, allowLoop bool) error {
	if cat.Version != 1 {
		return &model.ValidationError{Message: "模型目录版本必须为 1"}
	}
	if cat.Engine != engine {
		return &model.ValidationError{Message: "模型目录 engine 与目标引擎不一致"}
	}
	if len(cat.Entries) > MaxCatalogEntries {
		return &model.ValidationError{Message: "模型目录条目过多"}
	}
	seen := map[string]bool{}
	for i := range cat.Entries {
		e := &cat.Entries[i]
		if !modelIDRe.MatchString(e.ID) || len(e.ID) > MaxModelIDLen {
			return &model.ValidationError{Message: "模型目录条目 ID 不合法"}
		}
		if seen[e.ID] {
			return &model.ValidationError{Message: "模型目录条目 ID 重复：" + e.ID}
		}
		seen[e.ID] = true
		if strings.TrimSpace(e.Version) == "" || len(e.Version) > 64 || hasControl(e.Version) {
			return &model.ValidationError{Message: "模型条目缺少合法 version"}
		}
		if strings.TrimSpace(e.Source) == "" || len(e.Source) > 256 || hasControl(e.Source) {
			return &model.ValidationError{Message: "模型条目缺少合法 source"}
		}
		if len(e.Files) == 0 || len(e.Files) > MaxCatalogFiles {
			return &model.ValidationError{Message: "模型条目文件数量不合法"}
		}
		names := map[string]bool{}
		var total int64
		for _, f := range e.Files {
			if !safeModelFileName(f.Name) || !allowedModelExt(engine, f.Name) || names[f.Name] {
				return &model.ValidationError{Message: "模型条目文件名不合法：" + f.Name}
			}
			names[f.Name] = true
			if _, err := ssrf.ValidateOnlineURL(f.URL, allowLoop); err != nil {
				return &model.ValidationError{Message: "模型条目下载地址必须为公网 https：" + f.Name}
			}
			if len(f.SHA256) != 64 || !isLowerHex(f.SHA256) {
				return &model.ValidationError{Message: "模型条目 SHA256 必须为 64 位小写十六进制：" + f.Name}
			}
			if f.Size <= 0 || f.Size > MaxModelFileBytes {
				return &model.ValidationError{Message: "模型条目文件大小不合法：" + f.Name}
			}
			total += f.Size
		}
		if total > MaxModelStorageBytes {
			return &model.ValidationError{Message: "模型条目总大小超过上限"}
		}
	}
	return nil
}

func safeModelFileName(name string) bool {
	if name == "" || len(name) > 128 || name == "." || name == ".." {
		return false
	}
	if strings.ContainsAny(name, `/\`) || hasControl(name) || strings.Contains(name, "..") {
		return false
	}
	for _, r := range name {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-') {
			return false
		}
	}
	return true
}

func allowedModelExt(engine, name string) bool {
	lower := strings.ToLower(name)
	switch engine {
	case model.BackendPiper:
		return strings.HasSuffix(lower, ".onnx") || strings.HasSuffix(lower, ".onnx.json")
	case model.BackendKokoro:
		return strings.HasSuffix(lower, ".onnx") || strings.HasSuffix(lower, ".bin")
	}
	return false
}

func isLowerHex(s string) bool {
	for _, c := range s {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func (s *Service) modelRoot(engine string) string {
	switch engine {
	case model.BackendPiper:
		return s.st.ModelsDir()
	case model.BackendKokoro:
		return s.st.KokoroModelsDir()
	}
	return ""
}

// managedRoot validates that engine's model root is the plugin-private
// directory; legacy or tampered configs pointing elsewhere are rejected before
// any read/delete operation.
func (s *Service) managedRoot(engine string) (string, error) {
	cfg := s.Settings()
	configured := ""
	switch engine {
	case model.BackendPiper:
		configured = cfg.Piper.ModelDir
	case model.BackendKokoro:
		configured = cfg.Kokoro.ModelDir
	default:
		return "", &model.ValidationError{Message: "该引擎不支持模型管理"}
	}
	want := s.modelRoot(engine)
	if strings.TrimSpace(configured) == "" || filepath.Clean(configured) != filepath.Clean(want) {
		return "", &model.ValidationError{Message: "模型目录仅允许插件私有目录，已拒绝操作"}
	}
	return want, nil
}

func (s *Service) setProgress(p model.DownloadProgress) {
	p.UpdatedAt = s.opts.Now().UTC().Format(time.RFC3339)
	s.progressMu.Lock()
	s.progress = p
	s.progressMu.Unlock()
}

func (s *Service) progressSnapshot() *model.DownloadProgress {
	s.progressMu.Lock()
	defer s.progressMu.Unlock()
	if s.progress.State == "" {
		return nil
	}
	cp := s.progress
	return &cp
}

func (s *Service) addProgressBytes(engine, id string, n int64, total int64) {
	if n <= 0 {
		return
	}
	s.progressMu.Lock()
	if s.progress.Engine == engine && s.progress.ID == id && s.progress.State == "downloading" {
		s.progress.BytesDone += n
		s.progress.TotalBytes = total
		if total > 0 {
			pct := int(s.progress.BytesDone * 100 / total)
			if pct > 100 {
				pct = 100
			}
			s.progress.Percent = pct
		}
		s.progress.UpdatedAt = s.opts.Now().UTC().Format(time.RFC3339)
	}
	s.progressMu.Unlock()
}

func (s *Service) engineState(engine string) model.EngineState {
	s.modelMu.Lock()
	defer s.modelMu.Unlock()
	st := s.modelState.Engines[engine]
	st.Enabled = append([]string(nil), st.Enabled...)
	return st
}

func (s *Service) saveEngineState(engine string, st model.EngineState) error {
	s.modelMu.Lock()
	defer s.modelMu.Unlock()
	if s.modelState.Engines == nil {
		s.modelState.Engines = map[string]model.EngineState{}
	}
	s.modelState.Version = 1
	s.modelState.Engines[engine] = st
	return s.st.SaveModelState(s.modelState)
}

func (s *Service) trackerStats(engine string) (int, int64) {
	if s.tracker == nil {
		return 0, 0
	}
	return s.tracker.Stats(engine)
}

// Models lists catalog entries and manual models with installed/active state.
func (s *Service) Models(ctx context.Context) (model.ModelListResponse, error) {
	_ = ctx
	cfg := s.Settings()
	resp := model.ModelListResponse{
		Engines:         managedEngines(),
		Models:          map[string][]model.ModelInfo{},
		StorageMaxBytes: MaxModelStorageBytes,
		Catalogs:        map[string]string{},
		Download:        s.progressSnapshot(),
	}
	for _, engine := range managedEngines() {
		cat, path, err := loadCatalogWithLoop(s.st.Dir(), engine, s.opts.AllowLoopback)
		resp.Catalogs[engine] = path
		if err != nil {
			// Invalid catalog is surfaced as a detail on a synthetic error entry.
			resp.Models[engine] = []model.ModelInfo{{Engine: engine, ID: "_catalog", Status: "error", Detail: err.Error(), CatalogPath: path}}
			continue
		}
		root := s.modelRoot(engine)
		est := s.engineState(engine)
		enabled := map[string]bool{}
		for _, id := range est.Enabled {
			enabled[id] = true
		}
		runningN, mem := s.trackerStats(engine)
		running := runningN > 0
		activeID := s.activeModelID(engine, cfg)
		var list []model.ModelInfo
		listed := map[string]bool{}
		for _, e := range cat.Entries {
			info := model.ModelInfo{
				Engine: engine, ID: e.ID, Version: e.Version, Source: e.Source, License: e.License,
				Files: e.Files, Enabled: enabled[e.ID] || (activeID == e.ID && est.Configured),
				Active: activeID == e.ID, CatalogPath: path, Running: running, MemoryBytes: mem,
			}
			installed, corrupt, size, missing := inspectFiles(root, e.Files)
			info.Installed = installed
			info.SizeBytes = size
			switch {
			case installed:
				info.Status = "installed"
				if info.Active {
					info.Detail = "当前激活模型"
				} else if info.Enabled {
					info.Detail = "已启用"
				}
			case corrupt:
				info.Status = "corrupt"
				info.Detail = "文件大小与可信目录不一致，请重新下载"
			case missing > 0:
				info.Status = "not_installed"
				info.Detail = "尚未下载"
			default:
				info.Status = "partial"
				info.Detail = "部分文件缺失"
			}
			resp.TotalBytes += size
			list = append(list, info)
			listed[e.ID] = true
		}
		// Manual models present in the managed root but absent from the catalog.
		for _, name := range scanModelFiles(engine, root) {
			id := manualModelID(engine, name)
			if id == "" || listed[id] {
				continue
			}
			if engine == model.BackendKokoro && id != "manual" {
				continue
			}
			listed[id] = true
			files := manualFiles(engine, root, name)
			installed, _, size, _ := inspectFiles(root, files)
			info := model.ModelInfo{
				Engine: engine, ID: id, Version: "manual", Source: "管理员本地提供",
				Files: files, Installed: installed, SizeBytes: size,
				Active: activeID == id, Enabled: activeID == id, CatalogPath: path,
				Running: running, MemoryBytes: mem,
			}
			if installed {
				info.Status = "unverified"
				info.Detail = "非可信目录托管，无法校验 SHA256；不可通过本接口卸载"
			} else {
				info.Status = "partial"
				info.Detail = "本地模型文件不完整"
			}
			resp.TotalBytes += size
			list = append(list, info)
		}
		sort.SliceStable(list, func(i, j int) bool { return list[i].ID < list[j].ID })
		resp.Models[engine] = list
	}
	return resp, nil
}

func (s *Service) activeModelID(engine string, cfg model.Settings) string {
	switch engine {
	case model.BackendPiper:
		return strings.TrimSpace(cfg.Piper.DefaultVoice)
	case model.BackendKokoro:
		if strings.TrimSpace(cfg.Kokoro.ModelID) != "" {
			return strings.TrimSpace(cfg.Kokoro.ModelID)
		}
		if strings.TrimSpace(cfg.Kokoro.ModelFile) != "" {
			return "manual"
		}
	}
	return ""
}

func scanModelFiles(engine, root string) []string {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	var out []string
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		name := ent.Name()
		if engine == model.BackendPiper && strings.HasSuffix(strings.ToLower(name), ".onnx") {
			out = append(out, strings.TrimSuffix(name, ".onnx"))
		}
	}
	sort.Strings(out)
	return out
}

func manualModelID(engine, name string) string {
	switch engine {
	case model.BackendPiper:
		if modelIDRe.MatchString(name) && len(name) <= MaxModelIDLen {
			return name
		}
	case model.BackendKokoro:
		return "manual"
	}
	return ""
}

func manualFiles(engine, root, name string) []model.ModelFileSpec {
	stat := func(fn string) model.ModelFileSpec {
		var size int64
		if st, err := os.Stat(filepath.Join(root, fn)); err == nil && !st.IsDir() {
			size = st.Size()
		}
		return model.ModelFileSpec{Name: fn, Size: size}
	}
	if engine == model.BackendPiper {
		out := []model.ModelFileSpec{stat(name + ".onnx")}
		if c := stat(name + ".onnx.json"); c.Size > 0 {
			out = append(out, c)
		}
		return out
	}
	return nil
}

// inspectFiles reports installed (all present and sizes match), corrupt (size
// mismatch), size total and missing count. Never follows symlinks.
func inspectFiles(root string, files []model.ModelFileSpec) (installed, corrupt bool, total int64, missing int) {
	allPresent := true
	anyPresent := false
	for _, f := range files {
		p := filepath.Join(root, f.Name)
		st, err := os.Lstat(p)
		if err != nil || st.Mode()&os.ModeSymlink != 0 || !st.Mode().IsRegular() {
			allPresent = false
			missing++
			continue
		}
		anyPresent = true
		total += st.Size()
		if f.Size > 0 && st.Size() != f.Size {
			corrupt = true
		}
	}
	if allPresent && !corrupt {
		installed = true
	}
	if anyPresent && !allPresent {
		missing = 0 // partial rather than missing
	}
	return
}

func (s *Service) findCatalogEntry(engine, id string) (model.CatalogEntry, string, error) {
	cat, path, err := loadCatalogWithLoop(s.st.Dir(), engine, s.opts.AllowLoopback)
	if err != nil {
		return model.CatalogEntry{}, path, err
	}
	for _, e := range cat.Entries {
		if e.ID == id {
			return e, path, nil
		}
	}
	return model.CatalogEntry{}, path, &model.NotFoundError{Message: "可信模型目录中不存在该模型：" + id}
}

func (s *Service) verifyEntry(engine string, e model.CatalogEntry) error {
	root := s.modelRoot(engine)
	for _, f := range e.Files {
		p := filepath.Join(root, f.Name)
		st, err := os.Lstat(p)
		if err != nil || !st.Mode().IsRegular() || st.Mode()&os.ModeSymlink != 0 {
			return &model.NotConfiguredError{Message: "模型文件不存在：" + f.Name}
		}
		if st.Size() != f.Size {
			return &model.InvalidAudioError{Message: "模型文件大小校验失败：" + f.Name}
		}
		sum, err := fileSHA256(p)
		if err != nil {
			return &model.BackendError{Message: "无法读取模型文件：" + f.Name}
		}
		if sum != f.SHA256 {
			return &model.InvalidAudioError{Message: "模型文件 SHA256 校验失败：" + f.Name}
		}
	}
	return nil
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// DownloadModel downloads, size-checks and SHA256-verifies every file of a
// catalog entry into the managed root. Existing files are never overwritten
// unless their content already matches the catalog hash.
func (s *Service) DownloadModel(ctx context.Context, engine, id string) (model.ModelInfo, error) {
	if !isManagedEngine(engine) {
		return model.ModelInfo{}, &model.ValidationError{Message: "该引擎不支持模型管理"}
	}
	if !modelIDRe.MatchString(id) || len(id) > MaxModelIDLen {
		return model.ModelInfo{}, &model.ValidationError{Message: "模型 ID 不合法"}
	}
	s.modelDownloadMu.Lock()
	defer s.modelDownloadMu.Unlock()
	root, err := s.managedRoot(engine)
	if err != nil {
		return model.ModelInfo{}, err
	}
	entry, _, err := s.findCatalogEntry(engine, id)
	if err != nil {
		return model.ModelInfo{}, err
	}
	if !filepath.IsAbs(root) {
		return model.ModelInfo{}, &model.NotConfiguredError{Message: "模型目录未配置为绝对路径"}
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return model.ModelInfo{}, &model.BackendError{Message: "无法创建模型目录"}
	}
	// Storage quota check (count only files not already present).
	var projected int64
	existing := map[string]string{}
	for _, f := range entry.Files {
		p := filepath.Join(root, f.Name)
		st, err := os.Lstat(p)
		if err == nil {
			if !st.Mode().IsRegular() || st.Mode()&os.ModeSymlink != 0 {
				return model.ModelInfo{}, &model.ValidationError{Message: "目标路径不是普通文件，拒绝覆盖：" + f.Name}
			}
			sum, err := fileSHA256(p)
			if err != nil {
				return model.ModelInfo{}, &model.BackendError{Message: "无法校验现有文件：" + f.Name}
			}
			if sum != f.SHA256 {
				return model.ModelInfo{}, &model.ValidationError{Message: "已存在同名但内容不同的文件，拒绝覆盖：" + f.Name}
			}
			existing[f.Name] = sum
			continue
		}
		projected += f.Size
	}
	if used := dirBytes(root); used+projected > MaxModelStorageBytes {
		return model.ModelInfo{}, &model.ValidationError{Message: "模型存储空间超过上限"}
	}
	// Download every missing file into a temp file, verify, then rename.
	var totalBytes int64
	for _, f := range entry.Files {
		if _, ok := existing[f.Name]; !ok {
			totalBytes += f.Size
		}
	}
	s.setProgress(model.DownloadProgress{Engine: engine, ID: id, State: "downloading", TotalBytes: totalBytes})
	type staged struct{ tmp, dst string }
	var stagedFiles []staged
	cleanup := func() {
		for _, sf := range stagedFiles {
			_ = os.Remove(sf.tmp)
		}
	}
	for _, f := range entry.Files {
		if _, ok := existing[f.Name]; ok {
			continue
		}
		tmp, err := s.downloadOne(ctx, root, f, engine, id, totalBytes)
		if err != nil {
			cleanup()
			s.setProgress(model.DownloadProgress{Engine: engine, ID: id, State: "error", TotalBytes: totalBytes, Error: err.Error()})
			return model.ModelInfo{}, err
		}
		stagedFiles = append(stagedFiles, staged{tmp: tmp, dst: filepath.Join(root, f.Name)})
	}
	for _, sf := range stagedFiles {
		if err := os.Rename(sf.tmp, sf.dst); err != nil {
			cleanup()
			s.setProgress(model.DownloadProgress{Engine: engine, ID: id, State: "error", TotalBytes: totalBytes, Error: "无法写入模型文件"})
			return model.ModelInfo{}, &model.BackendError{Message: "无法写入模型文件"}
		}
		_ = os.Chmod(sf.dst, 0o600)
	}
	s.setProgress(model.DownloadProgress{Engine: engine, ID: id, State: "done", TotalBytes: totalBytes, BytesDone: totalBytes, Percent: 100})
	s.logf("info", "model downloaded engine=%s id=%s files=%d", engine, id, len(entry.Files))
	info := model.ModelInfo{
		Engine: engine, ID: entry.ID, Version: entry.Version, Source: entry.Source, License: entry.License,
		Files: entry.Files, Installed: true, SizeBytes: entryTotalSize(entry),
		Status: "installed", Detail: "已下载并校验 SHA256",
	}
	return info, nil
}

func entryTotalSize(e model.CatalogEntry) int64 {
	var n int64
	for _, f := range e.Files {
		n += f.Size
	}
	return n
}

func (s *Service) downloadOne(ctx context.Context, root string, f model.ModelFileSpec, engine, id string, totalBytes int64) (string, error) {
	client := ssrf.NewHTTPClientForModelDownload(ssrf.Policy{AllowLoopback: s.opts.AllowLoopback}, 5*time.Minute, f.URL, isBuiltinTrustedFileURL(f.URL))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.URL, nil)
	if err != nil {
		return "", &model.ValidationError{Message: "模型下载地址无效：" + f.Name}
	}
	req.Header.Set("User-Agent", "lwt-local-tts/"+model.Version)
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, ssrf.ErrBlockedDestination) {
			return "", &model.ValidationError{Message: "模型下载地址被 SSRF 策略拦截：" + f.Name}
		}
		return "", &model.BackendError{Message: "模型下载失败：" + f.Name}
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", &model.BackendError{Message: fmt.Sprintf("模型下载返回 HTTP %d：%s", resp.StatusCode, f.Name)}
	}
	tmp, err := os.CreateTemp(root, ".download-*")
	if err != nil {
		return "", &model.BackendError{Message: "无法创建模型临时文件"}
	}
	tmpName := tmp.Name()
	fail := func(msg string) (string, error) {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return "", &model.BackendError{Message: msg}
	}
	h := sha256.New()
	progress := &progressWriter{add: func(n int64) { s.addProgressBytes(engine, id, n, totalBytes) }}
	written, err := io.Copy(io.MultiWriter(tmp, h, progress), io.LimitReader(resp.Body, f.Size+1))
	if err != nil {
		return fail("模型下载中断：" + f.Name)
	}
	if written != f.Size {
		return fail("模型文件大小校验失败：" + f.Name)
	}
	if hex.EncodeToString(h.Sum(nil)) != f.SHA256 {
		return fail("模型文件 SHA256 校验失败：" + f.Name)
	}
	if err := tmp.Chmod(0o600); err != nil {
		return fail("无法设置模型文件权限")
	}
	if err := tmp.Sync(); err != nil {
		return fail("无法写入模型文件")
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return fail("无法写入模型文件")
	}
	return tmpName, nil
}

type progressWriter struct {
	add func(int64)
}

func (p *progressWriter) Write(b []byte) (int, error) {
	if p.add != nil {
		p.add(int64(len(b)))
	}
	return len(b), nil
}

func dirBytes(dir string) int64 {
	var total int64
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		if info, err := ent.Info(); err == nil && info.Mode().IsRegular() {
			total += info.Size()
		}
	}
	return total
}

// ActivateModel verifies and switches the engine to the catalog model, and
// marks it enabled.
func (s *Service) ActivateModel(engine, id string) (model.ModelInfo, error) {
	if !isManagedEngine(engine) {
		return model.ModelInfo{}, &model.ValidationError{Message: "该引擎不支持模型管理"}
	}
	entry, path, err := s.findCatalogEntry(engine, id)
	if err != nil {
		return model.ModelInfo{}, err
	}
	if err := s.verifyEntry(engine, entry); err != nil {
		return model.ModelInfo{}, err
	}
	est := s.engineState(engine)
	if !containsString(est.Enabled, id) {
		est.Enabled = append(est.Enabled, id)
	}
	est.Configured = true
	if err := s.saveEngineState(engine, est); err != nil {
		return model.ModelInfo{}, &model.BackendError{Message: "无法保存模型状态"}
	}
	switch engine {
	case model.BackendPiper:
		if _, _, err := s.UpdateSettings(model.SettingsPatch{Piper: &model.PiperPatch{DefaultVoice: &id}}); err != nil {
			return model.ModelInfo{}, err
		}
	case model.BackendKokoro:
		modelFile, voicesFile := kokoroEntryFiles(entry)
		if modelFile == "" || voicesFile == "" {
			return model.ModelInfo{}, &model.ValidationError{Message: "Kokoro 模型条目需同时包含 .onnx 模型与 .bin 音色文件"}
		}
		patch := model.SettingsPatch{Kokoro: &model.KokoroPatch{ModelID: &id, ModelFile: &modelFile, VoicesFile: &voicesFile}}
		if _, _, err := s.UpdateSettings(patch); err != nil {
			return model.ModelInfo{}, err
		}
	}
	s.logf("info", "model activated engine=%s id=%s", engine, id)
	return model.ModelInfo{
		Engine: engine, ID: entry.ID, Version: entry.Version, Source: entry.Source, License: entry.License,
		Files: entry.Files, Installed: true, Enabled: true, Active: true,
		SizeBytes: entryTotalSize(entry), Status: "installed", Detail: "当前激活模型", CatalogPath: path,
	}, nil
}

func kokoroEntryFiles(e model.CatalogEntry) (modelFile, voicesFile string) {
	for _, f := range e.Files {
		lower := strings.ToLower(f.Name)
		switch {
		case strings.HasSuffix(lower, ".onnx"):
			modelFile = f.Name
		case strings.HasSuffix(lower, ".bin"):
			voicesFile = f.Name
		}
	}
	return
}

// DisableModel removes id from the enabled list and clears it as active.
func (s *Service) DisableModel(engine, id string) (model.ModelInfo, error) {
	if !isManagedEngine(engine) {
		return model.ModelInfo{}, &model.ValidationError{Message: "该引擎不支持模型管理"}
	}
	est := s.engineState(engine)
	filtered := est.Enabled[:0]
	for _, x := range est.Enabled {
		if x != id {
			filtered = append(filtered, x)
		}
	}
	est.Enabled = filtered
	if err := s.saveEngineState(engine, est); err != nil {
		return model.ModelInfo{}, &model.BackendError{Message: "无法保存模型状态"}
	}
	cfg := s.Settings()
	switch engine {
	case model.BackendPiper:
		if strings.TrimSpace(cfg.Piper.DefaultVoice) == id {
			empty := ""
			if _, _, err := s.UpdateSettings(model.SettingsPatch{Piper: &model.PiperPatch{DefaultVoice: &empty}}); err != nil {
				return model.ModelInfo{}, err
			}
		}
	case model.BackendKokoro:
		if strings.TrimSpace(cfg.Kokoro.ModelID) == id {
			empty := ""
			patch := model.SettingsPatch{Kokoro: &model.KokoroPatch{ModelID: &empty, ModelFile: &empty, VoicesFile: &empty}}
			if _, _, err := s.UpdateSettings(patch); err != nil {
				return model.ModelInfo{}, err
			}
		}
	}
	s.logf("info", "model disabled engine=%s id=%s", engine, id)
	return model.ModelInfo{Engine: engine, ID: id, Enabled: false, Active: false, Status: "disabled"}, nil
}

// UninstallModel removes only catalog-listed files for an inactive, disabled
// model. Unrelated files and manual models are never deleted.
func (s *Service) UninstallModel(engine, id string) (model.ModelInfo, error) {
	if !isManagedEngine(engine) {
		return model.ModelInfo{}, &model.ValidationError{Message: "该引擎不支持模型管理"}
	}
	root, err := s.managedRoot(engine)
	if err != nil {
		return model.ModelInfo{}, err
	}
	entry, _, err := s.findCatalogEntry(engine, id)
	if err != nil {
		return model.ModelInfo{}, err
	}
	cfg := s.Settings()
	if s.activeModelID(engine, cfg) == id {
		return model.ModelInfo{}, &model.ValidationError{Message: "该模型当前处于激活状态，请先切换或停用后再卸载"}
	}
	est := s.engineState(engine)
	if containsString(est.Enabled, id) {
		return model.ModelInfo{}, &model.ValidationError{Message: "该模型已启用，请先停用后再卸载"}
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return model.ModelInfo{}, &model.NotConfiguredError{Message: "模型目录无效"}
	}
	removed := 0
	for _, f := range entry.Files {
		if !safeModelFileName(f.Name) {
			return model.ModelInfo{}, &model.ValidationError{Message: "模型文件名不合法"}
		}
		p := filepath.Join(absRoot, f.Name)
		if !strings.HasPrefix(p, absRoot+string(filepath.Separator)) {
			return model.ModelInfo{}, &model.ValidationError{Message: "拒绝删除私有目录之外的文件"}
		}
		st, err := os.Lstat(p)
		if err != nil {
			continue
		}
		if !st.Mode().IsRegular() || st.Mode()&os.ModeSymlink != 0 {
			return model.ModelInfo{}, &model.ValidationError{Message: "拒绝删除非普通文件：" + f.Name}
		}
		if err := os.Remove(p); err != nil {
			return model.ModelInfo{}, &model.BackendError{Message: "无法删除模型文件：" + f.Name}
		}
		removed++
	}
	s.logf("info", "model uninstalled engine=%s id=%s removed=%d", engine, id, removed)
	return model.ModelInfo{Engine: engine, ID: id, Status: "not_installed", Detail: fmt.Sprintf("已卸载 %d 个文件", removed)}, nil
}

// ReleaseEngine terminates all on-demand subprocesses of engine, freeing RAM.
func (s *Service) ReleaseEngine(engine string) (int, error) {
	if !isManagedEngine(engine) && engine != model.BackendEdgeTTS {
		return 0, &model.ValidationError{Message: "该引擎不支持释放进程"}
	}
	n := 0
	if s.tracker != nil {
		n = s.tracker.KillAll(engine)
	}
	s.logf("info", "engine processes released engine=%s killed=%d", engine, n)
	return n, nil
}

// GenerateCatalog hashes local files and writes a trusted catalog entry for
// admin-provided models (used by the CLI catalog tool).
func GenerateCatalog(stDir, engine, id, version, source, license, dir string, fileNames []string, urlPrefix string) (string, error) {
	if !isManagedEngine(engine) {
		return "", &model.ValidationError{Message: "该引擎不支持模型管理"}
	}
	if !modelIDRe.MatchString(id) || len(id) > MaxModelIDLen {
		return "", &model.ValidationError{Message: "模型条目 ID 不合法"}
	}
	if strings.TrimSpace(version) == "" || len(version) > 64 || hasControl(version) {
		return "", &model.ValidationError{Message: "version 不合法"}
	}
	if strings.TrimSpace(source) == "" || len(source) > 256 || hasControl(source) {
		return "", &model.ValidationError{Message: "source 不合法"}
	}
	if len(fileNames) == 0 || len(fileNames) > MaxCatalogFiles {
		return "", &model.ValidationError{Message: "文件列表数量不合法"}
	}
	if strings.TrimSpace(dir) == "" || !filepath.IsAbs(dir) {
		return "", &model.ValidationError{Message: "--dir 必须为绝对路径"}
	}
	entry := model.CatalogEntry{ID: id, Version: version, Source: source, License: license}
	for _, name := range fileNames {
		if !safeModelFileName(name) || !allowedModelExt(engine, name) {
			return "", &model.ValidationError{Message: "文件名不合法：" + name}
		}
		p := filepath.Join(dir, name)
		st, err := os.Lstat(p)
		if err != nil || !st.Mode().IsRegular() || st.Mode()&os.ModeSymlink != 0 {
			return "", &model.ValidationError{Message: "文件不存在或不是普通文件：" + name}
		}
		if st.Size() <= 0 || st.Size() > MaxModelFileBytes {
			return "", &model.ValidationError{Message: "文件大小超出允许范围：" + name}
		}
		sum, err := fileSHA256(p)
		if err != nil {
			return "", &model.BackendError{Message: "无法读取文件：" + name}
		}
		prefix := strings.TrimRight(strings.TrimSpace(urlPrefix), "/")
		if prefix == "" {
			prefix = "https://example.com"
		}
		entry.Files = append(entry.Files, model.ModelFileSpec{
			Name: name, URL: prefix + "/" + name, SHA256: sum, Size: st.Size(),
		})
	}
	// Kokoro synthesis requires both the ONNX model and the voices .bin file.
	if engine == model.BackendKokoro {
		hasModel, hasVoices := false, false
		for _, f := range entry.Files {
			lower := strings.ToLower(f.Name)
			if strings.HasSuffix(lower, ".onnx") {
				hasModel = true
			}
			if strings.HasSuffix(lower, ".bin") {
				hasVoices = true
			}
		}
		if !hasModel || !hasVoices {
			return "", &model.ValidationError{Message: "Kokoro 目录条目必须同时包含 .onnx 模型与 .bin 音色文件"}
		}
	}
	path := catalogPath(stDir, engine)
	cat, _, err := LoadCatalog(stDir, engine)
	if err != nil {
		return "", err
	}
	replaced := false
	for i := range cat.Entries {
		if cat.Entries[i].ID == id {
			cat.Entries[i] = entry
			replaced = true
		}
	}
	if !replaced {
		cat.Entries = append(cat.Entries, entry)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return "", err
	}
	raw, err := json.MarshalIndent(cat, "", "  ")
	if err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".catalog-*")
	if err != nil {
		return "", err
	}
	tmpName := tmp.Name()
	_ = tmp.Chmod(0o600)
	if _, err := tmp.Write(append(raw, '\n')); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return "", err
	}
	_ = tmp.Sync()
	_ = tmp.Close()
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return "", err
	}
	return path, nil
}

func containsString(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}
