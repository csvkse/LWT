package fsm

import (
	"path/filepath"
	"sort"
	"strings"
	"time"

	"lwt/disk-explorer/internal/model"
)

const (
	maxDirectoryEntries = 1500
	maxSnapshotEntries  = 24000
	publicationInterval = 250 * time.Millisecond
)

type directoryPage struct {
	node      model.FolderNode
	children  []model.FolderNode
	complete  bool
	truncated bool
	version   uint64
}

type DirectoryResult struct {
	SnapshotID  string            `json:"snapshotId"`
	Revision    uint64            `json:"revision"`
	PageVersion uint64            `json:"pageVersion"`
	Status      model.TaskStatus  `json:"status"`
	State       string            `json:"state"`
	Node        *model.FolderNode `json:"node,omitempty"`
	Truncated   bool              `json:"truncated,omitempty"`
	HasMore     bool              `json:"hasMore,omitempty"`
}

func shallowNode(source *model.FolderNode) model.FolderNode {
	node := *source
	node.Children = nil
	node.UnrankedItems = nil
	return node
}

// publishDirectory copies one level while the scanner still owns its tree.
func (t *Task) publishDirectory(node *model.FolderNode, complete bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.isTerminated {
		return
	}
	old, exists := t.directories[node.Path]
	budget := maxSnapshotEntries - t.pageCost + len(old.children)
	if !exists {
		budget--
	}
	if budget < 0 {
		return
	}
	count := min(len(node.Children), maxDirectoryEntries, budget)
	page := directoryPage{
		node: shallowNode(node), children: make([]model.FolderNode, 0, count),
		complete: complete, truncated: count < len(node.Children),
	}
	for _, child := range node.Children[:count] {
		page.children = append(page.children, shallowNode(child))
	}
	if !exists {
		t.pageCost++
	}
	t.pageCost += count - len(old.children)
	t.Progress.Revision++
	page.version = t.Progress.Revision
	t.directories[node.Path] = page
	if t.lastPublication.IsZero() || time.Since(t.lastPublication) >= publicationInterval {
		t.lastPublication = time.Now()
		t.broadcast(t.Progress)
	}
}

func (t *Task) Directory(path, filter string, offset, limit int) DirectoryResult {
	t.mu.RLock()
	defer t.mu.RUnlock()
	result := DirectoryResult{SnapshotID: t.snapshotID, Revision: t.Progress.Revision, Status: t.Status, State: "pending"}
	root := filepath.Clean(t.Request.Path)
	if !filepath.IsAbs(path) {
		path = filepath.Join(root, path)
	}
	path = filepath.Clean(path)
	rel, err := filepath.Rel(root, path)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		result.State = "outside"
		return result
	}
	page, ok := t.directories[path]
	if !ok {
		parent, listed := t.directories[filepath.Dir(path)]
		if listed && !parent.truncated && !parent.node.Partial {
			found := false
			for _, child := range parent.children {
				if child.Path == path && child.IsDir {
					found = true
					break
				}
			}
			if !found {
				result.State = "missing"
				return result
			}
		}
		if t.isTerminated {
			result.State = "unavailable"
		}
		return result
	}
	result.State = "partial"
	if page.complete && !page.node.Partial {
		result.State = "complete"
	}
	result.Truncated = page.truncated
	result.PageVersion = page.version
	node := page.node
	filter = strings.ToLower(filter)
	for _, child := range page.children {
		if published, exists := t.directories[child.Path]; child.IsDir && exists {
			result.PageVersion = max(result.PageVersion, published.version)
			child = published.node
			child.Partial = !published.complete || child.Partial
		}
		if !page.complete && child.IsDir {
			node.SizeBytes += child.SizeBytes
		}
		if page.complete && node.SizeBytes > 0 {
			child.Percent = 100 * float64(child.SizeBytes) / float64(node.SizeBytes)
		}
		if filter == "" || strings.Contains(strings.ToLower(child.Name), filter) {
			node.Children = append(node.Children, &child)
		}
	}
	sort.Slice(node.Children, func(i, j int) bool {
		a, b := node.Children[i], node.Children[j]
		if a.SizeBytes == b.SizeBytes {
			return a.Name < b.Name
		}
		return a.SizeBytes > b.SizeBytes
	})
	start := min(offset, len(node.Children))
	end := start + min(limit, len(node.Children)-start)
	result.HasMore = end < len(node.Children)
	node.Children = node.Children[start:end]
	result.Node = &node
	return result
}
