package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/coder/websocket"

	"linuxwebtool.local/remote-build/internal/ignore"
	"linuxwebtool.local/remote-build/internal/packer"
)

// lwt-rb is a zero-extra-config Agent/developer CLI driven solely by LWT_URL + LWT_API_KEY.
// All source synchronization strictly requires a valid Git repository (git_remote or git_patch).
func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	cmd := os.Args[1]
	switch cmd {
	case "build":
		cmdBuild(os.Args[2:])
	case "status":
		cmdStatus(os.Args[2:])
	case "logs":
		cmdLogs(os.Args[2:])
	case "exec":
		cmdExec(os.Args[2:])
	case "pin":
		cmdPin(os.Args[2:])
	case "cancel":
		cmdCancel(os.Args[2:])
	case "probe":
		cmdProbe(os.Args[2:])
	case "gc":
		cmdGC(os.Args[2:])
	case "debug-forward":
		cmdDebugForward(os.Args[2:])
	default:
		usage()
		os.Exit(2)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, `用法 (环境变量: LWT_URL, LWT_API_KEY):
  lwt-rb build --project <id> [--mode git_patch|git_remote|direct_tar] [--dir .] [--ref HEAD] [--wait 180] [--idempotency-key <k>]
  lwt-rb status <jobId> [--full]
  lwt-rb logs <jobId> [--after-seq 0] [--limit 200] [--errors-only]
  lwt-rb exec <jobId> --cmd "<command>" [--timeout 180] [--idempotency-key <k>]
  lwt-rb pin <jobId> [--unpin] [--note "..."]
  lwt-rb cancel <jobId>
  lwt-rb probe <hostId>
  lwt-rb gc <hostId> [--apply]
  lwt-rb debug-forward <sessionId> --local 127.0.0.1:2345`)
}

func envClient() (baseURL, apiKey string, client *http.Client) {
	baseURL = strings.TrimRight(strings.TrimSpace(os.Getenv("LWT_URL")), "/")
	apiKey = strings.TrimSpace(os.Getenv("LWT_API_KEY"))
	if baseURL == "" || apiKey == "" {
		fmt.Fprintln(os.Stderr, "错误: 必须设置环境变量 LWT_URL 与 LWT_API_KEY")
		os.Exit(2)
	}
	if !strings.Contains(baseURL, "/plugins/remote-build") {
		baseURL += "/plugins/remote-build"
	}
	return baseURL, apiKey, &http.Client{Timeout: 6 * time.Minute}
}

func doJSON(method, path string, body any) (int, []byte) {
	base, key, client := envClient()
	var reader io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, base+path, reader)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("X-Api-Key", key)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	return resp.StatusCode, data
}

func cmdBuild(args []string) {
	fs := flag.NewFlagSet("build", flag.ExitOnError)
	projectID := fs.String("project", "", "项目预设 ID")
	mode := fs.String("mode", "git_patch", "同步模式: git_patch | git_remote | direct_tar")
	dir := fs.String("dir", ".", "本地目录 (git_patch / direct_tar)")
	ref := fs.String("ref", "", "目标分支/Tag/Commit (git_remote)")
	waitSec := fs.Int("wait", 180, "等待完成秒数 (0=立即异步返回)")
	idemKey := fs.String("idempotency-key", "", "幂等键")
	_ = fs.Parse(args)

	if *projectID == "" {
		fmt.Fprintln(os.Stderr, "错误: 必须指定 --project")
		os.Exit(2)
	}
	if *mode == "git_remote" {
		code, data := doJSON(http.MethodPost, "/api/builds", map[string]any{
			"projectId":      *projectID,
			"gitRef":         *ref,
			"triggeredBy":    "lwt-rb:git_remote",
			"idempotencyKey": *idemKey,
			"waitSeconds":    *waitSec,
		})
		printAndExit(code, data)
		return
	}
	if *mode == "direct_tar" {
		res, err := packer.PackDirectTarGzip(context.Background(), *dir, false, nil, true)
		if err != nil {
			fmt.Fprintf(os.Stderr, "错误: direct_tar 打包失败: %v\n", err)
			os.Exit(2)
		}
		for _, b := range res.BlockedSecrets {
			fmt.Fprintf(os.Stderr, "[lwt-rb] 已拦截敏感文件: %s\n", b)
		}
		for _, w := range res.Warnings {
			fmt.Fprintf(os.Stderr, "[lwt-rb] %s\n", w)
		}
		code, data := doJSON(http.MethodPost, "/api/builds/direct-tar", map[string]any{
			"projectId":      *projectID,
			"tarGzBase64":    base64.StdEncoding.EncodeToString(res.Archive),
			"sourceDigest":   res.SourceDigest,
			"fileCount":      res.FileCount,
			"totalBytes":     res.TotalBytes,
			"triggeredBy":    "lwt-rb:direct_tar",
			"idempotencyKey": *idemKey,
			"waitSeconds":    *waitSec,
		})
		printAndExit(code, data)
		return
	}
	if *mode != "git_patch" {
		fmt.Fprintf(os.Stderr, "错误: 不支持的 --mode %q（可选: git_patch | git_remote | direct_tar）\n", *mode)
		os.Exit(2)
	}

	// Strict Git dependency check locally.
	out, err := exec.Command("git", "-C", *dir, "rev-parse", "HEAD").Output()
	if err != nil {
		fmt.Fprintf(os.Stderr, "错误: 强制依赖 Git，当前目录不是有效的 Git 仓库或无 commit: %s\n", *dir)
		os.Exit(2)
	}
	baseCommit := strings.TrimSpace(string(out))
	branchOut, _ := exec.Command("git", "-C", *dir, "rev-parse", "--abbrev-ref", "HEAD").Output()
	diffBytes, _ := exec.Command("git", "-C", *dir, "diff", "--binary", "HEAD").Output()

	untrackedB64 := packUntrackedSensitiveFiltered(*dir)
	code, data := doJSON(http.MethodPost, "/api/builds/git-patch", map[string]any{
		"projectId":            *projectID,
		"baseCommit":           baseCommit,
		"gitBranch":            strings.TrimSpace(string(branchOut)),
		"patchBase64":          base64.StdEncoding.EncodeToString(diffBytes),
		"untrackedTarGzBase64": untrackedB64,
		"triggeredBy":          "lwt-rb:git_patch",
		"idempotencyKey":       *idemKey,
		"waitSeconds":          *waitSec,
	})
	printAndExit(code, data)
}

func packUntrackedSensitiveFiltered(dir string) string {
	out, err := exec.Command("git", "-C", dir, "ls-files", "--others", "--exclude-standard", "-z").Output()
	if err != nil || len(out) == 0 {
		return ""
	}
	customRules, _ := ignore.LoadRuleFile(filepath.Join(dir, ".lwtbuildignore"), "")
	parts := bytes.Split(out, []byte{0})
	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)
	count := 0
	for _, p := range parts {
		if len(p) == 0 {
			continue
		}
		rel, ok := ignore.NormalizeRelPath(string(p))
		if !ok || rel == "" {
			continue
		}
		if customRules != nil {
			if ex, _ := customRules.Match(rel, false); ex {
				continue
			}
		}
		if sens, pat := ignore.IsSensitivePath(rel, false); sens {
			fmt.Fprintf(os.Stderr, "[lwt-rb] 已拦截敏感未跟踪文件: %s (规则: %s)\n", rel, pat)
			continue
		}
		abs := filepath.Join(dir, filepath.FromSlash(rel))
		st, err := os.Stat(abs)
		if err != nil || !st.Mode().IsRegular() {
			continue
		}
		data, err := os.ReadFile(abs)
		if err != nil {
			continue
		}
		_ = tw.WriteHeader(&tar.Header{Name: rel, Size: int64(len(data)), Mode: int64(st.Mode().Perm()), ModTime: st.ModTime(), Typeflag: tar.TypeReg})
		_, _ = tw.Write(data)
		count++
	}
	_ = tw.Close()
	_ = gzw.Close()
	if count == 0 {
		return ""
	}
	if buf.Len() > 12<<20 {
		fmt.Fprintf(os.Stderr, "[lwt-rb] 警告: 未跟踪文件压缩包体积较大 (%.1f MiB)，建议将编译产物加入 .lwtbuildignore 或 .gitignore\n", float64(buf.Len())/(1<<20))
	}
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

func cmdStatus(args []string) {
	if len(args) < 1 {
		fmt.Fprintln(os.Stderr, "缺少 jobId")
		os.Exit(2)
	}
	full := len(args) > 1 && args[1] == "--full"
	path := "/api/builds/" + args[0] + "/digest"
	if full {
		path = "/api/builds/" + args[0]
	}
	code, data := doJSON(http.MethodGet, path, nil)
	printAndExit(code, data)
}

func cmdLogs(args []string) {
	if len(args) < 1 {
		fmt.Fprintln(os.Stderr, "缺少 jobId")
		os.Exit(2)
	}
	jobID := args[0]
	fs := flag.NewFlagSet("logs", flag.ExitOnError)
	after := fs.Int64("after-seq", 0, "游标")
	limit := fs.Int("limit", 200, "最大条数")
	errOnly := fs.Bool("errors-only", false, "仅错误")
	_ = fs.Parse(args[1:])
	code, data := doJSON(http.MethodGet, fmt.Sprintf("/api/builds/%s/events?afterSeq=%d&limit=%d&errorsOnly=%v", jobID, *after, *limit, *errOnly), nil)
	printAndExit(code, data)
}

func cmdExec(args []string) {
	if len(args) < 1 {
		fmt.Fprintln(os.Stderr, "缺少 jobId")
		os.Exit(2)
	}
	jobID := args[0]
	fs := flag.NewFlagSet("exec", flag.ExitOnError)
	cmdStr := fs.String("cmd", "", "依赖产物执行的命令")
	timeout := fs.Int("timeout", 180, "超时秒数")
	idem := fs.String("idempotency-key", "", "幂等键")
	_ = fs.Parse(args[1:])
	code, data := doJSON(http.MethodPost, "/api/builds/"+jobID+"/exec", map[string]any{
		"command":        *cmdStr,
		"timeoutSeconds": *timeout,
		"triggeredBy":    "lwt-rb:exec",
		"idempotencyKey": *idem,
	})
	printAndExit(code, data)
}

func cmdPin(args []string) {
	if len(args) < 1 {
		fmt.Fprintln(os.Stderr, "缺少 jobId")
		os.Exit(2)
	}
	jobID := args[0]
	fs := flag.NewFlagSet("pin", flag.ExitOnError)
	unpin := fs.Bool("unpin", false, "解除锁定")
	note := fs.String("note", "", "备注")
	_ = fs.Parse(args[1:])
	code, data := doJSON(http.MethodPost, "/api/builds/"+jobID+"/pin", map[string]any{"pinned": !*unpin, "note": *note})
	printAndExit(code, data)
}

func cmdCancel(args []string) {
	if len(args) < 1 {
		fmt.Fprintln(os.Stderr, "缺少 jobId")
		os.Exit(2)
	}
	code, data := doJSON(http.MethodPost, "/api/builds/"+args[0]+"/cancel", nil)
	printAndExit(code, data)
}

func cmdProbe(args []string) {
	if len(args) < 1 {
		fmt.Fprintln(os.Stderr, "缺少 hostId")
		os.Exit(2)
	}
	code, data := doJSON(http.MethodPost, "/api/hosts/"+args[0]+"/probe", nil)
	printAndExit(code, data)
}

func cmdGC(args []string) {
	if len(args) < 1 {
		fmt.Fprintln(os.Stderr, "缺少 hostId")
		os.Exit(2)
	}
	apply := len(args) > 1 && args[1] == "--apply"
	code, data := doJSON(http.MethodPost, fmt.Sprintf("/api/hosts/%s/gc?dryRun=%v", args[0], !apply), nil)
	printAndExit(code, data)
}

func cmdDebugForward(args []string) {
	if len(args) < 1 {
		fmt.Fprintln(os.Stderr, "缺少 sessionId")
		os.Exit(2)
	}
	sid := args[0]
	fs := flag.NewFlagSet("debug-forward", flag.ExitOnError)
	localAddr := fs.String("local", "127.0.0.1:2345", "本地 IDE 连接地址（仅建议 127.0.0.1）")
	_ = fs.Parse(args[1:])

	base, key, _ := envClient()
	wsBase := strings.Replace(strings.Replace(base, "https://", "wss://", 1), "http://", "ws://", 1)
	wsURL := fmt.Sprintf("%s/api/debug/sessions/%s/ws", wsBase, sid)

	ln, err := net.Listen("tcp", *localAddr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "监听本地端口失败 (%s): %v\n", *localAddr, err)
		os.Exit(1)
	}
	defer ln.Close()
	fmt.Printf("[lwt-rb] 调试隧道已就绪: %s -> %s\n", *localAddr, wsURL)

	for {
		conn, err := ln.Accept()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return
		}
		go bridgeTCPToWS(conn, wsURL, key)
	}
}

func bridgeTCPToWS(tcpConn net.Conn, wsURL, apiKey string) {
	defer tcpConn.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hdr := http.Header{}
	hdr.Set("Authorization", "Bearer "+apiKey)
	hdr.Set("X-Api-Key", apiKey)
	wsConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: hdr})
	if err != nil {
		fmt.Fprintf(os.Stderr, "[lwt-rb] 连接远程调试隧道失败: %v\n", err)
		return
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "closed")

	done := make(chan struct{}, 2)
	go func() {
		defer func() { done <- struct{}{} }()
		buf := make([]byte, 32*1024)
		for {
			n, rerr := tcpConn.Read(buf)
			if n > 0 {
				if werr := wsConn.Write(ctx, websocket.MessageBinary, buf[:n]); werr != nil {
					return
				}
			}
			if rerr != nil {
				return
			}
		}
	}()
	go func() {
		defer func() { done <- struct{}{} }()
		for {
			_, data, rerr := wsConn.Read(ctx)
			if rerr != nil {
				return
			}
			if _, werr := tcpConn.Write(data); werr != nil {
				return
			}
		}
	}()
	<-done
}

func printAndExit(code int, data []byte) {
	fmt.Println(string(data))
	if code < 200 || code >= 300 {
		os.Exit(1)
	}
}
