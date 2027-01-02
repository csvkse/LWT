package docker

import (
	"context"
	"strings"

	"lwt/lxc-manager/internal/engine"
)

// OrphanResource represents a managed Docker-VM container not tracked in the active job store.
type OrphanResource struct {
	Name        string `json:"name"`
	ContainerID string `json:"containerId"`
	State       string `json:"state"`
	JobID       string `json:"jobId"`
	Reason      string `json:"reason"`
}

// ListOrphans scans lwt-managed Docker-VM containers and flags those whose job IDs are unknown.
func (d *DockerVMDriver) ListOrphans(ctx context.Context, knownJobs map[string]bool) ([]OrphanResource, error) {
	containers, err := d.Client.ListManagedContainers(ctx, map[string]string{
		LabelManaged: "true",
		LabelPlugin:  "lxc-manager",
		LabelDriver:  string(engine.BackendDockerVM),
	})
	if err != nil {
		return nil, err
	}
	orphans := make([]OrphanResource, 0)
	for _, c := range containers {
		if !isOwnedContainer(c.Labels, "") {
			continue
		}
		jobID := c.Labels[LabelJob]
		if knownJobs != nil && knownJobs[jobID] {
			continue
		}
		name := c.Labels[LabelInstance]
		if name == "" && len(c.Names) > 0 {
			name = strings.TrimPrefix(strings.TrimPrefix(c.Names[0], "/"), "lwt-vm-")
		}
		orphans = append(orphans, OrphanResource{
			Name:        name,
			ContainerID: c.ID,
			State:       c.State,
			JobID:       jobID,
			Reason:      "container has lwt.managed=true but no active job record",
		})
	}
	return orphans, nil
}

// CleanupOrphan safely removes an orphaned lwt-managed VM container and its dedicated volume.
func (d *DockerVMDriver) CleanupOrphan(ctx context.Context, name string, force bool) error {
	return d.DeleteInstance(ctx, name, force)
}
