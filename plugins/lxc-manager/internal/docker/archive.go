package docker

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path"
	"strings"
	"time"

	"lwt/lxc-manager/internal/driver"
	"lwt/lxc-manager/internal/engine"
	"lwt/lxc-manager/internal/incus"
)

// ArchiveManifest is written into exported Docker-VM tar.gz archives.
type ArchiveManifest struct {
	Version    string            `json:"version"`
	ExportedAt string            `json:"exportedAt"`
	Backend    engine.BackendID  `json:"backend"`
	Name       string            `json:"name"`
	Image      string            `json:"image"`
	Env        []string          `json:"env,omitempty"`
	Labels     map[string]string `json:"labels,omitempty"`
	NanoCpus   int64             `json:"nanoCpus,omitempty"`
	Memory     int64             `json:"memory,omitempty"`
}

// ValidateTarPath rejects path traversal ("..") and absolute paths inside imported archives.
func ValidateTarPath(name string) error {
	clean := path.Clean(strings.ReplaceAll(name, "\\", "/"))
	if strings.HasPrefix(clean, "/") || clean == ".." || strings.HasPrefix(clean, "../") {
		return fmt.Errorf("unsafe archive entry path %q", name)
	}
	return nil
}

// ExportInstance streams a tar.gz archive containing the verified VM's metadata manifest.
func (d *DockerVMDriver) ExportInstance(ctx context.Context, name string, w io.Writer, _ driver.ExportOptions) error {
	inspect, err := d.assertOwned(ctx, name, "")
	if err != nil {
		return err
	}
	manifest := ArchiveManifest{
		Version:    "1.0",
		ExportedAt: time.Now().UTC().Format(time.RFC3339),
		Backend:    engine.BackendDockerVM,
		Name:       name,
		Image:      inspect.Config.Image,
		Env:        inspect.Config.Env,
		Labels:     inspect.Config.Labels,
		NanoCpus:   inspect.HostConfig.NanoCpus,
		Memory:     inspect.HostConfig.Memory,
	}
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}

	gz := gzip.NewWriter(w)
	defer gz.Close()
	tw := tar.NewWriter(gz)
	defer tw.Close()

	hdr := &tar.Header{
		Name:    "manifest.json",
		Mode:    0644,
		Size:    int64(len(data)),
		ModTime: time.Now().UTC(),
	}
	if err := tw.WriteHeader(hdr); err != nil {
		return err
	}
	_, err = tw.Write(data)
	return err
}

// ImportInstance validates a tar.gz archive against path traversal and recreates the VM container.
func (d *DockerVMDriver) ImportInstance(ctx context.Context, req driver.ImportRequest, r io.Reader) (*incus.InstanceInfo, error) {
	gz, err := gzip.NewReader(r)
	if err != nil {
		return nil, fmt.Errorf("invalid gzip archive: %w", err)
	}
	defer gz.Close()

	tr := tar.NewReader(gz)
	var manifest *ArchiveManifest
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("corrupt tar archive: %w", err)
		}
		if err := ValidateTarPath(hdr.Name); err != nil {
			return nil, err
		}
		if path.Clean(hdr.Name) == "manifest.json" {
			data, err := io.ReadAll(io.LimitReader(tr, 1024*1024))
			if err != nil {
				return nil, err
			}
			var m ArchiveManifest
			if err := json.Unmarshal(data, &m); err != nil {
				return nil, fmt.Errorf("invalid manifest.json: %w", err)
			}
			manifest = &m
		}
	}
	if manifest == nil {
		return nil, errors.New("archive missing manifest.json")
	}

	name := req.NewName
	if name == "" {
		name = manifest.Name
	}
	if err := engine.ValidateName(name); err != nil {
		return nil, err
	}

	cpu := int(manifest.NanoCpus / 1_000_000_000)
	if cpu < 1 {
		cpu = 1
	}
	memMiB := int(manifest.Memory/(1024*1024)) - 512
	if memMiB < 1024 {
		memMiB = 1024
	}
	spec := incus.InstanceSpec{
		Name:             name,
		ImageFingerprint: manifest.Image,
		CPU:              cpu,
		MemoryMiB:        memMiB,
		DiskGiB:          20,
	}
	if _, err := d.CreateOwned(ctx, spec, "import-"+name); err != nil {
		return nil, err
	}
	return &incus.InstanceInfo{
		Name:   name,
		Status: "Stopped",
	}, nil
}
