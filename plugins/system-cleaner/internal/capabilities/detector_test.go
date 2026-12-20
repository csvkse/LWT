package capabilities

import "testing"

func TestClassifyAndUnescapeMount(t *testing.T) {
	if got := classifyMount("cifs", "/data/lwt/rd/r7fn/TempFileBig"); got != "network" {
		t.Fatalf("expected network, got %s", got)
	}
	if got := classifyMount("tmpfs", "/dev/shm"); got != "pseudo" {
		t.Fatalf("expected pseudo, got %s", got)
	}
	if got := classifyMount("ext4", "/data/lwt"); got != "local" {
		t.Fatalf("expected local, got %s", got)
	}
	if got := classifyMount("ext4", "/etc/hosts"); got != "pseudo" {
		t.Fatalf("expected /etc/hosts pseudo, got %s", got)
	}
	if got := unescapeMountPath(`/mnt/my\040disk`); got != "/mnt/my disk" {
		t.Fatalf("unexpected unescaped path: %q", got)
	}
}

func TestDetectorReturnsValidReport(t *testing.T) {
	d := NewDetector(nil, func() bool { return false })
	rep := d.Detect(true)
	if rep.OS == "" || rep.ViewScope == "" {
		t.Fatalf("incomplete capability report: %+v", rep)
	}
	if len(rep.HostInspectCommands) == 0 {
		t.Fatal("expected host inspect commands to be populated")
	}
}
