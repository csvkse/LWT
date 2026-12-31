#!/usr/bin/env node
/**
 * 插件差异检测与批量快速同步工具（零外部依赖，跨平台 ESM）。
 *
 * 功能：
 *  1. 快速检测目标服务（本地容器或远端 pfd70/pfd71/dev/prod）与当前仓库 plugins/ 的差异；
 *  2. 展示“目标侧最新状态/版本/运行信息”与“仓库侧最新提交/变更文件”对比；
 *  3. 支持按需或批量快速同步（复用 hot-update-plugin.mjs，零容器停机）。
 *
 * 常用示例：
 *   node scripts/sync-plugins.mjs --target pfd70
 *   node scripts/sync-plugins.mjs --target pfd70 --only script
 *   node scripts/sync-plugins.mjs --target pfd70 --plugins cloudcli,paseo --sync --dry-run
 *   node scripts/sync-plugins.mjs --target pfd70 --plugins cloudcli,paseo --sync
 *   node scripts/sync-plugins.mjs --target pfd70 --sync-all --concurrency 2
 *   node scripts/sync-plugins.mjs --target pfd71 --json
 */
import { execSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isLocalSelfTarget,
  parseEnvFile,
  resolveTargetBaseUrl,
  resolveTargetContainerName,
  resolveTargetEnvFile,
  withSshAuth,
} from './hot-update-bundle.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS_ROOT = path.join(REPO_ROOT, 'plugins');
const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'bin',
  'obj',
  'data',
  'logs',
  'tmp',
  'temp',
  'cache',
  '.venv',
  '__pycache__',
  'dist',
  'build',
  'tests',
]);

function printHelp() {
  console.log(`用法: node scripts/sync-plugins.mjs [选项]

目标选择:
  --target <name>       目标节点 (pfd70 / pfd71 / pfd77 / dev / prod)，自动识别是否本机容器
  --env <path>          显式指定 env 文件路径
  --local               强制以当前容器 /app/data/plugins 为目标
  --container <name>    覆盖目标容器名
  --port <port>         本地 API 端口 (默认 5270)

过滤与输出:
  --plugins <a,b,c>     仅检测或同步指定插件 ID（逗号分隔）
  --only <type>         过滤类型: missing | changed | go | script
  --all                 同时显示已最新 (UP_TO_DATE) 的插件
  --json                以 JSON 格式输出检测报告

批量同步:
  --sync                执行同步（需配合 --plugins 或 --sync-all）
  --sync-all            批量同步全部可更新插件
  --include-missing     同步时包含仓库新增但目标未安装的插件
  --build               强制对 Go 插件重新编译
  --no-build            跳过 Go 编译，仅同步现有文件
  --concurrency <N>     并发同步数 (默认 1，建议 1-3)
  --dry-run             仅预览同步计划，不实际写入
  -h, --help            显示帮助
`);
}

function parseArgs(argv) {
  const opts = {
    target: '',
    envFile: '',
    local: false,
    container: '',
    port: 5270,
    plugins: [],
    only: '',
    all: false,
    json: false,
    sync: false,
    syncAll: false,
    includeMissing: false,
    buildMode: 'auto', // auto | force | skip
    concurrency: 1,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target' && argv[i + 1]) opts.target = argv[++i].trim();
    else if (a === '--env' && argv[i + 1]) opts.envFile = argv[++i].trim();
    else if (a === '--local') opts.local = true;
    else if (a === '--container' && argv[i + 1]) opts.container = argv[++i].trim();
    else if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === '--plugins' && argv[i + 1]) {
      opts.plugins = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a === '--only' && argv[i + 1]) opts.only = argv[++i].trim().toLowerCase();
    else if (a === '--all') opts.all = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--sync') opts.sync = true;
    else if (a === '--sync-all') {
      opts.sync = true;
      opts.syncAll = true;
    } else if (a === '--include-missing') opts.includeMissing = true;
    else if (a === '--build') opts.buildMode = 'force';
    else if (a === '--no-build') opts.buildMode = 'skip';
    else if (a === '--concurrency' && argv[i + 1]) opts.concurrency = Math.max(1, Number(argv[++i]) || 1);
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '-h' || a === '--help') opts.help = true;
  }
  return opts;
}

function sha12(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, 12);
}

function fmtIso(sec) {
  if (!sec || !Number.isFinite(sec) || sec < 946684800) return '-';
  return new Date(sec * 1000).toISOString().replace('T', ' ').slice(0, 16);
}

function listLocalFiles(rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  (function walk(cur, relBase) {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (IGNORE_DIRS.has(ent.name)) continue;
      const full = path.join(cur, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, rel);
      else if (ent.isFile()) out.push(rel);
    }
  })(rootDir, '');
  return out;
}

function getGitInfo(pluginDirName) {
  try {
    const raw = execSync(
      `git log -n 2 --format="%ct|%h|%s" -- "plugins/${pluginDirName}"`,
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    if (!raw) return { lastTs: 0, commits: [] };
    const commits = raw.split(/\r?\n/).map((line) => {
      const [ts, hash, ...rest] = line.split('|');
      return { ts: Number(ts) || 0, hash, message: rest.join('|') };
    });
    return { lastTs: commits[0]?.ts || 0, commits };
  } catch {
    return { lastTs: 0, commits: [] };
  }
}

function loadLocalPlugins(filterSet) {
  const list = [];
  for (const dir of fs.readdirSync(PLUGINS_ROOT).sort()) {
    if (dir.startsWith('_')) continue;
    const pdir = path.join(PLUGINS_ROOT, dir);
    const pj = path.join(pdir, 'plugin.json');
    if (!fs.existsSync(pj)) continue;
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(pj, 'utf8'));
    } catch {
      continue;
    }
    const id = manifest.id || dir;
    if (filterSet && !filterSet.has(id) && !filterSet.has(dir)) continue;

    const isGo = fs.existsSync(path.join(pdir, 'go.mod'));
    const entryName = path.basename(manifest.entry || manifest.command || id);
    const localBinPath = path.join(pdir, entryName);
    const localBinMtime = fs.existsSync(localBinPath)
      ? Math.floor(fs.statSync(localBinPath).mtimeMs / 1000)
      : 0;

    const files = {};
    for (const rel of listLocalFiles(pdir)) {
      files[rel] = sha12(path.join(pdir, rel));
    }

    const git = getGitInfo(dir);
    list.push({
      id,
      dir,
      name: manifest.name || id,
      version: manifest.version || '?',
      description: manifest.description || '',
      isGo,
      entryName,
      localBinMtime,
      files,
      git,
    });
  }
  return list;
}

function collectLocalRuntimeSnapshot(dataPluginsRoot = '/app/data/plugins') {
  const snapshot = {};
  if (!fs.existsSync(dataPluginsRoot)) return snapshot;
  for (const dir of fs.readdirSync(dataPluginsRoot)) {
    const pdir = path.join(dataPluginsRoot, dir);
    const pj = path.join(pdir, 'plugin.json');
    if (!fs.existsSync(pj)) continue;
    let version = '?';
    try {
      version = JSON.parse(fs.readFileSync(pj, 'utf8')).version || '?';
    } catch {}
    const files = {};
    const mtimes = {};
    for (const rel of listLocalFiles(pdir)) {
      const full = path.join(pdir, rel);
      try {
        files[rel] = sha12(full);
        mtimes[rel] = Math.floor(fs.statSync(full).mtimeMs / 1000);
      } catch {}
    }
    snapshot[dir] = { version, files, mtimes };
  }
  return snapshot;
}

function collectRemoteRuntimeSnapshot(env, containerName) {
  const remoteScript = `docker exec ${containerName} sh -c '
base=/app/data/plugins
[ -d "$base" ] || exit 0
for d in "$base"/*; do
  [ -f "$d/plugin.json" ] || continue
  pid=$(basename "$d")
  echo "===PLUGIN:$pid==="
  (cd "$d" && find . -maxdepth 4 -type f \
    ! -path "./node_modules/*" ! -path "./.git/*" ! -path "./data/*" ! -path "./logs/*" \
    ! -path "./tmp/*" ! -path "./cache/*" ! -path "./.venv/*" ! -path "./__pycache__/*" \
    ! -path "./tests/*" \
    -exec sh -c "for f; do h=\\$(sha256sum \\"\\$f\\" 2>/dev/null | cut -c1-12); t=\\$(stat -c %Y \\"\\$f\\" 2>/dev/null || echo 0); echo \\"\\$h|\\$t|\\$f\\"; done" _ {} +)
done
'`;

  const out = withSshAuth(env, ({ sshCmd, sshArgs }) => {
    const r = spawnSync(sshCmd, [...sshArgs, remoteScript], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    if (r.status !== 0) {
      throw new Error(`SSH 检测远端容器失败: ${r.stderr || r.stdout}`);
    }
    return r.stdout;
  });

  const snapshot = {};
  let cur = '';
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('===PLUGIN:')) {
      cur = line.slice(10, -3);
      snapshot[cur] = { version: '?', files: {}, mtimes: {} };
      continue;
    }
    if (!cur || !line.includes('|')) continue;
    const [hash, mtime, rawPath] = line.split('|');
    if (!rawPath) continue;
    const rel = rawPath.replace(/^\.\//, '');
    snapshot[cur].files[rel] = hash;
    snapshot[cur].mtimes[rel] = Number(mtime) || 0;
  }
  return snapshot;
}

async function fetchTargetApiPlugins(baseUrl, env) {
  const map = new Map();
  let token = '';
  if (!baseUrl) return { map, token };
  const user = env?.WEB_ADMIN_USER || 'admin';
  const pass = env?.WEB_ADMIN_PASSWORD || '';
  if (!pass) return { map, token };
  try {
    const loginRes = await fetch(`${baseUrl}/api/Auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user, password: pass }),
      signal: AbortSignal.timeout(5000),
    });
    if (!loginRes.ok) return { map, token };
    const loginData = await loginRes.json();
    token = loginData.token || '';
    const res = await fetch(`${baseUrl}/api/Plugins`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { map, token };
    const list = await res.json();
    for (const p of Array.isArray(list) ? list : []) {
      map.set(p.id, {
        version: p.manifest?.version || '?',
        state: p.state ?? (p.isEnabled ? 'Enabled' : 'Disabled'),
        isEnabled: !!p.isEnabled,
        port: p.allocatedPort || p.port || null,
        pid: p.processId || null,
        startedAt: p.startedAt || null,
        statusMessage: p.statusMessage || '',
      });
    }
  } catch {
    // API 不可达时不阻断文件级对比
  }
  return { map, token };
}

function comparePlugins(localPlugins, runtimeSnap, apiMap) {
  const items = [];
  for (const loc of localPlugins) {
    const rem = runtimeSnap[loc.dir];
    const api = apiMap.get(loc.id) || null;
    const remoteVersion = api?.version || rem?.version || '-';

    if (!rem) {
      items.push({
        id: loc.id,
        dir: loc.dir,
        name: loc.name,
        kind: loc.isGo ? 'go' : 'script',
        status: 'NOT_INSTALLED',
        localVersion: loc.version,
        remoteVersion: '-',
        remoteApi: api,
        remoteUpdatedAt: 0,
        changedFiles: [],
        addedFiles: [],
        needsBuild: loc.isGo && (!loc.localBinMtime || loc.git.lastTs > loc.localBinMtime + 60),
        git: loc.git,
      });
      continue;
    }

    const changedFiles = [];
    const addedFiles = [];
    for (const [rel, hash] of Object.entries(loc.files)) {
      if (rel.endsWith('_test.go') || rel.endsWith('.md') || rel.endsWith('.gitkeep')) continue;
      if (rel in rem.files) {
        if (rem.files[rel] !== hash) changedFiles.push(rel);
      } else if (/\.(js|cjs|mjs|py|sh|html|css|json)$/.test(rel) && !rel.startsWith('examples/')) {
        addedFiles.push(rel);
      }
    }

    const remoteBinMtime = rem.mtimes[loc.entryName] || 0;
    const remoteMaxMtime = Math.max(remoteBinMtime, ...Object.values(rem.mtimes), 0);
    const goSourceNewer = loc.isGo && remoteBinMtime > 0 && loc.git.lastTs > remoteBinMtime + 60;
    const needsBuild =
      loc.isGo &&
      (goSourceNewer ||
        !loc.localBinMtime ||
        loc.git.lastTs > loc.localBinMtime + 60 ||
        changedFiles.some((f) => f.endsWith('.go')));

    const hasDiff = changedFiles.length > 0 || addedFiles.length > 0 || goSourceNewer;
    items.push({
      id: loc.id,
      dir: loc.dir,
      name: loc.name,
      kind: loc.isGo ? 'go' : 'script',
      status: hasDiff ? 'UPDATE_AVAILABLE' : 'UP_TO_DATE',
      localVersion: loc.version,
      remoteVersion,
      remoteApi: api,
      remoteUpdatedAt: remoteBinMtime || remoteMaxMtime,
      changedFiles,
      addedFiles,
      goSourceNewer,
      needsBuild,
      git: loc.git,
    });
  }
  return items;
}

const PLUGIN_STATE_NAMES = {
  0: 'Stopped',
  1: 'Starting',
  2: 'Running',
  3: 'Error',
  4: 'Stopping',
};

function formatPluginState(state, isEnabled) {
  if (typeof state === 'number') return PLUGIN_STATE_NAMES[state] || `State(${state})`;
  if (typeof state === 'string' && state) return state;
  return isEnabled ? 'Enabled' : 'Disabled';
}

function renderReport(meta, items, opts) {
  const missing = items.filter((x) => x.status === 'NOT_INSTALLED');
  const updatable = items.filter((x) => x.status === 'UPDATE_AVAILABLE');
  const upToDate = items.filter((x) => x.status === 'UP_TO_DATE');

  console.log(`\n=== 插件差异检测报告 (${meta.label}) ===`);
  console.log(
    `模式: ${meta.useLocal ? '本机容器直连 (/app/data/plugins)' : `SSH 远端 (${meta.container})`} | API: ${meta.baseUrl || '未连接'}`
  );
  console.log(
    `汇总: 仓库 ${items.length} 个 | 可更新 ${updatable.length} 个 | 未安装 ${missing.length} 个 | 已最新 ${upToDate.length} 个\n`
  );

  const display = items.filter((x) => {
    if (opts.only === 'missing') return x.status === 'NOT_INSTALLED';
    if (opts.only === 'changed') return x.status === 'UPDATE_AVAILABLE';
    if (opts.only === 'go') return x.kind === 'go' && x.status !== 'UP_TO_DATE';
    if (opts.only === 'script') return x.kind === 'script' && x.status !== 'UP_TO_DATE';
    return opts.all ? true : x.status !== 'UP_TO_DATE';
  });

  if (display.length === 0) {
    console.log('✅ 当前筛选条件下所有插件均已是最新状态。');
    return;
  }

  for (const item of display) {
    const tag =
      item.status === 'NOT_INSTALLED'
        ? '[未安装]'
        : item.status === 'UPDATE_AVAILABLE'
          ? '[可更新]'
          : '[已最新]';
    const buildTag = item.needsBuild ? ' (需编译Go)' : '';
    console.log(`${tag} ${item.id} (${item.name}) [${item.kind}${buildTag}]`);

    // 目标侧现状（那边最新介绍）
    if (item.status === 'NOT_INSTALLED') {
      console.log(`  目标侧: 未安装`);
    } else {
      const api = item.remoteApi;
      const stateStr = api
        ? `${formatPluginState(api.state, api.isEnabled)}${api.port ? ` :${api.port}` : ''}${api.pid ? ` pid=${api.pid}` : ''}`
        : '状态未知';
      console.log(
        `  目标侧: v${item.remoteVersion} | ${stateStr} | 运行时更新于 ${fmtIso(item.remoteUpdatedAt)}`
      );
    }

    // 仓库侧最新介绍
    const latest = item.git.commits[0];
    const commitStr = latest
      ? `${latest.hash} (${fmtIso(latest.ts)}) ${latest.message}`
      : '无 git 记录';
    console.log(`  仓库侧: v${item.localVersion} | 最新提交: ${commitStr}`);

    // 差异内容
    if (item.status === 'UPDATE_AVAILABLE') {
      const parts = [];
      if (item.changedFiles.length > 0) {
        const preview = item.changedFiles.slice(0, 5).join(', ');
        const more = item.changedFiles.length > 5 ? ` 等 ${item.changedFiles.length} 个` : '';
        parts.push(`修改: ${preview}${more}`);
      }
      if (item.addedFiles.length > 0) {
        const preview = item.addedFiles.slice(0, 4).join(', ');
        const more = item.addedFiles.length > 4 ? ` 等 ${item.addedFiles.length} 个` : '';
        parts.push(`新增: ${preview}${more}`);
      }
      if (item.goSourceNewer && parts.length === 0) {
        parts.push('Go 源码提交晚于目标二进制，需重新编译热更');
      }
      console.log(`  差异项: ${parts.join(' | ')}`);
    }
    console.log('');
  }
}

function runCommandAsync(cmd, args, cwd) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => {
      resolve({ code, stdout, stderr, ms: Date.now() - t0 });
    });
  });
}

async function installMissingPlugin(item, meta, opts) {
  const srcDir = path.join(PLUGINS_ROOT, item.dir);
  const dstDir = `/app/data/plugins/${item.dir}`;
  if (opts.dryRun) {
    return { id: item.id, ok: true, dryRun: true, detail: `将安装到 ${dstDir}`, ms: 0 };
  }
  const t0 = Date.now();
  try {
    if (meta.useLocal) {
      fs.cpSync(srcDir, dstDir, {
        recursive: true,
        filter: (src) => !IGNORE_DIRS.has(path.basename(src)),
      });
      const bin = path.join(dstDir, item.id);
      if (fs.existsSync(bin)) fs.chmodSync(bin, 0o755);
    } else {
      withSshAuth(meta.env, ({ sshCmd, sshArgs }) => {
        const tarCmd = `tar --exclude=node_modules --exclude=.git --exclude=tests -cf - -C "${srcDir}" . | ${sshCmd} ${sshArgs.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(' ')} "docker exec -i ${meta.container} sh -c 'mkdir -p ${dstDir} && tar -xf - -C ${dstDir} && chmod +x ${dstDir}/${item.id} 2>/dev/null || true'"`;
        execSync(tarCmd, { shell: '/bin/bash', stdio: 'pipe' });
      });
    }
    return { id: item.id, ok: true, detail: `已复制到 ${dstDir}（请在插件中心刷新/启用）`, ms: Date.now() - t0 };
  } catch (err) {
    return { id: item.id, ok: false, detail: err.message, ms: Date.now() - t0 };
  }
}

async function buildGoPluginBinary(srcDir, entryName) {
  const cmdDir = path.join(srcDir, 'cmd', entryName);
  const targetPkg = fs.existsSync(cmdDir) ? `./cmd/${entryName}` : '.';
  const outBin = path.join(srcDir, entryName);
  const tmpBin = `${outBin}.build.${process.pid}.tmp`;
  const env = { ...process.env, CGO_ENABLED: '0', GOOS: 'linux', GOARCH: 'amd64' };
  return new Promise((resolve, reject) => {
    const child = spawn('go', ['build', '-ldflags=-s -w', '-o', tmpBin, targetPkg], {
      cwd: srcDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => {
      if (code !== 0) {
        try { fs.rmSync(tmpBin, { force: true }); } catch {}
        return reject(new Error(`go build 失败: ${stderr.trim().split(/\r?\n/).slice(-3).join(' | ')}`));
      }
      fs.chmodSync(tmpBin, 0o755);
      fs.renameSync(tmpBin, outBin);
      resolve(outBin);
    });
  });
}

function atomicCopyFile(src, dst, executable = false) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.sync.${process.pid}.tmp`;
  fs.copyFileSync(src, tmp);
  if (executable) fs.chmodSync(tmp, 0o755);
  else {
    try { fs.chmodSync(tmp, fs.statSync(src).mode); } catch {}
  }
  fs.renameSync(tmp, dst);
}

async function restartPluginIfRunning(item, meta) {
  const isRunning = item.remoteApi && (item.remoteApi.state === 2 || item.remoteApi.pid > 0);
  if (!isRunning) return '未运行(仅同步文件)';
  if (!meta.baseUrl || !meta.token) return '已同步(无API token，跳过重拉)';
  try {
    const res = await fetch(`${meta.baseUrl}/api/Plugins/${encodeURIComponent(item.id)}/Restart`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${meta.token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return `已同步(重拉返回 HTTP ${res.status})`;
    return '已同步并平滑重拉';
  } catch (err) {
    return `已同步(重拉异常: ${err.message})`;
  }
}

async function syncSinglePlugin(item, meta, opts) {
  const t0 = Date.now();
  const srcDir = path.join(PLUGINS_ROOT, item.dir);
  const dstDir = `/app/data/plugins/${item.dir}`;
  const shouldBuild =
    item.kind === 'go' &&
    (opts.buildMode === 'force' || (opts.buildMode === 'auto' && item.needsBuild));

  if (opts.dryRun) {
    return {
      id: item.id,
      ok: true,
      built: shouldBuild,
      detail: `dry-run OK (${meta.useLocal ? 'local' : meta.container}, status=${item.status}, build=${shouldBuild})`,
      ms: 0,
    };
  }

  try {
    if (shouldBuild) {
      const pj = JSON.parse(fs.readFileSync(path.join(srcDir, 'plugin.json'), 'utf8'));
      const entryName = path.basename(pj.entry || pj.command || item.id);
      await buildGoPluginBinary(srcDir, entryName);
    }

    if (item.status === 'NOT_INSTALLED') {
      return installMissingPlugin(item, meta, opts);
    }

    if (meta.useLocal) {
      const pj = JSON.parse(fs.readFileSync(path.join(srcDir, 'plugin.json'), 'utf8'));
      const entryName = path.basename(pj.entry || pj.command || item.id);
      for (const rel of listLocalFiles(srcDir)) {
        if (rel.endsWith('_test.go')) continue;
        const src = path.join(srcDir, rel);
        const dst = path.join(dstDir, rel);
        const isBin = rel === entryName || rel.endsWith('.sh');
        atomicCopyFile(src, dst, isBin);
      }
      const restartNote = await restartPluginIfRunning(item, meta);
      return { id: item.id, ok: true, built: shouldBuild, detail: `${shouldBuild ? '已编译+' : ''}${restartNote}`, ms: Date.now() - t0 };
    }

    // 远端 SSH 模式：流式同步非源码/运行时文件并复用单次登录 token 重拉
    withSshAuth(meta.env, ({ sshCmd, sshArgs }) => {
      const tarCmd = `tar --exclude=node_modules --exclude=.git --exclude=tests -cf - -C "${srcDir}" . | ${sshCmd} ${sshArgs.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(' ')} "docker exec -i ${meta.container} sh -c 'mkdir -p ${dstDir} && tar -xf - -C ${dstDir}'"`;
      execSync(tarCmd, { shell: '/bin/bash', stdio: 'pipe' });
    });
    const restartNote = await restartPluginIfRunning(item, meta);
    return { id: item.id, ok: true, built: shouldBuild, detail: `${shouldBuild ? '已编译+' : ''}${restartNote}`, ms: Date.now() - t0 };
  } catch (err) {
    return { id: item.id, ok: false, built: shouldBuild, detail: err.message, ms: Date.now() - t0 };
  }
}

async function runBatchSync(targets, meta, opts) {
  console.log(
    `\n🚀 开始${opts.dryRun ? '预览' : '批量同步'} ${targets.length} 个插件 (并发=${opts.concurrency}, build=${opts.buildMode})...\n`
  );
  const results = [];
  let idx = 0;
  async function worker() {
    while (idx < targets.length) {
      const item = targets[idx++];
      console.log(`→ [${idx}/${targets.length}] ${item.id} (${item.status})...`);
      const r = await syncSinglePlugin(item, meta, opts);
      results.push(r);
      const icon = r.ok ? '✅' : '❌';
      console.log(`${icon} ${r.id} (${(r.ms / 1000).toFixed(1)}s) ${r.detail}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(opts.concurrency, targets.length) }, worker));

  const okCount = results.filter((r) => r.ok).length;
  const failCount = results.length - okCount;
  console.log(`\n=== 批量同步完成: 成功 ${okCount} / 失败 ${failCount} ===`);
  if (failCount > 0) process.exitCode = 1;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  let env = {};
  let envPath = '';
  if (opts.envFile || opts.target) {
    envPath = opts.envFile || resolveTargetEnvFile(opts.target);
    if (fs.existsSync(envPath)) {
      env = parseEnvFile(fs.readFileSync(envPath, 'utf8'));
    }
  }

  const useLocal = opts.local || (!opts.target && !opts.envFile) || isLocalSelfTarget(env);
  const container = useLocal
    ? 'local-container'
    : resolveTargetContainerName(opts.target, env, opts.container);
  const baseUrl = useLocal
    ? `http://127.0.0.1:${opts.port}`
    : resolveTargetBaseUrl(env);
  const label = opts.target || (useLocal ? 'local' : path.basename(envPath));
  const meta = { label, useLocal, container, baseUrl, env };

  const filterSet = opts.plugins.length > 0 ? new Set(opts.plugins) : null;
  const localPlugins = loadLocalPlugins(filterSet);

  const [runtimeSnap, apiResult] = await Promise.all([
    Promise.resolve(
      useLocal ? collectLocalRuntimeSnapshot() : collectRemoteRuntimeSnapshot(env, container)
    ),
    fetchTargetApiPlugins(baseUrl, env),
  ]);
  meta.token = apiResult.token;

  const items = comparePlugins(localPlugins, runtimeSnap, apiResult.map);

  if (opts.json && !opts.sync) {
    console.log(JSON.stringify({ meta: { label, useLocal, container, baseUrl }, items }, null, 2));
    return;
  }

  renderReport(meta, items, opts);

  if (!opts.sync) return;

  if (!opts.syncAll && opts.plugins.length === 0) {
    console.error('⚠️  使用 --sync 时请指定 --plugins <id1,id2> 或 --sync-all 以避免误操作。');
    process.exit(1);
  }

  const queue = items.filter((x) => {
    if (x.status === 'UPDATE_AVAILABLE') return true;
    if (x.status === 'NOT_INSTALLED' && (opts.includeMissing || opts.plugins.length > 0)) return true;
    return false;
  });

  if (queue.length === 0) {
    console.log('✅ 没有需要同步的插件。');
    return;
  }

  await runBatchSync(queue, meta, opts);
}

main().catch((err) => {
  console.error('❌ 执行失败:', err.message);
  process.exit(1);
});
