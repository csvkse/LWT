package remote

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

const maxRemoteUploadBytes int64 = 100 * 1024 * 1024 // 100 MiB

// ExportRequest describes a single explicit remote upload request.
type ExportRequest struct {
	Target     string `json:"target"` // "webdav" or "s3"
	RemoteName string `json:"remoteName,omitempty"`
}

// ExportResult reports the outcome of a remote export without leaking secrets.
type ExportResult struct {
	Target     string    `json:"target"`
	RemotePath string    `json:"remotePath"`
	Size       int64     `json:"size"`
	SHA256     string    `json:"sha256"`
	StatusCode int       `json:"statusCode"`
	ExportedAt time.Time `json:"exportedAt"`
}

// Exporter performs SSRF-safe WebDAV and S3-compatible uploads when explicitly enabled.
type Exporter struct {
	AllowHTTPForTest      bool
	AllowPrivateIPForTest bool
}

// ExportFile uploads a registered local file to WebDAV or S3.
// It strictly enforces that settings.RemoteExport.Enabled is true (default disabled).
func (e Exporter) ExportFile(ctx context.Context, settings domain.AppSettings, stateRoot string, file domain.StoredFile, req ExportRequest) (ExportResult, error) {
	if !settings.RemoteExport.Enabled {
		return ExportResult{}, domain.ErrForbidden("REMOTE_EXPORT_DISABLED", "远程导出（WebDAV/S3）默认处于禁用状态，请先在设置中显式启用")
	}

	absPath, err := security.SafeJoin(stateRoot, filepath.FromSlash(file.RelativePath))
	if err != nil {
		return ExportResult{}, err
	}
	info, err := os.Stat(absPath)
	if err != nil {
		return ExportResult{}, domain.ErrNotFound("FILE_MISSING_ON_DISK", "磁盘上的成品文件不存在")
	}
	if info.Size() > maxRemoteUploadBytes {
		return ExportResult{}, domain.ErrBadRequest("FILE_TOO_LARGE", "文件体积超过 100 MiB 远程上传上限")
	}
	data, err := os.ReadFile(absPath)
	if err != nil {
		return ExportResult{}, err
	}
	sum := sha256.Sum256(data)
	shaHex := hex.EncodeToString(sum[:])

	remoteName := security.SanitizeFilename(req.RemoteName)
	if strings.TrimSpace(req.RemoteName) == "" {
		remoteName = security.SanitizeFilename(file.Filename)
	}

	switch strings.ToLower(strings.TrimSpace(req.Target)) {
	case "webdav":
		return e.uploadWebDAV(ctx, settings.RemoteExport.WebDAV, remoteName, file.MIME, data, shaHex)
	case "s3":
		return e.uploadS3(ctx, settings.RemoteExport.S3, remoteName, file.MIME, data, shaHex)
	default:
		return ExportResult{}, domain.ErrBadRequest("INVALID_REMOTE_TARGET", "仅支持 webdav 或 s3 远程目标")
	}
}

func (e Exporter) uploadWebDAV(ctx context.Context, cfg domain.WebDAVSettings, remoteName, mime string, data []byte, shaHex string) (ExportResult, error) {
	if strings.TrimSpace(cfg.Endpoint) == "" {
		return ExportResult{}, domain.ErrBadRequest("WEBDAV_NOT_CONFIGURED", "未配置 WebDAV endpoint")
	}
	if len(cfg.AllowedHosts) == 0 {
		return ExportResult{}, domain.ErrBadRequest("MISSING_ALLOWED_HOSTS", "WebDAV 必须显式配置 allowedHosts")
	}
	policy := security.NetworkPolicy{
		AllowedHosts:          cfg.AllowedHosts,
		Timeout:               30 * time.Second,
		AllowHTTPForTest:      e.AllowHTTPForTest,
		AllowPrivateIPForTest: e.AllowPrivateIPForTest,
	}
	base, err := security.ValidateURL(cfg.Endpoint, policy)
	if err != nil {
		return ExportResult{}, err
	}

	cleanBase := strings.Trim(path.Clean("/"+strings.TrimSpace(cfg.BasePath)), "/")
	if strings.Contains(cleanBase, "..") {
		return ExportResult{}, domain.ErrBadRequest("INVALID_REMOTE_PATH", "WebDAV basePath 非法")
	}
	joined := strings.TrimRight(base.Path, "/")
	if cleanBase != "" {
		joined += "/" + cleanBase
	}
	joined += "/" + remoteName
	targetURL := *base
	targetURL.Path = joined

	if _, err := security.ValidateURL(targetURL.String(), policy); err != nil {
		return ExportResult{}, err
	}

	client := security.NewSafeHTTPClient(policy)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPut, targetURL.String(), bytes.NewReader(data))
	if err != nil {
		return ExportResult{}, err
	}
	if mime == "" {
		mime = "application/octet-stream"
	}
	httpReq.Header.Set("Content-Type", mime)
	httpReq.Header.Set("User-Agent", "LWT-ResourceHub/0.2")

	// Resolve credentials strictly via env var reference (never store plaintext).
	if cfg.UsernameRef != "" || cfg.PasswordRef != "" {
		user := resolveEnvRef(cfg.UsernameRef)
		pass := resolveEnvRef(cfg.PasswordRef)
		if user != "" || pass != "" {
			httpReq.SetBasicAuth(user, pass)
		}
	}

	resp, err := client.Do(httpReq)
	if err != nil {
		return ExportResult{}, domain.ErrUpstream("WEBDAV_UPLOAD_FAILED", "WebDAV 上传失败", true, err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ExportResult{}, domain.ErrUpstream("WEBDAV_HTTP_ERROR",
			fmt.Sprintf("WebDAV 返回 HTTP %d", resp.StatusCode), resp.StatusCode >= 500, nil)
	}
	return ExportResult{
		Target:     "webdav",
		RemotePath: joined,
		Size:       int64(len(data)),
		SHA256:     shaHex,
		StatusCode: resp.StatusCode,
		ExportedAt: time.Now().UTC(),
	}, nil
}

func (e Exporter) uploadS3(ctx context.Context, cfg domain.S3Settings, remoteName, mime string, data []byte, shaHex string) (ExportResult, error) {
	if strings.TrimSpace(cfg.Endpoint) == "" || strings.TrimSpace(cfg.Bucket) == "" {
		return ExportResult{}, domain.ErrBadRequest("S3_NOT_CONFIGURED", "未配置 S3 endpoint 或 bucket")
	}
	if len(cfg.AllowedHosts) == 0 {
		return ExportResult{}, domain.ErrBadRequest("MISSING_ALLOWED_HOSTS", "S3 必须显式配置 allowedHosts")
	}
	accessKey := resolveEnvRef(cfg.AccessKeyRef)
	secretKey := resolveEnvRef(cfg.SecretKeyRef)
	if accessKey == "" || secretKey == "" {
		return ExportResult{}, domain.ErrBadRequest("S3_CREDENTIALS_MISSING", "未在环境变量中找到 S3 accessKeyRef/secretKeyRef 凭据")
	}

	policy := security.NetworkPolicy{
		AllowedHosts:          cfg.AllowedHosts,
		Timeout:               30 * time.Second,
		AllowHTTPForTest:      e.AllowHTTPForTest,
		AllowPrivateIPForTest: e.AllowPrivateIPForTest,
	}
	base, err := security.ValidateURL(cfg.Endpoint, policy)
	if err != nil {
		return ExportResult{}, err
	}

	region := strings.TrimSpace(cfg.Region)
	if region == "" {
		region = "us-east-1"
	}
	prefix := strings.Trim(path.Clean("/"+strings.TrimSpace(cfg.Prefix)), "/")
	if strings.Contains(prefix, "..") {
		return ExportResult{}, domain.ErrBadRequest("INVALID_REMOTE_PATH", "S3 prefix 非法")
	}
	objectKey := remoteName
	if prefix != "" && prefix != "." {
		objectKey = prefix + "/" + remoteName
	}

	targetURL := *base
	if cfg.PathStyle {
		targetURL.Path = "/" + strings.Trim(cfg.Bucket, "/") + "/" + objectKey
	} else {
		targetURL.Host = strings.Trim(cfg.Bucket, "/") + "." + base.Host
		targetURL.Path = "/" + objectKey
	}
	if _, err := security.ValidateURL(targetURL.String(), policy); err != nil {
		return ExportResult{}, err
	}

	now := time.Now().UTC()
	amzDate := now.Format("20060102T150405Z")
	dateStamp := now.Format("20060102")

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPut, targetURL.String(), bytes.NewReader(data))
	if err != nil {
		return ExportResult{}, err
	}
	if mime == "" {
		mime = "application/octet-stream"
	}
	httpReq.Header.Set("Content-Type", mime)
	httpReq.Header.Set("Host", targetURL.Host)
	httpReq.Header.Set("X-Amz-Date", amzDate)
	httpReq.Header.Set("X-Amz-Content-Sha256", shaHex)
	httpReq.Header.Set("User-Agent", "LWT-ResourceHub/0.2")

	authHeader := signAWSV4(http.MethodPut, &targetURL, region, "s3", accessKey, secretKey, amzDate, dateStamp, shaHex)
	httpReq.Header.Set("Authorization", authHeader)

	client := security.NewSafeHTTPClient(policy)
	resp, err := client.Do(httpReq)
	if err != nil {
		return ExportResult{}, domain.ErrUpstream("S3_UPLOAD_FAILED", "S3 上传失败", true, err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ExportResult{}, domain.ErrUpstream("S3_HTTP_ERROR",
			fmt.Sprintf("S3 返回 HTTP %d", resp.StatusCode), resp.StatusCode >= 500, nil)
	}
	return ExportResult{
		Target:     "s3",
		RemotePath: cfg.Bucket + "/" + objectKey,
		Size:       int64(len(data)),
		SHA256:     shaHex,
		StatusCode: resp.StatusCode,
		ExportedAt: now,
	}, nil
}

func resolveEnvRef(ref string) string {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return ""
	}
	// Strip optional "env:" prefix.
	ref = strings.TrimPrefix(ref, "env:")
	return os.Getenv(ref)
}

func signAWSV4(method string, u *url.URL, region, service, accessKey, secretKey, amzDate, dateStamp, payloadHash string) string {
	canonicalURI := u.EscapedPath()
	if canonicalURI == "" {
		canonicalURI = "/"
	}
	canonicalQuery := u.Query().Encode()
	canonicalHeaders := fmt.Sprintf("host:%s\nx-amz-content-sha256:%s\nx-amz-date:%s\n", u.Host, payloadHash, amzDate)
	signedHeaders := "host;x-amz-content-sha256;x-amz-date"

	canonicalReq := strings.Join([]string{
		method,
		canonicalURI,
		canonicalQuery,
		canonicalHeaders,
		signedHeaders,
		payloadHash,
	}, "\n")

	crHash := sha256.Sum256([]byte(canonicalReq))
	credentialScope := fmt.Sprintf("%s/%s/%s/aws4_request", dateStamp, region, service)
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		credentialScope,
		hex.EncodeToString(crHash[:]),
	}, "\n")

	kDate := hmacSHA256([]byte("AWS4"+secretKey), dateStamp)
	kRegion := hmacSHA256(kDate, region)
	kService := hmacSHA256(kRegion, service)
	kSigning := hmacSHA256(kService, "aws4_request")
	signature := hex.EncodeToString(hmacSHA256(kSigning, stringToSign))

	return fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		accessKey, credentialScope, signedHeaders, signature)
}

func hmacSHA256(key []byte, data string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(data))
	return h.Sum(nil)
}
