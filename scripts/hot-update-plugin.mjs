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
 *   node scripts/hot-update-plugin.mjs --plugin remote-build --target pfd71 --dry-run
 *   node scripts/hot-update-plugin.mjs --plugin remote-build --target pfd71 --build
 *   node scripts/hot-update-plugin.mjs --plugin remote-build --env env/.env.prodfordev.71
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseEnvFile,
  resolveTargetBaseUrl,
  resolveTargetContainerName,
  resolveTargetEnvFile,
  streamFileToSsh,
  withSshKey,
} from './hot-update-bundle.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = {
    plugin: '',
    local: false,
    target: '',
    envFile: '',
    container: '',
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
    else if (a === '--target' && argv[i + 1]) opts.target = argv[++i].trim();
    else if (a === '--env' && argv[i + 1]) opts.envFile = argv[++i].trim();
    else if (a === '--container' && argv[i + 1]) opts.container = argv[++i].trim();
    else if (a === '--build') opts.build = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === '--admin-json' && argv[i + 1]) opts.adminJson = argv[++i];
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`未知参数: ${a}`);
  }
  if (!Number.isInteger(opts.port) || opts.port <= 0 || opts.port > 65535) {
    throw new Error(`非法端口: ${opts.port}`);
  }
  return opts;
}

export function stripTerminalNoise(text) {
  return String(text || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '');
}

export function remoteProbePort(instance, configuredPort) {
  if (!configuredPort) return null;
  const port = instance.allocatedPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('平台未分配有效端口，不能用清单默认端口替代实际监听端口');
  }
  return port;
}

async function runRemoteHotUpdate(opts, srcDir, binPath, hasBin, manifest) {
  const envRel = opts.envFile || resolveTargetEnvFile(opts.target);
  if (!envRel) throw new Error('远端模式必须指定 --target pfd70|pfd71|dev|prod 或 --env <path>');
  const envAbs = path.resolve(REPO_ROOT, envRel);
  if (!fs.existsSync(envAbs)) throw new Error(`环境文件不存在: ${envAbs}`);
  const env = parseEnvFile(fs.readFileSync(envAbs, 'utf8'));
  const baseUrl = resolveTargetBaseUrl(env);
  const containerName = resolveTargetContainerName(opts.target, env, opts.container);
  if (!env._PRIVATE_KEY || !env.DEPLOY_HOST) throw new Error(`${envRel} 缺少 DEPLOY_HOST 或 SSH 私钥`);

  const expectedHash = hasBin ? sha256File(binPath) : '';
  if (opts.dryRun) {
    console.log(JSON.stringify({
      mode: 'remote-dry-run',
      plugin: opts.plugin,
      target: opts.target || null,
      envFile: envRel,
      apiBase: baseUrl,
      container: containerName,
      srcDir,
      hasBinary: hasBin,
      localSha256: expectedHash || null,
      healthPath: manifest?.probes?.liveness?.path || '/health',
      servicePort: manifest?.network?.port || null,
    }, null, 2));
    return;
  }

  // 变更远端容器前先预检登录凭据，避免上传后才失败
  const adminPassword = env.WEB_ADMIN_PASSWORD || '';
  if (!adminPassword) throw new Error(`${envRel} 缺少 WEB_ADMIN_PASSWORD`);

  const loginRes = await fetch(`${baseUrl}/api/Auth/Login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: env.WEB_ADMIN_USER || 'admin', password: adminPassword }),
  });
  if (!loginRes.ok) throw new Error(`预检登录失败: HTTP ${loginRes.status}`);
  const { token } = await loginRes.json();
  if (!token) throw new Error('预检登录未返回 token');

  const pluginDir = `/app/data/plugins/${opts.plugin}`;
  const readInstance = async () => {
    const res = await fetch(`${baseUrl}/api/Plugins`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`读取插件状态失败: HTTP ${res.status}`);
    const instance = (await res.json()).find(item => item.id === opts.plugin);
    if (!instance) throw new Error(`平台未注册插件 ${opts.plugin}`);
    return instance;
  };
  const port = String(env.DEPLOY_PORT || '22');
  const dest = `${env.DEPLOY_USER || 'root'}@${env.DEPLOY_HOST}`;

  const { oldPid, newPid, remoteHash, probeStatus, endpoint } = await withSshKey(env, async (kp) => {
    const sshArgs = ['-i', kp, '-p', port, '-o', 'StrictHostKeyChecking=no', '-o', 'ConnectTimeout=10', dest];
    const sshRun = (remoteCmd, inputPath = '') => {
      const r = inputPath
        ? streamFileToSsh(inputPath, sshArgs, remoteCmd, { stdout: 'pipe', stderr: 'pipe', encoding: 'utf8' })
        : spawnSync('ssh', [...sshArgs, remoteCmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      if (r.error || r.status !== 0) {
        throw new Error(`SSH 热更命令失败 (${r.status}): ${r.stderr || r.stdout || r.error?.message || ''}`);
      }
      return stripTerminalNoise(r.stdout || '');
    };

    const prefs = await fetch(`${baseUrl}/api/Plugins/Preferences`, { headers: { Authorization: `Bearer ${token}` } });
    if (!prefs.ok) throw new Error(`插件归档预检失败: HTTP ${prefs.status}`);
    if ((await prefs.json()).pluginPrefs?.some(p => p.pluginId === opts.plugin && p.isArchived)) {
      throw new Error(`插件 ${opts.plugin} 已归档，未上传文件`);
    }
    const prevPid = (await readInstance()).processId;
    console.log(`==> 远端热更新 ${containerName}:${pluginDir} (oldPid=${prevPid || '未运行'})`);

    if (hasBin) {
      const dst = `${pluginDir}/${opts.plugin}`;
      sshRun(`docker exec -i ${containerName} sh -c 'mkdir -p ${pluginDir} && cat > ${dst}.hot && chmod +x ${dst}.hot && mv -f ${dst}.hot ${dst}'`, binPath);
      console.log('    synced binary (atomic inode swap)');
    }
    const manifestPath = path.join(srcDir, 'plugin.json');
    if (fs.existsSync(manifestPath)) {
      sshRun(`docker exec -i ${containerName} sh -c 'mkdir -p ${pluginDir} && cat > ${pluginDir}/plugin.json.hot && mv -f ${pluginDir}/plugin.json.hot ${pluginDir}/plugin.json'`, manifestPath);
      console.log('    synced plugin.json');
    }
    const uiDir = path.join(srcDir, 'ui');
    if (fs.existsSync(uiDir)) {
      const uiTar = path.join(os.tmpdir(), `lwt-plug-ui-${process.pid}-${Date.now()}.tar.gz`);
      try {
        const tarRes = spawnSync('tar', ['-czf', uiTar, '-C', uiDir, '.'], { stdio: 'inherit' });
        if (tarRes.status !== 0) throw new Error('打包 ui/ 失败');
        sshRun(`docker exec -i ${containerName} sh -c 'mkdir -p ${pluginDir}/ui && tar -xzf - -C ${pluginDir}/ui'`, uiTar);
        console.log('    synced ui/ directory');
      } finally {
        fs.rmSync(uiTar, { force: true });
      }
    }
    const libDir = path.join(srcDir, 'lib');
    if (fs.existsSync(libDir)) {
      const libTar = path.join(os.tmpdir(), `lwt-plug-lib-${process.pid}-${Date.now()}.tar.gz`);
      try {
        const tarRes = spawnSync('tar', ['-czf', libTar, '-C', libDir, '.'], { stdio: 'inherit' });
        if (tarRes.status !== 0) throw new Error('打包 lib/ 失败');
        sshRun(`docker exec -i ${containerName} sh -c 'mkdir -p ${pluginDir}/lib && tar -xzf - -C ${pluginDir}/lib'`, libTar);
        console.log('    synced lib/ directory');
      } finally {
        fs.rmSync(libTar, { force: true });
      }
    }
    const hooksDir = path.join(srcDir, 'hooks');
    if (fs.existsSync(hooksDir)) {
      const hooksTar = path.join(os.tmpdir(), `lwt-plug-hooks-${process.pid}-${Date.now()}.tar.gz`);
      try {
        const tarRes = spawnSync('tar', ['-czf', hooksTar, '-C', hooksDir, '.'], { stdio: 'inherit' });
        if (tarRes.status !== 0) throw new Error('打包 hooks/ 失败');
        sshRun(`docker exec -i ${containerName} sh -c 'mkdir -p ${pluginDir}/hooks && tar -xzf - -C ${pluginDir}/hooks && chmod +x ${pluginDir}/hooks/*.sh 2>/dev/null || true'`, hooksTar);
        console.log('    synced hooks/ directory');
      } finally {
        fs.rmSync(hooksTar, { force: true });
      }
    }

    const action = prevPid ? 'Restart' : 'Start';
    const rstRes = await fetch(`${baseUrl}/api/Plugins/${encodeURIComponent(opts.plugin)}/${action}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const rstText = await rstRes.text();
    if (!rstRes.ok) throw new Error(`${action} 失败: HTTP ${rstRes.status} ${rstText}`);
    console.log(`    API ${action} HTTP ${rstRes.status}`);

    let switchedPid = '', instance;
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      instance = await readInstance();
      const cur = instance.processId;
      if (cur && cur !== prevPid && instance.state === 2) {
        switchedPid = cur;
        break;
      }
    }

    if (!switchedPid) throw new Error('未检测到新插件进程进入运行状态');
    let actualHash = '';
    if (hasBin) {
      const rawHash = sshRun(`docker exec ${containerName} sha256sum ${pluginDir}/${opts.plugin} 2>/dev/null || true`);
      actualHash = (rawHash.match(/[0-9a-fA-F]{64}/) || [''])[0].toLowerCase();
      if (actualHash !== expectedHash) {
        throw new Error(`远端运行时二进制 SHA256 不匹配: expected=${expectedHash}, actual=${actualHash || '空'}`);
      }
    }

    let healthCode = '';
    const probePort = remoteProbePort(instance, manifest?.network?.port);
    const probePath = manifest?.probes?.liveness?.path || '/health';
    if (probePort) {
      console.log(`    实际探活端口: ${probePort}`);
      const rawHealth = sshRun(`docker exec ${containerName} curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${Number(probePort)}${probePath} 2>/dev/null || true`);
      healthCode = (rawHealth.trim().match(/(\d{3})\s*$/) || [''])[1] || '';
    }

    return { oldPid: prevPid, newPid: switchedPid, remoteHash: actualHash, probeStatus: healthCode, endpoint: action };
  });

  console.log(`    PID (${endpoint}): ${oldPid || 'none'} -> ${newPid || '未检测到切换'}`);
  if (remoteHash) console.log(`    SHA256 校验通过: ${remoteHash}`);
  if (manifest?.network?.port && !probeStatus) throw new Error('远端未返回探活状态码');
  if (probeStatus) {
    console.log(`    容器内健康探活 -> HTTP ${probeStatus}`);
    if (probeStatus !== '200') throw new Error(`远端插件健康探活失败: HTTP ${probeStatus}`);
  }
  // The bridge can be healthy while orcad is still starting.
  if (opts.plugin === 'orca') {
    const headers = { Authorization: `Bearer ${token}` };
    const status = await fetch(`${baseUrl}/plugins/orca/_control/status`, { headers });
    if (!status.ok) throw new Error(`Orca 状态读取失败: HTTP ${status.status}`);
    const { config, runtime } = await status.json();
    if (config.autoStartOrca && config.enableWebClient && runtime.hasWebClient) {
      const deadline = Date.now() + 75000;
      while (true) {
        const web = await fetch(`${baseUrl}/plugins/orca/web/web-index.html`, {
          headers, redirect: 'manual', signal: AbortSignal.timeout(5000)
        });
        if (web.ok && (await web.text()).includes('/__lwt_shim.js')) break;
        if (!web.bodyUsed) await web.body?.cancel();
        if (Date.now() >= deadline) throw new Error('Orca 工作台未在 75 秒内就绪');
        await sleep(1500);
      }
      console.log('    Orca 工作台 HTML 与代理脚本已就绪');
    }
  }
  console.log(`✅ 远端插件热更新完成 (${containerName}, plugin=${opts.plugin}, 零容器停机)`);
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
    console.log('用法: node scripts/hot-update-plugin.mjs --plugin <id> (--local | --target pfd70|pfd71|dev|prod | --env <path>) [--container <name>] [--build] [--dry-run] [--port 5270]');
    process.exit(opts.help ? 0 : 1);
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(opts.plugin)) {
    throw new Error(`非法插件 ID: ${opts.plugin}`);
  }
  const isRemote = !opts.local && Boolean(opts.target || opts.envFile);
  if (!opts.local && !isRemote) {
    throw new Error('请指定 --local 或远端目标 (--target pfd70|pfd71|dev|prod / --env <path>)');
  }

  const srcDir = path.join(REPO_ROOT, 'plugins', opts.plugin);
  if (!fs.existsSync(srcDir)) throw new Error(`插件源目录不存在: ${srcDir}`);

  const binPath = path.join(srcDir, opts.plugin);
  const cmdDir = path.join(srcDir, 'cmd', opts.plugin);
  const hasGoBuild = fs.existsSync(path.join(srcDir, 'go.mod')) && fs.existsSync(cmdDir);
  const manifestPath = path.join(srcDir, 'plugin.json');
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};

  if (isRemote) {
    if (opts.dryRun) {
      await runRemoteHotUpdate(opts, srcDir, binPath, fs.existsSync(binPath), manifest);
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
    await runRemoteHotUpdate(opts, srcDir, binPath, fs.existsSync(binPath), manifest);
    return;
  }

  const appDir = path.join(opts.appPluginsRoot, opts.plugin);
  const dataDir = path.join(opts.dataPluginsRoot, opts.plugin);
  const pidFile = path.join(dataDir, '.runtime', 'process.pid');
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  });
}
