// Package catalog provides the curated set of CLI tools offered by tool-manager.
package catalog

// ConfigRule describes the default persistence rule for a tool's configuration.
// Mode "env" exports EnvVar pointing at <sf_root>/<SourceSubdir>.
// Mode "symlink" links TargetPath (supports "~/") to <sf_root>/<SourceSubdir>.
type ConfigRule struct {
	Mode         string `json:"mode"`
	EnvVar       string `json:"envVar,omitempty"`
	TargetPath   string `json:"targetPath,omitempty"`
	SourceSubdir string `json:"sourceSubdir,omitempty"`
}

// Tool is a curated tool entry.
type Tool struct {
	ID                string      `json:"id"`
	Name              string      `json:"name"`
	Category          string      `json:"category"`
	Description       string      `json:"description"`
	MiseSpec          string      `json:"miseSpec"`
	BinaryName        string      `json:"binaryName"`
	DefaultConfigRule *ConfigRule `json:"defaultConfigRule,omitempty"`
}

// List returns the built-in curated catalog.
func List() []Tool {
	return []Tool{
		{
			ID: "gh", Name: "GitHub CLI", Category: "dev",
			Description: "GitHub 官方命令行工具", MiseSpec: "aqua:cli/cli", BinaryName: "gh",
			DefaultConfigRule: &ConfigRule{Mode: "env", EnvVar: "GH_CONFIG_DIR", SourceSubdir: "gh/config"},
		},
		{
			ID: "rg", Name: "ripgrep", Category: "search",
			Description: "高速递归文本搜索工具", MiseSpec: "aqua:BurntSushi/ripgrep", BinaryName: "rg",
		},
		{
			ID: "fd", Name: "fd", Category: "search",
			Description: "友好的 find 替代品", MiseSpec: "aqua:sharkdp/fd", BinaryName: "fd",
		},
		{
			ID: "fzf", Name: "fzf", Category: "search",
			Description: "交互式模糊查找器", MiseSpec: "aqua:junegunn/fzf", BinaryName: "fzf",
		},
		{
			ID: "jq", Name: "jq", Category: "data",
			Description: "JSON 命令行处理器", MiseSpec: "aqua:jqlang/jq", BinaryName: "jq",
		},
		{
			ID: "yq", Name: "yq", Category: "data",
			Description: "YAML/JSON 命令行处理器", MiseSpec: "aqua:mikefarah/yq", BinaryName: "yq",
		},
		{
			ID: "lazygit", Name: "Lazygit", Category: "dev",
			Description: "终端 Git 图形界面", MiseSpec: "aqua:jesseduffield/lazygit", BinaryName: "lazygit",
			DefaultConfigRule: &ConfigRule{Mode: "symlink", TargetPath: "~/.config/lazygit", SourceSubdir: "lazygit/config"},
		},
		{
			ID: "bat", Name: "bat", Category: "data",
			Description: "带语法高亮的 cat 替代品", MiseSpec: "aqua:sharkdp/bat", BinaryName: "bat",
		},
		{
			ID: "zoxide", Name: "zoxide", Category: "shell",
			Description: "更智能的 cd 命令", MiseSpec: "aqua:ajeetdsouza/zoxide", BinaryName: "zoxide",
		},
		{
			ID: "kubectl", Name: "kubectl", Category: "cloud",
			Description: "Kubernetes 命令行工具", MiseSpec: "aqua:kubernetes/kubernetes/kubectl", BinaryName: "kubectl",
			DefaultConfigRule: &ConfigRule{Mode: "symlink", TargetPath: "~/.kube", SourceSubdir: "kube/config"},
		},
		{
			ID: "helm", Name: "Helm", Category: "cloud",
			Description: "Kubernetes 包管理器", MiseSpec: "aqua:helm/helm", BinaryName: "helm",
			DefaultConfigRule: &ConfigRule{Mode: "symlink", TargetPath: "~/.config/helm", SourceSubdir: "helm/config"},
		},
		{
			ID: "uv", Name: "uv", Category: "runtime",
			Description: "极速 Python 包与环境管理器", MiseSpec: "aqua:astral-sh/uv", BinaryName: "uv",
		},
		{
			ID: "bun", Name: "Bun", Category: "runtime",
			Description: "一体化 JavaScript 运行时与包管理器", MiseSpec: "aqua:oven-sh/bun", BinaryName: "bun",
			DefaultConfigRule: &ConfigRule{Mode: "symlink", TargetPath: "~/.bunfig.toml", SourceSubdir: "bun/config"},
		},
		{
			ID: "delta", Name: "delta", Category: "dev",
			Description: "语法高亮 Git diff 分页器", MiseSpec: "aqua:dandavison/delta", BinaryName: "delta",
			DefaultConfigRule: &ConfigRule{Mode: "symlink", TargetPath: "~/.config/delta", SourceSubdir: "delta/config"},
		},
	}
}

// ByID looks up a curated tool by id.
func ByID(id string) (Tool, bool) {
	for _, t := range List() {
		if t.ID == id {
			return t, true
		}
	}
	return Tool{}, false
}

// BySpec looks up a curated tool by mise spec or binary name.
func BySpec(spec string) (Tool, bool) {
	for _, t := range List() {
		if t.MiseSpec == spec || t.BinaryName == spec || t.ID == spec {
			return t, true
		}
	}
	return Tool{}, false
}
