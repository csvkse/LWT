package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"linuxwebtool.local/remote-build/internal/notify"
	"linuxwebtool.local/remote-build/internal/packer"
	"linuxwebtool.local/remote-build/internal/runner"
	"linuxwebtool.local/remote-build/internal/store"
	"linuxwebtool.local/remote-build/internal/server"
	"linuxwebtool.local/remote-build/internal/model"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "用法: remote-build <serve|capabilities|probe-all|gc-dryrun|health|plan> [flags]")
		os.Exit(2)
	}
	cmd := os.Args[1]
	switch cmd {
	case "serve":
		runServe(os.Args[2:])
	case "capabilities":
		runCapabilities(os.Args[2:])
	case "probe-all":
		runProbeAll(os.Args[2:])
	case "gc-dryrun":
		runGCDryRun(os.Args[2:])
	case "health":
		fmt.Println(`{"status":"ok","plugin":"remote-build"}`)
	case "plan":
		runPlan(os.Args[2:])
	default:
		fmt.Fprintf(os.Stderr, "未知子命令: %s\n", cmd)
		os.Exit(2)
	}
}

func runServe(args []string) {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	listen := fs.String("listen", "127.0.0.1:18110", "监听地址")
	stateDir := fs.String("state-dir", defaultStateDir(), "持久化状态目录")
	uiDir := fs.String("ui-dir", defaultUIDir(), "前端静态资源目录")
	_ = fs.Parse(args)

	if p := os.Getenv("PORT"); p != "" && *listen == "127.0.0.1:18110" {
		*listen = "127.0.0.1:" + p
	}

	st, err := store.New(*stateDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "初始化存储失败: %v\n", err)
		os.Exit(1)
	}
	nt := notify.NewClient()
	rn := runner.New(st, nt)
	rn.Start()

	srv := server.New(st, rn, nt, *uiDir)
	httpSrv := &http.Server{
		Addr:              *listen,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		rn.Stop()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(ctx)
	}()

	fmt.Fprintf(os.Stdout, "[remote-build] 已启动: http://%s (state=%s, ui=%s)\n", *listen, *stateDir, *uiDir)
	if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		fmt.Fprintf(os.Stderr, "HTTP 服务异常退出: %v\n", err)
		os.Exit(1)
	}
}

func runCapabilities(args []string) {
	fs := flag.NewFlagSet("capabilities", flag.ExitOnError)
	stateDir := fs.String("state-dir", defaultStateDir(), "状态目录")
	_ = fs.Parse(args)
	st, err := store.New(*stateDir)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	rn := runner.New(st, notify.NewClient())
	printJSON(rn.DetectCapabilities())
}

func runProbeAll(args []string) {
	fs := flag.NewFlagSet("probe-all", flag.ExitOnError)
	stateDir := fs.String("state-dir", defaultStateDir(), "状态目录")
	_ = fs.Parse(args)
	st, err := store.New(*stateDir)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	rn := runner.New(st, notify.NewClient())
	hosts := st.ListHosts()
	var results []model.HostProbeResult
	for _, h := range hosts {
		results = append(results, rn.ProbeHost(context.Background(), h))
	}
	printJSON(results)
}

func runGCDryRun(args []string) {
	fs := flag.NewFlagSet("gc-dryrun", flag.ExitOnError)
	stateDir := fs.String("state-dir", defaultStateDir(), "状态目录")
	_ = fs.Parse(args)
	st, err := store.New(*stateDir)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	rn := runner.New(st, notify.NewClient())
	var results []model.GcResult
	for _, h := range st.ListHosts() {
		results = append(results, rn.RunGC(context.Background(), h, true))
	}
	printJSON(results)
}

func runPlan(args []string) {
	fs := flag.NewFlagSet("plan", flag.ExitOnError)
	dir := fs.String("dir", ".", "本地源码目录")
	allowEnv := fs.Bool("allow-env", false, "是否允许同步 .env* 文件")
	_ = fs.Parse(args)
	prep, err := packer.BuildPlan(context.Background(), model.ProjectConfig{
		ID:             "cli-plan",
		Name:           "cli-plan",
		LocalSourceDir: *dir,
		AllowEnvFiles:  *allowEnv,
		ArtifactPolicy: model.ArtifactRemoteOnly,
	}, model.HostConfig{
		ID:            "cli",
		RemoteBaseDir: "/var/lib/lwt-build",
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	printJSON(prep.Plan)
}

func defaultStateDir() string {
	if v := os.Getenv("LWT_STATE_DIR"); v != "" {
		return v
	}
	if v := os.Getenv("LWT_VOLUME_DIR"); v != "" {
		return v
	}
	exe, _ := os.Executable()
	return filepath.Join(filepath.Dir(exe), "storage")
}

func defaultUIDir() string {
	exe, _ := os.Executable()
	cand := filepath.Join(filepath.Dir(exe), "ui")
	if info, err := os.Stat(cand); err == nil && info.IsDir() {
		return cand
	}
	return "ui"
}

func printJSON(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}
