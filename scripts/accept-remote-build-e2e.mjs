#!/usr/bin/env node
/**
 * remote-build 跨平台端到端验收脚本（复用 hot-update-bundle.mjs 的 parseEnvFile，零第三方依赖）。
 *
 * 覆盖范围：
 *  1. 最小权限 Agent API Key 正向访问（/plugins/remote-build/* + /mcp remote_build_*）与负向 403 越权拦截
 *  2. lwt-rb probe 远端探测（git / 磁盘余量）
 *  3. 非法 --mode 与非 Git 目录（git_patch）硬拦截 (exit=2)
 *  4. direct_tar（非 Git 单向模式）：默认排除 node_modules、硬拦截 .env.local、sourceDigest 溯源、remote_only 洁净
 *  5. direct_tar 第 2 轮原子替换 src/：本地删除文件后远端无残留
 *  6. pin / unpin 显式布尔返回（pinned: true / false）
 *  7. git_patch（WIP diff + 未跟踪 + 敏感拦截 + exec 读取 $LWT_OUT_DIR）
 *  8. git_remote 故意失败（exit=42，单 JSON 无穿透，errorClass=compile_error，logs --errors-only）
 *  9. gc dry-run（无 OSC 133 / ANSI 转义残留）+ 内层 Docker $LWT_DOCKER_LABEL_ARGS 取消自动回收 + 远端根目录洁净
 *
 * 用法：
 *   node scripts/accept-remote-build-e2e.mjs --env env/.env.prodfordev.71 --agent-env env/.env.prodfordev.71.agent
 *   node scripts/accept-remote-build-e2e.mjs --env env/.env.prodfordev.71 --agent-env env/.env.prodfordev.71.agent --dry-run
 *   可选：--skip-docker --remote-base /var/lib/lwt-rb-qa-custom --lwt-rb plugins/remote-build/lwt-rb
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEnvFile } from './hot-update-bundle.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function stripAnsiOsc(s) {
  return String(s || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .trim();
}

function parseArgs(argv) {
  const opts = {
    envFile: '',
    agentEnvFile: '',
    lwtRb: path.join(REPO_ROOT, 'plugins', 'remote-build', 'lwt-rb'),
    remoteBase: '',
    skipDocker: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--env') opts.envFile = argv[++i];
    else if (a === '--agent-env') opts.agentEnvFile = argv[++i];
    else if (a === '--lwt-rb') opts.lwtRb = path.resolve(argv[++i]);
    else if (a === '--remote-base') opts.remoteBase = argv[++i];
    else if (a === '--skip-docker') opts.skipDocker = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') {
      console.log('用法: node scripts/accept-remote-build-e2e.mjs --env <deploy-env> --agent-env <agent-env> [--dry-run] [--skip-docker]');
      process.exit(0);
    }
  }
  return opts;
}

function check(label, cond, detail = '') {
  if (!cond) throw new Error(`[FAIL] ${label}${detail ? `: ${detail}` : ''}`);
  console.log(`[PASS] ${label}${detail ? `: ${detail}` : ''}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.envFile || !opts.agentEnvFile) {
    throw new Error('必须指定 --env <deploy-env> 与 --agent-env <agent-env>');
  }
  const devEnvPath = path.resolve(REPO_ROOT, opts.envFile);
  const agentEnvPath = path.resolve(REPO_ROOT, opts.agentEnvFile);
  if (!fs.existsSync(devEnvPath)) throw new Error(`环境文件不存在: ${devEnvPath}`);
  if (!fs.existsSync(agentEnvPath)) throw new Error(`Agent 环境文件不存在: ${agentEnvPath}`);
  if (!fs.existsSync(opts.lwtRb)) throw new Error(`lwt-rb 二进制不存在: ${opts.lwtRb}`);

  const devEnv = parseEnvFile(fs.readFileSync(devEnvPath, 'utf8'));
  const agentEnv = parseEnvFile(fs.readFileSync(agentEnvPath, 'utf8'));
  if (!agentEnv.LWT_URL || !agentEnv.LWT_API_KEY) {
    throw new Error(`${agentEnvPath} 缺少 LWT_URL 或 LWT_API_KEY`);
  }
  if (!devEnv.DEPLOY_HOST || !devEnv._PRIVATE_KEY) {
    throw new Error(`${devEnvPath} 缺少 DEPLOY_HOST 或 SSH 私钥`);
  }

  const baseUrl = agentEnv.LWT_URL.replace(/\/+$/, '');
  const stamp = Date.now().toString(36);
  const remoteBase = opts.remoteBase || `/var/lib/lwt-rb-qa-e2e-${stamp}`;
  if (opts.dryRun) {
    console.log(`[DryRun] 参数与文件校验通过: url=${baseUrl}, host=${devEnv.DEPLOY_HOST}, remoteBase=${remoteBase}, skipDocker=${opts.skipDocker}`);
    return;
  }

  const apiKey = agentEnv.LWT_API_KEY;
  const apiHeaders = { 'X-Api-Key': apiKey, 'Content-Type': 'application/json' };
  const sshHost = devEnv.DEPLOY_HOST;
  const sshPort = String(devEnv.DEPLOY_PORT || '22');
  const sshUser = devEnv.DEPLOY_USER || 'root';
  const keyPath = path.join(os.tmpdir(), `lwt-rb-e2e-key-${process.pid}`);
  fs.writeFileSync(keyPath, devEnv._PRIVATE_KEY, { mode: 0o600 });
  const sshOpts = ['-i', keyPath, '-p', sshPort, '-o', 'StrictHostKeyChecking=no', '-o', 'ConnectTimeout=10', `${sshUser}@${sshHost}`];

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-rb-e2e-'));
  const nonGitDir = path.join(tmpRoot, 'nongit');
  const gitDir = path.join(tmpRoot, 'gitrepo');
  const bundlePath = path.join(tmpRoot, 'repo.bundle');
  const remoteBare = `${remoteBase}/origin.git`;

  const hostId = `qa-e2e-host-${stamp}`;
  const projDT = `qa-e2e-dt-${stamp}`;
  const projGit = `qa-e2e-git-${stamp}`;
  const projFail = `qa-e2e-fail-${stamp}`;
  const projDocker = `qa-e2e-dk-${stamp}`;

  const runRb = (args, { allowFail = false } = {}) => {
    const r = spawnSync(opts.lwtRb, args, {
      env: { ...process.env, LWT_URL: baseUrl, LWT_API_KEY: apiKey },
      encoding: 'utf8',
    });
    if (r.status !== 0 && !allowFail) {
      throw new Error(`lwt-rb ${args.join(' ')} failed (${r.status}): ${r.stderr}\n${r.stdout}`);
    }
    return r;
  };

  const rbJson = async (method, p, body) => {
    const res = await fetch(`${baseUrl}/plugins/remote-build${p}`, {
      method,
      headers: apiHeaders,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: res.status, ok: res.ok, text, json };
  };

  try {
    // 1. Scoped API Key positive & negative scope checks + MCP tools/list
    for (const p of ['/health', '/api/capabilities', '/api/hosts', '/api/projects', '/api/debug/sessions']) {
      const r = await rbJson('GET', p);
      check(`API key positive ${p}`, r.ok, `HTTP ${r.status}`);
    }
    for (const p of ['/api/Plugins', '/api/ApiKeys', '/plugins/ai-gateway/health']) {
      const r = await fetch(`${baseUrl}${p}`, { headers: { 'X-Api-Key': apiKey } });
      check(`API key scope deny ${p}`, r.status === 403, `HTTP ${r.status}`);
    }
    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...apiHeaders, Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'rb-e2e', method: 'tools/list', params: {} }),
    });
    const mcpText = await mcpRes.text();
    const mcpNames = [...new Set([...mcpText.matchAll(/"name":"([a-z0-9_]+)"/g)].map((m) => m[1]))];
    const rbTools = mcpNames.filter((n) => n.startsWith('remote_build_'));
    const otherTools = mcpNames.filter((n) => !n.startsWith('remote_build_'));
    check('MCP tools/list scoped to remote_build_*', mcpRes.ok && rbTools.length === 13 && otherTools.length === 0, `rb=${rbTools.length} other=${otherTools.length}`);

    // Prepare local fixtures (non-Git dir + Git repo + remote bare origin)
    fs.mkdirSync(path.join(nonGitDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(nonGitDir, 'node_modules', 'pkg', 'x.js'), 'ignored\n');
    fs.writeFileSync(path.join(nonGitDir, '.env.local'), 'FAKE_TOKEN=not-real\n');
    fs.writeFileSync(path.join(nonGitDir, 'delete_me.txt'), 'present-run-1\n');
    fs.writeFileSync(path.join(nonGitDir, 'main.sh'), '#!/bin/sh\necho "dt-ok"\n', { mode: 0o755 });

    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'main.sh'), '#!/bin/sh\necho "hello-base"\n', { mode: 0o755 });
    execFileSync('git', ['-C', gitDir, 'init', '-b', 'main'], { stdio: 'ignore' });
    execFileSync('git', ['-C', gitDir, 'config', 'user.email', 'qa@example.invalid']);
    execFileSync('git', ['-C', gitDir, 'config', 'user.name', 'QA E2E']);
    execFileSync('git', ['-C', gitDir, 'add', '.']);
    execFileSync('git', ['-C', gitDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', gitDir, 'bundle', 'create', bundlePath, 'main'], { stdio: 'ignore' });

    const b64Bundle = fs.readFileSync(bundlePath).toString('base64');
    const initRemote = spawnSync('bash', ['-euo', 'pipefail', '-c',
      `ssh -i "$1" -p "$2" -o StrictHostKeyChecking=no -o ConnectTimeout=10 "$3" "rm -rf ${remoteBase} && mkdir -p ${remoteBase} && base64 -d > ${remoteBase}/init.bundle && git clone --bare ${remoteBase}/init.bundle ${remoteBare} && rm -f ${remoteBase}/init.bundle"`,
      '_', keyPath, sshPort, `${sshUser}@${sshHost}`], { input: b64Bundle, encoding: 'utf8' });
    if (initRemote.status !== 0) throw new Error(`Remote bare repo init failed: ${initRemote.stderr}`);

    // Add WIP edit + untracked + fake sensitive file
    fs.writeFileSync(path.join(gitDir, 'main.sh'), '#!/bin/sh\necho "hello-wip"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(gitDir, 'extra.txt'), 'untracked-ok\n');
    fs.writeFileSync(path.join(gitDir, '.env.local'), 'FAKE_TOKEN=not-real\n');

    // Register temporary host & projects
    const hRes = await rbJson('POST', '/api/hosts', {
      id: hostId, name: 'QA E2E Host', backend: 'ssh_native',
      host: sshHost, port: Number(sshPort), user: sshUser, authType: 'key', secret: devEnv._PRIVATE_KEY,
      remoteBaseDir: remoteBase, minFreeDiskMB: 256, maxConcurrentBuilds: 1, keepLastN: 2, maxAgeDays: 7,
    });
    check('create temp host', hRes.ok, hRes.json?.id);

    await rbJson('POST', '/api/projects', {
      id: projDT, name: 'QA E2E DirectTar', sourceMode: 'direct_tar', hostId,
      buildCommand: 'sh ./main.sh > "$LWT_OUT_DIR/out.txt" && test ! -d node_modules && test ! -f .env.local && (test -f delete_me.txt && echo DEL=yes || echo DEL=no) >> "$LWT_OUT_DIR/out.txt"',
      cachePreset: 'dotnet', artifactPolicy: 'remote_only', timeoutSec: 60, silenceTimeoutSec: 30,
    });
    await rbJson('POST', '/api/projects', {
      id: projGit, name: 'QA E2E GitPatch', sourceMode: 'git_patch', gitRepoUrl: remoteBare, gitRef: 'main', hostId, ignoreMode: 'git_and_ignore',
      buildCommand: 'sh ./main.sh > "$LWT_OUT_DIR/g.txt" && cat ./extra.txt >> "$LWT_OUT_DIR/g.txt" && test ! -f .env.local && echo SEC=blocked >> "$LWT_OUT_DIR/g.txt"',
      cachePreset: 'none', artifactPolicy: 'remote_only', timeoutSec: 60, silenceTimeoutSec: 30,
    });
    await rbJson('POST', '/api/projects', {
      id: projFail, name: 'QA E2E Fail', sourceMode: 'git_remote', gitRepoUrl: remoteBare, gitRef: 'main', hostId, ignoreMode: 'git_and_ignore',
      buildCommand: 'echo "error: simulated failure" >&2 && exit 42',
      cachePreset: 'none', artifactPolicy: 'remote_only', timeoutSec: 60, silenceTimeoutSec: 30,
    });

    // 2. Probe
    const probe = JSON.parse(runRb(['probe', hostId]).stdout);
    check('lwt-rb probe', probe.reachable === true, `diskFreeMB=${probe.diskFreeMB}`);

    // 3. Invalid mode & non-Git rejection
    check('invalid --mode rejected', runRb(['build', '--project', projDT, '--mode', 'bogus'], { allowFail: true }).status === 2);
    check('non-Git rejected in git_patch', runRb(['build', '--project', projGit, '--mode', 'git_patch', '--dir', nonGitDir], { allowFail: true }).status === 2);

    // 4. direct_tar Run 1
    const dt1 = runRb(['build', '--project', projDT, '--mode', 'direct_tar', '--dir', nonGitDir, '--wait', '60']);
    const j1 = JSON.parse(dt1.stdout);
    const ex1 = JSON.parse(runRb(['exec', j1.jobId, '--cmd', 'cat "$LWT_OUT_DIR/out.txt"']).stdout);
    check('direct_tar Run 1', j1.state === 'Succeeded' && String(j1.sourceDigest || '').startsWith('sha256:') && String(ex1.stdoutTail || '').includes('DEL=yes') && !fs.existsSync(path.join(nonGitDir, 'out.txt')), `${j1.jobId} ${j1.sourceDigest}`);

    // 5. direct_tar Run 2 (deleted file cleaned via atomic swap)
    fs.unlinkSync(path.join(nonGitDir, 'delete_me.txt'));
    const j2 = JSON.parse(runRb(['build', '--project', projDT, '--mode', 'direct_tar', '--dir', nonGitDir, '--wait', '60']).stdout);
    const ex2 = JSON.parse(runRb(['exec', j2.jobId, '--cmd', 'cat "$LWT_OUT_DIR/out.txt"']).stdout);
    check('direct_tar Run 2 atomic swap', j2.state === 'Succeeded' && j2.sourceDigest !== j1.sourceDigest && String(ex2.stdoutTail || '').includes('DEL=no'), j2.sourceDigest);

    // 6. pin / unpin explicit boolean
    const pinObj = JSON.parse(runRb(['pin', j2.jobId, '--note', 'e2e']).stdout);
    const unpinObj = JSON.parse(runRb(['pin', j2.jobId, '--unpin']).stdout);
    check('pin/unpin explicit bool', pinObj.pinned === true && Object.prototype.hasOwnProperty.call(unpinObj, 'pinned') && unpinObj.pinned === false);

    // 7. git_patch WIP + untracked + secret block
    const gp = runRb(['build', '--project', projGit, '--mode', 'git_patch', '--dir', gitDir, '--wait', '60']);
    const gpj = JSON.parse(gp.stdout);
    const gex = JSON.parse(runRb(['exec', gpj.jobId, '--cmd', 'cat "$LWT_OUT_DIR/g.txt"']).stdout);
    const gout = String(gex.stdoutTail || '');
    check('git_patch WIP + secret block', gpj.state === 'Succeeded' && gout.includes('hello-wip') && gout.includes('untracked-ok') && gout.includes('SEC=blocked'), gpj.jobId);

    // 8. git_remote intentional failure (single JSON, no fallthrough)
    const gf = JSON.parse(runRb(['build', '--project', projFail, '--mode', 'git_remote', '--ref', 'main', '--wait', '60']).stdout);
    const gfLogs = runRb(['logs', gf.jobId, '--errors-only']).stdout;
    check('git_remote failure & anomaly', gf.state === 'Failed' && gf.exitCode === 42 && gf.errorClass === 'compile_error' && gfLogs.includes('simulated failure'), gf.errorClass);

    // 9. gc dry-run OSC 133 clean + optional Docker cancel cleanup + root hygiene
    const gcObj = JSON.parse(runRb(['gc', hostId]).stdout);
    check('gc dry-run ANSI/OSC clean', gcObj.success === true && !String(gcObj.output || '').includes(']133;') && !String(gcObj.output || '').includes('\u001b'));

    if (!opts.skipDocker) {
      await rbJson('POST', '/api/projects', {
        id: projDocker, name: 'QA E2E Docker Cancel', sourceMode: 'direct_tar', hostId,
        buildCommand: 'docker run --rm $LWT_DOCKER_LABEL_ARGS --entrypoint "" linuxwebtool-prodfordev:latest sleep 120',
        cachePreset: 'none', artifactPolicy: 'remote_only', timeoutSec: 120, silenceTimeoutSec: 90,
      });
      const dkJob = JSON.parse(runRb(['build', '--project', projDocker, '--mode', 'direct_tar', '--dir', nonGitDir, '--wait', '0']).stdout);
      const dkId = dkJob.id || dkJob.jobId;
      let cid = '';
      for (let i = 0; i < 25; i += 1) {
        await new Promise((r) => setTimeout(r, 1000));
        cid = stripAnsiOsc(spawnSync('ssh', [...sshOpts, `docker ps -q --filter "label=lwt.rb.job=${dkId}"`], { encoding: 'utf8' }).stdout);
        if (cid) break;
      }
      if (!cid) throw new Error('inner labelled docker container did not start');
      runRb(['cancel', dkId]);
      await new Promise((r) => setTimeout(r, 2000));
      const leftover = stripAnsiOsc(spawnSync('ssh', [...sshOpts, `docker ps -q --filter "label=lwt.rb.job=${dkId}"`], { encoding: 'utf8' }).stdout);
      check('Docker cancel auto-cleanup', leftover === '', `cleaned=${cid}`);
    }

    const stray = stripAnsiOsc(spawnSync('ssh', [...sshOpts, 'ls -d /run.sh /status.json /exit.code /pgid 2>/dev/null || echo NO_STRAY_ROOT_FILES'], { encoding: 'utf8' }).stdout);
    check('remote root hygiene', stray === 'NO_STRAY_ROOT_FILES', stray);

    console.log('\n✅ remote-build E2E 全部验收通过！');
  } finally {
    await Promise.allSettled([
      rbJson('DELETE', `/api/projects/${projDT}`),
      rbJson('DELETE', `/api/projects/${projGit}`),
      rbJson('DELETE', `/api/projects/${projFail}`),
      rbJson('DELETE', `/api/projects/${projDocker}`),
      rbJson('DELETE', `/api/hosts/${hostId}`),
    ]);
    spawnSync('ssh', [...sshOpts, `rm -rf ${remoteBase}`], { stdio: 'ignore' });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(keyPath, { force: true });
  }
}

main().catch((err) => {
  console.error(`❌ ${err.message}`);
  process.exit(1);
});
