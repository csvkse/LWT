#!/usr/bin/env node
/**
 * AO-Vis 插件共性根因自动化门禁（纯 Node ESM，零外部依赖）。
 *
 * 覆盖 5 类共性根因门禁：
 *  - AO-VIS-G1: plugin.json 单一 stripPrefix:true 路由 + server.go 注册 GET /health
 *  - AO-VIS-G2: ui/app.js 兼容 /plugins/<id> 与 /api/Plugins/<id>/ 双入口映射，禁硬编码 /api/ao 或 ./api/ao
 *  - AO-VIS-G3: internal/server/*.go 禁出现已证伪 CLI 假参数（--expected-version/--content-file/--manifest-file/--template-file/--eol）
 *  - AO-VIS-G4: 安全红线（禁 sh -c、禁 credentials 写接口、禁写 .agents）
 *  - AO-VIS-G5: Go 单元测试（go test ./...）与前端 JS 语法检查（node --check）
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'ao-vis');

const results = [];
function record(id, ok, detail) {
  results.push({ id, ok, detail });
  const icon = ok ? 'PASS' : 'FAIL';
  console.log(`[${icon}] ${id}: ${detail}`);
}

function readText(rel) {
  return fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
}

// AO-VIS-G1: Ingress 单路由 stripPrefix:true + GET /health
try {
  const manifest = JSON.parse(readText('plugin.json'));
  const routes = manifest?.ingress?.routes || [];
  const hasSingleStripRoot =
    routes.length === 1 &&
    routes[0]?.match?.path === '/' &&
    routes[0]?.target?.stripPrefix === true;
  const serverGo = readText('internal/server/server.go');
  const hasHealthRoute = /HandleFunc\(\s*"GET \/health"/.test(serverGo);
  record(
    'AO-VIS-G1',
    hasSingleStripRoot && hasHealthRoute,
    hasSingleStripRoot && hasHealthRoute
      ? 'Ingress 单一 stripPrefix:true 路由且已注册 GET /health'
      : `routeOK=${hasSingleStripRoot}, healthRouteOK=${hasHealthRoute}`,
  );
} catch (e) {
  record('AO-VIS-G1', false, e.message);
}

// AO-VIS-G2: 前端双入口 URL 前缀映射
try {
  const appJs = readText('ui/app.js');
  const hasPluginsMatch = /\\\/plugins\\\/\[\^\/\]\+/.test(appJs);
  const hasAssetsMatch = /\\\/api\\\/Plugins\\\/\(\[\^\/\]\+\)\\\//i.test(appJs);
  const hasHardcodedApi = /const\s+API\s*=\s*['"]\.?\/api\/ao['"]/.test(appJs);
  const ok = hasPluginsMatch && hasAssetsMatch && !hasHardcodedApi;
  record(
    'AO-VIS-G2',
    ok,
    ok
      ? 'ui/app.js 已覆盖 /plugins/<id> 与 /api/Plugins/<id>/ 双入口映射且无硬编码 API 根路径'
      : `pluginsMatch=${hasPluginsMatch}, assetsMatch=${hasAssetsMatch}, hardcoded=${hasHardcodedApi}`,
  );
} catch (e) {
  record('AO-VIS-G2', false, e.message);
}

// AO-VIS-G3: CLI 参数契约防漂移
try {
  const serverDir = path.join(PLUGIN_DIR, 'internal', 'server');
  const goFiles = fs.readdirSync(serverDir).filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'));
  const forbiddenFlags = ['--expected-version', '--content-file', '--manifest-file', '--template-file', '--eol'];
  const hits = [];
  for (const f of goFiles) {
    const content = fs.readFileSync(path.join(serverDir, f), 'utf8');
    for (const flag of forbiddenFlags) {
      if (content.includes(`"${flag}"`)) {
        hits.push(`${f}:${flag}`);
      }
    }
  }
  record(
    'AO-VIS-G3',
    hits.length === 0,
    hits.length === 0 ? '未检出已证伪的 CLI 假参数' : `检出非法 CLI 参数: ${hits.join(', ')}`,
  );
} catch (e) {
  record('AO-VIS-G3', false, e.message);
}

// AO-VIS-G4: 安全红线（无 sh -c、无 credentials 写路由）
try {
  const internalDir = path.join(PLUGIN_DIR, 'internal');
  const violations = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.go') && !ent.name.endsWith('_test.go')) {
        const text = fs.readFileSync(full, 'utf8');
        if (/exec\.Command(?:Context)?\([^)]*"(?:sh|bash)"/.test(text)) {
          violations.push(`${path.relative(PLUGIN_DIR, full)}:shell-exec`);
        }
        if (/HandleFunc\(\s*"(?:PUT|POST|DELETE)\s+\/api\/ao\/credentials/.test(text)) {
          violations.push(`${path.relative(PLUGIN_DIR, full)}:credentials-write-route`);
        }
      }
    }
  }
  walk(internalDir);
  record(
    'AO-VIS-G4',
    violations.length === 0,
    violations.length === 0 ? '无 shell 派生、无凭据写路由' : `安全红线违规: ${violations.join(', ')}`,
  );
} catch (e) {
  record('AO-VIS-G4', false, e.message);
}

// AO-VIS-G5: Go 单测 + 前端 JS 语法检查
try {
  const goTest = spawnSync('go', ['test', './...'], { cwd: PLUGIN_DIR, encoding: 'utf8' });
  const jsCheck = spawnSync('node', ['--check', path.join(PLUGIN_DIR, 'ui', 'app.js')], { encoding: 'utf8' });
  const ok = goTest.status === 0 && jsCheck.status === 0;
  record(
    'AO-VIS-G5',
    ok,
    ok
      ? 'go test ./... 与 node --check ui/app.js 全部通过'
      : `goTest=${goTest.status}, jsCheck=${jsCheck.status}`,
  );
} catch (e) {
  record('AO-VIS-G5', false, e.message);
}

const failed = results.filter((r) => !r.ok);
console.log(`\nAO-Vis Gates Summary: ${results.length - failed.length}/${results.length} passed.`);
process.exit(failed.length === 0 ? 0 : 1);
