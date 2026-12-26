package cli

import (
	"context"
	"errors"
	"strings"
	"testing"
)

// TestValidateID 覆盖逻辑 ID 白名单：合法 ID 通过，所有注入/越权形态被拒。
func TestValidateID(t *testing.T) {
	valid := []string{
		"book-001",
		"prompt_2",
		"a",
		"Book.Name-1",
		"1234",
		strings.Repeat("a", 64),
	}
	for _, id := range valid {
		if err := ValidateID("book", id); err != nil {
			t.Errorf("ValidateID(%q) = %v, want nil", id, err)
		}
	}

	invalid := []string{
		"",
		"../etc/passwd",         // 路径穿越
		"..",                    // 父目录
		"/etc/passwd",           // 绝对路径（POSIX）
		`C:\Windows\system32`,   // 绝对路径（Windows）
		"-rf",                   // 以 "-" 开头（选项注入）
		"--scope=global",        // 以 "-" 开头
		"book; rm -rf /",        // shell 命令拼接
		"book;rm -rf ~",         // 分号注入
		"$(whoami)",             // 命令替换
		"`id`",                   // 反引号替换
		"book|cat /etc/passwd",  // 管道注入
		"book && echo pwned",    // 逻辑与注入
		"book\nrm -rf /",        // 控制字符
		"book\x00x",             // NUL
		"~/secrets",             // 波浪号展开
		"book:global",           // 冒号（Windows 盘符/分隔）
		strings.Repeat("a", 65), // 超长
		" book",                 // 前导空白
		"book name",             // 内嵌空白
	}
	for _, id := range invalid {
		err := ValidateID("book", id)
		if err == nil {
			t.Errorf("ValidateID(%q) = nil, want error", id)
			continue
		}
		if !errors.Is(err, ErrBadID) {
			t.Errorf("ValidateID(%q) error = %v, want wrapping ErrBadID", id, err)
		}
	}
}

// TestValidateScope 校验 scope 只接受 workspace / global，空串交给 CLI 默认。
func TestValidateScope(t *testing.T) {
	for _, s := range []string{"", "workspace", "global"} {
		if err := ValidateScope(s); err != nil {
			t.Errorf("ValidateScope(%q) = %v, want nil", s, err)
		}
	}
	for _, s := range []string{"../x", "-workspace", "WORKSPACE", "global; rm -rf /", "$(id)"} {
		if err := ValidateScope(s); err == nil {
			t.Errorf("ValidateScope(%q) = nil, want error", s)
		}
	}
}

// TestRedact 覆盖凭据脱敏的各类形态：任何 secret 值都不得原样出现在输出中。
func TestRedact(t *testing.T) {
	cases := []struct {
		name    string
		in      string
		secrets []string
	}{
		{
			name:    "env assignment",
			in:      "OPENAI_API_KEY=abc123secretvalue LANG=C",
			secrets: []string{"abc123secretvalue"},
		},
		{
			name:    "env assignment quoted",
			in:    `DB_PASSWORD="p@ssw0rd-very-secret"`,
			secrets: []string{"p@ssw0rd-very-secret"},
		},
		{
			name:    "export prefix",
			in:      "export MY_TOKEN=tok_live_0123456789",
			secrets: []string{"tok_live_0123456789"},
		},
		{
			name:    "json pair",
			in:      `{"api_key": "sk-abcdefghijklmnopqrstuvwxyz", "id": "book-1"}`, // security-gate:ignore SEC-OPENAI-KEY reason=redaction-test-fixture
			secrets: []string{"sk-abcdefghijklmnopqrstuvwxyz"}, // security-gate:ignore SEC-OPENAI-KEY reason=redaction-test-fixture
		},
		{
			name:    "http header",
			in:      "Authorization: Bearer abcdefghijklmnop\nCookie: sid=9f8e7d6c5b4a",
			secrets: []string{"abcdefghijklmnop", "9f8e7d6c5b4a"},
		},
		{
			name:    "bearer literal",
			in:      "calling with Bearer 9876543210abcdefghij",
			secrets: []string{"9876543210abcdefghij"},
		},
		{
			name:    "url credential",
			in:      "https://user:supersecretpw@example.com/api",
			secrets: []string{"supersecretpw"},
		},
		{
			name:    "secret literals",
			in:      "sk-AAABBBCCCDDDEEEFFF123 gh" + "p_ABCDEFGHIJKLMNOPQRST AKIAIOSFODNN7EXAMPLE", // security-gate:ignore SEC-OPENAI-KEY reason=redaction-test-fixture
			secrets: []string{"sk-AAABBBCCCDDDEEEFFF123", "ABCDEFGHIJKLMNOPQRST", "AKIAIOSFODNN7EXAMPLE"}, // security-gate:ignore SEC-OPENAI-KEY reason=redaction-test-fixture
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := Redact(tc.in)
			for _, sec := range tc.secrets {
				if strings.Contains(got, sec) {
					t.Errorf("Redact(%q) leaked %q, got %q", tc.in, sec, got)
				}
			}
			if !strings.Contains(got, RedactMask) && len(tc.secrets) > 0 {
				t.Errorf("Redact(%q) = %q, want at least one %s placeholder", tc.in, got, RedactMask)
			}
		})
	}

	// 键名保留（凭据域只暴露键名）。
	if got := Redact("OPENAI_API_KEY=abc123"); !strings.Contains(got, "OPENAI_API_KEY") {
		t.Errorf("Redact must keep the key name, got %q", got)
	}
	// 空串与无敏感内容原样返回。
	if got := Redact(""); got != "" {
		t.Errorf("Redact(\"\") = %q, want empty", got)
	}
	if got := Redact("books lint passed on 3 files"); got != "books lint passed on 3 files" {
		t.Errorf("Redact must not mutate benign text, got %q", got)
	}
}

// TestRedactMap 校验 RedactMap 递归掩码敏感键、保留布尔语义。
func TestRedactMap(t *testing.T) {
	in := map[string]any{
		"api_key": "sk-abcdefghijklmnopqrst", // security-gate:ignore SEC-OPENAI-KEY reason=redaction-test-fixture
		"isSet":   true,
		"nested":  map[string]any{"token": "abc123456", "name": "book-1"},
		"list":    []any{"password=hunter2hunter2", "plain"},
	}
	got := RedactMap(in).(map[string]any)
	if got["api_key"] != RedactMask {
		t.Errorf("api_key = %v, want %s", got["api_key"], RedactMask)
	}
	if got["isSet"] != true {
		t.Errorf("isSet = %v, want true (boolean semantics preserved)", got["isSet"])
	}
	nested := got["nested"].(map[string]any)
	if nested["token"] != RedactMask || nested["name"] != "book-1" {
		t.Errorf("nested = %v, want token masked and name preserved", nested)
	}
	list := got["list"].([]any)
	if s, _ := list[0].(string); strings.Contains(s, "hunter2hunter2") {
		t.Errorf("list[0] leaked secret: %v", list[0])
	}
	if list[1] != "plain" {
		t.Errorf("list[1] = %v, want plain", list[1])
	}
}

// TestRunRejectsUnknownDomain 校验子命令白名单：非白名单域一律 ErrNotAllowed。
func TestRunRejectsUnknownDomain(t *testing.T) {
	r := New(Config{AgentctlPath: "/nonexistent/agentctl.py"})
	if _, err := r.Run(context.Background(), "shell", "id"); !errors.Is(err, ErrNotAllowed) {
		t.Errorf("Run(domain=shell) error = %v, want ErrNotAllowed", err)
	}
	// 白名单域但脚本不存在 → ErrScriptNotFound（不落到 Python 启动）。
	if _, err := r.Run(context.Background(), "books", "list"); !errors.Is(err, ErrScriptNotFound) {
		t.Errorf("Run with missing script error = %v, want ErrScriptNotFound", err)
	}
}
