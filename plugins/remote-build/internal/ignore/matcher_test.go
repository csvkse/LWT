package ignore

import "testing"

func TestRuleSetParentExclusionSticky(t *testing.T) {
	rs := ParseRuleSet([]string{
		"bin/",
		"!bin/keep.txt",
		"*.log",
		"!important.log",
	}, "")

	if ex, _ := rs.Match("bin/keep.txt", false); !ex {
		t.Fatalf("expected child of excluded dir bin/ to remain excluded")
	}
	if ex, _ := rs.Match("debug.log", false); !ex {
		t.Fatalf("expected debug.log to be excluded")
	}
	if ex, _ := rs.Match("important.log", false); ex {
		t.Fatalf("expected important.log to be re-included")
	}
}

func TestNormalizeRelPathTraversal(t *testing.T) {
	for _, bad := range []string{"../secret", "a/../../b", "/etc/passwd", "a/./b"} {
		if _, ok := NormalizeRelPath(bad); ok {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}
	if got, ok := NormalizeRelPath(`src\main.go`); !ok || got != "src/main.go" {
		t.Fatalf("unexpected normalized path: %q ok=%v", got, ok)
	}
}

func TestIsSensitivePath(t *testing.T) {
	if s, _ := IsSensitivePath(".env", false); !s {
		t.Fatalf("expected .env to be blocked")
	}
	if s, _ := IsSensitivePath(".env.example", false); s {
		t.Fatalf("expected .env.example to be allowed")
	}
	if s, _ := IsSensitivePath(".env.local", true); s {
		t.Fatalf("expected .env.local to be allowed when allowEnvFiles=true")
	}
	if s, _ := IsSensitivePath("certs/server.pem", true); !s {
		t.Fatalf("expected .pem to stay hard-denied")
	}
}
