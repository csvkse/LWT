package security

import (
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestIsPublicIP(t *testing.T) {
	blocked := []string{
		"127.0.0.1",
		"10.0.0.1",
		"172.16.0.1",
		"192.168.1.10",
		"169.254.169.254",
		"100.64.0.1",
		"0.0.0.0",
		"::1",
		"fe80::1",
		"fc00::1",
		"::ffff:127.0.0.1",
		"::ffff:10.126.1.70",
	}
	for _, s := range blocked {
		ip := netip.MustParseAddr(s)
		if IsPublicIP(ip) {
			t.Errorf("expected %s to be blocked as non-public IP", s)
		}
	}

	allowed := []string{"1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"} // security-gate: allow-ipv6 reason=public-ip-policy-test-sample
	for _, s := range allowed {
		ip := netip.MustParseAddr(s)
		if !IsPublicIP(ip) {
			t.Errorf("expected %s to be allowed as public IP", s)
		}
	}
}

func TestValidateURL(t *testing.T) {
	policy := NetworkPolicy{AllowedHosts: []string{"gutendex.com", "*.gutenberg.org"}}

	if _, err := ValidateURL("https://gutendex.com/books/", policy); err != nil {
		t.Fatalf("expected valid https url to pass: %v", err)
	}
	if _, err := ValidateURL("https://www.gutenberg.org/files/1.txt", policy); err != nil {
		t.Fatalf("expected wildcard subdomain to pass: %v", err)
	}
	if _, err := ValidateURL("http://gutendex.com/books/", policy); err == nil {
		t.Fatalf("expected plain http to be rejected")
	}
	if _, err := ValidateURL("https://evil.example.com/books/", policy); err == nil {
		t.Fatalf("expected non-allowlisted host to be rejected")
	}
	if _, err := ValidateURL("https://gutendex.com:8443/books/", policy); err == nil {
		t.Fatalf("expected non-443 port to be rejected")
	}
	if _, err := ValidateURL("https://user:pass@gutendex.com/books/", policy); err == nil {
		t.Fatalf("expected embedded userinfo to be rejected")
	}
}

func TestSafeJoinAndSymlinkEscape(t *testing.T) {
	tmp := t.TempDir()
	root := filepath.Join(tmp, "authorized")
	outside := filepath.Join(tmp, "secret.txt")
	if err := os.MkdirAll(root, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := SafeJoin(root, "../secret.txt"); err == nil {
		t.Fatalf("expected .. traversal to be rejected")
	}
	if _, err := SafeJoin(root, "/etc/passwd"); err == nil {
		t.Fatalf("expected absolute path to be rejected")
	}
	if _, err := SafeJoin(root, "bad\x00name.txt"); err == nil {
		t.Fatalf("expected NUL byte to be rejected")
	}

	escapeLink := filepath.Join(root, "escape.txt")
	if err := os.Symlink(outside, escapeLink); err != nil {
		t.Fatal(err)
	}
	if _, err := SafeJoin(root, "escape.txt"); err == nil {
		t.Fatalf("expected symlink escape outside root to be rejected")
	}

	okPath, err := SafeJoin(root, "sub/book.txt")
	if err != nil {
		t.Fatalf("expected safe nested path to pass: %v", err)
	}
	if !strings.HasSuffix(okPath, filepath.Join("sub", "book.txt")) {
		t.Fatalf("unexpected resolved path: %s", okPath)
	}
}

func TestRedactText(t *testing.T) {
	in := "Authorization: Bearer abc.def.ghi token=supersecret123&ok=1"
	out := RedactText(in)
	if strings.Contains(out, "abc.def.ghi") || strings.Contains(out, "supersecret123") {
		t.Fatalf("expected secrets to be redacted, got: %s", out)
	}
}
