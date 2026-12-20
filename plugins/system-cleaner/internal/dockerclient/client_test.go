package dockerclient

import (
	"context"
	"net"
	"net/http"
	"path/filepath"
	"testing"

	"linuxwebtool.local/system-cleaner/internal/model"
)

func TestAuditAndPruneOverUnixSocket(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "docker.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /version", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"Version":"27.5.1"}`))
	})
	mux.HandleFunc("GET /system/df", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{
			"Images":[
				{"RepoTags":["<none>:<none>"],"Size":1000,"Containers":0},
				{"RepoTags":["alpine:latest"],"Size":500,"Containers":1}
			],
			"Containers":[
				{"State":"running","SizeRw":100},
				{"State":"exited","SizeRw":50}
			],
			"Volumes":[{"UsageData":{"Size":300,"RefCount":0}}],
			"BuildCache":[{"Size":2000,"InUse":false},{"Size":500,"InUse":true}]
		}`))
	})
	mux.HandleFunc("POST /images/prune", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"SpaceReclaimed":1000,"ImagesDeleted":[{"Deleted":"sha256:abc"}]}`))
	})
	srv := &http.Server{Handler: mux}
	go srv.Serve(ln)
	defer srv.Close()

	dc := NewClient(sock)
	audit := dc.AuditDiskUsage(context.Background())
	if !audit.Reachable || audit.Version != "27.5.1" {
		t.Fatalf("unexpected audit: %+v", audit)
	}
	if audit.DanglingImagesCount != 1 || audit.DanglingImagesBytes != 1000 {
		t.Fatalf("unexpected dangling stats: %+v", audit)
	}
	if audit.StoppedContainers != 1 || audit.UnusedVolumesCount != 1 || audit.BuildCacheReclaim != 2000 {
		t.Fatalf("unexpected breakdown: %+v", audit)
	}

	// Refuse unconfirmed prune
	if _, err := dc.Prune(context.Background(), model.DockerPruneRequest{Target: "dangling_images", ConfirmAccepted: false}); err == nil {
		t.Fatal("expected unconfirmed prune to fail")
	}

	res, err := dc.Prune(context.Background(), model.DockerPruneRequest{Target: "dangling_images", ConfirmAccepted: true})
	if err != nil {
		t.Fatalf("prune failed: %v", err)
	}
	if res.SpaceReclaimed != 1000 || res.ItemsDeleted != 1 {
		t.Fatalf("unexpected prune result: %+v", res)
	}
}
