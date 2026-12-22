package runner

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"linuxwebtool.local/remote-build/internal/model"
)

// SummarizeResourcesNDJSON aggregates a per-job resources.ndjson sample stream.
// Malformed or blank lines are skipped; an empty or fully invalid stream yields
// an unavailable summary rather than an error.
func SummarizeResourcesNDJSON(raw string) *model.ResourceSummary {
	summary := &model.ResourceSummary{}
	var count int
	var firstDisk int64
	var lastDisk int64
	var maxRead, maxWrite int64

	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		var sample model.ResourceSample
		if err := json.Unmarshal([]byte(trimmed), &sample); err != nil {
			continue
		}
		if count == 0 {
			firstDisk = sample.DiskFreeMB
		}
		lastDisk = sample.DiskFreeMB
		count++

		if sample.CPUPct > summary.CPU.PeakUtilizationPct {
			summary.CPU.PeakUtilizationPct = sample.CPUPct
		}
		if sample.Load1 > summary.CPU.Load1Peak {
			summary.CPU.Load1Peak = sample.Load1
		}
		if sample.MemUsedMB > summary.Memory.PeakUsedMB {
			summary.Memory.PeakUsedMB = sample.MemUsedMB
		}
		if sample.MemAvailMB > summary.Memory.PeakAvailableMB {
			summary.Memory.PeakAvailableMB = sample.MemAvailMB
		}
		if sample.IOReadBytes > maxRead {
			maxRead = sample.IOReadBytes
		}
		if sample.IOWriteBytes > maxWrite {
			maxWrite = sample.IOWriteBytes
		}
	}

	if count == 0 {
		summary.Available = false
		summary.Note = "no resource samples"
		return summary
	}

	summary.Available = true
	summary.Disk.FreeMBStart = firstDisk
	summary.Disk.FreeMBEnd = lastDisk
	summary.Disk.ReadBytes = maxRead
	summary.Disk.WriteBytes = maxWrite
	summary.Note = fmt.Sprintf("samples=%d", count)
	return summary
}

var (
	auditBearerPat   = regexp.MustCompile(`(?i)(bearer\s+)[A-Za-z0-9._\-]+`)
	auditSkPat       = regexp.MustCompile(`\bsk-[A-Za-z0-9_\-]{6,}`)
	auditPrivateKey  = regexp.MustCompile(`-----BEGIN [A-Z ]*PRIVATE KEY-----`) // security-gate:ignore SEC-PRIVATE-KEY reason=redaction-detector-regex
	auditSecretKVPat = regexp.MustCompile(`(?i)\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*[^\s|,;]+`)
)

// redactAuditText removes common credential shapes from free-form audit metadata.
func redactAuditText(s string) string {
	if s == "" {
		return s
	}
	s = auditPrivateKey.ReplaceAllString(s, "[REDACTED_PRIVATE_KEY]")
	s = auditBearerPat.ReplaceAllString(s, "${1}[REDACTED]")
	s = auditSkPat.ReplaceAllString(s, "[REDACTED]")
	s = auditSecretKVPat.ReplaceAllString(s, "${1}=[REDACTED]")
	return s
}

func parseToolchainAudit(toolchain string) map[string]string {
	toolchain = strings.TrimSpace(toolchain)
	if toolchain == "" {
		return nil
	}
	tools := make(map[string]string)
	for _, part := range strings.Split(toolchain, "|") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), ":")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = redactAuditText(strings.TrimSpace(v))
		if k == "" || v == "" {
			continue
		}
		tools[k] = v
	}
	if len(tools) == 0 {
		return nil
	}
	return tools
}

// BuildJobAuditRecord maps a terminal BuildJob into a self-contained audit record.
// It never copies build/test commands, environment variable maps, or error summaries.
func BuildJobAuditRecord(job *model.BuildJob, resSummary *model.ResourceSummary, logMeta *model.BuildLogAuditMeta) *model.BuildAuditRecord {
	if job == nil {
		return nil
	}

	var byPhase map[string]int64
	if len(job.DurationByPhase) > 0 {
		byPhase = make(map[string]int64, len(job.DurationByPhase))
		for k, v := range job.DurationByPhase {
			byPhase[k] = v
		}
	}

	rec := &model.BuildAuditRecord{
		SchemaVersion: 1,
		JobID:         job.ID,
		ProjectID:     job.ProjectID,
		HostID:        job.HostID,
		State:         job.State,
		ExitCode:      job.ExitCode,
		ErrorClass:    redactAuditText(job.ErrorClass),
		StartedAt:     job.StartedAt,
		FinishedAt:    job.FinishedAt,
		DurationMs: model.BuildAuditTiming{
			Total:   job.TotalElapsedMs,
			ByPhase: byPhase,
		},
		Source: model.BuildAuditSource{
			GitCommit:    job.GitCommit,
			GitBranch:    job.GitBranch,
			GitDirty:     job.GitDirty,
			SourceDigest: job.SourceDigest,
			SourceFiles:  job.SourceFiles,
			SourceBytes:  job.SourceBytes,
		},
		Environment: model.BuildAuditEnvironment{
			Tools: parseToolchainAudit(job.ToolchainInfo),
		},
		Resources: resSummary,
		Logs:      logMeta,
	}

	for _, a := range job.Artifacts {
		rec.Artifacts = append(rec.Artifacts, model.BuildAuditArtifact{
			Name:     a.Name,
			Size:     a.Size,
			SHA256:   a.SHA256,
			Exists:   true,
			Verified: strings.TrimSpace(a.SHA256) != "",
		})
	}

	configured := strings.TrimSpace(job.TestCommand) != ""
	rec.Tests = model.BuildAuditTests{
		Configured: configured,
		ElapsedMs:  int64(job.TestElapsedMs),
	}
	if configured && job.State == model.StateSucceeded {
		rec.Tests.ExitCode = 0
		rec.Tests.Passed = true
	}

	var missing []string
	if job.FinishedAt == nil {
		missing = append(missing, "finishedAt")
	}
	if job.StartedAt == nil {
		missing = append(missing, "startedAt")
	}
	var warnings []string
	if rec.JobID == "" {
		missing = append(missing, "jobId")
	}
	if resSummary != nil && !resSummary.Available {
		warnings = append(warnings, "resources_unavailable")
	}
	if logMeta == nil {
		warnings = append(warnings, "log_meta_unavailable")
	}

	status := "complete"
	if len(missing) > 0 {
		status = "partial"
	}
	rec.Audit = model.BuildAuditAccuracy{
		Status:        status,
		Degraded:      len(missing) > 0 || rec.JobID == "",
		MissingFields: missing,
		Warnings:      warnings,
	}
	return rec
}
