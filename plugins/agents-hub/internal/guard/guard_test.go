package guard

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestScanTextDetectsProviderTokens(t *testing.T) {
	cases := []struct {
		name string
		body string
		rule string
	}{
		{"anthropic", `{"ANTHROPIC_AUTH_TOKEN":"sk-ant-mock-value-xxxxxxxxxxxxxxxx"}`, "anthropic-token"},
		{"github", `GITHUB_PERSONAL_ACCESS_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789`, "github-pat"},
		{"aws", `AKIAIOSFODNN7EXAMPLE`, "aws-access-key"},
		{"private-key", `-----BEGIN RSA PRIVATE KEY-----` + " ", "private-key-block"}, // MOCK_KEY
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			findings := ScanText("settings.json", []byte(tc.body))
			for _, f := range findings {
				if f.Rule == tc.rule {
					if strings.Contains(f.Masked, "xxxxxxxxxxxxxxxx") {
						t.Fatalf("mask leaked the secret: %s", f.Masked)
					}
					return
				}
			}
			t.Fatalf("rule %s not matched; findings=%+v", tc.rule, findings)
		})
	}
}

func TestScanTextIgnoresBenignValues(t *testing.T) {
	benign := `{"model":"sonnet","statusLine":"bash script.sh","timeout":600000}`
	if findings := ScanText("settings.json", []byte(benign)); len(findings) != 0 {
		t.Fatalf("unexpected findings: %+v", findings)
	}
}

func TestScanFlagsDangerousFileNames(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".claude", ".credentials.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	findings, err := Scan(root)
	if err != nil {
		t.Fatalf("scan: %v", err)
	}
	for _, f := range findings {
		if f.Rule == "dangerous-file" && strings.HasSuffix(f.Path, ".credentials.json") {
			return
		}
	}
	t.Fatalf("credentials file not flagged: %+v", findings)
}

// The scanner must not walk into .git or node_modules: neither is committed and
// both are large.
func TestScanSkipsVcsAndVendoredTrees(t *testing.T) {
	root := t.TempDir()
	for _, dir := range []string{".git", "node_modules"} {
		sub := filepath.Join(root, dir)
		if err := os.MkdirAll(sub, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(sub, "leak.json"), []byte(`{"k":"sk-ant-mock-value-xxxxxxxxxxxxxxxx"}`), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	findings, err := Scan(root)
	if err != nil {
		t.Fatalf("scan: %v", err)
	}
	if len(findings) != 0 {
		t.Fatalf("scanner walked skipped trees: %+v", findings)
	}
}

func TestAuthPromptGuard(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, AuthPromptPath)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	prefix := `{"category":"audit","id":"audit/auth","schemaVersion":1,"sha256":"` + strings.Repeat("a", 64) + `"`
	for _, tc := range []struct{ body, rule string }{
		{prefix + "}", ""},
		{prefix + `,"tokens":{}}`, "dangerous-file"},
		{prefix + `,"summary":"sk-` + strings.Repeat("x", 40) + `"}`, "openai-key"},
		{prefix + "}{}", "dangerous-file"},
		{`{"OPENAI_API_KEY":"example"}`, "dangerous-file"},
	} {
		if err := os.WriteFile(path, []byte(tc.body), 0600); err != nil {
			t.Fatal(err)
		}
		full, err := Scan(root)
		if err != nil {
			t.Fatal(err)
		}
		pending, err := ScanPaths(root, []string{AuthPromptPath})
		if err != nil {
			t.Fatal(err)
		}
		for _, got := range [][]Finding{full, pending, ScanAuthPrompt([]byte(tc.body))} {
			if tc.rule == "" && len(got) != 0 || tc.rule != "" && (len(got) != 1 || got[0].Rule != tc.rule) {
				t.Fatalf("want %q got %+v", tc.rule, got)
			}
		}
	}
}
