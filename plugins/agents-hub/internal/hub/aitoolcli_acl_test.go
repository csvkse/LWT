package hub

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// The aitoolcli-web plugin calls the hub through the transparent rename gateway.
// Its manifest declares the hub as a caller; rejection remains the default.
func TestAitoolcliWebAllowedAsHubCaller(t *testing.T) {
	manifestPath := filepath.Join("..", "..", "plugin.json")
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	var doc struct {
		Security struct {
			AllowedCallers []string `json:"allowedCallers"`
		} `json:"security"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse manifest: %v", err)
	}
	found := false
	for _, caller := range doc.Security.AllowedCallers {
		if caller == "aitoolcli-web" {
			found = true
		}
	}
	if !found {
		t.Fatalf("allowedCallers = %v, want aitoolcli-web", doc.Security.AllowedCallers)
	}
}
