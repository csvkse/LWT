package wrapper

import (
	"strings"
	"testing"

	"linuxwebtool.local/remote-build/internal/model"
)

func TestIsDockerBuildCommand(t *testing.T) {
	for _, yes := range []string{"docker build -t app .", "docker buildx build --load .", "docker compose build"} {
		if !IsDockerBuildCommand(yes) {
			t.Fatalf("expected true for %q", yes)
		}
	}
	for _, no := range []string{"go build ./...", "dotnet publish -c Release"} {
		if IsDockerBuildCommand(no) {
			t.Fatalf("expected false for %q", no)
		}
	}
}

func TestGcAndCancelDockerOptions(t *testing.T) {
	gc := GcScriptWithDocker("/var/lib/lwt-build", 5, 7, false, DockerGcOptions{
		Enabled:       true,
		KeepStorageMB: 2048,
		PruneDangling: true,
	})
	if !strings.Contains(gc, "docker builder prune -f --keep-storage=2048m") || !strings.Contains(gc, "docker image prune -f") {
		t.Fatalf("missing docker prune commands in gc script:\n%s", gc)
	}
	dry := GcScriptWithDocker("/var/lib/lwt-build", 5, 7, true, DockerGcOptions{Enabled: true, KeepStorageMB: 2048, PruneDangling: true})
	if strings.Contains(dry, "docker builder prune") {
		t.Fatalf("dryrun must never execute destructive prune")
	}
	cancel := CancelScriptWithGrace("/var/lib/lwt-build/p/jobs/1", 12)
	if !strings.Contains(cancel, "-lt 12") || !strings.Contains(cancel, "kill -INT") {
		t.Fatalf("expected 12s grace and SIGINT escalation:\n%s", cancel)
	}
	launch := LaunchScript(
		model.BuildJob{ID: "j1", RemoteWorkspaceDir: "/var/lib/lwt-build/p", RemoteJobDir: "/var/lib/lwt-build/p/jobs/j1"},
		model.ProjectConfig{ID: "p", BuildCommand: "docker build -t demo ."},
		CacheEnvForPreset(model.CacheDockerBuildKit, "/var/lib/lwt-build/p/cache", nil),
		nil,
	)
	if !strings.Contains(launch, "LWT_DOCKER_IMAGE_ID_FILE") || !strings.Contains(launch, "trap on_cancel TERM INT") {
		t.Fatalf("missing signal trap or image iid env in launch script")
	}
	if strings.Contains(launch, "$JOBDIR") {
		t.Fatalf("launch script must not contain $JOBDIR typo (must use $JOB_DIR):\n%s", launch)
	}
	if !strings.Contains(launch, "set -eu") || !strings.Contains(launch, "export LWT_OUT_DIR=\"$OUT\"") || !strings.Contains(launch, "export LWT_JOB_DIR=\"$JOB_DIR\"") {
		t.Fatalf("launch script missing set -eu or LWT_OUT_DIR/LWT_JOB_DIR exports:\n%s", launch)
	}
	gcPin := GcScriptWithDocker("/var/lib/lwt-build", 5, 7, false, DockerGcOptions{
		PinnedJobIDs: []string{"rb-pinned-1"},
	})
	if !strings.Contains(gcPin, "'rb-pinned-1') echo \"SKIP_PINNED") {
		t.Fatalf("expected pinned job guard in gc script:\n%s", gcPin)
	}
	execScr := ArtifactExecScript(model.BuildJob{
		ID:                 "rb-1",
		RemoteWorkspaceDir: "/var/lib/lwt-build/p",
		RemoteJobDir:       "/var/lib/lwt-build/p/jobs/rb-1",
	}, "ls -la \"$LWT_ARTIFACT_DIR\"", map[string]string{"ENV_NAME": "staging"})
	if !strings.Contains(execScr, "LWT_ARTIFACT_DIR") || !strings.Contains(execScr, "LWT_OUT_DIR") || !strings.Contains(execScr, "export ENV_NAME='staging'") {
		t.Fatalf("missing env vars in artifact exec script:\n%s", execScr)
	}
	gitSync := GitSyncRemoteScript("/var/lib/lwt-build/p", "https://example.com/repo.git", "main", "tok-placeholder", true)
	if !strings.Contains(gitSync, "GIT_ASKPASS") || !strings.Contains(gitSync, "trap 'rm -f \"$ASKPASS\"'") || !strings.Contains(gitSync, "git -C \"$REPO\" clean -ffdx") {
		t.Fatalf("missing ephemeral GIT_ASKPASS or clean checkout:\n%s", gitSync)
	}
	gitPatch := GitApplyPatchScript("/var/lib/lwt-build/p", "https://example.com/repo.git", "abc1234", "/tmp/p.diff", "", "")
	if !strings.Contains(gitPatch, "git -C \"$REPO\" apply --binary") || !strings.Contains(gitPatch, "cat-file -e") {
		t.Fatalf("missing binary apply or commit verify:\n%s", gitPatch)
	}
	gitBundle := GitBundleExtractScript("/var/lib/lwt-build/p", "/tmp/s.bundle")
	if !strings.Contains(gitBundle, "ERR_NO_GIT=1") || !strings.Contains(gitBundle, "clean -ffdx") {
		t.Fatalf("missing git check or clean in bundle script:\n%s", gitBundle)
	}
	if high, _ := IsHighRiskDeployCommand("docker push ghcr.io/org/app:1"); !high {
		t.Fatalf("expected docker push to be classified high-risk")
	}
	if high, _ := IsHighRiskDeployCommand("ls -la"); high {
		t.Fatalf("expected ls -la to be classified low-risk")
	}
	dbg := DebugStartScript("/var/lib/lwt-build/p/debug/s1", "/var/lib/lwt-build/p/jobs/j1/out", "dlv exec --headless --listen=127.0.0.1:2345 ./app")
	if !strings.Contains(dbg, "setsid") || !strings.Contains(dbg, "127.0.0.1:2345") {
		t.Fatalf("unexpected debug start script:\n%s", dbg)
	}
	dbgStop := DebugStopScript("/var/lib/lwt-build/p/debug/s1")
	if !strings.Contains(dbgStop, "kill -TERM") || !strings.Contains(dbgStop, "rm -rf") {
		t.Fatalf("unexpected debug stop script:\n%s", dbgStop)
	}
	dt := DirectTarExtractScript("/var/lib/lwt-build/p", "/var/lib/lwt-build/p/direct-1.tar.gz")
	if !strings.Contains(dt, "set -eu") || !strings.Contains(dt, "mv -f \"$SRC\" \"$OLD\"") || !strings.Contains(dt, "mv -f \"$STAGE\" \"$SRC\"") || !strings.Contains(dt, "rm -rf \"$OLD\"") {
		t.Fatalf("expected atomic src swap in DirectTarExtractScript:\n%s", dt)
	}
	if !strings.Contains(launch, "export LWT_JOB_ID='j1'") || !strings.Contains(launch, "export LWT_DOCKER_LABEL_ARGS=\"--label lwt.rb.job=$LWT_JOB_ID\"") || !strings.Contains(launch, "cleanup_docker_job") {
		t.Fatalf("expected docker job label & cancel cleanup in LaunchScript:\n%s", launch)
	}
	cancelJob := CancelScriptWithJobID("/var/lib/lwt-build/p/jobs/j1", "rb-test-1", 5)
	if !strings.Contains(cancelJob, "label=lwt.rb.job=rb-test-1") || !strings.Contains(cancelJob, "docker stop -t 5") {
		t.Fatalf("expected labelled docker cleanup in CancelScriptWithJobID:\n%s", cancelJob)
	}
	dotnetEnv := CacheEnvForPreset(model.CacheDotNet, "/var/lib/lwt-build/p/cache", nil)
	if dotnetEnv["DOTNET_CLI_TELEMETRY_OPTOUT"] != "1" || dotnetEnv["DOTNET_GENERATE_ASPNET_CERTIFICATE"] != "0" {
		t.Fatalf("expected dotnet telemetry & dev-cert disabled in CacheDotNet: %+v", dotnetEnv)
	}
	pf := PreflightScript("/var/lib/lwt-build")
	if !strings.Contains(pf, "OS_ID=") || !strings.Contains(pf, "LIBC=") || !strings.Contains(pf, "ANDROID_SDK=") {
		t.Fatalf("expected OS_ID/LIBC/ANDROID_SDK probing in PreflightScript:\n%s", pf)
	}
}
