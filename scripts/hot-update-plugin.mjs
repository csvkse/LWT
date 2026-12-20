#!/usr/bin/env node
/**
 * 跨平台插件在线热更新脚本（零外部依赖，兼容 Linux 容器内执行，无需 pwsh）。
 *
 * 与 scripts/deploy-remote.ps1 -HotUpdatePlugin 对齐的四重保障：
 *  1. 可选静态 Linux ELF 预编译（--build，CGO_ENABLED=0 GOOS=linux GOARCH=amd64）；
 *  2. 原子 inode 替换（cp -> chmod +x -> mv -f），杜绝运行中二进制 Text file busy (ETXTBSY)；
 *  3. 经统一插件平台 REST API（/api/Plugins/<id>/Restart|Start）平滑重拉，零容器停机；
 *  4. 校验新旧 PID 切换、运行时 SHA256 与健康探活（凭据全程仅驻留内存，零回显）。
 *
 * 用法：
 *   node scripts/hot-update-plugin.mjs --plugin notify-center --local --dry-run
 *   node scripts/hot-update-plugin.mjs --plugin notify-center --local --build
 *   node scripts/hot-update-plugin.mjs --plugin notify-center --local --port 5270
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = {
    plugin: '',
    local: false,
    build: false,
    dryRun: false,
    port: 5270,
    adminJson: '/app/data/admin.json',
    appPluginsRoot: '/app/plugins',
    dataPluginsRoot: '/app/data/plugins',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--plugin' && argv[i + 1]) opts.plugin = argv[++i].trim();
    else if (a === '--local') opts.local = true;
    else if (a === '--build') opts.build = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === '--admin-json' && argv[i + 1]) opts.adminJson = argv[++i];
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`未知参数: ${a}`);
  }
  return opts;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function atomicCopyExecutable(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.hot.${process.pid}`;
  fs.copyFileSync(src, tmp);
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, dst);
}

function syncUiDir(srcUi, dstUi) {
  if (!fs.existsSync(srcUi)) return 0;
  let count = 0;
  const walk = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const f = path.join(from, entry.name);
      const t = path.join(to, entry.name);
      if (entry.isDirectory()) walk(f, t);
      else {
        fs.copyFileSync(f, t);
        count++;
      }
    }
  };
  walk(srcUi, dstUi);
  return count;
}

function readPid(pidFile) {
  if (!fs.existsSync(pidFile)) return '';
  return fs.readFileSync(pidFile, 'utf8').replace(/\D+/g, '');
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.plugin) {
    console.log('用法: node scripts/hot-update-plugin.mjs --plugin <id> --local [--build] [--dry-run] [--port 5270]');
    process.exit(opts.help ? 0 : 1);
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(opts.plugin)) {
    throw new Error(`非法插件 ID: ${opts.plugin}`);
  }
  if (!opts.local) {
    throw new Error('当前跨平台脚本默认支持容器内 --local 模式；远程 SSH 热更新请使用 scripts/deploy-remote.ps1 -HotUpdatePlugin <id>');
  }

  const srcDir = path.join(REPO_ROOT, 'plugins', opts.plugin);
  if (!fs.existsSync(srcDir)) throw new Error(`插件源目录不存在: ${srcDir}`);

  const binPath = path.join(srcDir, opts.plugin);
  const cmdDir = path.join(srcDir, 'cmd', opts.plugin);
  const hasGoBuild = fs.existsSync(path.join(srcDir, 'go.mod')) && fs.existsSync(cmdDir);

  const appDir = path.join(opts.appPluginsRoot, opts.plugin);
  const dataDir = path.join(opts.dataPluginsRoot, opts.plugin);
  const pidFile = path.join(dataDir, '.runtime', 'process.pid');
  const manifestPath = path.join(srcDir, 'plugin.json');
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};
  const oldPid = readPid(pidFile);

  if (opts.dryRun) {
    console.log(JSON.stringify({
      mode: 'dry-run',
      plugin: opts.plugin,
      srcDir,
      hasGoBuild,
      willBuild: opts.build && hasGoBuild,
      hasBinary: fs.existsSync(binPath),
      localSha256: fs.existsSync(binPath) ? sha256File(binPath) : null,
      appDir,
      dataDir,
      oldPid: oldPid || null,
      apiBase: `http://127.0.0.1:${opts.port}`,
      healthPath: manifest?.probes?.liveness?.path || '/health',
      servicePort: manifest?.network?.port || null,
    }, null, 2));
    return;
  }

  if (opts.build && hasGoBuild) {
    console.log(`==> 构建静态 Linux 二进制: plugins/${opts.plugin}/${opts.plugin}`);
    const tmpBin = `${binPath}.build.${process.pid}`;
    const res = spawnSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', tmpBin, `./cmd/${opts.plugin}`], {
      cwd: srcDir,
      stdio: 'inherit',
      env: { ...process.env, CGO_ENABLED: '0', GOOS: 'linux', GOARCH: 'amd64' },
    });
    if (res.error || res.status !== 0) {
      try { fs.rmSync(tmpBin, { force: true }); } catch {}
      throw new Error(`go build 失败 (status=${res.status})`);
    }
    fs.chmodSync(tmpBin, 0o755);
    fs.renameSync(tmpBin, binPath);
  }

  const hasBin = fs.existsSync(binPath);
  const expectedHash = hasBin ? sha256File(binPath) : '';

  console.log(`==> 原子同步至运行目录 (oldPid=${oldPid || '未运行'})`);
  const targets = [dataDir];
  if (fs.existsSync(appDir)) targets.unshift(appDir);
  for (const target of targets) {
    if (hasBin) atomicCopyExecutable(binPath, path.join(target, opts.plugin));
    const copiedUi = syncUiDir(path.join(srcDir, 'ui'), path.join(target, 'ui'));
    if (copiedUi > 0) console.log(`    synced ${copiedUi} ui file(s) -> ${path.join(target, 'ui')}`);
  }

  console.log(`==> 通过插件平台 REST API 平滑重拉 (${opts.port})`);
  if (!fs.existsSync(opts.adminJson)) throw new Error(`未找到凭据文件: ${opts.adminJson}`);
  const admin = JSON.parse(fs.readFileSync(opts.adminJson, 'utf8'));
  const loginRes = await fetch(`http://127.0.0.1:${opts.port}/api/Auth/Login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userName: admin.userName || 'admin', password: admin.generatedPassword || '' }),
  });
  if (!loginRes.ok) throw new Error(`登录失败: HTTP ${loginRes.status}`);
  const { token } = await loginRes.json();
  if (!token) throw new Error('登录未返回 token');

  const endpoint = oldPid ? 'Restart' : 'Start';
  const restartRes = await fetch(`http://127.0.0.1:${opts.port}/api/Plugins/${encodeURIComponent(opts.plugin)}/${endpoint}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  const restartText = await restartRes.text();
  if (!restartRes.ok) throw new Error(`${endpoint} 失败: HTTP ${restartRes.status} ${restartText}`);
  console.log(`    API ${endpoint} HTTP ${restartRes.status}: ${restartText}`);

  let newPid = '';
  for (let i = 0; i < 25; i++) {
    await sleep(400);
    const cur = readPid(pidFile);
    if (cur && cur !== oldPid) {
      newPid = cur;
      break;
    }
  }
  console.log(`    PID: ${oldPid || 'none'} -> ${newPid || '未检测到切换'}`);

  if (hasBin) {
    const actualHash = sha256File(path.join(dataDir, opts.plugin));
    if (actualHash !== expectedHash) {
      throw new Error(`运行时二进制 SHA256 不匹配: expected=${expectedHash}, actual=${actualHash}`);
    }
    console.log(`    SHA256 校验通过: ${actualHash}`);
  }

  const probePort = manifest?.network?.port;
  const probePath = manifest?.probes?.liveness?.path || '/health';
  if (probePort) {
    const healthRes = await fetch(`http://127.0.0.1:${probePort}${probePath}`);
    console.log(`    健康探活 http://127.0.0.1:${probePort}${probePath} -> HTTP ${healthRes.status}`);
    if (!healthRes.ok) throw new Error(`健康探活失败: HTTP ${healthRes.status}`);
  }
  console.log('✅ 插件在线热更新完成（零容器停机）');
}

main().catch((err) => {
  console.error(`❌ ${err.message}`);
  process.exit(1);
});
