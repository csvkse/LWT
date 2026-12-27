package diagnostics

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/system-cleaner/internal/model"
)

// Collect reads /proc on Linux to summarize load, memory/swap pressure, and duplicate helper processes.
func Collect() model.RuntimeDiagnostics {
	out := model.RuntimeDiagnostics{
		CollectedAt: time.Now(),
		TopSwap:     []model.ProcessSwapItem{},
	}

	if raw, err := os.ReadFile("/proc/loadavg"); err == nil {
		fields := strings.Fields(string(raw))
		if len(fields) >= 3 {
			out.Load1, _ = strconv.ParseFloat(fields[0], 64)
			out.Load5, _ = strconv.ParseFloat(fields[1], 64)
			out.Load15, _ = strconv.ParseFloat(fields[2], 64)
		}
	}

	if f, err := os.Open("/proc/meminfo"); err == nil {
		sc := bufio.NewScanner(f)
		var swapFree int64
		for sc.Scan() {
			line := sc.Text()
			switch {
			case strings.HasPrefix(line, "MemTotal:"):
				out.MemTotalBytes = parseMemInfoKB(line) * 1024
			case strings.HasPrefix(line, "MemAvailable:"):
				out.MemAvailBytes = parseMemInfoKB(line) * 1024
			case strings.HasPrefix(line, "SwapTotal:"):
				out.SwapTotalBytes = parseMemInfoKB(line) * 1024
			case strings.HasPrefix(line, "SwapFree:"):
				swapFree = parseMemInfoKB(line) * 1024
			}
		}
		_ = f.Close()
		if out.SwapTotalBytes > 0 {
			out.SwapUsedBytes = out.SwapTotalBytes - swapFree
			if out.SwapUsedBytes < 0 {
				out.SwapUsedBytes = 0
			}
			out.SwapUsePercent = int((out.SwapUsedBytes * 100) / out.SwapTotalBytes)
		}
	}

	entries, err := os.ReadDir("/proc")
	if err != nil {
		return out
	}

	var swapItems []model.ProcessSwapItem
	playwrightCount := 0
	vitestCount := 0
	roslynCount := 0

	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 0 {
			continue
		}
		name, swapBytes, rssBytes := readProcStatus(filepath.Join("/proc", e.Name(), "status"))
		if swapBytes > 0 {
			swapItems = append(swapItems, model.ProcessSwapItem{
				PID:       pid,
				Name:      name,
				SwapBytes: swapBytes,
				RSSBytes:  rssBytes,
			})
		}
		if cmdBytes, err := os.ReadFile(filepath.Join("/proc", e.Name(), "cmdline")); err == nil && len(cmdBytes) > 0 {
			cmd := strings.ReplaceAll(string(cmdBytes), "\x00", " ")
			switch {
			case strings.Contains(cmd, "playwright-mcp"):
				playwrightCount++
			case strings.Contains(cmd, "vitest"):
				vitestCount++
			case strings.Contains(cmd, "VBCSCompiler"):
				roslynCount++
			}
		}
	}

	sort.Slice(swapItems, func(i, j int) bool {
		return swapItems[i].SwapBytes > swapItems[j].SwapBytes
	})
	if len(swapItems) > 10 {
		swapItems = swapItems[:10]
	}
	out.TopSwap = swapItems

	if playwrightCount >= 3 {
		out.ProcessHints = append(out.ProcessHints, model.StaleProcessHint{
			Category: "duplicate_mcp",
			Count:    playwrightCount,
			Summary:  fmt.Sprintf("检测到 %d 个 playwright-mcp 进程并行运行", playwrightCount),
			Tip:      "建议排查旧会话遗留的 playwright-mcp 进程，或为多 Agent 复用同一常驻 MCP 端点。",
		})
	}
	if vitestCount >= 4 {
		out.ProcessHints = append(out.ProcessHints, model.StaleProcessHint{
			Category: "high_concurrency_test",
			Count:    vitestCount,
			Summary:  fmt.Sprintf("检测到 %d 个 vitest 并发进程", vitestCount),
			Tip:      "低核数/低内存环境建议通过 --maxWorkers=2 限制并发，避免 Load 飙升与 Swap 抖动。",
		})
	}
	if roslynCount >= 2 {
		out.ProcessHints = append(out.ProcessHints, model.StaleProcessHint{
			Category: "dotnet_compiler",
			Count:    roslynCount,
			Summary:  fmt.Sprintf("检测到 %d 个 VBCSCompiler 常驻编译服务", roslynCount),
			Tip:      "构建完成后可执行 dotnet build-server shutdown 释放编译服务内存。",
		})
	}
	if out.SwapUsePercent >= 60 {
		out.ProcessHints = append(out.ProcessHints, model.StaleProcessHint{
			Category: "swap_pressure",
			Count:    out.SwapUsePercent,
			Summary:  fmt.Sprintf("当前 Swap 使用率达 %d%%", out.SwapUsePercent),
			Tip:      "内存压力偏高，建议结合 Top Swap 列表检查长驻 Node/Agent/DotNet 进程。",
		})
	}

	return out
}

func parseMemInfoKB(line string) int64 {
	fields := strings.Fields(line)
	if len(fields) < 2 {
		return 0
	}
	v, _ := strconv.ParseInt(fields[1], 10, 64)
	return v
}

func readProcStatus(path string) (name string, swapBytes, rssBytes int64) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, 0
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := sc.Text()
		switch {
		case strings.HasPrefix(line, "Name:"):
			name = strings.TrimSpace(strings.TrimPrefix(line, "Name:"))
		case strings.HasPrefix(line, "VmSwap:"):
			swapBytes = parseMemInfoKB(line) * 1024
		case strings.HasPrefix(line, "VmRSS:"):
			rssBytes = parseMemInfoKB(line) * 1024
		}
	}
	return name, swapBytes, rssBytes
}
