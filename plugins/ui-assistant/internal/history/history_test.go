package history

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestHistoryRingPersistsRedactedAndBoundsSessions(t *testing.T) {
	path := filepath.Join(t.TempDir(), "history.json")
	st, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	for i := 0; i < MaxSessions+5; i++ {
		id := fmt.Sprintf("s_%02d", i)
		if err := st.Append(Meta{SessionID: id, Mode: "read_only"}, Record{
			Kind: "message", Role: "user", Content: "password=supersecret note",
		}); err != nil {
			t.Fatalf("Append: %v", err)
		}
	}
	if got := len(st.List(0)); got != MaxSessions {
		t.Fatalf("session count = %d, want %d", got, MaxSessions)
	}
	if _, ok := st.Get("s_00"); ok {
		t.Fatalf("oldest session should be evicted")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if strings.Contains(string(raw), "supersecret") {
		t.Fatalf("persisted history leaked secret: %s", raw)
	}
	reloaded, err := Open(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	sess, ok := reloaded.Get(fmt.Sprintf("s_%02d", MaxSessions+4))
	if !ok || len(sess.Records) != 1 || !strings.Contains(sess.Records[0].Content, "[REDACTED]") {
		t.Fatalf("reloaded session = %+v ok=%v", sess, ok)
	}
}
