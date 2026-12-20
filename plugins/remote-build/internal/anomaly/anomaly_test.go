package anomaly

import (
	"strings"
	"testing"

	"linuxwebtool.local/remote-build/internal/model"
)

func TestSanitizeANSIAndScrub(t *testing.T) {
	raw := "\x1b]133;C\x07\x1b[31mERROR\x1b[0m Bearer sk-test-secret-1234567890123456 https://alice:mysecretpass@example.com/repo.git"
	clean := SanitizeANSI(raw)
	if strings.Contains(clean, "\x1b") || strings.Contains(clean, "]133") {
		t.Fatalf("ANSI/OSC leaked: %q", clean)
	}
	sc := NewScrubber()
	sc.Register("supersecretvalue")
	scrubbed := sc.Scrub(clean + " token=supersecretvalue")
	for _, leak := range []string{"sk-test-secret-1234567890123456", "mysecretpass", "supersecretvalue"} {
		if strings.Contains(scrubbed, leak) {
			t.Fatalf("secret leaked %q in %q", leak, scrubbed)
		}
	}
}

func TestClassifyTaxonomies(t *testing.T) {
	c := Classify("p1", "h1", model.StateCancelled, model.StateBuilding, 143, true, false, nil)
	if c.ShouldNotify || c.Class != model.AnomalyCancelledByUser {
		t.Fatalf("user cancel must not notify: %+v", c)
	}

	oom := Classify("p1", "h1", model.StateFailed, model.StateBuilding, 137, false, false, []string{"Killed"})
	if !oom.ShouldNotify || oom.Class != model.AnomalyOOMKilled || oom.Severity != "critical" {
		t.Fatalf("unexpected OOM classification: %+v", oom)
	}

	disk := Classify("p1", "h1", model.StateFailed, model.StateBuilding, 1, false, false, []string{"write err: No space left on device"})
	if disk.Class != model.AnomalyDiskFull || disk.Severity != "critical" {
		t.Fatalf("unexpected disk_full classification: %+v", disk)
	}

	comp := Classify("p1", "h1", model.StateFailed, model.StateBuilding, 2, false, false, []string{
		"Compiling...",
		"src/app.cs(10,5): error CS0103: The name 'foo' does not exist",
		"noise 1", "noise 2", "noise 3",
	})
	if comp.Class != model.AnomalyCompileError || !strings.Contains(strings.Join(comp.RootCauseLines, "\n"), "CS0103") {
		t.Fatalf("expected root cause CS0103, got %+v", comp)
	}
}
