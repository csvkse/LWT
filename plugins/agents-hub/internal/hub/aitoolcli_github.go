package hub

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// Official AITool releases live in a private GitHub repository. The public
// github.com HTML release page cannot provide metadata or authenticated asset
// downloads, so only the official source uses the GitHub REST API. Public
// mirrors keep the direct <base>/v<version>/<asset> download path.
const (
	aitoolGitHubAPIBaseURL   = "https://api.github.com/repos/csvkse/AITool"
	aitoolGitHubTokenFileRel = "secrets/github-release.token"
	aitoolGitHubCredEnv      = "LWT_AITOOLCLI_GITHUB_TOKEN"
	aitoolGitHubCredFileEnv  = "LWT_AITOOLCLI_GITHUB_TOKEN_FILE"
)

var (
	aitoolGitHubAPIBase  = aitoolGitHubAPIBaseURL
	aitoolGitHubTokenRe  = regexp.MustCompile(`^[A-Za-z0-9_.-]{8,512}$`)
	errAitoolOfficialSrc = errors.New("github_release_metadata_invalid")
)

func isOfficialAitoolReleaseSource() bool {
	return strings.TrimRight(strings.TrimSpace(aitoolReleaseBase), "/") ==
		strings.TrimRight(aitoolReleaseBaseURL, "/")
}

// loadAitoolGitHubToken resolves the server-only GitHub credential from the
// short-lived environment variable first, then from an administrator-staged
// read-only file (explicit override path or <stateDir>/secrets/...). Missing
// default file means "no credential"; the token is never logged or echoed.
func loadAitoolGitHubToken(stateDir string) (string, error) {
	if tok := strings.TrimSpace(os.Getenv(aitoolGitHubCredEnv)); tok != "" {
		if !aitoolGitHubTokenRe.MatchString(tok) {
			return "", errors.New("github_credential_invalid")
		}
		return tok, nil
	}
	path := strings.TrimSpace(os.Getenv(aitoolGitHubCredFileEnv))
	explicit := path != ""
	if !explicit {
		if strings.TrimSpace(stateDir) == "" {
			stateDir = strings.TrimSpace(os.Getenv("LWT_VOLUME_DIR"))
		}
		if strings.TrimSpace(stateDir) == "" {
			return "", nil
		}
		path = filepath.Join(stateDir, filepath.FromSlash(aitoolGitHubTokenFileRel))
	}
	info, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) && !explicit {
			return "", nil
		}
		return "", errors.New("github_credential_unreadable")
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("github_credential_unreadable")
	}
	if info.Mode().Perm()&0o077 != 0 {
		return "", errors.New("github_credential_permissions")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", errors.New("github_credential_unreadable")
	}
	tok := strings.TrimSpace(string(raw))
	if tok == "" {
		return "", errors.New("github_credential_invalid")
	}
	if !aitoolGitHubTokenRe.MatchString(tok) {
		return "", errors.New("github_credential_invalid")
	}
	return tok, nil
}

func aitoolGitHubClient() *http.Client {
	return &http.Client{
		Timeout: aitoolHTTPClient.Timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("github_redirect_limit")
			}
			// Credentials are only for the GitHub API origin; never forward them
			// to a redirect target (asset CDN, mirror or attacker host). Plain
			// HTTP is tolerated only for loopback test servers.
			req.Header.Del("Authorization")
			host := strings.ToLower(req.URL.Hostname())
			if req.URL.Scheme != "https" && !(req.URL.Scheme == "http" && (host == "127.0.0.1" || host == "localhost")) {
				return errors.New("github_redirect_rejected")
			}
			return nil
		},
	}
}

func newAitoolGitHubRequest(ctx context.Context, targetURL, token, accept string) (*http.Request, error) {
	parsed, err := url.Parse(targetURL)
	if err != nil || parsed.Host == "" {
		return nil, errors.New("github_url_invalid")
	}
	if strings.TrimSpace(token) != "" {
		host := strings.ToLower(parsed.Hostname())
		if parsed.Scheme != "https" && !(parsed.Scheme == "http" && (host == "127.0.0.1" || host == "localhost")) {
			return nil, errors.New("github_url_requires_https")
		}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(accept) != "" {
		req.Header.Set("Accept", accept)
	}
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	if strings.TrimSpace(token) != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	return req, nil
}

type aitoolGitHubReleaseMeta struct {
	TagName string `json:"tag_name"`
	Assets  []struct {
		ID   int64  `json:"id"`
		Name string `json:"name"`
	} `json:"assets"`
}

func fetchAitoolGitHubReleaseMeta(ctx context.Context, path, token string) (*aitoolGitHubReleaseMeta, error) {
	target := strings.TrimRight(aitoolGitHubAPIBase, "/") + path
	req, err := newAitoolGitHubRequest(ctx, target, token, "application/vnd.github+json")
	if err != nil {
		return nil, err
	}
	resp, err := aitoolGitHubClient().Do(req)
	if err != nil {
		return nil, errors.New("github_release_metadata_unreachable")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("github_release_metadata_http_%d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, errAitoolOfficialSrc
	}
	var meta aitoolGitHubReleaseMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return nil, errAitoolOfficialSrc
	}
	return &meta, nil
}

// resolveLatestAitoolVersionOfficial queries the GitHub REST API for the
// official private repository. HTML or non-JSON replies are rejected.
func resolveLatestAitoolVersionOfficial(ctx context.Context, token string) (string, error) {
	meta, err := fetchAitoolGitHubReleaseMeta(ctx, "/releases/latest", token)
	if err != nil {
		return "", fmt.Errorf("resolve latest aitoolcli version: %w", err)
	}
	return normalizeAitoolVersion(meta.TagName)
}

// aitoolOfficialRelease maps expected asset names to GitHub asset IDs for a
// pinned official tag. Downloads always target the asset ID endpoint.
type aitoolOfficialRelease struct {
	token   string
	assetID map[string]int64
}

func loadAitoolOfficialRelease(ctx context.Context, version, token string) (*aitoolOfficialRelease, error) {
	meta, err := fetchAitoolGitHubReleaseMeta(ctx, "/releases/tags/v"+version, token)
	if err != nil {
		return nil, fmt.Errorf("resolve release tag v%s: %w", version, err)
	}
	if strings.TrimSpace(meta.TagName) != "" {
		tagVersion, normErr := normalizeAitoolVersion(meta.TagName)
		if normErr != nil || tagVersion != version {
			return nil, errors.New("github_release_tag_mismatch")
		}
	}
	rel := &aitoolOfficialRelease{token: token, assetID: map[string]int64{}}
	for _, asset := range meta.Assets {
		if asset.ID <= 0 || strings.TrimSpace(asset.Name) == "" {
			return nil, errors.New("github_release_asset_invalid")
		}
		if _, dup := rel.assetID[asset.Name]; dup {
			return nil, errors.New("github_release_asset_duplicate")
		}
		rel.assetID[asset.Name] = asset.ID
	}
	return rel, nil
}

func (r *aitoolOfficialRelease) idFor(name string) (int64, bool) {
	if r == nil {
		return 0, false
	}
	id, ok := r.assetID[name]
	return id, ok && id > 0
}

func downloadAitoolGitHubAsset(ctx context.Context, assetID int64, token, name, dest string) error {
	if assetID <= 0 {
		return errors.New("github_asset_id_invalid")
	}
	target := strings.TrimRight(aitoolGitHubAPIBase, "/") + "/releases/assets/" + strconv.FormatInt(assetID, 10)
	req, err := newAitoolGitHubRequest(ctx, target, token, "application/octet-stream")
	if err != nil {
		return err
	}
	resp, err := aitoolGitHubClient().Do(req)
	if err != nil {
		return errors.New("github_asset_unreachable")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download %s: HTTP %d", name, resp.StatusCode)
	}
	out, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, io.LimitReader(resp.Body, aitoolMaxDownloadSize+1)); err != nil {
		_ = out.Close()
		return err
	}
	if info, statErr := out.Stat(); statErr == nil && info.Size() > aitoolMaxDownloadSize {
		_ = out.Close()
		return errors.New("archive_size_exceeded")
	}
	return out.Close()
}
