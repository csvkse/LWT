#!/usr/bin/env node
/**
 * wwwroot 全量一致性与防漂移门禁（SHA256）。
 *
 * 背景：局部同步少数改动文件后执行 docker build，会把远程工作区里
 * 较旧的 CSS/JS 一并烤进新镜像，造成界面样式与功能静默回退。
 *
 * 用法：
 *   node scripts/check-wwwroot-sync.mjs --target-dir /path/to/remote/wwwroot
 *   node scripts/check-wwwroot-sync.mjs --url http://10.126.1.70:5272 --files app/design-system/components.css,app/design-system/foundations.css,app/design-system/shell.css,app/index.html
 *
 * 退出码：0 = 完全一致；2 = 发现缺失或漂移文件。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_WWWROOT = path.join(REPO_ROOT, 'src', 'LinuxWebTool.WebHost', 'wwwroot');

export function hashFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function collectHashes(rootDir) {
  const out = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
        out[rel] = hashFile(full);
      }
    }
  };
  walk(rootDir);
  return out;
}

export function compareHashMaps(localHashes, remoteHashes) {
  const missing = [];
  const stale = [];
  for (const [rel, hash] of Object.entries(localHashes)) {
    if (!(rel in remoteHashes)) missing.push(rel);
    else if (remoteHashes[rel] !== hash) stale.push(rel);
  }
  missing.sort();
  stale.sort();
  return { ok: missing.length === 0 && stale.length === 0, missing, stale };
}

function parseArgs(argv) {
  const opts = { localDir: DEFAULT_WWWROOT, targetDir: '', url: '', files: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--local-dir') opts.localDir = path.resolve(argv[++i]);
    else if (a === '--target-dir') opts.targetDir = path.resolve(argv[++i]);
    else if (a === '--url') opts.url = argv[++i].replace(/\/+$/, '');
    else if (a === '--files') opts.files = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
  }
  return opts;
}

async function checkRemoteUrl(baseUrl, localDir, files) {
  const targets = files.length ? files : [
    'app/index.html',
    'app/config.js',
    'app/design-system/tokens.primitive.css',
    'app/design-system/tokens.semantic.css',
    'app/design-system/foundations.css',
    'app/design-system/components.css',
    'app/design-system/shell.css',
    'app/design-system/video-player.css',
  ];
  const localHashes = {};
  const remoteHashes = {};
  for (const rel of targets) {
    const full = path.join(localDir, rel);
    if (!fs.existsSync(full)) continue;
    localHashes[rel] = hashFile(full);
    try {
      const res = await fetch(`${baseUrl}/${rel}`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        remoteHashes[rel] = crypto.createHash('sha256').update(buf).digest('hex');
      }
    } catch { /* treated as missing */ }
  }
  return compareHashMaps(localHashes, remoteHashes);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let result;
  if (opts.targetDir) {
    if (!fs.existsSync(opts.targetDir)) {
      console.error(`[WWWROOT-SYNC] 目标目录不存在: ${opts.targetDir}`);
      process.exit(2);
    }
    result = compareHashMaps(collectHashes(opts.localDir), collectHashes(opts.targetDir));
  } else if (opts.url) {
    result = await checkRemoteUrl(opts.url, opts.localDir, opts.files);
  } else {
    throw new Error('请指定 --target-dir <dir> 或 --url <http://host:port>');
  }

  if (!result.ok) {
    console.error(`[WWWROOT-SYNC] 检测到前端静态资源漂移（缺失 ${result.missing.length}，不一致 ${result.stale.length}）：`);
    for (const f of result.missing.slice(0, 20)) console.error(`  MISSING: ${f}`);
    for (const f of result.stale.slice(0, 20)) console.error(`  STALE:   ${f}`);
    console.error('修复：禁止局部同步后执行 docker build；请全量同步 src/LinuxWebTool.WebHost/wwwroot 或改用 node scripts/hot-update-bundle.mjs。');
    process.exit(2);
  }
  console.log('[WWWROOT-SYNC] ✅ 前端静态资源校验一致');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[WWWROOT-SYNC] ❌ ${err.message}`);
    process.exit(1);
  });
}
