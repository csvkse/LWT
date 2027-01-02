#!/usr/bin/env node
/**
 * 跨平台快速验证门禁脚本（Linux / macOS / Windows 通用，无需 pwsh）。
 *
 * 与 scripts/verify-fast.ps1 对齐，并复用 scripts/hot-update-bundle.mjs 的
 * resolveDotnet10Executable()，避免 Linux 容器中 mise 等工具将 PATH 上的 dotnet 遮蔽为非 10.x SDK。
 *
 * 用法：
 *   node scripts/verify-fast.mjs
 *   node scripts/verify-fast.mjs --skip-frontend
 *   node scripts/verify-fast.mjs --skip-dotnet
 *   node scripts/verify-fast.mjs --go-only --strict-embed
 *   node scripts/verify-fast.mjs --go-race
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolveDotnet10Executable } from './hot-update-bundle.mjs';

const require = createRequire(import.meta.url);
const { checkCommand: checkRemoteBuildGuard } = require('./check-remote-build-guard.cjs');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const goOnly = args.has('--go-only');
const goRace = args.has('--go-race');
const skipFrontend = goOnly || args.has('--skip-frontend');
const skipDotnet = goOnly || args.has('--skip-dotnet');
const strictEmbed = args.has('--strict-embed');

function runStep(title, cmd, cmdArgs, options = {}) {
  console.log(`\n== ${title} ==`);
  const res = spawnSync(cmd, cmdArgs, {
    cwd: options.cwd || REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    console.error(`FAILED: ${title}`);
    process.exit(res.status || 1);
  }
}

function listFiles(dir, suffix) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(suffix))
    .map((e) => path.join(dir, e.name))
    .sort();
}

if (!goOnly) {
  runStep('[0/7] Security Gate', process.execPath, [path.join(REPO_ROOT, '.githooks', 'security-gate.cjs'), '--full']);
}

if (!skipDotnet) {
  const rbGuard = checkRemoteBuildGuard('dotnet build LinuxWebTool.slnx', process.env);
  if (!rbGuard.allowed) {
    console.error(rbGuard.message);
    process.exit(3);
  }
  const { bin: dotnet } = resolveDotnet10Executable();
  if (!dotnet) {
    console.error('FAILED: 未找到 .NET 10 SDK（可通过环境变量 LWT_DOTNET_PATH 指定 dotnet 可执行文件路径）');
    process.exit(1);
  }
  runStep('[1/7] dotnet build', dotnet, ['build', path.join(REPO_ROOT, 'LinuxWebTool.slnx'), '-c', 'Release', '--nologo', '-v', 'q']);
  runStep('[2/7] Architecture Tests', dotnet, ['test', path.join(REPO_ROOT, 'tests', 'LinuxWebTool.ArchitectureTests', 'LinuxWebTool.ArchitectureTests.csproj'), '-c', 'Release', '--no-build', '--nologo']);
  runStep('[3/7] Unit Tests', dotnet, ['test', path.join(REPO_ROOT, 'tests', 'LinuxWebTool.UnitTests', 'LinuxWebTool.UnitTests.csproj'), '-c', 'Release', '--no-build', '--nologo']);
  runStep('[4/7] Integration Tests', dotnet, ['test', path.join(REPO_ROOT, 'tests', 'LinuxWebTool.IntegrationTests', 'LinuxWebTool.IntegrationTests.csproj'), '-c', 'Release', '--no-build', '--nologo', '--filter', 'Category!=External']);
}

if (!skipFrontend) {
  const wwwroot = path.join(REPO_ROOT, 'src', 'LinuxWebTool.WebHost', 'wwwroot');
  runStep('[5/7] Frontend Gate', process.execPath, [path.join(wwwroot, 'frontend-gate.cjs')]);
  runStep('[5/7] Token Lint', process.execPath, [path.join(REPO_ROOT, 'scripts', 'token-lint.cjs')]);
  const eslintBin = path.join(wwwroot, 'node_modules', '.bin', process.platform === 'win32' ? 'eslint.cmd' : 'eslint');
  if (fs.existsSync(eslintBin)) {
    runStep('[5/7] ESLint (errors only)', eslintBin, ['--quiet', 'app'], { cwd: wwwroot });
  } else {
    console.log('\nSKIP: [5/7] ESLint (node_modules 未安装；已在 frontend-gate.cjs 兜底)');
  }
  const frontendTests = listFiles(path.join(REPO_ROOT, 'tests', 'frontend'), '.test.mjs');
  if (frontendTests.length > 0) {
    runStep('[5/7] Frontend Unit Tests', process.execPath, ['--experimental-vm-modules', '--test', ...frontendTests]);
  }
}

if (!goOnly) {
  runStep('[6/7] Smoke & Guard Tests', process.execPath, [
    '--test',
    path.join(REPO_ROOT, 'tests', 'smoke', 'http-contract.test.mjs'),
    path.join(REPO_ROOT, 'tests', 'smoke', 'performance.test.mjs'),
    path.join(REPO_ROOT, 'tests', 'frontend', 'self-container-guard.test.mjs'),
    path.join(REPO_ROOT, 'tests', 'frontend', 'hot-update-and-sync-gates.test.mjs'),
    path.join(REPO_ROOT, 'tests', 'frontend', 'remote-build-policy.test.mjs'),
    path.join(REPO_ROOT, 'tests', 'frontend', 'plugin-security-gates.test.mjs'),
  ]);

  runStep('[6/7] Plugin Security & Quality Gate', process.execPath, [path.join(REPO_ROOT, 'scripts', 'check-plugin-security-gates.mjs')]);
  runStep('[6/7] TTS & Learning Plugin Root-Cause Gate', process.execPath, [path.join(REPO_ROOT, 'scripts', 'check-tts-and-learning-plugin-gates.mjs')]);
  runStep('[6/7] Notify Center Root-Cause Gate', process.execPath, [path.join(REPO_ROOT, 'scripts', 'check-notify-center-gates.mjs')]);

  const pluginRuntimeTests = listFiles(path.join(REPO_ROOT, 'plugins', '_runtime', 'tests'), '.test.cjs');
  if (pluginRuntimeTests.length > 0) {
    runStep('[6/7] Plugin Runtime Tests', process.execPath, ['--test', ...pluginRuntimeTests]);
  }

  runStep('[6/7] UI & Agent Contract Gate', process.execPath, [path.join(REPO_ROOT, 'scripts', 'verify-ui-and-agent-contracts.mjs')]);
  runStep('[6.5/7] Plugin Versioning Gate', process.execPath, [path.join(REPO_ROOT, 'scripts', 'check-plugin-versioning-gates.mjs')]);
}

const goCheck = spawnSync('go', ['version'], { stdio: 'ignore' });
if (!goCheck.error && goCheck.status === 0) {
  const pluginsRoot = path.join(REPO_ROOT, 'plugins');
  const goPlugins = fs.readdirSync(pluginsRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(pluginsRoot, e.name))
    .filter((dir) => fs.existsSync(path.join(dir, 'go.mod')))
    .sort();

  const hasGoTestFile = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'vendor') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (hasGoTestFile(full)) return true;
      } else if (entry.name.endsWith('_test.go')) {
        return true;
      }
    }
    return false;
  };

  const goTestArgs = goRace ? ['test', '-race', '-count=1', './...'] : ['test', '-count=1', './...'];
  const launcherDir = path.join(REPO_ROOT, 'tools', 'lwt-launcher');
  if (fs.existsSync(path.join(launcherDir, 'go.mod')) && hasGoTestFile(launcherDir)) {
    runStep('[7/7] lwt-launcher Go Tests', 'go', goTestArgs, { cwd: launcherDir });
  }

  for (const dir of goPlugins) {
    if (!hasGoTestFile(dir)) continue;
    const name = path.basename(dir);
    runStep(`[7/7] ${name} Go Tests`, 'go', goTestArgs, { cwd: dir });
  }

  // PLUGIN-EMBED-FRESHNESS：检查含 embed.go 且入库了预编译二进制的插件是否滞后于源码/UI
  const staleEmbeds = [];
  const latestMtime = (target) => {
    if (!fs.existsSync(target)) return 0;
    const st = fs.statSync(target);
    if (!st.isDirectory()) return st.mtimeMs;
    let max = 0;
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.runtime') continue;
      const full = path.join(target, entry.name);
      if (entry.isDirectory()) max = Math.max(max, latestMtime(full));
      else if (/\.(go|html|js|mjs|css)$/i.test(entry.name) && !entry.name.endsWith('_test.go')) {
        max = Math.max(max, fs.statSync(full).mtimeMs);
      }
    }
    return max;
  };
  for (const dir of goPlugins) {
    const name = path.basename(dir);
    const binPath = path.join(dir, name);
    const hasEmbed = fs.existsSync(path.join(dir, 'embed.go'))
      || fs.existsSync(path.join(dir, 'internal', 'web', 'web.go'));
    if (!hasEmbed || !fs.existsSync(binPath)) continue;
    const binMtime = fs.statSync(binPath).mtimeMs;
    const srcMtime = latestMtime(dir);
    if (srcMtime > binMtime + 2000) staleEmbeds.push(name);
  }
  if (staleEmbeds.length > 0) {
    const msg = `[PLUGIN-EMBED-FRESHNESS] 以下插件的入库二进制早于最新源码/UI：${staleEmbeds.join(', ')}（请按需重编并走插件热更新）`;
    if (strictEmbed) {
      console.error(msg);
      process.exit(1);
    } else {
      console.warn(`\nWARN: ${msg}`);
    }
  }
}

console.log('\nAll Fast Gate Verifications PASSED.');
