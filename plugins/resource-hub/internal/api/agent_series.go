package api

import (
	"crypto/sha256"
	"fmt"
	"strings"
	"time"
)

const agentTextLimit = 1 << 20

// The library owns all paths. A topic references a bounded, ordered set of
// registered files, so the same snapshot and citation line numbers are stable.
func (a *agentHub) input(req agentRequest) (string, string) {
	in := req.Input
	switch in.Kind {
	case "library-text":
		if len(in.FileIDs) == 0 && in.Title == "" {
			return a.readText(in.FileID)
		}
	case "topic":
		if in.FileID != "" || len(in.FileIDs) < 2 || len(in.FileIDs) > 20 || strings.TrimSpace(in.Title) == "" || len(in.Title) > 240 {
			return "", ""
		}
		var b strings.Builder
		fmt.Fprintf(&b, "专题：%s\n", in.Title)
		seen := map[string]bool{}
		for i, id := range in.FileIDs {
			if seen[id] || strings.ContainsAny(id, "\r\n") {
				return "", ""
			}
			seen[id] = true
			text, d := a.readText(id)
			if d == "" {
				return "", ""
			}
			fmt.Fprintf(&b, "\n【来源 %d · %s】\n%s\n", i+1, id, text)
			if b.Len() > agentTextLimit {
				return "", ""
			}
		}
		return b.String(), fmt.Sprintf("%x", sha256.Sum256([]byte(b.String())))
	}
	return "", ""
}

func (req agentRequest) validSeries() bool {
	if req.RepeatHours == 0 && req.RepeatCount == 0 {
		return true
	}
	return req.RunAt != "" && req.RepeatCount >= 2 && req.RepeatCount <= 30 && req.RepeatHours >= 24 && req.RepeatHours <= 720
}

// Each child has a deterministic ID. Recovering a completed parent after a
// restart cannot create another execution for an already materialized slot.
func (a *agentHub) scheduleNext(parent *agentJob) {
	if parent.RepeatCount < 2 || (parent.State != "succeeded" && parent.State != "skipped") {
		return
	}
	id := fmt.Sprintf("agent-%x", sha256.Sum256([]byte("next:"+parent.ID)))
	for _, old := range a.jobs {
		if old.ID == id {
			return
		}
	}
	due, e := time.Parse(time.RFC3339, parent.RunAt)
	if e != nil || parent.RepeatHours < 24 || parent.RepeatHours > 720 {
		return
	}
	step := time.Duration(parent.RepeatHours) * time.Hour
	req := parent.agentRequest
	due = due.Add(step)
	req.RepeatCount--
	// Coalesce missed intervals. Never launch a backlog of chargeable runs.
	for req.RepeatCount > 1 && due.Add(step).Before(time.Now()) {
		due = due.Add(step)
		req.RepeatCount--
	}
	req.RunAt = due.UTC().Format(time.RFC3339)
	req.Key = "next:" + parent.ID
	req.Pin = ""
	child := &agentJob{agentRequest: req, ID: id, State: "queued", Previous: parent.ID, Created: time.Now().UTC(), Snapshot: parent.Snapshot, Assets: parent.Assets, Digest: parent.Digest}
	if a.save(child) == nil {
		a.jobs = append(a.jobs, child)
	}
}
