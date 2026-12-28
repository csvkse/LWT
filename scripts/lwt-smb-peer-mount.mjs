#!/usr/bin/env node
/**
 * LWT 节点间 SMB 跨机共享与挂载一键固化脚本（幂等、支持 --dry-run）
 *
 * 功能：
 *   1. 在源 LWT 节点（如 pfd70）幂等创建 Samba 共享（默认只读 ro + guest）
 *   2. 在目标 LWT 节点（如 pfd71）幂等创建 SMB 挂载项并执行挂载
 *   3. 轮询确认挂载状态达到「已挂载」
 *
 * 用法示例：
 *   node scripts/lwt-smb-peer-mount.mjs \
 *     --source pfd70 --target pfd71 \
 *     --source-path /data/lwt/workhadarchives \
 *     --mount-point /data/lwt/workhadarchives \
 *     --dry-run
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseEnvFile } from './hot-update-bundle.mjs';

// NODE_PRESETS only maps node IDs to env files; the URL/host are derived from
// DEPLOY_HOST/WEB_BASE_URL in the env file so no LAN address is hardcoded here.
const NODE_PRESETS = {
  pfd70: 'env/.env.prodfordev.70',
  pfd71: 'env/.env.prodfordev.71',
  prod60: 'env/.env.prod.60',
  dev70: 'env/.env.dev.70'
};

function parseArgs(argv) {
  const opts = {
    source: null,
    target: null,
    sourcePath: null,
    shareName: null,
    mountPoint: null,
    readWrite: false,
    username: null,
    password: null,
    dryRun: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--source') opts.source = argv[++i];
    else if (a === '--target') opts.target = argv[++i];
    else if (a === '--source-path') opts.sourcePath = argv[++i];
    else if (a === '--share-name') opts.shareName = argv[++i];
    else if (a === '--mount-point') opts.mountPoint = argv[++i];
    else if (a === '--read-write') opts.readWrite = true;
    else if (a === '--username') opts.username = argv[++i];
    else if (a === '--password') opts.password = argv[++i];
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') {
      console.log('用法: node scripts/lwt-smb-peer-mount.mjs --source <pfd70|pfd71|...> --target <pfd71|...> --source-path <路径> [--share-name <名>] [--mount-point <目标路径>] [--read-write] [--dry-run]');
      process.exit(0);
    }
  }
  return opts;
}

function resolveNode(id) {
  const envFile = NODE_PRESETS[id];
  if (!envFile) {
    throw new Error(`未知节点标识 "${id}"，支持: ${Object.keys(NODE_PRESETS).join(', ')}`);
  }
  if (!fs.existsSync(envFile)) {
    throw new Error(`缺少节点凭据文件: ${envFile}`);
  }
  const env = parseEnvFile(fs.readFileSync(envFile, 'utf8'));
  const port = env.WEB_PORT || '';
  const host = (env.DEPLOY_HOST || '').trim();
  let url = (env.WEB_BASE_URL || '').trim();
  if (!url && host) url = `http://${host}${port ? ':' + port : ''}`;
  if (!url || !host) {
    throw new Error(`节点 ${id} 的 ${envFile} 缺少 DEPLOY_HOST 或 WEB_BASE_URL`);
  }
  return { envFile, password: env.WEB_ADMIN_PASSWORD, host, url: url.replace(/\/+$/, '') };
}

async function login(node) {
  const res = await fetch(`${node.url}/api/Auth/Login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: node.password })
  });
  if (!res.ok) throw new Error(`登录 ${node.url} 失败: HTTP ${res.status}`);
  const { token } = await res.json();
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.source || !opts.target || !opts.sourcePath) {
    console.error('错误: 必须指定 --source, --target 和 --source-path');
    process.exit(1);
  }

  const src = resolveNode(opts.source);
  const dst = resolveNode(opts.target);
  const shareName = opts.shareName || path.posix.basename(opts.sourcePath.replace(/\/+$/, ''));
  const mountPoint = opts.mountPoint || opts.sourcePath;
  const serverUnc = `//${src.host}/${shareName}`;
  const isGuest = !opts.username;
  const mountOptions = `vers=3.0,${isGuest ? 'guest,' : ''}${opts.readWrite ? 'rw' : 'ro'}`;

  console.log('[SMB-Peer] 计划:', JSON.stringify({
    source: `${opts.source} (${src.url})`,
    target: `${opts.target} (${dst.url})`,
    sourcePath: opts.sourcePath,
    shareName,
    serverUnc,
    mountPoint,
    readOnly: !opts.readWrite,
    guest: isGuest,
    dryRun: opts.dryRun
  }, null, 2));

  if (opts.dryRun) {
    console.log('[SMB-Peer] Dry-run 模式，未执行远程变更。');
    return;
  }

  const [hSrc, hDst] = await Promise.all([login(src), login(dst)]);

  // 1. 源节点幂等检查/创建 Samba 共享
  const sambaCfg = await (await fetch(`${src.url}/api/Services/Config/Samba`, { headers: hSrc })).json();
  const existingShare = (sambaCfg.shares || []).find(s => s.name === shareName);
  if (existingShare) {
    console.log(`[SMB-Peer] 源节点共享 "${shareName}" 已存在 (${existingShare.path})，跳过创建。`);
  } else {
    const r = await fetch(`${src.url}/api/Services/Config/Samba/Shares`, {
      method: 'POST',
      headers: hSrc,
      body: JSON.stringify({
        name: shareName,
        path: opts.sourcePath,
        comment: `LWT peer share for ${opts.target}`,
        readOnly: !opts.readWrite,
        guestOk: isGuest,
        browseable: true
      })
    });
    if (!r.ok) throw new Error(`源节点创建共享失败: HTTP ${r.status} ${await r.text()}`);
    console.log(`[SMB-Peer] ✅ 源节点共享 "${shareName}" 创建并重载成功。`);
  }

  // 2. 目标节点幂等检查/创建 SMB 挂载项
  const mounts = await (await fetch(`${dst.url}/api/SmbMounts`, { headers: hDst })).json();
  let mountItem = mounts.find(m => m.localPath === mountPoint || m.server === serverUnc);
  if (!mountItem) {
    const payload = {
      name: serverUnc,
      server: serverUnc,
      localPath: mountPoint,
      options: mountOptions,
      autoMount: true,
      enabled: true,
      description: `${opts.source} -> ${opts.target} (${opts.readWrite ? 'RW' : 'RO'})`
    };
    if (opts.username) {
      payload.username = opts.username;
      payload.password = opts.password || '';
    }
    const r = await fetch(`${dst.url}/api/SmbMounts`, {
      method: 'POST',
      headers: hDst,
      body: JSON.stringify(payload)
    });
    if (!r.ok) throw new Error(`目标节点创建挂载项失败: HTTP ${r.status} ${await r.text()}`);
    mountItem = await r.json();
    console.log(`[SMB-Peer] ✅ 目标节点挂载项创建成功: id=${mountItem.id}`);
  } else {
    console.log(`[SMB-Peer] 目标节点挂载项已存在: id=${mountItem.id}, status=${mountItem.statusText}`);
  }

  // 3. 如未挂载则触发挂载并轮询确认
  if (mountItem.status !== 1) {
    const mr = await fetch(`${dst.url}/api/SmbMounts/${mountItem.id}/Mount`, { method: 'POST', headers: hDst });
    if (!mr.ok) throw new Error(`触发挂载失败: HTTP ${mr.status} ${await mr.text()}`);
    for (let i = 0; i < 15; i++) {
      await new Promise(ok => setTimeout(ok, 1000));
      const updated = (await (await fetch(`${dst.url}/api/SmbMounts`, { headers: hDst })).json())
        .find(m => m.id === mountItem.id);
      if (updated?.status === 1) {
        console.log(`[SMB-Peer] ✅ 挂载就绪: ${serverUnc} -> ${mountPoint}`);
        return;
      }
      if (updated?.health?.lastError) {
        throw new Error(`挂载失败: ${updated.health.lastError}`);
      }
    }
    throw new Error('等待挂载就绪超时（15s）');
  } else {
    console.log(`[SMB-Peer] ✅ 已处于挂载状态: ${serverUnc} -> ${mountPoint}`);
  }
}

main().catch(err => {
  console.error('[SMB-Peer] 失败:', err.message);
  process.exit(1);
});
