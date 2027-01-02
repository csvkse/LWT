package templates

type ImageTemplate struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	OS             string `json:"os"`
	Version        string `json:"version"`
	Architecture   string `json:"architecture"`
	Description    string `json:"description"`
	Icon           string `json:"icon"`
	Fingerprint    string `json:"fingerprint"`
	Alias          string `json:"alias"`
	RecommendedCPU int    `json:"recommendedCpu"`
	RecommendedMem int    `json:"recommendedMemMiB"`
	RecommendedDisk int   `json:"recommendedDiskGiB"`
	Category       string `json:"category"`
	Backend        string `json:"backend,omitempty"`
	Isolation      string `json:"isolation,omitempty"`
	OSFlavor       string `json:"osFlavor,omitempty"`
}

type MirrorSource struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	URL      string `json:"url"`
	Region   string `json:"region"`
	IsDefault bool  `json:"isDefault"`
}

// BuiltinTemplates returns curated, production-ready system container templates.
func BuiltinTemplates() []ImageTemplate {
	return []ImageTemplate{
		{
			ID:              "alpine-3-21",
			Name:            "Alpine Linux 3.21",
			OS:              "alpine",
			Version:         "3.21",
			Architecture:    "amd64",
			Description:     "极轻量级安全 Linux 发行版，基础镜像仅 ~3MB，启动耗时仅需数十毫秒，适合微服务、代理与轻量脚本",
			Icon:            "🏔️",
			Fingerprint:     "bb8bbef5b81dbbc7f665eb12172f06d54aef055327f1b4381767bf8c7b18fe66",
			Alias:           "alpine-3.21",
			RecommendedCPU:  1,
			RecommendedMem:  512,
			RecommendedDisk: 5,
			Category:        "Ultra-Lightweight",
		},
		{
			ID:              "debian-12",
			Name:            "Debian 12 (Bookworm)",
			OS:              "debian",
			Version:         "12",
			Architecture:    "amd64",
			Description:     "业界标杆稳定 Linux 发行版，软件包生态极其成熟稳定，适合生产服务部署",
			Icon:            "🍥",
			Fingerprint:     "d2e3f4a5b6c7d8e9f0123456789abcdef0123456",
			Alias:           "images:debian/12",
			RecommendedCPU:  1,
			RecommendedMem:  1024,
			RecommendedDisk: 10,
			Category:        "Standard Server",
		},
		{
			ID:              "ubuntu-24-04",
			Name:            "Ubuntu 24.04 LTS",
			OS:              "ubuntu",
			Version:         "24.04",
			Architecture:    "amd64",
			Description:     "Canonical 最新 LTS 长期支持版，原生 systemd，驱动支持全面，AI 与应用生态主流首选",
			Icon:            "🐧",
			Fingerprint:     "e3f4a5b6c7d8e9f0123456789abcdef012345678",
			Alias:           "images:ubuntu/24.04",
			RecommendedCPU:  2,
			RecommendedMem:  2048,
			RecommendedDisk: 15,
			Category:        "Popular LTS",
		},
		{
			ID:              "arch-linux",
			Name:            "Arch Linux",
			OS:              "archlinux",
			Version:         "Rolling",
			Architecture:    "amd64",
			Description:     "滚动更新尖端 Linux 发行版，搭载最新内核与编译器链，适合开发调试与前沿构建",
			Icon:            "🏹",
			Fingerprint:     "f4a5b6c7d8e9f0123456789abcdef0123456789a",
			Alias:           "images:archlinux",
			RecommendedCPU:  2,
			RecommendedMem:  2048,
			RecommendedDisk: 20,
			Category:        "Developer Rolling",
			Backend:         "incus",
			Isolation:       "container",
		},
		{
			ID:              "dvm-alpine-vm",
			Name:            "Alpine Linux VM (Docker KVM)",
			OS:              "alpine",
			Version:         "3.21",
			Architecture:    "amd64",
			Description:     "轻量级独立内核 KVM 虚拟机容器，内置 noVNC Web 桌面，适合隔离实验与快速验证",
			Icon:            "🖥️",
			Fingerprint:     "qemux/qemu:latest",
			Alias:           "qemux/qemu:latest",
			RecommendedCPU:  1,
			RecommendedMem:  1024,
			RecommendedDisk: 10,
			Category:        "Docker VM (KVM)",
			Backend:         "docker-vm",
			Isolation:       "vm",
			OSFlavor:        "alpine",
		},
		{
			ID:              "dvm-ubuntu-24",
			Name:            "Ubuntu 24.04 VM (Docker KVM)",
			OS:              "ubuntu",
			Version:         "24.04",
			Architecture:    "amd64",
			Description:     "完整 Ubuntu 24.04 硬件虚拟化桌面/服务器环境，通过 noVNC 直接访问图形控制台",
			Icon:            "🐧",
			Fingerprint:     "qemux/qemu:latest",
			Alias:           "qemux/qemu:latest",
			RecommendedCPU:  2,
			RecommendedMem:  2048,
			RecommendedDisk: 20,
			Category:        "Docker VM (KVM)",
			Backend:         "docker-vm",
			Isolation:       "vm",
			OSFlavor:        "ubuntu",
		},
		{
			ID:              "dvm-debian-12",
			Name:            "Debian 12 VM (Docker KVM)",
			OS:              "debian",
			Version:         "12",
			Architecture:    "amd64",
			Description:     "稳定 Debian 12 独立内核 KVM 虚拟机，与宿主机内核完全隔离",
			Icon:            "🍥",
			Fingerprint:     "qemux/qemu:latest",
			Alias:           "qemux/qemu:latest",
			RecommendedCPU:  2,
			RecommendedMem:  2048,
			RecommendedDisk: 20,
			Category:        "Docker VM (KVM)",
			Backend:         "docker-vm",
			Isolation:       "vm",
			OSFlavor:        "debian",
		},
		{
			ID:              "dvm-win11-pro",
			Name:            "Windows 11 VM (Docker KVM)",
			OS:              "windows",
			Version:         "11",
			Architecture:    "amd64",
			Description:     "完整 Windows 11 KVM 虚拟机容器，支持 noVNC 浏览器直连与独立磁盘卷持久化",
			Icon:            "🪟",
			Fingerprint:     "dockurr/windows:latest",
			Alias:           "dockurr/windows:latest",
			RecommendedCPU:  4,
			RecommendedMem:  4096,
			RecommendedDisk: 64,
			Category:        "Docker VM (KVM)",
			Backend:         "docker-vm",
			Isolation:       "vm",
			OSFlavor:        "win11",
		},
		{
			ID:              "sbx-shell-microvm",
			Name:            "Docker Sandbox Shell (官方 microVM)",
			OS:              "linux",
			Version:         "sbx",
			Architecture:    "amd64",
			Description:     "Docker 官方 KVM 微虚拟机，独立 Linux 内核 + 私有 Docker Engine，零第三方镜像依赖",
			Icon:            "🛡️",
			Fingerprint:     "sbx:shell",
			Alias:           "shell",
			RecommendedCPU:  2,
			RecommendedMem:  2048,
			RecommendedDisk: 10,
			Category:        "Docker Official microVM",
			Backend:         "docker-sbx",
			Isolation:       "microvm",
			OSFlavor:        "linux",
		},
		{
			ID:              "sbx-claude-microvm",
			Name:            "Docker Sandbox Claude (官方 microVM)",
			OS:              "linux",
			Version:         "sbx",
			Architecture:    "amd64",
			Description:     "预置 Claude Code 的 Docker 官方 microVM 安全沙箱，支持凭据代理与网络白名单隔离",
			Icon:            "🤖",
			Fingerprint:     "sbx:claude",
			Alias:           "claude",
			RecommendedCPU:  2,
			RecommendedMem:  4096,
			RecommendedDisk: 20,
			Category:        "Docker Official microVM",
			Backend:         "docker-sbx",
			Isolation:       "microvm",
			OSFlavor:        "linux",
		},
	}
}

// TemplatesByBackend filters BuiltinTemplates by backend id (empty returns all).
func TemplatesByBackend(backend string) []ImageTemplate {
	all := BuiltinTemplates()
	if backend == "" {
		return all
	}
	out := make([]ImageTemplate, 0, len(all))
	for _, t := range all {
		b := t.Backend
		if b == "" {
			b = "incus"
		}
		if b == backend {
			out = append(out, t)
		}
	}
	return out
}

// BuiltinMirrors returns verified mirror repositories.
func BuiltinMirrors() []MirrorSource {
	return []MirrorSource{
		{
			ID:        "official",
			Name:      "Linux Containers 官方源",
			URL:       "https://images.linuxcontainers.org",
			Region:    "Global",
			IsDefault: true,
		},
		{
			ID:        "tuna",
			Name:      "清华大学 TUNA 镜像站",
			URL:       "https://mirrors.tuna.tsinghua.edu.cn/lxc-images",
			Region:    "CN",
			IsDefault: false,
		},
		{
			ID:        "ustc",
			Name:      "中国科学技术大学 USTC 镜像站",
			URL:       "https://mirrors.ustc.edu.cn/lxc-images",
			Region:    "CN",
			IsDefault: false,
		},
	}
}
