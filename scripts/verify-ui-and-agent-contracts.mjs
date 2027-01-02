#!/usr/bin/env node
/**
 * Zero-dependency UI / agent contract regression script.
 *
 * Guards three behaviours that static styling gates cannot see:
 *   1. WorkbenchEnhancePopover must never overwrite the whole preference
 *      snapshot with a stale in-memory copy (per-plugin patches get reverted).
 *   2. workbenchEnhancer must keep L2 behaviour atoms independent from the
 *      scrollbar decision, and must surface cross-origin frames honestly.
 *   3. CloudCLI agent shims live in its private bin dir, inherit the persisted
 *      config home, stay LF-only, and never write shared PATH directories.
 *
 * Usage: node scripts/verify-ui-and-agent-contracts.mjs
 * Exit 0 when every contract holds, 1 with a reason otherwise.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'src', 'LinuxWebTool.WebHost', 'wwwroot', 'app');

const failures = [];
const pass = (label) => console.log(`  ok  ${label}`);
const fail = (label, reason) => {
  failures.push(`${label}: ${reason}`);
  console.error(`  FAIL ${label} — ${reason}`);
};
const check = (label, condition, reason) => (condition ? pass(label) : fail(label, reason));

function readApp(rel) {
  const file = path.join(APP, rel);
  if (!fs.existsSync(file)) {
    fail(rel, '文件不存在');
    return null;
  }
  return fs.readFileSync(file, 'utf8');
}

// ---------------------------------------------------------------- 1. popover
function verifyPopoverPersistence() {
  console.log('[1] WorkbenchEnhancePopover 偏好快照');
  const source = readApp(path.join('components', 'plugins', 'WorkbenchEnhancePopover.js'));
  if (!source) return;

  const persistBlock = source.match(/const persist\s*=\s*\([^)]*\)\s*=>\s*\{([\s\S]*?)\n\s*\};/);
  check('persist() 存在', Boolean(persistBlock), '未找到 const persist = () => { ... }');
  const body = persistBlock ? persistBlock[1] : '';

  check(
    'persist() 不使用整份旧快照覆写',
    !/saveWorkbenchPrefs\s*\(\s*prefs\.value\s*\)/.test(body),
    '检测到 saveWorkbenchPrefs(prefs.value)：会把单插件补丁覆盖回内存旧快照',
  );
  check(
    'persist() 通过 loadWorkbenchPrefs() 回填',
    /loadWorkbenchPrefs\s*\(\s*\)/.test(body),
    'persist() 必须重新读取持久化状态，而不是信任内存 prefs.value',
  );
  check(
    '模块内不存在 saveWorkbenchPrefs 反模式',
    !/saveWorkbenchPrefs\s*\(/.test(source),
    '组件层不应整份写入偏好，写入者只能是 workbenchEnhancer 的 setPluginWorkbenchPref 等增量 API',
  );
}

// --------------------------------------------------------------- 2. enhancer
function verifyEnhancerAtoms() {
  console.log('[2] workbenchEnhancer L2 原子与跨域状态');
  const source = readApp(path.join('utils', 'workbenchEnhancer.js'));
  if (!source) return;

  check(
    'suppressScrollbar 与整体验证解耦',
    /const suppressScrollbar = upstreamOwnsScrollbar && !explicit;/.test(source)
      && /suppressScrollbar && enhancerIds\.size === 0/.test(source)
      && /wantApply && !suppressScrollbar \? SCROLLBAR_CSS/.test(source),
    '上游自绘滚动条只能抑制滚动条 CSS；若连带跳过 L2 原子增强即为退化',
  );
  check(
    '行为原子先于 CSS 兜底绑定',
    /if \(id === 'behavior:hotkey-bridge'\) bindHotkeys[\s\S]{0,400}?if \(ATOM_CSS\[id\]\)/.test(source)
      && /if \(id === 'behavior:mobile-viewport'\) bindViewport/.test(source),
    'bindHotkeys/bindViewport 必须先于 ATOM_CSS 分支执行，否则行为原子会被 CSS 兜底吞掉',
  );
  check(
    'cross-origin 状态被显式处理',
    /result\.status = 'cross-origin'/.test(source) && /跨域/.test(source),
    '无法访问 contentDocument 时必须标记 cross-origin 并给出原因，而不是静默 applied',
  );
}

// ------------------------------------------------------------- 3. agent shim
function verifyAgentShims() {
  console.log('[3] CloudCLI agent PATH shim');
  const agentsPath = path.join(ROOT, 'plugins', 'cloudcli', 'lib', 'agents.js');
  if (!fs.existsSync(agentsPath)) {
    fail('agents.js', '文件不存在');
    return;
  }
  const agents = require(agentsPath);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-agent-contract-'));
  const home = path.join(tmpRoot, 'home');
  const tree = path.join(tmpRoot, 'tree');
  const shimDir = path.join(tmpRoot, 'shim');
  const configHome = path.join(tmpRoot, 'persisted');
  const nodeBin = path.join(tmpRoot, 'node', 'bin', 'node');
  const previousHome = process.env.HOME;

  try {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(path.join(configHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(configHome, '.codex'), { recursive: true });
    fs.mkdirSync(path.dirname(nodeBin), { recursive: true });
    fs.writeFileSync(nodeBin, '#!/bin/sh\n', { mode: 0o755 });
    // The shims are written for the container; HOME only decides where the
    // PATH block lands, so it is redirected into the sandbox.
    process.env.HOME = home;

    const claudeBin = path.join(tree, 'node_modules', '@anthropic-ai', 'claude-agent-sdk-linux-x64-musl', 'claude');
    const codexJs = path.join(tree, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    for (const [file, size] of [[claudeBin, 2 * 1024 * 1024], [codexJs, 4096]]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '#'.repeat(size));
    }

    const privateDir = path.join(tmpRoot, 'private-bin');
    const legacyMarker = '# managed by lwt-cloudcli-agents\n';
    fs.writeFileSync(path.join(shimDir, 'claude'), `#!/bin/sh\n${legacyMarker}exec old\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(shimDir, 'codex'), '#!/bin/sh\nexec foreign\n', { mode: 0o755 });

    const published = agents.publishToPath({
      root: tree,
      nodeBin,
      configHome,
      privateDir,
      legacyDirs: [shimDir],
    });
    const linkedIds = published.linked.map((item) => item.id).sort();
    check('publishToPath 发布 claude/codex', linkedIds.join(',') === 'claude,codex', `实际发布: ${linkedIds.join(',') || '(none)'}`);
    check(
      'publishToPath 只写私有目录，不触碰共享 PATH',
      !fs.existsSync(path.join(shimDir, 'claude'))
        && fs.existsSync(path.join(shimDir, 'codex'))
        && !fs.existsSync(path.join(home, '.bashrc'))
        && !fs.existsSync(path.join(home, '.profile')),
      '共享 PATH 只应清理带 CloudCLI 标记的普通文件，外来文件与 rc 文件不得触碰',
    );

    const claudeShim = path.join(privateDir, 'claude');
    const codexShim = path.join(privateDir, 'codex');
    const claudeText = fs.existsSync(claudeShim) ? fs.readFileSync(claudeShim, 'utf8') : '';
    const codexText = fs.existsSync(codexShim) ? fs.readFileSync(codexShim, 'utf8') : '';

    check('claude shim 存在', Boolean(claudeText), 'publishToPath 未生成 claude shim');
    check(
      '私有 shim 带 ownership 标记',
      claudeText.includes(legacyMarker.trim()) && codexText.includes(legacyMarker.trim()),
      '私有 shim 必须携带 managed by lwt-cloudcli-agents 标记',
    );
    // Paths are emitted verbatim inside single quotes; compare slash-normalised
    // so the same assertions hold on a Windows checkout and in the container.
    const slash = (value) => value.replace(/\\/g, '/');
    check(
      'claude shim 继承 CLAUDE_CONFIG_DIR',
      /\[ -z "\$CLAUDE_CONFIG_DIR" \]/.test(claudeText) && slash(claudeText).includes(`${slash(configHome)}/.claude`),
      'shim 必须仅在 CLAUDE_CONFIG_DIR 为空时回退到持久化目录，不得覆盖用户自定义',
    );
    check('claude shim 仅使用 LF', claudeText.length > 0 && !claudeText.includes('\r'), 'shim 含 CR，容器内 /bin/sh 会报语法错误');
    check(
      'codex shim 继承 CODEX_HOME',
      /\[ -z "\$CODEX_HOME" \]/.test(codexText) && slash(codexText).includes(`${slash(configHome)}/.codex`),
      'codex shim 缺少 CODEX_HOME 回退逻辑',
    );
    check(
      'codex shim 使用托管 Node 执行',
      slash(codexText).includes(slash(nodeBin)) && codexText.includes('codex.js'),
      'codex 是 JS 入口，shim 必须通过托管 Node 二进制执行',
    );
    check('codex shim 仅使用 LF', codexText.length > 0 && !codexText.includes('\r'), 'shim 含 CR');
  } catch (error) {
    fail('agent shim 实测', error && error.message ? error.message : String(error));
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// ------------------------------------------------------- 4. iframe bridge
function verifyPluginIframeBridge() {
  console.log('[4] usePluginIframeBridge 统一消息桥');
  const source = readApp(path.join('composables', 'usePluginIframeBridge.js'));
  if (!source) return;

  check(
    '校验 event.source 与 iframe contentWindow 一致',
    /event\.source\s*!==\s*iframeWindow/.test(source) || /event\.source\s*!==\s*iframeRef\?\.value\?\.contentWindow/.test(source),
    '必须拒绝非本 iframe 发出的 message（伪造来源）',
  );
  check(
    '校验 isActiveRef 失活态',
    /isActiveRef\s*&&\s*!isActiveRef\.value/.test(source) || /!isActiveRef\.value/.test(source),
    '失活（弹窗关闭/视图切走）时必须丢弃 message',
  );
  check(
    '挂载/卸载成对注册 message 监听',
    /onMounted\(\s*\(\)\s*=>\s*\{[\s\S]{0,200}?window\.addEventListener\('message'/.test(source)
      && /onBeforeUnmount\(\s*\(\)\s*=>\s*\{[\s\S]{0,200}?window\.removeEventListener\('message'/.test(source),
    'addEventListener 必须与 removeEventListener 成对，否则组件反复挂载会泄漏监听',
  );
  check(
    '导出 postPluginEnv 且投递 LWT_PLUGIN_ENV',
    /(?:export\s+)?function\s+postPluginEnv\s*\(/.test(source) && /LWT_PLUGIN_ENV/.test(source)
      && /return\s*\{[^}]*postPluginEnv/.test(source),
    'postPluginEnv 必须存在、经 composable 返回，并投递 LWT_PLUGIN_ENV',
  );

  for (const rel of [
    path.join('components', 'plugins', 'PluginWebviewModal.js'),
    path.join('views', 'WorkbenchView.js'),
  ]) {
    const consumer = readApp(rel);
    if (!consumer) continue;
    const label = rel.replace(/\\/g, '/');
    check(
      `${label} 使用 usePluginIframeBridge`,
      /import\s*\{[^}]*usePluginIframeBridge[^}]*\}\s*from\s*['"][^'"]*usePluginIframeBridge\.js['"]/.test(consumer),
      '必须 import usePluginIframeBridge 并停止裸注册 message 监听',
    );
    check(
      `${label} 不再裸注册 message`,
      !/window\.addEventListener\s*\(\s*['"]message['"]/.test(consumer),
      'window.addEventListener("message") 必须收敛到 usePluginIframeBridge',
    );
  }
}

// ------------------------------------------- 5. plugin module load smoke
const PLUGIN_LOAD_SMOKE = [
  ['plugins', 'cloudcli', 'lib', 'cloudcli.js'],
  ['plugins', 'cloudcli', 'lib', 'config.js'],
  ['plugins', 'paseo', 'lib', 'paseo.js'],
  ['plugins', 'paseo', 'lib', 'config.js'],
  ['plugins', 'dsh', 'lib', 'config.js'],
  ['plugins', 'dsh', 'lib', 'service.js'],
  ['plugins', 'web-vscode', 'lib', 'config.js'],
];

function verifyPluginModuleLoads() {
  console.log('[5] 插件模块 require() 静态加载冒烟');
  for (const segments of PLUGIN_LOAD_SMOKE) {
    const file = path.join(ROOT, ...segments);
    const label = segments.join('/');
    if (!fs.existsSync(file)) {
      fail(label, '文件不存在');
      continue;
    }
    try {
      const mod = require(file);
      check(`${label} 导出可用`, Boolean(mod) && Object.keys(mod).length > 0, 'require() 成功但模块没有任何导出');
    } catch (error) {
      fail(label, `require() 失败（语法或依赖破损，热更前必须拦截）：${error && error.message ? error.message : String(error)}`);
    }
  }
}

// ------------------------------------------- 6. dsh workspace HOME boundary
/**
 * dsh's HOME must stay isolated in `dshHome` (inside the plugin volume) so
 * child tools (.claude, .commandcode, .npm, .playwright-mcp, etc.) never
 * pollute the shared /data/lwt/works tree. Meanwhile, LWT_WORKSPACES_ROOT is
 * projected to `config.workspacesRoot` and the directory picker is patched to
 * default to it. The manifest must also mark `workspacesRoot` restart-gated.
 */
function verifyDshWorkspaceHomeContract() {
  console.log('[6] DSH 工作区 HOME 边界');
  const serviceFile = path.join(ROOT, 'plugins', 'dsh', 'lib', 'service.js');
  const manifestFile = path.join(ROOT, 'plugins', 'dsh', 'plugin.json');

  if (!fs.existsSync(serviceFile)) {
    fail('plugins/dsh/lib/service.js', '文件不存在');
  } else {
    const source = fs.readFileSync(serviceFile, 'utf8');
    check(
      'dsh HOME 隔离在 dshHome（不污染共享工作区）',
      /HOME:\s*dshHome/.test(source) && !/HOME:\s*config\.workspacesRoot/.test(source),
      'service.js 未将 HOME 隔离到 dshHome，会导致子工具向 /data/lwt/works 写入配置目录',
    );
    check(
      'dsh 透传 LWT_WORKSPACES_ROOT 并修补目录选择器默认根',
      /LWT_WORKSPACES_ROOT:\s*config\.workspacesRoot/.test(source) && /patchDirectoryPicker\s*\(/.test(source),
      'service.js 缺少 LWT_WORKSPACES_ROOT 透传或 patchDirectoryPicker 调用',
    );
  }

  if (!fs.existsSync(manifestFile)) {
    fail('plugins/dsh/plugin.json', '文件不存在');
    return;
  }
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch (error) {
    fail('plugins/dsh/plugin.json', `JSON 解析失败：${error && error.message ? error.message : String(error)}`);
    return;
  }
  const property = manifest?.configSchema?.properties?.workspacesRoot;
  check(
    'workspacesRoot 标记 x-restart-required',
    Boolean(property) && property['x-restart-required'] === true,
    'plugin.json 的 configSchema.properties.workspacesRoot 缺少 "x-restart-required": true',
  );
}

// The agents module is CommonJS and resolves the shared runtime library from
// the repo; importing it is enough, no container runtime is started.

// ------------------------------------------- 7. native Go plugin build contract
function verifyNativeGoPluginPackaging() {
  console.log('[7] 原生 Go 插件统一打包契约');
  const builderScript = path.join(ROOT, 'plugins', '_runtime', 'build-native-plugins.sh');
  check(
    'plugins/_runtime/build-native-plugins.sh 存在',
    fs.existsSync(builderScript),
    '缺少统一原生 Go 插件构建脚本 plugins/_runtime/build-native-plugins.sh',
  );

  for (const df of ['Dockerfile', 'Dockerfile.dev', 'Dockerfile.prodfordev']) {
    const dfPath = path.join(ROOT, df);
    if (!fs.existsSync(dfPath)) continue;
    const content = fs.readFileSync(dfPath, 'utf8');
    check(
      `${df} 调用 build-native-plugins.sh`,
      content.includes('plugins/_runtime/build-native-plugins.sh'),
      `${df} 未接入统一原生 Go 插件构建脚本，新增原生插件将被遗漏`,
    );
  }

  let baselineGoMinor = [1, 24];
  const pfdPath = path.join(ROOT, 'Dockerfile.prodfordev');
  if (fs.existsSync(pfdPath)) {
    const m = fs.readFileSync(pfdPath, 'utf8').match(/ARG\s+GO_VERSION=(\d+)\.(\d+)/);
    if (m) baselineGoMinor = [Number(m[1]), Number(m[2])];
  }

  const pluginsDir = path.join(ROOT, 'plugins');
  for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name.startsWith('_') || ent.name.startsWith('.')) continue;
    const dir = path.join(pluginsDir, ent.name);
    const manifestPath = path.join(dir, 'plugin.json');
    const gomodPath = path.join(dir, 'go.mod');
    if (!fs.existsSync(manifestPath) || !fs.existsSync(gomodPath)) continue;

    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      continue;
    }
    if (String(manifest.runtime || '').toLowerCase() !== 'native') continue;

    const entryBase = path.basename(String(manifest.entryPoint || ent.name));
    const hasCmd = fs.existsSync(path.join(dir, 'cmd', entryBase)) || fs.existsSync(path.join(dir, 'cmd', ent.name));
    check(
      `plugins/${ent.name} 存在 cmd/${entryBase} 入口`,
      hasCmd,
      `runtime=native 的 Go 插件缺少 cmd/${entryBase} 目录，build-native-plugins.sh 无法自动构建`,
    );

    const gomodText = fs.readFileSync(gomodPath, 'utf8');
    const hasRequire = /^\s*require(?:\s|\()/m.test(gomodText);
    const goVerMatch = gomodText.match(/^go\s+(\d+)\.(\d+)/m);
    if (!hasRequire && goVerMatch) {
      const maj = Number(goVerMatch[1]);
      const min = Number(goVerMatch[2]);
      const withinBaseline = maj < baselineGoMinor[0] || (maj === baselineGoMinor[0] && min <= baselineGoMinor[1]);
      check(
        `plugins/${ent.name}/go.mod (go ${maj}.${min}) <= 镜像基线 go ${baselineGoMinor[0]}.${baselineGoMinor[1]}`,
        withinBaseline,
        `纯标准库插件 go.mod 版本高于镜像 GO_VERSION (${baselineGoMinor.join('.')})，会导致离线/容器构建触发 toolchain 拉取失败`,
      );
    }
  }
}

// ------------------------------------------- 8. Paseo <-> agents-hub restart sync & token freshness
function verifyPaseoAgentsHubSyncContract() {
  console.log('[8] Paseo ↔ agents-hub 重启对账与令牌新鲜度契约');
  const cmdcAuthFile = path.join(ROOT, 'plugins', '_runtime', 'lib', 'cmdc-auth.js');
  const paseoFile = path.join(ROOT, 'plugins', 'paseo', 'lib', 'paseo.js');
  const runtimeLibFile = path.join(ROOT, 'plugins', 'paseo', 'lib', 'runtime-lib.js');
  const hubMainFile = path.join(ROOT, 'plugins', 'agents-hub', 'cmd', 'agents-hub', 'main.go');
  const hubAccountsFile = path.join(ROOT, 'plugins', 'agents-hub', 'internal', 'hub', 'accounts.go');

  const cmdcSrc = fs.readFileSync(cmdcAuthFile, 'utf8');
  check(
    'cmdc-auth 共享 .commandcode mcp.json/config.json/skills 且导出 syncSharedAgentState',
    cmdcSrc.includes("'mcp.json'") && cmdcSrc.includes("'config.json'") && cmdcSrc.includes("'skills'")
      && cmdcSrc.includes('syncSharedAgentState') && cmdcSrc.includes('linkUsageAuth'),
    'cmdc-auth.js 缺少共享 .commandcode 链接或 syncSharedAgentState 导出',
  );
  check(
    'cmdc-auth syncAgyAuth/attachSharedAgentEnv 默认保留更新的 OAuth 令牌',
    /options\.preferNewer\s*&&\s*dstStat\.mtimeMs\s*>\s*srcStat\.mtimeMs/.test(cmdcSrc)
      && /preferNewer:\s*options\.preferNewer\s*!==\s*false/.test(cmdcSrc),
    'cmdc-auth.js 缺少 preferNewer 新鲜度保护，重启同步可能覆盖新轮换的 OAuth 令牌',
  );

  const paseoSrc = fs.readFileSync(paseoFile, 'utf8');
  check(
    'paseo.js 启动前等待 agents-hub 并调度/清理周期 reconcile',
    paseoSrc.includes('await this.waitForAgentsHub()')
      && paseoSrc.includes('this.scheduleReconcile(env)')
      && /async stop\(\)\s*\{\s*this\.clearReconcileTimers\(\);/.test(paseoSrc)
      && /syncAgyAuth\([^)]*preferNewer:\s*true/.test(paseoSrc),
    'paseo.js 缺少启动等待 agents-hub、周期 reconcile 调度/清理或 preferNewer: true',
  );

  const runtimeLibSrc = fs.readFileSync(runtimeLibFile, 'utf8');
  check(
    'paseo runtime-lib 保留 cmdc-auth 热更目录解析',
    runtimeLibSrc.includes('/app/data/plugins_data/_runtime/lib'),
    'runtime-lib.js 丢失 /app/data/plugins_data/_runtime/lib 热更目录优先解析',
  );

  const webProxyFile = path.join(ROOT, 'plugins', 'paseo', 'lib', 'web-proxy.js');
  const webProxySrc = fs.readFileSync(webProxyFile, 'utf8');
  check(
    'paseo web-proxy __lwt_shim.js 注入 iOS 16px 输入防放大兜底',
    webProxySrc.includes('lwt-paseo-ios-fix')
      && webProxySrc.includes('font-size:16px!important')
      && /typeof document === 'undefined'/.test(webProxySrc),
    'web-proxy.js 缺少 iOS iframe 输入框 16px 防放大样式注入或无 DOM 安全守卫',
  );

  const hubMainSrc = fs.readFileSync(hubMainFile, 'utf8');
  const hubAccSrc = fs.readFileSync(hubAccountsFile, 'utf8');
  check(
    'agents-hub 启动监听前执行 ReconcileActiveAccountMirrors 并保留更新镜像令牌',
    hubMainSrc.indexOf('srv.ReconcileActiveAccountMirrors()') > 0
      && hubMainSrc.indexOf('srv.ReconcileActiveAccountMirrors()') < hubMainSrc.indexOf('net.Listen(')
      && hubAccSrc.includes('func (s *Server) ReconcileActiveAccountMirrors()')
      && (hubAccSrc.includes('snapshotMtime.After(info.ModTime())') || hubAccSrc.includes('isBetterAccountCandidate(')),
    'agents-hub 缺少启动前镜像对账或 mtime 新鲜度保护',
  );
  const hubVolumesSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'agents-hub', 'internal', 'hub', 'volumes.go'), 'utf8');
  const hubAgentsMgrSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'agents-hub', 'internal', 'hub', 'agents_mgr.go'), 'utf8');
  check(
    'agents-hub 统一 resolveSiblingVolume 尊重显式 LWT_VOLUMES_ROOT 隔离',
    /if !explicitRoot \{\s*candidates = append\(candidates, "\/app\/data\/plugins_data\/volumes\/"\+name\)/.test(hubVolumesSrc)
      && hubAgentsMgrSrc.includes('s.resolveSiblingVolume("cloudcli"')
      && hubAccSrc.includes('s.resolveSiblingVolumeHome("paseo"')
      && hubAccSrc.includes('s.resolveSiblingVolumeHome("orca"'),
    'resolveSiblingVolume 未统一复用或缺少 !explicitRoot 守卫',
  );
  const hubServerTestSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'agents-hub', 'internal', 'hub', 'server_test.go'), 'utf8');
  check(
    'agents-hub newTestServer 强制隔离 LWT_VOLUMES_ROOT 与 LWT_VOLUME_* 防测试污染线上凭据',
    hubServerTestSrc.includes('t.Setenv("LWT_VOLUMES_ROOT", volumesRoot)')
      && hubServerTestSrc.includes('t.Setenv("LWT_VOLUME_PASEO", "")')
      && hubServerTestSrc.includes('t.Setenv("LWT_VOLUME_CLOUDCLI", "")'),
    'server_test.go 缺少 LWT_VOLUMES_ROOT / LWT_VOLUME_* 隔离，在容器内跑 go test 会污染真实 OAuth 令牌',
  );
  check(
    'cmdc-auth 与 agents-hub 均校验 agy 结构化 OAuth 令牌以自愈陈旧/假占位文件',
    cmdcSrc.includes('isStructuredAgyCredential') && hubAccSrc.includes('isStructuredAgyCredential'),
    'cmdc-auth.js 或 accounts.go 缺少 isStructuredAgyCredential 结构化令牌校验',
  );
  const hubMcpGoSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'agents-hub', 'internal', 'mcp', 'mcp.go'), 'utf8');
  check(
    'agents-hub 支持 agy MCP 目标（~/.gemini/config/mcp_config.json）并在冷缓存时等待探测完成',
    hubMcpGoSrc.includes('ID: "agy"')
      && hubMcpGoSrc.includes('mcp_config.json')
      && hubAgentsMgrSrc.includes('agentsRefreshDone'),
    'mcp.go 缺少 agy 目标或 agents_mgr.go 缺少冷缓存等待 agentsRefreshDone',
  );

  const gitignoreSrc = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  check(
    '.gitignore 排除 Linux core dump 防止误提交大文件',
    gitignoreSrc.includes('/src/LinuxWebTool.WebHost/core') && gitignoreSrc.includes('core.[0-9]*'),
    '.gitignore 缺少 core dump 忽略规则',
  );

  const { spawnSync } = require('node:child_process');
  const cmdcTest = spawnSync(process.execPath, ['--test', path.join(ROOT, 'plugins', '_runtime', 'tests', 'cmdc-auth.test.cjs')], {
    encoding: 'utf8', timeout: 20000,
  });
  check(
    'cmdc-auth 运行时回归测试通过',
    cmdcTest.status === 0,
    (cmdcTest.stdout || cmdcTest.stderr || 'cmdc-auth.test.cjs 失败').slice(0, 400),
  );
  const paseoTest = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', path.join(ROOT, 'tests', 'frontend', 'paseo-plugin-contract.test.mjs')], {
    encoding: 'utf8', timeout: 20000,
  });
  check(
    'paseo-plugin-contract 回归测试通过',
    paseoTest.status === 0,
    (paseoTest.stdout || paseoTest.stderr || 'paseo-plugin-contract.test.mjs 失败').slice(0, 400),
  );
}

// ------------------------------------------- 9. agents-hub probe feedback, MCP tools view/redaction/cache & file copy-path
function verifyAgentsHubProbeAndCopyPathContracts() {
  console.log('[9] agents-hub 探测反馈、MCP 工具查看/脱敏/缓存与文件管理复制路径契约');
  const hubDir = path.join(ROOT, 'plugins', 'agents-hub');
  const hubUI = fs.readFileSync(path.join(hubDir, 'ui', 'index.html'), 'utf8');
  const hubServer = fs.readFileSync(path.join(hubDir, 'internal', 'hub', 'server.go'), 'utf8');
  const hubMCP = fs.readFileSync(path.join(hubDir, 'internal', 'hub', 'mcp.go'), 'utf8');
  const mcpStore = fs.readFileSync(path.join(hubDir, 'internal', 'mcp', 'mcp.go'), 'utf8');
  const mcpProbe = fs.readFileSync(path.join(hubDir, 'internal', 'mcp', 'probe.go'), 'utf8');

  check(
    'agents-hub 刷新/探测按钮统一经由 busy 反馈包装器绑定（禁止裸调 loadMcp/loadAgents）',
    !/addEventListener\(\s*'click'\s*,\s*\(\)\s*=>\s*load(?:Mcp|Agents)\(/.test(hubUI)
      && hubUI.includes("addEventListener('click', refreshAll)")
      && hubUI.includes("addEventListener('click', refreshAgentsWithFeedback)")
      && hubUI.includes("addEventListener('click', refreshMcpWithFeedback)")
      && hubUI.includes("setButtonBusy(btn, true, '探测中…')")
      && hubUI.includes("setButtonBusy(btn, true, '刷新中…')"),
    'agents-hub 存在未绑定 setButtonBusy/反馈提示的刷新或探测按钮',
  );

  check(
    'agents-hub MCP 工具路由注册完整且探测接口不受只读模式阻断',
    hubServer.includes('GET /mcp/servers/{id}/tools')
      && hubServer.includes('POST /mcp/servers/{id}/probe')
      && hubServer.includes('POST /mcp/probe')
      && hubServer.includes('mcpCacheMu')
      && hubMCP.includes('"toolCache": toolCache'),
    'agents-hub server.go/mcp.go 缺少 MCP 工具查询/探测路由、并发缓存锁或 toolCache 字段',
  );

  const extractGoFunc = (src, name) => {
    const start = src.indexOf(`func (s *Server) ${name}`);
    if (start < 0) return '';
    const next = src.indexOf('\nfunc (s *Server) ', start + 1);
    return next > start ? src.slice(start, next) : src.slice(start);
  };
  const probeSingleBlock = extractGoFunc(hubMCP, 'handleProbeMCPServer');
  const probeAllBlock = extractGoFunc(hubMCP, 'handleProbeAllMCP');
  check(
    'agents-hub MCP 工具探测接口允许只读模式调用',
    probeSingleBlock.length > 0 && !probeSingleBlock.includes('requireWrites(')
      && probeAllBlock.length > 0 && !probeAllBlock.includes('requireWrites('),
    'handleProbeMCPServer/handleProbeAllMCP 不应被 requireWrites 阻断',
  );

  check(
    'agents-hub MCP 探测器支持 stdio/http(+SSE 回退)/sse 并脱敏错误与保护 0600 缓存',
    mcpProbe.includes('probeStdio(')
      && mcpProbe.includes('probeHTTPWithFallback(')
      && mcpProbe.includes('shouldFallbackToSSE(')
      && mcpProbe.includes('probeSSE(')
      && mcpProbe.includes('redactProbeError(')
      && mcpProbe.includes('writeAtomic(s.path(toolsCacheFile), data, 0o600)'),
    'probe.go 缺少多协议探测、SSE 回退、错误脱敏或 0600 原子缓存写入',
  );

  check(
    'agents-hub mcp.go 保存前克隆 map 防密钥泄漏且变更/删除时清理工具缓存',
    mcpStore.includes('newFull.Env = cloneStringMap(pub.Env)')
      && mcpStore.includes('newFull.Headers = cloneStringMap(pub.Headers)')
      && (mcpStore.match(/s\.DeleteServerProbe\(/g) || []).length >= 2,
    'mcp.go 缺少克隆保护（会导致 secret 写回 mcp_servers.json）或未在变更/删除时清理工具缓存',
  );

  const renderCardStart = hubUI.indexOf('function renderMcpToolCard(');
  const renderCardEnd = hubUI.indexOf('function renderMcpToolsModal(');
  const renderCardBlock = renderCardStart >= 0 && renderCardEnd > renderCardStart
    ? hubUI.slice(renderCardStart, renderCardEnd)
    : '';
  check(
    'agents-hub 工具弹窗具备批量/单服务探测、搜索与 XSS 转义保护',
    hubUI.includes('id="mcp-btn-probe-all"')
      && hubUI.includes('id="mcp-tools-modal"')
      && hubUI.includes('id="mcp-tools-refresh"')
      && hubUI.includes('id="mcp-tools-search"')
      && renderCardBlock.includes('esc(name)')
      && renderCardBlock.includes('esc(desc)')
      && renderCardBlock.includes('esc(schemaJson)'),
    'agents-hub ui/index.html 缺少工具弹窗控件或未对工具元数据做 HTML 转义',
  );

  const { spawnSync } = require('node:child_process');
  const mcpUiTest = spawnSync(process.execPath, ['--test', path.join(ROOT, 'tests', 'frontend', 'agents-hub-mcp-tools.test.mjs')], {
    encoding: 'utf8', timeout: 20000,
  });
  check(
    'agents-hub-mcp-tools 前端回归测试通过',
    mcpUiTest.status === 0,
    (mcpUiTest.stdout || mcpUiTest.stderr || 'agents-hub-mcp-tools.test.mjs 失败').slice(0, 400),
  );

  const copyPathTest = spawnSync(process.execPath, ['--test', path.join(ROOT, 'tests', 'frontend', 'files-copy-path.test.mjs')], {
    encoding: 'utf8', timeout: 20000,
  });
  check(
    'files-copy-path 文件管理复制路径回归测试通过',
    copyPathTest.status === 0,
    (copyPathTest.stdout || copyPathTest.stderr || 'files-copy-path.test.mjs 失败').slice(0, 400),
  );

  const goCheck = spawnSync('go', ['version'], { encoding: 'utf8', timeout: 5000 });
  if (goCheck.status === 0) {
    const goMcpTest = spawnSync(
      'go',
      ['test', './internal/mcp', '-run', 'TestProbe|TestToolCache|TestSaveLoadRedacts'],
      { cwd: hubDir, encoding: 'utf8', timeout: 45000 },
    );
    check(
      'agents-hub Go MCP 探测/缓存/脱敏单测通过',
      goMcpTest.status === 0,
      (goMcpTest.stdout || goMcpTest.stderr || 'go test ./internal/mcp 失败').slice(0, 500),
    );
    const goHubTest = spawnSync(
      'go',
      ['test', './internal/hub', '-run', 'TestMCPProbeEndpointsAndCache'],
      { cwd: hubDir, encoding: 'utf8', timeout: 45000 },
    );
    check(
      'agents-hub Go Hub MCP 探测接口单测通过',
      goHubTest.status === 0,
      (goHubTest.stdout || goHubTest.stderr || 'go test ./internal/hub 失败').slice(0, 500),
    );
  }
}

function verifyOrcaPluginContract() {
  console.log('[10] Orca 无头服务端插件契约');
  const orcaDir = path.join(ROOT, 'plugins', 'orca');
  const manifest = JSON.parse(fs.readFileSync(path.join(orcaDir, 'plugin.json'), 'utf8'));
  const orcaJs = fs.readFileSync(path.join(orcaDir, 'lib', 'orca.js'), 'utf8');
  const webProxyJs = fs.readFileSync(path.join(orcaDir, 'lib', 'web-proxy.js'), 'utf8');
  const statusSh = fs.readFileSync(path.join(orcaDir, 'hooks', 'status.sh'), 'utf8');

  check(
    'orca plugin.json 声明 Resident 模式、独立端口 18105/18106 与 subpath_proxy 鉴权',
    manifest.id === 'orca'
      && manifest.profile === 'Resident'
      && manifest.network?.port === 18105
      && manifest.network?.extraPorts?.[0]?.port === 18106
      && manifest.ingress?.routes?.[0]?.transport?.mode === 'subpath_proxy'
      && manifest.ingress?.routes?.[0]?.security?.auth === 'platform_session',
    'plugins/orca/plugin.json 缺少必要端口、subpath_proxy 或 platform_session 配置',
  );

  check(
    'orca.js 包含 agents-hub 等待、preferNewer 令牌保护与并发锁',
    orcaJs.includes('waitForAgentsHub')
      && orcaJs.includes('preferNewer: true')
      && orcaJs.includes('clearReconcileTimers')
      && orcaJs.includes('_withLock('),
    'plugins/orca/lib/orca.js 缺少启动等待、preferNewer 保护、周期清理或并发操作锁',
  );

  check(
    'orca.js 正确调用 attachSharedAgentEnv(env, opts) 并返回 sharedEnv 与 agents-hub 镜像对齐',
    /sharedEnv\s*=\s*attachSharedAgentEnv\(\s*env\s*,\s*\{/.test(orcaJs)
      && orcaJs.includes('return sharedEnv;')
      && fs.readFileSync(path.join(ROOT, 'plugins', 'agents-hub', 'internal', 'hub', 'accounts.go'), 'utf8').includes('accountOrcaMirrorHome')
      && fs.readFileSync(path.join(ROOT, 'plugins', 'agents-hub', 'internal', 'mcp', 'mcp.go'), 'utf8').includes('LWT_VOLUME_ORCA'),
    'orca.js attachSharedAgentEnv 调用签名错误，或 agents-hub 缺少 orca 镜像同步目标',
  );
  check(
    'orca web-proxy.js 注入 iOS 16px 防放大 shim 并门禁 WS Upgrade',
    webProxyJs.includes('lwt-orca-ios-fix')
      && webProxyJs.includes('font-size:16px!important')
      && webProxyJs.includes('authorized(req)'),
    'plugins/orca/lib/web-proxy.js 缺少 iOS 防放大 shim 或 WS Upgrade 鉴权门禁',
  );

  check(
    'orca status.sh 在缺少 PORT 时回退探测 18105 并检查 orcadHealthy',
    statusSh.includes('18105') && statusSh.includes('orcadHealthy'),
    'plugins/orca/hooks/status.sh 缺少默认端口回退或 orcad 健康检查',
  );

  // ---- ORCA-GATE-01..05: 上游 Web 客户端缺失 API 的同源 shim / 隔离 HOME 兜底 / 经验书索引 ----
  check(
    'ORCA-GATE-01: web-proxy.js 保留 window.api.projects 同源 shim（拦截赋值 + 走既有 RPC 通道）',
    /prop === 'projects'/.test(webProxyJs)
      && /var projectsShim = \{/.test(webProxyJs)
      && webProxyJs.includes("callActive('project.list'")
      && webProxyJs.includes("callActive('projectHostSetup.list'")
      && webProxyJs.includes("callActive('project.update'")
      && /Object\.defineProperty\(window, 'api', \{/.test(webProxyJs)
      && /set: function \(val\) \{ _rawApi = wrapOrcaApi\(val\); \}/.test(webProxyJs),
    '上游 Orca Web 客户端未实现 window.api.projects 时，Bot 关联项目会恒显示“此主机上没有项目”；plugins/orca/lib/web-proxy.js 必须保留 __lwt_shim.js 中的同源 projects shim（经 runtimeEnvironments.call 转发 project.list/projectHostSetup.list/project.update 并拦截 window.api 赋值）',
  );
  check(
    'ORCA-GATE-02: shim 防重入标记使用严格布尔比较（Fallback Proxy 下任何未知属性都 truthy）',
    webProxyJs.includes('api.__lwtProjectsPatched === true')
      && !/api\.__lwtProjectsPatched\s*\)/.test(webProxyJs)
      && !/api\.__lwtProjectsPatched\s*&&/.test(webProxyJs),
    '上游递归 Fallback Proxy 对未知属性返回 truthy 对象，若用 truthy 判断 __lwtProjectsPatched 会误判“已打补丁”而跳过包装（症状与未修复一致）；必须写成 api.__lwtProjectsPatched === true',
  );
  check(
    'ORCA-GATE-03: shim 用 in 探测上游原生 projects 并在其存在时自动退让',
    /prop === 'projects' && !\('projects' in target\)/.test(webProxyJs),
    'shim 必须用 !(\'projects\' in target) 判断原生实现（取值 truthy 判断在 Fallback Proxy 下永为真，上游修复后也不会退让）；否则升级 Orca 后仍会永久接管 window.api.projects',
  );
  check(
    'ORCA-GATE-04: orca.js 为隔离 HOME 自动兜底 .gitconfig（复制操作员配置或写入默认身份）',
    /path\.join\(home, '\.gitconfig'\)/.test(orcaJs)
      && /fs\.copyFileSync\(sourceGitConfig, targetGitConfig\)/.test(orcaJs)
      && /name = Orca User/.test(orcaJs)
      && /email = orca@localhost/.test(orcaJs),
    '隔离 HOME 下缺 .gitconfig 会让 git commit --allow-empty 因缺 user.name/user.email 失败（Orca Web UI “新建 Git 项目”卡住）；plugins/orca/lib/orca.js buildEnv() 必须保留 .gitconfig 兜底',
  );
  const orcaGuide = fs.readFileSync(
    path.join(ROOT, 'docs', 'plugin-development-guide', '15-orca-plugin-research-build-and-lessons.md'),
    'utf8',
  );
  const guideIndex = fs.readFileSync(path.join(ROOT, 'docs', 'plugin-development-guide', 'README.md'), 'utf8');
  check(
    'ORCA-GATE-05: 第 15 册经验书登记 ORCA-GATE 映射且指南 README 索引同步',
    /ORCA-GATE-01/.test(orcaGuide)
      && /ORCA-GATE-04/.test(orcaGuide)
      && /__lwtProjectsPatched === true/.test(orcaGuide)
      && /15-orca-plugin-research-build-and-lessons\.md/.test(guideIndex),
    'docs/plugin-development-guide/15-orca-plugin-research-build-and-lessons.md 缺少 ORCA-GATE 共性根因映射，或指南 README 未登记该分册链接',
  );

  const { spawnSync } = require('node:child_process');
  const orcaTest = spawnSync(process.execPath, ['--test', path.join(ROOT, 'tests', 'frontend', 'orca-plugin-contract.test.mjs')], {
    encoding: 'utf8', timeout: 20000,
  });
  // Test module load smoke for orca installer/config/runtime/orca (catches missing imports immediately).
  const orcaLibDir = path.join(ROOT, 'plugins', 'orca', 'lib');
  for (const mod of ['config.js', 'runtime.js', 'installer.js', 'orca.js', 'web-proxy.js']) {
    let loaded = false;
    let errMsg = '';
    try { require(path.join(orcaLibDir, mod)); loaded = true; } catch (e) { errMsg = e.message; }
    check(`orca lib/${mod} require() 静态加载无缺引用`, loaded, errMsg);
  }
  check(
    'orca-plugin-contract 回归测试通过',
    orcaTest.status === 0,
    (orcaTest.stdout || orcaTest.stderr || 'orca-plugin-contract.test.mjs 失败').slice(0, 400),
  );
}

function verifyRepoWidePluginGates() {
  console.log('[11] 全仓插件运行时、反代、测试隔离、端口与文档防回归门禁');
  const pluginsDir = path.join(ROOT, 'plugins');
  const pluginEntries = fs.readdirSync(pluginsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
    .map((d) => d.name)
    .sort();

  // G1: Every plugins/*/lib/web-proxy.js must gate WS Upgrade and compile valid buildShimScript().
  const badProxies = [];
  for (const id of pluginEntries) {
    const wpFile = path.join(pluginsDir, id, 'lib', 'web-proxy.js');
    if (!fs.existsSync(wpFile)) continue;
    const src = fs.readFileSync(wpFile, 'utf8');
    if (!src.includes('authorized(')) badProxies.push(`${id}:missing-ws-auth`);
    if (src.includes('buildShimScript')) {
      try {
        delete require.cache[wpFile];
        const mod = require(wpFile);
        if (typeof mod.buildShimScript === 'function') {
          new Function(mod.buildShimScript(18000));
        }
      } catch (err) {
        badProxies.push(`${id}:shim-syntax(${err.message})`);
      }
    }
  }
  check('G1 全部 web-proxy.js 具备 WS 鉴权且 buildShimScript 语法可执行', badProxies.length === 0, badProxies.join(', '));

  // G2: Chromium sidecar entrypoints must clear stale SingletonLock and use basic password store.
  const badEntrypoints = [];
  const walkEntrypoints = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkEntrypoints(full);
      else if (/^entrypoint.*\.sh$/.test(ent.name)) {
        const txt = fs.readFileSync(full, 'utf8');
        if (/chromium|chrome/i.test(txt) && (!txt.includes('SingletonLock') || !txt.includes('--password-store=basic'))) {
          badEntrypoints.push(path.relative(ROOT, full));
        }
      }
    }
  };
  walkEntrypoints(pluginsDir);
  check('G2 全部 Chromium entrypoint 清理 SingletonLock 并启用 --password-store=basic', badEntrypoints.length === 0, badEntrypoints.join(', '));

  // G3: Hardcoded /app/data/plugins_data/volumes/ fallbacks in plugin code must be guarded by !explicitRoot.
  const unguardedFallbacks = [];
  const walkCode = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkCode(full);
      else if (/\.(?:go|js|cjs|mjs)$/.test(ent.name) && !/(?:_test\.go|\.test\.[cm]?js)$/.test(ent.name)) {
        const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
        lines.forEach((line, idx) => {
          if (line.includes('/app/data/plugins_data/volumes/')) {
            const context = lines.slice(Math.max(0, idx - 3), idx + 1).join('\n');
            if (!context.includes('!explicitRoot')) {
              unguardedFallbacks.push(`${path.relative(ROOT, full)}:${idx + 1}`);
            }
          }
        });
      }
    }
  };
  walkCode(pluginsDir);
  check('G3 插件源码中硬编码宿主卷路径均受 !explicitRoot 守卫', unguardedFallbacks.length === 0, unguardedFallbacks.join(', '));

  // G5: Relative markdown links in docs/plugin-development-guide/*.md must resolve.
  const guideDir = path.join(ROOT, 'docs', 'plugin-development-guide');
  const brokenLinks = [];
  for (const name of fs.readdirSync(guideDir).filter((n) => n.endsWith('.md'))) {
    const mdFile = path.join(guideDir, name);
    const txt = fs.readFileSync(mdFile, 'utf8');
    for (const m of txt.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      const target = m[1].trim();
      if (/^(?:https?:|file:|mailto:)/.test(target)) continue;
      if (!fs.existsSync(path.resolve(guideDir, target))) {
        brokenLinks.push(`${name} -> ${target}`);
      }
    }
  }
  check('G5 docs/plugin-development-guide/*.md 相对链接零死链', brokenLinks.length === 0, brokenLinks.join(', '));

  // G6: status.sh scripts using PORT:-0 must fall back to plugin.json / explicit default port.
  const badStatusScripts = [];
  for (const id of pluginEntries) {
    const shFile = path.join(pluginsDir, id, 'hooks', 'status.sh');
    if (!fs.existsSync(shFile)) continue;
    const txt = fs.readFileSync(shFile, 'utf8');
    if (txt.includes('PORT:-0') && !/plugin\.json|18[01]\d\d/.test(txt)) {
      badStatusScripts.push(`plugins/${id}/hooks/status.sh`);
    }
  }
  check('G6 全部插件 status.sh 在缺省 PORT 时具备回退端口探测', badStatusScripts.length === 0, badStatusScripts.join(', '));

  // G7: Plugin contract tests importing web-proxy must clear inherited LWT_INGRESS_PREFIX.
  const badContractTests = [];
  const feTestsDir = path.join(ROOT, 'tests', 'frontend');
  for (const name of fs.readdirSync(feTestsDir).filter((n) => n.includes('plugin') && n.includes('.test.'))) {
    const full = path.join(feTestsDir, name);
    const txt = fs.readFileSync(full, 'utf8');
    if (txt.includes('web-proxy') && !txt.includes('LWT_INGRESS_PREFIX')) {
      badContractTests.push(name);
    }
  }
  check('G7 插件 web-proxy 契约测试均隔离 LWT_INGRESS_PREFIX', badContractTests.length === 0, badContractTests.join(', '));

  // G8: Prevent any new static port collision across plugins/*/plugin.json (allowlist legacy 2019, 18098).
  const LEGACY_PORT_CONFLICTS = new Set([2019, 18098]);
  const portOwners = new Map();
  for (const id of pluginEntries) {
    const pjFile = path.join(pluginsDir, id, 'plugin.json');
    if (!fs.existsSync(pjFile)) continue;
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(pjFile, 'utf8')); } catch { continue; }
    const net = manifest.network || {};
    const addPort = (port, role) => {
      if (!Number.isInteger(port) || port <= 0) return;
      if (!portOwners.has(port)) portOwners.set(port, []);
      portOwners.get(port).push(`${id}:${role}`);
    };
    addPort(net.port, 'main');
    for (const ep of (net.extraPorts || [])) addPort(ep.port, ep.name || 'extra');
  }
  const newConflicts = [];
  for (const [port, owners] of portOwners.entries()) {
    if (owners.length > 1 && !LEGACY_PORT_CONFLICTS.has(port)) {
      newConflicts.push(`${port}=[${owners.join(',')}]`);
    }
  }
  check('G8 跨插件静态端口零新增冲突（存量白名单: 2019, 18098）', newConflicts.length === 0, newConflicts.join('; '));

  // G9: Every resolveLib('<mod>') destructured import or property access must exist on plugins/_runtime/lib/<mod>.js.
  const runtimeLibDir = path.join(pluginsDir, '_runtime', 'lib');
  const runtimeExports = new Map();
  for (const name of fs.readdirSync(runtimeLibDir).filter((n) => n.endsWith('.js'))) {
    const modName = name.slice(0, -3);
    runtimeExports.set(modName, new Set(Object.keys(require(path.join(runtimeLibDir, name)))));
  }
  const badLibRefs = [];
  for (const id of pluginEntries) {
    const ldir = path.join(pluginsDir, id, 'lib');
    if (!fs.existsSync(ldir)) continue;
    for (const file of fs.readdirSync(ldir).filter((n) => n.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(ldir, file), 'utf8');
      for (const m of src.matchAll(/const\s*\{([^}]+)\}\s*=\s*resolveLib\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        const modName = m[2];
        const avail = runtimeExports.get(modName);
        if (!avail) { badLibRefs.push(`${id}/lib/${file}: missing module ${modName}`); continue; }
        for (const raw of m[1].split(',')) {
          const key = raw.trim().split(':')[0].trim();
          if (key && !avail.has(key)) badLibRefs.push(`${id}/lib/${file}: ${modName}.${key}`);
        }
      }
      for (const m of src.matchAll(/const\s+([A-Za-z_]\w*)\s*=\s*resolveLib\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        const [, varName, modName] = m;
        const avail = runtimeExports.get(modName);
        if (!avail) { badLibRefs.push(`${id}/lib/${file}: missing module ${modName}`); continue; }
        for (const pm of src.matchAll(new RegExp(`\\b${varName}\\.([A-Za-z_]\\w*)`, 'g'))) {
          if (!avail.has(pm[1])) badLibRefs.push(`${id}/lib/${file}: ${modName}.${pm[1]}`);
        }
      }
    }
  }
  check('G9 插件 resolveLib() 导入符号均在 _runtime/lib 真实导出', badLibRefs.length === 0, badLibRefs.join(', '));

  // G10: Multi-agent shared env/daemon consistency & single volume resolver helper.
  const orcaJs = fs.readFileSync(path.join(pluginsDir, 'orca', 'lib', 'orca.js'), 'utf8');
  const paseoJs = fs.readFileSync(path.join(pluginsDir, 'paseo', 'lib', 'paseo.js'), 'utf8');
  const mcpGo = fs.readFileSync(path.join(pluginsDir, 'agents-hub', 'internal', 'hub', 'mcp.go'), 'utf8');
  const providersGo = fs.readFileSync(path.join(pluginsDir, 'agents-hub', 'internal', 'hub', 'providers.go'), 'utf8');
  check(
    'G10 插件共享环境/孤儿守护与统一卷解析器契约',
    orcaJs.includes('reapDriftedOrcaDaemon')
      && orcaJs.includes('syncClaudeEnv: true')
      && paseoJs.includes('syncClaudeEnv: true')
      && mcpGo.includes('s.resolveSiblingVolume(')
      && providersGo.includes('s.resolveSiblingVolume(')
      && providersGo.includes('inspectClaudeSettingsHygiene'),
    'orca/paseo 共享环境守护、统一 resolveSiblingVolume 或 settings 体积告警缺失',
  );

  // G11: Guard against stale wrong agents-hub state path in acceptance-cases.json.
  const acceptCasesTxt = fs.readFileSync(path.join(ROOT, 'scripts', 'acceptance-cases.json'), 'utf8');
  check(
    'G11 acceptance-cases.json 使用真实 agents-hub 状态卷路径（防 ABSENT 假绿）',
    !acceptCasesTxt.includes('/app/data/plugins/agents-hub/state'),
    'acceptance-cases.json 仍包含错误路径 /app/data/plugins/agents-hub/state（应为 /app/data/plugins_data/volumes/agents-hub/state）',
  );

  // G12: Guard against duplicate case IDs in acceptance-cases.json (breaks accept-live.ps1).
  const parsedCases = JSON.parse(acceptCasesTxt).cases || [];
  const seenIds = new Set();
  const dupIds = [];
  for (const c of parsedCases) {
    if (seenIds.has(c.id)) dupIds.push(c.id);
    else seenIds.add(c.id);
  }
  check(
    'G12 acceptance-cases.json 所有用例 ID 唯一（防 accept-live.ps1 启动失败）',
    dupIds.length === 0,
    `acceptance-cases.json 存在重复用例 ID: ${dupIds.join(', ')}`,
  );

  // G13: Cross-volume env references in plugin sources must be declared in
  // storage.volumeRefs. PluginStandardEnvBuilder only projects LWT_VOLUME_<ID>
  // for declared refs, so an undeclared read silently falls back or fails.
  // Normalise '-' and '_' because platform projection preserves either form.
  const normalizeVolumeToken = (value) => value.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const missingVolumeRefs = [];
  const walkVolumeSources = (dir, onFile) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'vendor') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'tests' || ent.name === '__tests__') continue;
        walkVolumeSources(full, onFile);
      } else if (
        /\.(?:go|js|cjs|mjs|sh|py|cs|ts)$/.test(ent.name)
        && !/(?:_test\.go|\.test\.[cm]?js|\.spec\.[cm]?js|^test_.*\.py|_test\.py)$/.test(ent.name)
      ) {
        onFile(full);
      }
    }
  };
  for (const id of pluginEntries) {
    const pluginDir = path.join(pluginsDir, id);
    const manifestFile = path.join(pluginDir, 'plugin.json');
    if (!fs.existsSync(manifestFile)) continue;
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { continue; }
    const declared = new Set();
    const selfId = normalizeVolumeToken(manifest.id || id);
    if (selfId) declared.add(selfId);
    for (const refId of (manifest.storage?.volumeRefs || [])) {
      const norm = normalizeVolumeToken(String(refId));
      if (norm) declared.add(norm);
    }
    const seen = new Set();
    walkVolumeSources(pluginDir, (full) => {
      const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        // Uppercase token boundaries keep prose such as "LWT_VOLUME_DSH-projected"
        // from being mistaken for a new hyphenated plugin id.
        for (const m of line.matchAll(/\bLWT_VOLUME_([A-Z][A-Z0-9]*(?:[_-][A-Z0-9]+)*)\b/g)) {
          const token = m[1];
          if (/^(?:DIR|ROOT)$/.test(token)) continue;
          const norm = normalizeVolumeToken(token);
          if (!norm || declared.has(norm)) continue;
          const key = `${path.relative(ROOT, full)}:${idx + 1}:${token}`;
          if (!seen.has(key)) {
            seen.add(key);
            missingVolumeRefs.push(`${id} <- ${key}`);
          }
        }
      });
    });
  }
  check(
    'G13 插件源码引用的 LWT_VOLUME_<ID> 均已在 plugin.json storage.volumeRefs 声明',
    missingVolumeRefs.length === 0,
    `未声明的跨卷引用: ${missingVolumeRefs.join(', ')}`,
  );

  // G14: File search/index must keep auth, protected-root, mount and symlink
  // guards wired together; dropping any one reopens path escape or silent
  // indexing of sensitive/network mounts.
  const filesServicesDir = path.join(ROOT, 'src', 'LinuxWebTool.WebHost', 'Features', 'Files', 'Services');
  const filesRoutesFile = path.join(ROOT, 'src', 'LinuxWebTool.WebHost', 'Features', 'Files', 'Routes', 'FilesController.cs');
  const coordinatorSrc = fs.readFileSync(path.join(filesServicesDir, 'FileIndexCoordinator.cs'), 'utf8');
  const crawlerSrc = fs.readFileSync(path.join(filesServicesDir, 'FileIndexCrawler.cs'), 'utf8');
  const controllerSrc = fs.readFileSync(filesRoutesFile, 'utf8');
  const missingSearchGuards = [];
  if (!/\[Authorize\]/.test(controllerSrc)) missingSearchGuards.push('FilesController 缺少 [Authorize]');
  if (!/\[Http(?:Get|Post|Delete)\(\s*"Search"|"Index\/Ensure"/.test(controllerSrc)) {
    missingSearchGuards.push('FilesController 缺少搜索/索引端点');
  }
  if (!coordinatorSrc.includes('FileSearchKeys.ScopeKey') || !coordinatorSrc.includes('CheckFileAccessAsync')) {
    missingSearchGuards.push('FileIndexCoordinator 未做 API Key 作用域与允许路径鉴权');
  }
  if (!coordinatorSrc.includes('allowRoot') || !coordinatorSrc.includes('IsSafePath')) {
    missingSearchGuards.push('FileIndexCoordinator 缺少根目录显式授权或物理路径安全校验');
  }
  if (!coordinatorSrc.includes('IsPseudoPath') || !coordinatorSrc.includes('IsProtectedRoot')
    || !coordinatorSrc.includes('IsExcludedFsType') || !coordinatorSrc.includes('LinkTarget')) {
    missingSearchGuards.push('FileIndexCoordinator 缺少伪文件系统/受保护目录/挂载/软链守卫');
  }
  if (!crawlerSrc.includes('LinkTarget') || !crawlerSrc.includes('ReparsePoint')
    || !crawlerSrc.includes('IsUnderProtectedChild') || !crawlerSrc.includes('IsChildMountPoint')
    || !crawlerSrc.includes('IsExcludedFsType')) {
    missingSearchGuards.push('FileIndexCrawler 缺少软链/受保护目录/子挂载/网络文件系统跳过守卫');
  }
  const indexStoreSrc = fs.readFileSync(path.join(filesServicesDir, 'FileIndexStore.cs'), 'utf8');
  if (!indexStoreSrc.includes('GetCoveringState')) {
    missingSearchGuards.push('FileIndexStore 缺少 GetCoveringState 父目录覆盖索引查询');
  }
  // Subtree reuse of a parent index must filter by dir prefix, otherwise sibling
  // files leak into subtree results.
  if (!indexStoreSrc.includes('spec.SubtreeRoot') || !/instr\(\s*dir\s*,\s*\$subPfx\s*\)\s*=\s*1/.test(indexStoreSrc)) {
    missingSearchGuards.push('FileIndexStore.QueryAsync 缺少 SubtreeRoot 的 dir 前缀过滤（会越界返回父索引兄弟目录）');
  }
  // EnsureAsync must reuse the covering parent index and merge-refresh it instead
  // of silently creating a duplicate index per subdirectory.
  const ensureBody = (coordinatorSrc.match(/EnsureAsync\s*\([^)]*\)[\s\S]*?(?=\n    public |\n    private |\n    internal )/) || [''])[0];
  if (!ensureBody.includes('GetCoveringState') || !/MarkChanged\([^)]*"\//.test(ensureBody) && !ensureBody.includes('+ "/."')) {
    missingSearchGuards.push('FileIndexCoordinator.EnsureAsync 缺少覆盖父索引复用或 MarkChanged(root + "/.") 合并刷新（会重复建库）');
  }
  if (!coordinatorSrc.includes('CarryForward') || !indexStoreSrc.includes('instr(dir,$d||\'/\')<>1')) {
    missingSearchGuards.push('父索引合并刷新缺少 CarryForward 增量继承（未变更兄弟目录会被全量重扫）');
  }
  check(
    'G14 文件搜索/索引保留 API Key 作用域、受保护目录、挂载与软链路径守卫及子目录覆盖索引复用闭环',
    missingSearchGuards.length === 0,
    missingSearchGuards.join('; '),
  );
}


// ------------------------------------------- 12. 远程主机异常语义/诊断分离/双口径测速
function verifyRemoteHostErrorAndDiagnosticsSemantics() {
  console.log('[12] 远程主机异常分类、诊断/错误语义分离与默认主目录契约');
  const repoRead = (rel) => {
    const file = path.join(ROOT, rel);
    if (!fs.existsSync(file)) { fail(rel, '文件不存在'); return ''; }
    return fs.readFileSync(file, 'utf8');
  };
  const resilient = repoRead('src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/ResilientRemoteFileSystem.cs');
  const resilientCatch = resilient.match(/catch\s*\(Exception ex\) when \(([^)]*)\)/g) || [];
  check(
    'ResilientRemoteFileSystem 降级分支不得宽泛纳入 SshException 父类',
    !resilientCatch.some((c) => /ex is SshException\b(?!\s*&&)/.test(c) || /ex is SshException\s*\|\|/.test(c)),
    '存在 `catch when (ex is SshException ...)` 宽泛分支，会把 SftpPermissionDeniedException 误判为协议故障',
  );
  check(
    'ShouldFallbackToExec 显式排除权限/不存在/认证异常',
    /SftpPermissionDeniedException/.test(resilient) && /SftpPathNotFoundException/.test(resilient)
      && /ex is not SftpPermissionDeniedException/.test(resilient),
    '降级判定必须显式排除 SftpPermissionDeniedException',
  );
  const execSrc = repoRead('src/LinuxWebTool.Infrastructure/Features/RemoteHost/Adapters/SshExecRemoteFileSystem.cs');
  check(
    'SshExecRemoteFileSystem 检查退出码与 stderr（不得吞错返回空数组）',
    /ThrowIfFailed\s*\(/.test(execSrc) && /ExitCode\s*!=\s*0/.test(execSrc) && /ERR:PERMISSION_DENIED/.test(execSrc),
    'Exec 引擎必须通过退出码与固定错误标记显式抛错',
  );
  const metricsJs = readApp(path.join('utils', 'remoteMetrics.js'));
  if (metricsJs) {
    check(
      'describeRemoteSnapshotIssue 无 errorCode 且无 collect_timeout/collect_failed 时返回空串',
      /if\s*\(!code\)\s*return\s*'';/.test(metricsJs)
        && /warnings\.includes\('collect_timeout'\)/.test(metricsJs)
        && /warnings\.includes\('collect_failed'\)/.test(metricsJs),
      '缺少“仅 errorCode 或 collect_* warnings 才生成 issue 文案”的守卫，会导致红色错误条误报',
    );
  }
  const fileSession = readApp(path.join('composables', 'useRemoteFileSession.js'));
  if (fileSession) {
    check(
      'useRemoteFileSession 默认起始路径为 ~ 而非 /',
      /\|\|\s*'~'/.test(fileSession) && !/lastPathByHost\.get\(nextHost\.id\)\s*\|\|\s*'\/'/.test(fileSession),
      '首次打开硬编码 "/" 会绕过 WorkingDirectory 并在 Termux 上触发权限拒绝',
    );
  }
  const controller = repoRead('src/LinuxWebTool.WebHost/Features/RemoteHost/Routes/RemoteHostsController.cs');
  const testById = (controller.match(/TestById\s*\([^)]*\)[\s\S]*?\n\s{4}\}/) || [''])[0];
  check(
    'TestById 分离 TCP RTT 与 SSH HandshakeMs 双口径',
    /tcp\.LatencyMs/.test(testById) && /handshakeMs\s*=/.test(testById) && /HandshakeMs:\s*handshakeMs/.test(testById),
    'TestById 必须分别回报 tcpLatencyMs 与 handshakeMs',
  );
  const jsonCtx = repoRead('src/LinuxWebTool.WebHost/Composition/AppJsonSerializerContext.cs');
  const requiredDto = ['RemoteFileListResponse', 'RemoteFileErrorResponse', 'RemoteHostMetricsSnapshot', 'TestRemoteHostResponse'];
  const missing = requiredDto.filter((n) => !new RegExp(`JsonSerializable\\(typeof\\(${n}\\)\\)`).test(jsonCtx));
  check(
    '远程主机新增 DTO 已登记 AppJsonSerializerContext（AOT）',
    missing.length === 0,
    `缺少 AOT 序列化注册: ${missing.join(', ')}`,
  );
  const filesController = repoRead('src/LinuxWebTool.WebHost/Features/RemoteHost/Routes/RemoteHostFilesController.cs');
  check(
    '结构化错误响应使用 Results.Json(..., statusCode) 保留 errorCode',
    /Results\.Json\(new RemoteFileErrorResponse/.test(filesController) && /PATH_PERMISSION_DENIED/.test(filesController),
    'RemoteFileErrorResponse 必须以 Results.Json + 状态码返回（避免 StatusCode 重载丢字段）',
  );
}

function verifyStoryStudioLinkageAndIsolationGates() {
  console.log('[13] AI 故事工坊跨模式联动、隔离与真机验收门禁');
  const repoRead = (rel) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
  const serverGo = repoRead('plugins/story-studio/internal/server/server.go');
  const serviceNovelGo = repoRead('plugins/story-studio/internal/service/novel.go');
  const serviceBridgeGo = repoRead('plugins/story-studio/internal/service/bridge.go');
  const serviceCastGo = repoRead('plugins/story-studio/internal/service/cast.go');
  const storeBridgeGo = repoRead('plugins/story-studio/internal/store/bridge.go');
  const storeCastGo = repoRead('plugins/story-studio/internal/store/cast.go');
  const bridgeTestGo = repoRead('plugins/story-studio/internal/server/bridge_test.go');
  const liveAccept = repoRead('scripts/accept-story-studio-live.mjs');
  const guideDoc = repoRead('docs/plugin-development-guide/17-story-studio-linkage-isolation-and-live-acceptance.md');
  const guideReadme = repoRead('docs/plugin-development-guide/README.md');

  check(
    'STORY-GATE-01: story-studio 跨模式联动与健康检查路由及旁路防护完整',
    /GET \/api\/novels\/\{id\}\/cast/.test(serverGo)
      && /GET \/api\/rp\/sessions\/\{id\}\/cast/.test(serverGo)
      && /POST \/api\/rp\/sessions\/preview/.test(serverGo)
      && /POST \/api\/rp\/sessions\/apply/.test(serverGo)
      && /r\.Kind == "import_excerpt"/.test(serviceNovelGo),
    '缺少跨模式取材或来源健康检查路由/分支，可能导致联动与隔离契约退化',
  );
  check(
    'STORY-GATE-02: 小说->RP 防剧透截断与 RP 双文件原子发布/幂等守卫完整',
    /ch\.ChapterNo > uptoNo/.test(serviceBridgeGo)
      && /func \(s \*Store\) CreateRPSessionAtomic/.test(storeBridgeGo)
      && /os\.Rename\(turnsTmp,\s*turnsFinal\)/.test(storeBridgeGo)
      && /os\.Rename\(sessTmp,\s*sessFinal\)/.test(storeBridgeGo)
      && /existing\.IdempotencyKey == sess\.IdempotencyKey/.test(storeBridgeGo),
    '缺少未来章节防剧透过滤、RP 双文件原子 rename 或幂等查重',
  );
  check(
    'STORY-GATE-03: 字段级继承覆盖受删除保护且纳入并发版本校验',
    /cp\.EffectiveMode\(\) == "linked"/.test(storeCastGo)
      && /case "override":/.test(serviceCastGo)
      && /case "resolve":/.test(serviceCastGo)
      && /out\.Sources\["characters\/"\+c\.ID\] = c\.Revision/.test(serviceCastGo),
    '继承覆盖模式未计入 usageLocked 删除保护或未纳入并发版本校验',
  );
  check(
    'STORY-GATE-04: story-studio 隔离与双向取材回归测试覆盖完整',
    /TestBridgeNovelToRPAndTimelineReview/.test(bridgeTestGo)
      && /TestBridgeRPToNovelImportAndIdempotency/.test(bridgeTestGo)
      && /TestOverrideAndConflictResolution/.test(bridgeTestGo),
    'bridge_test.go 缺少核心隔离、防剧透、幂等或三方冲突解决测试用例',
  );
  check(
    'STORY-GATE-05: 全流程真机验收脚本与经验书索引一致且契约有效',
    /chapters:\s*\[/.test(liveAccept)
      && /cleanup\.reverse\(\)/.test(liveAccept)
      && /## 1\. 分析与处理流程/.test(guideDoc)
      && /## 4\. 典型问题与解法/.test(guideDoc)
      && /17-story-studio-linkage-isolation-and-live-acceptance\.md/.test(guideReadme),
    '真机验收脚本缺少 chapters 契约/逆序清理，或经验书章节与 README 索引不一致',
  );
  const crudTestGo = repoRead('plugins/story-studio/internal/server/crud_test.go');
  const workbenchJs = repoRead('plugins/story-studio/ui/workbench.js');
  check(
    'STORY-GATE-06: 章节删除/重排、回收站软删除、归档与自定义预设 CRUD 契约完整',
    /POST \/api\/novels\/\{id\}\/trash/.test(serverGo)
      && /POST \/api\/trash\/\{id\}\/restore/.test(serverGo)
      && /DELETE \/api\/rp\/sessions\/\{id\}\/turns\/\{turnId\}\/candidates\/\{idx\}/.test(serverGo)
      && /POST \/api\/presets/.test(serverGo)
      && /delete_chapter/.test(serviceNovelGo)
      && /reorder_chapters/.test(serviceNovelGo)
      && /删除本章/.test(workbenchJs)
      && /移入回收站/.test(workbenchJs)
      && /TestCRUDChapterDeleteReorderAndUndo/.test(crudTestGo),
    'story-studio 缺少章节删除/重排、回收站或自定义预设 CRUD 契约与测试',
  );

  // 根因 B/C 共性加固：高危删除必须带安全网（原子软删回收站 + 归档替代硬删 + 命名空间只读保护），
  // 且真机验收必须覆盖 CRUD-01~06 与浏览器「删除本章」「回收站」可见性断言，禁止只补后端不补验收。
  const storeTrashGo = repoRead('plugins/story-studio/internal/store/trash.go');
  check(
    'STORY-GATE-07: 回收站原子移动/还原防冲突、归档复制、内置预设只读保护与 CRUD 真机验收覆盖完整',
    /func \(s \*Store\) TrashNovel/.test(storeTrashGo)
      && /func \(s \*Store\) RestoreTrash/.test(storeTrashGo)
      && /os\.Rename\(srcDir,\s*filepath\.Join\(dstDir,\s*"payload"\)\)/.test(storeTrashGo)
      && /目标小说 ID 已存在，无法还原/.test(storeTrashGo)
      && /ErrConflict/.test(storeTrashGo)
      && /func \(s \*Store\) SetCharacterArchived/.test(storeTrashGo)
      && /func \(s \*Store\) CloneCharacter/.test(storeTrashGo)
      && /HasPrefix\(p\.ID, "preset_user_"\)/.test(storeTrashGo)
      && /HasPrefix\(id, "preset_user_"\)/.test(storeTrashGo)
      && /至少需保留 1 条候选/.test(storeTrashGo)
      && /CRUD-01/.test(liveAccept)
      && /CRUD-02/.test(liveAccept)
      && /CRUD-03/.test(liveAccept)
      && /CRUD-04/.test(liveAccept)
      && /CRUD-05/.test(liveAccept)
      && /CRUD-06/.test(liveAccept)
      && /name: '删除本章'/.test(liveAccept)
      && /name: '回收站'/.test(liveAccept)
      && /pageErrors/.test(liveAccept),
    '缺少回收站原子 rename / 还原防冲突(409)、角色归档与复制、preset_user_ 只读保护、单候选防删空，或真机验收未覆盖 CRUD-01~06 与浏览器删除本章/回收站可见性断言',
  );
  check(
    'STORY-GATE-08: 禁止 5 条旧直写生成路由回流、静态资源强制 no-cache 且小说页快捷跳转统一 AI 助手',
    !/outline\/generate/.test(serverGo)
      && !/outline\/split/.test(serverGo)
      && !/chapters\/\{chId\}\/generate/.test(serverGo)
      && !/chapters\/\{chId\}\/rewrite/.test(serverGo)
      && !/chapters\/\{chId\}\/summarize/.test(serverGo)
      && /__openStoryAssistant/.test(workbenchJs)
      && /Cache-Control/.test(serverGo),
    '检测到旧直写生成路由回流、缺少统一 AI 助手跳转或缺少 Cache-Control 响应头',
  );

  // 根因 F 共性加固：工作区 + MCP 双轨取数（WorkspaceBackend 抽象 + 标准 JSON-RPC 2.0 /mcp）、
  // 服务端 Agent 参数钳位、非破坏性压缩（锚点 + Pinned Protection 永不压丢未应用 ChangeSet）、
  // 附件原子独立落盘 + 删会话级联清理；禁止只在前端约定而服务端无防线。
  const mcpGo = repoRead('plugins/story-studio/internal/server/mcp.go');
  const toolsGo = repoRead('plugins/story-studio/internal/service/tools.go');
  const modelGo = repoRead('plugins/story-studio/internal/model/model.go');
  const assistantContextGo = repoRead('plugins/story-studio/internal/service/assistant_context.go');
  const storeAssistantGo = repoRead('plugins/story-studio/internal/store/assistant.go');
  check(
    'STORY-GATE-09: 工作区 MCP 工具/越界拦截、Agent 参数钳位、非破坏性压缩锚点与多模态附件原子落盘级联完整',
    /POST \/mcp/.test(serverGo)
      && /"initialize"/.test(mcpGo)
      && /"tools\/list"/.test(mcpGo)
      && /"tools\/call"/.test(mcpGo)
      && /-32700/.test(mcpGo)
      && /-32601/.test(mcpGo)
      && /-32602/.test(mcpGo)
      && /isError/.test(mcpGo)
      && /type WorkspaceBackend interface/.test(toolsGo)
      && /"workspace_manifest"/.test(toolsGo)
      && /"read_chapter"/.test(toolsGo)
      && /"grep_novel"/.test(toolsGo)
      && /"style_metrics"/.test(toolsGo)
      && /strings\.Contains\(s, "\.\."\)/.test(toolsGo)
      && /非路径越界|非法路径越界/.test(toolsGo)
      && /func \(s \*Settings\) NormalizeAgentSettings\(\)/.test(modelGo)
      && /AgentCompactThreshold/.test(modelGo)
      && /AgentMaxToolSteps/.test(modelGo)
      && /AgentQueuePauseOnChangeSet/.test(modelGo)
      && /func activeMessagesAfterAnchor\(/.test(assistantContextGo)
      && /hasPendingChange/.test(assistantContextGo)
      && /CompactAnchorID/.test(assistantContextGo)
      && /func \(s \*Service\) CompactAssistantSession\(/.test(assistantContextGo)
      && /func \(s \*Service\) EstimateSessionUsage\(/.test(assistantContextGo)
      && /func \(s \*Store\) SaveAssistantUpload\(/.test(storeAssistantGo)
      && /os\.Rename\(binPath\+"\.tmp", binPath\)/.test(storeAssistantGo)
      && /func \(s \*Store\) DeleteAssistantSession\(/.test(storeAssistantGo)
      && /uploads", att\.ID\+"\.bin"\)\)/.test(storeAssistantGo)
      && /uploads", att\.ID\+"\.json"\)\)/.test(storeAssistantGo)
      && fs.existsSync(path.join(ROOT, 'plugins/story-studio/internal/server/agent_config_test.go'))
      && fs.existsSync(path.join(ROOT, 'plugins/story-studio/internal/server/tools_test.go'))
      && /func TestAgentConfigUsageCompactAndUploads/.test(
        repoRead('plugins/story-studio/internal/server/agent_config_test.go'),
      )
      && /func TestWorkspaceToolsReActPatchAndMCP/.test(
        repoRead('plugins/story-studio/internal/server/tools_test.go'),
      ),
    '缺少 /mcp JSON-RPC 2.0 端点与错误码、WorkspaceBackend 四能力工具、路径越界拦截、NormalizeAgentSettings 钳位、压缩锚点 + Pinned Protection、附件原子落盘/级联清理或对应 Go 单测',
  );

  // 根因 D/E 共性加固：ChangeSet 卡片控件尺寸守恒（禁止全局 input{width:100%} 撑爆复选框/压扁徽章）、
  // 已应用卡片折叠降噪、中文字段标签、上下文用量条、排队遇未应用 ChangeSet 暂停与 AbortController 中断。
  const storyStyles = repoRead('plugins/story-studio/ui/styles.css');
  const assistantJs = repoRead('plugins/story-studio/ui/assistant.js');
  const storyAppJs = repoRead('plugins/story-studio/ui/app.js');
  check(
    'STORY-GATE-10: ChangeSet 卡片尺寸守恒/折叠、中文字段标签、上下文用量条、排队暂停与 AbortController 契约完整',
    /\.asst-change-head input\[type="checkbox"\]\s*\{[^}]*width:\s*16px[^}]*height:\s*16px/.test(storyStyles)
      && /\.asst-change-head input\[type="checkbox"\]\s*\{[^}]*flex:\s*0 0 16px/.test(storyStyles)
      && /\.asst-badge-done\s*\{[^}]*white-space:\s*nowrap/.test(storyStyles)
      && /\.asst-badge-done\s*\{[^}]*flex-shrink:\s*0/.test(storyStyles)
      && /\.asst-change-done/.test(storyStyles)
      && /\.asst-change-done summary/.test(storyStyles)
      && /\.asst-usage-bar/.test(storyStyles)
      && /const FIELD_LABELS = \{/.test(assistantJs)
      && /style_guide:\s*'/.test(assistantJs)
      && /asst-change-done/.test(assistantJs)
      && /asst-usage-bar/.test(assistantJs)
      && /pausedForReview/.test(assistantJs)
      && /new AbortController\(\)/.test(assistantJs)
      && /\.abort\(\)/.test(assistantJs)
      && /agent_compact_threshold/.test(storyAppJs)
      && /agent_queue_pause_on_changeset/.test(storyAppJs)
      && /asst-usage-bar/.test(liveAccept),
    '缺少复选框 16x16 尺寸守恒、已应用徽章 nowrap、asst-change-done 折叠、FIELD_LABELS 中文化、asst-usage-bar 用量条、pausedForReview 排队暂停、AbortController 中断或前端 agent 配置项',
  );
}

function verifyInfraPluginsAntiJitterAndBrokerGates() {
  console.log('[15] 基础设施插件防抖、受控代理与交互完整性共性门禁');
  const readRel = (rel) => {
    const file = path.join(ROOT, rel);
    if (!fs.existsSync(file)) { fail(rel, '文件不存在'); return ''; }
    return fs.readFileSync(file, 'utf8');
  };
  const infraIds = ['server-probe', 'service-manager', 'k8s-manager'];
  const { spawnSync } = require('node:child_process');

  // ---------- INFRA-GATE-01: 共享防抖状态机内核 ----------
  const fsmGo = readRel('plugins/_shared/lwtkit/fsm.go');
  check(
    'INFRA-GATE-01: lwtkit/fsm.go 实现 N-of-M 确认 + 迟滞 + 熔断退避',
    /FailThreshold/.test(fsmGo)
      && /RecoverThreshold/.test(fsmGo)
      && /DegradeHighMark/.test(fsmGo)
      && /DegradeLowMark/.test(fsmGo)
      && /StateCircuitOpen/.test(fsmGo)
      && /StateHalfOpen/.test(fsmGo)
      && /BaseBackoff/.test(fsmGo)
      && /MaxBackoff/.test(fsmGo),
    'fsm.go 缺少 N-of-M / Hysteresis / CircuitOpen 退避任一实现（共防抖状态机会退化为单点阈值）',
  );
  const fsmTest = spawnSync('go', ['test', '-race', './...'], {
    cwd: path.join(ROOT, 'plugins', '_shared', 'lwtkit'),
    encoding: 'utf8',
    timeout: 180000,
  });
  check(
    'INFRA-GATE-01: lwtkit 共享内核 go test -race 通过',
    fsmTest.status === 0,
    (fsmTest.stderr || fsmTest.stdout || 'go test -race ./... 失败').slice(0, 400),
  );

  // ---------- INFRA-GATE-02: 清单三件套 + 端口唯一 + notify-center 登记 ----------
  const notifyCenter = JSON.parse(readRel('plugins/notify-center/plugin.json'));
  const allowedCallers = notifyCenter?.security?.allowedCallers || [];
  const portOwners = new Map();
  for (const dir of fs.readdirSync(path.join(ROOT, 'plugins'), { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const manifest = path.join(ROOT, 'plugins', dir.name, 'plugin.json');
    if (!fs.existsSync(manifest)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      const port = parsed?.network?.port;
      if (port) portOwners.set(port, [...(portOwners.get(port) || []), parsed.id || dir.name]);
    } catch { /* 非法清单由其它门禁负责 */ }
  }
  for (const id of infraIds) {
    const manifest = JSON.parse(readRel(`plugins/${id}/plugin.json`));
    const raw = JSON.stringify(manifest);
    const port = manifest?.network?.port;
    check(
      `INFRA-GATE-02: ${id} 声明 manifestVersion:3 + subpath_proxy + platform_session + 端口不冲突 + notify-center 登记`,
      manifest.manifestVersion === 3
        && /subpath_proxy/.test(raw)
        && /platform_session/.test(raw)
        && typeof port === 'number' && port > 0
        && (portOwners.get(port) || []).length === 1
        && allowedCallers.includes(id),
      `清单缺 manifestVersion:3/subpath_proxy/platform_session，端口 ${port} 冲突(${(portOwners.get(port) || []).join('+')})，或未登记在 notify-center security.allowedCallers`,
    );
  }

  // ---------- INFRA-GATE-03: 受控 Broker 最小权限 + 零私钥透传 ----------
  const privateKeyPattern = /id_rsa|id_ed25519|\.ssh\/|BEGIN [A-Z ]*PRIVATE KEY|IdentityFile|-i\s+\/root\/\.ssh/;
  for (const id of infraIds) {
    const goSrc = readRel(`plugins/${id}/cmd/${id}/main.go`);
    const manifest = JSON.parse(readRel(`plugins/${id}/plugin.json`));
    const caps = manifest?.security?.hostCapabilities || [];
    const performsConfirm = /PrepareConfirm|ConsumeConfirm/.test(goSrc);
    check(
      `INFRA-GATE-03: ${id} 经 PluginHostBroker 零私钥复用远程主机（最小能力声明）`,
      /NewLwtBrokerClientFromEnv\(\)/.test(goSrc)
        && /ListRemoteHosts|ExecRemote/.test(goSrc)
        && caps.includes('remote-hosts:read')
        && caps.includes('remote-hosts:exec')
        && (!performsConfirm || caps.includes('high-risk:confirm'))
        && !privateKeyPattern.test(goSrc),
      `未使用 lwtkit Broker / 能力声明不足(需 remote-hosts:read+exec${performsConfirm ? '+high-risk:confirm' : ''}) / 硬编码私钥路径绕过 Broker`,
    );
  }

  // ---------- INFRA-GATE-04: 持久化 + 非阻塞 /health + UI 交互完整 ----------
  for (const id of infraIds) {
    const goSrc = readRel(`plugins/${id}/cmd/${id}/main.go`);
    const manifest = JSON.parse(readRel(`plugins/${id}/plugin.json`));
    let uiHtml = readRel(`plugins/${id}/ui/index.html`);
    // Split UIs keep CSS/JS in sibling files; concatenate them so layout/toast/blocking-dialog checks cover the real UI.
    for (const extra of ['styles.css', 'app.js']) {
      const extraPath = path.join(ROOT, `plugins/${id}/ui/${extra}`);
      if (fs.existsSync(extraPath)) uiHtml += '\n' + fs.readFileSync(extraPath, 'utf8');
    }
    const healthBlock = (goSrc.match(/HandleFunc\("\/health"[\s\S]{0,400}?\n\t\}\)/) || [''])[0];
    const healthNonBlocking = healthBlock.length > 0
      && /json\.NewEncoder\(w\)/.test(healthBlock)
      && !/ExecRemote|ListRemoteHosts|http\.Get|http\.Post|Dial\(/.test(healthBlock);
    check(
      `INFRA-GATE-04: ${id} {stateDir} 持久化 + 非阻塞 /health + liveness 指向 /health`,
      Array.isArray(manifest.arguments)
        && manifest.arguments.includes('{stateDir}')
        && /AtomicSaveJSON|LoadJSON/.test(goSrc)
        && healthNonBlocking
        && manifest?.probes?.liveness?.path === '/health',
      '缺 {stateDir} 参数 / 未用 AtomicSaveJSON+LoadJSON 持久化 / /health 内做了远端 I/O（会拖死 liveness）/ liveness 未指向 /health',
    );
    check(
      `INFRA-GATE-04: ${id} UI 无阻塞弹窗 + Toast 反馈 + overflow 安全布局`,
      !/\b(alert|confirm|prompt)\s*\(/.test(uiHtml)
        && /toast/i.test(uiHtml)
        && /box-sizing\s*:\s*border-box/.test(uiHtml)
        && /flex-wrap\s*:\s*wrap/.test(uiHtml)
        && /repeat\(\s*auto-fill\s*,\s*minmax\(/.test(uiHtml),
      'UI 使用 alert/confirm/prompt 阻塞弹窗、缺 Toast 反馈、或缺少 box-sizing/flex-wrap/auto-fill 安全布局（subpath iframe 窄屏会横向溢出）',
    );
  }

  // ---------- INFRA-GATE-05: 经验书与索引 ----------
  const infraGuide = readRel('docs/plugin-development-guide/18-infra-plugins-anti-jitter-and-remote-broker-experience-and-gates.md');
  const guideReadme = readRel('docs/plugin-development-guide/README.md');
  check(
    'INFRA-GATE-05: 第 18 册经验书存在且已在指南 README 登记',
    /## 一、分析与处理流程/.test(infraGuide)
      && /## 二、经验技巧/.test(infraGuide)
      && /## 三、通用脚本与命令范式/.test(infraGuide)
      && /## 四、典型问题与共性根因解法/.test(infraGuide)
      && /INFRA-GATE-01/.test(infraGuide)
      && /18-infra-plugins-anti-jitter-and-remote-broker-experience-and-gates\.md/.test(guideReadme),
    '经验书缺四大章节 / 未含门禁映射 / README 未登记链接',
  );
}

function verifyStoryStudioMarkdownWorkspaceAndRagBrokerGates() {
  console.log('[16] 故事工坊 Markdown 工作区与 ReferenceRAG 跨插件契约共性门禁');
  const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  let ragClient = '';
  let ragService = '';
  let rrBridge = '';
  let rrManifest = '';
  try {
    ragClient = readRel('plugins/story-studio/internal/rag/client.go');
    ragService = readRel('plugins/story-studio/internal/service/rag.go');
    rrBridge = readRel('plugins/reference-rag/lib/bridge.js');
    rrManifest = readRel('plugins/reference-rag/plugin.json');
  } catch (err) {
    fail('STORY-RAG-GATE', `目标文件缺失: ${err.message}`);
    return;
  }

  // STORY-RAG-GATE-01: PluginBroker 跨插件调用契约必须与宿主
  // PluginUniversalMatrixModels.cs 对齐（pluginId / actionOrPath / string payload），
  // 必须解包 PluginInvokeResponse{success,statusCode,output,error}，且 Health() 不得把
  // 4xx 静默降级成 STOPPED；超时预算必须按冷查询 P95 分级（12s / 5s）。
  check(
    'STORY-RAG-GATE-01: story-studio → reference-rag 的 PluginBroker 请求/响应契约与超时预算对齐',
    !/targetPluginId/.test(ragClient)
      && !/json:\s*"operation[,"]/.test(ragClient)
      && /json:"pluginId"/.test(ragClient)
      && /json:"actionOrPath"/.test(ragClient)
      && /Payload\s+string\s+`json:"payload,omitempty"`/.test(ragClient)
      && /json:"contentType,omitempty"/.test(ragClient)
      && /wrapped\.Success != nil/.test(ragClient)
      && /json:"statusCode"/.test(ragClient)
      && /json:"output"/.test(ragClient)
      && /code >= 400 \|\| code == 0/.test(ragClient)
      && /12\s*\*\s*time\.Second/.test(ragService)
      && /5\s*\*\s*time\.Second/.test(ragClient),
    '调用方仍使用 targetPluginId/operation 旧字段、payload 不是 string、未解包 PluginInvokeResponse 信封，或 Health() 未拦截 4xx（会把 HTTP 400 静默误判为 STOPPED），或超时预算未按 P95 分级（12s 检索 / 5s sources）',
  );

  // STORY-RAG-GATE-02: 受限检索（带 kbIds）严禁回退到无范围约束的 BM25，
  // 且结果层必须二次按 kbIds 过滤；reference-rag 调用方必须收敛到 story-studio。
  check(
    'STORY-RAG-GATE-02: reference-rag 受限 kbIds 检索禁止无范围 BM25 越界回退',
    /if \(rawHits === null && !kbIds\.length && \(config\.enableBm25Fallback !== false\)\)/.test(rrBridge)
      && /searchPayload\.knowledgeBaseIds = kbIds/.test(rrBridge)
      && /\.filter\(\(h\) => !kbIds\.length \|\| kbIds\.includes\(h\.kbId\)\)/.test(rrBridge)
      && /"allowedCallers"\s*:\s*\[\s*"story-studio"\s*\]/.test(rrManifest),
    'BM25 回退条件缺少 !kbIds.length 守卫（降级路径丢失作用域约束会跨作品越界召回），或未透传 knowledgeBaseIds / 未二次过滤 kbId，或 security.allowedCallers 未收敛到 story-studio',
  );

  // STORY-RAG-GATE-03: 第 21 册经验书存在、四段式齐全、含门禁映射且已在指南 README 登记。
  let book = '';
  let guideReadme = '';
  try {
    book = readRel('docs/plugin-development-guide/21-story-studio-markdown-workspace-and-rr-broker-experience-and-gates.md');
    guideReadme = readRel('docs/plugin-development-guide/README.md');
  } catch (err) {
    fail('STORY-RAG-GATE-03', `经验书或指南 README 缺失: ${err.message}`);
    return;
  }
  check(
    'STORY-RAG-GATE-03: 第 21 册经验书存在、四段式完整并已在指南 README 登记',
    /## 一、分析与处理流程/.test(book)
      && /## 二、经验技巧/.test(book)
      && /## 三、通用脚本与命令范式/.test(book)
      && /## 四、典型问题与共性根因解法/.test(book)
      && /STORY-RAG-GATE-01/.test(book)
      && /STORY-RAG-GATE-02/.test(book)
      && /21-story-studio-markdown-workspace-and-rr-broker-experience-and-gates\.md/.test(guideReadme),
    '经验书缺四大章节 / 未含 STORY-RAG-GATE-01~02 门禁映射 / 指南 README 未登记本册链接',
  );
}

function verifyUiAssistantAndPluginReliabilityGates() {
  console.log('[14] 通用AI助手投递/预算/快照Iframe/移动端与系统清理安全审计共性门禁');
  const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const deliveryGo = readRel('plugins/ui-assistant/internal/agent/delivery.go');
  const transportDeliveryJs = readRel('src/LinuxWebTool.WebHost/wwwroot/app/assistant/transport-delivery.js');
  const budgetGo = readRel('plugins/ui-assistant/internal/agent/budget.go');
  const storeGo = readRel('plugins/ui-assistant/internal/store/store.go');
  const panelSessionJs = readRel('src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantPanelSession.js');
  const messagesJs = readRel('src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantMessages.js');
  const cardsJs = readRel('src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantCards.js');
  const cardStateJs = readRel('src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantCardState.js');
  const registryJs = readRel('src/LinuxWebTool.WebHost/wwwroot/app/assistant/registry.js');
  const registryIframeJs = readRel('src/LinuxWebTool.WebHost/wwwroot/app/assistant/registry-iframe.js');
  const pluginCardJs = readRel('src/LinuxWebTool.WebHost/wwwroot/app/components/plugins/PluginCard.js');
  const cleanerClientGo = readRel('plugins/system-cleaner/internal/dockerclient/client.go');
  const cleanerServerGo = readRel('plugins/system-cleaner/internal/server/server.go');
  const guideDoc = readRel('docs/experience/ui-assistant-and-plugin-reliability-guide.md');

  check(
    'ASST-GATE-01: 投递回执幂等、定向投递与连续超时断路器契约',
    /func \(e \*Engine\) Receipt\(/.test(deliveryGo)
      && /func \(e \*Engine\) ProbeBrowser\(/.test(deliveryGo)
      && /tool-received/.test(transportDeliveryJs)
      && /tool-receipt/.test(transportDeliveryJs)
      && /TOOL_RESULT_UNCONFIRMED/.test(transportDeliveryJs),
    '缺少服务端回执查询/半开探测或前端收件确认/未确认防护',
  );
  check(
    'ASST-GATE-02: 执行预算、死循环早停、截断横幅与轮次气泡隔离契约',
    /MaxSteps:\s*25/.test(storeGo)
      && /BudgetStopDoomLoop/.test(budgetGo)
      && /finishTurnPaused/.test(budgetGo)
      && /lastUserIdx/.test(panelSessionJs)
      && /data-assistant-limit-banner/.test(messagesJs),
    '缺少 MaxSteps=25、DoomLoopGuard、turn_completed 截断横幅或 lastUserIdx 气泡隔离',
  );
  check(
    'ASST-GATE-03: 元素级引用校验、插件卡片语义与同源 Iframe 适配契约',
    /refValidationStrategy === 'full_dom_signature'/.test(registryJs)
      && /frame\.isConnected === false/.test(registryJs)
      && /discoverSameOriginIframes/.test(registryJs)
      && /crossOriginCount/.test(registryIframeJs)
      && /data-assistant-card="plugin"/.test(pluginCardJs),
    '缺少元素级 isConnected 校验、同源 iframe 跨域隔离适配器或插件卡片语义标记',
  );
  check(
    'ASST-GATE-04: 移动端工具卡防压扁、多工具折叠与非正数计时防护契约',
    /shrink-0 rounded-lg border/.test(cardsJs)
      && /toolGroupSummary/.test(messagesJs)
      && /value <= 0/.test(cardStateJs),
    '缺少移动端 shrink-0 防压扁、多工具折叠总览或 formatDuration 非正数防护',
  );
  check(
    'ASST-GATE-05: system-cleaner Docker 审计跳过全卷 du、Singleflight 合并与短超时缓存契约',
    /\/system\/df\?type=image&type=container&type=build-cache/.test(cleanerClientGo)
      && /dockerAuditInFlight/.test(cleanerServerGo)
      && /cacheTTL = 120 \* time\.Second/.test(cleanerServerGo)
      && /timeout := 10 \* time\.Second/.test(cleanerServerGo)
      && /## 一、分析与处理流程/.test(guideDoc)
      && /## 四、典型问题与解法/.test(guideDoc),
    'system-cleaner Docker 审计缺少分类型 df、Singleflight/缓存/短超时防护或经验书结构不完整',
  );
}

function verifyResourceHubAgentAndVideoGates() {
  console.log('[17] 资源 Hub Agent 智能源、视频采集与元信息归档契约门禁');
  const load = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const collectorPy = load('plugins/resource-hub/worker/collector.py');
  const workerPy = load('plugins/resource-hub/worker/worker.py');
  const collectGo = load('plugins/resource-hub/internal/api/agent_collect.go');
  const queueGo = load('plugins/resource-hub/internal/api/agent_queue.go');
  const agentGo = load('plugins/resource-hub/internal/api/agent.go');

  check(
    'RHUB-AGENT-GATE-01: collector.py 支持 ai-zh 字幕、cookiesFile 路径守卫、默认 fail-closed 出口与视频元信息采集',
    /"ai-zh"/.test(collectorPy)
      && /cookiesFile/.test(collectorPy)
      && /is_absolute\(\) or path\.is_symlink\(\)/.test(collectorPy)
      && /EGRESS_NOT_CONFIGURED/.test(collectorPy)
      && /%\(duration\)s\\n%\(title\)s\\n%\(uploader\)s/.test(collectorPy)
      && /durationSeconds/.test(collectorPy),
    'collector.py 缺少 ai-zh、cookiesFile 路径守卫、默认 EGRESS_NOT_CONFIGURED 或视频元信息采集',
  );
  check(
    'RHUB-AGENT-GATE-02: worker.py 支持代码块剥离、可选 endMs、原稿逐字引文行号对齐与零幻觉拦截',
    /text\.startswith\("```"\)/.test(workerPy)
      && /if "endMs" in item:/.test(workerPy)
      && /matches = \[i for i, line in enumerate\(lines\) if evidence in line\]/.test(workerPy)
      && /raise Failure\(502, "INVALID_EVIDENCE"\)/.test(workerPy),
    'worker.py 缺少 JSON 代码块剥离、可选 endMs、引文行号对齐或 INVALID_EVIDENCE 拦截',
  );
  check(
    'RHUB-AGENT-GATE-03: agent_collect.go 与 agent_queue.go 透传视频元信息至 StoredFile、manifest.json 与 summary.md 头',
    /DurationSeconds/.test(collectGo)
      && /Title:\s*title,\s*Edition:\s*edition/.test(collectGo)
      && /"videoTitle":\s*videoTitle/.test(queueGo)
      && /"videoMeta":\s*videoMeta/.test(queueGo)
      && /视频地址/.test(queueGo)
      && /summaryBytes := \[\]byte\(summaryText\)/.test(queueGo),
    'agent_collect.go 或 agent_queue.go 缺少视频元信息透传或 summary.md 元信息头归档契约',
  );
  check(
    'RHUB-AGENT-GATE-04: agent.go 强制宿主管理员会话与常量时间内部密钥校验且默认关闭',
    /X-LWT-Auth-User/.test(agentGo)
      && /X-LWT-Internal-Secret/.test(agentGo)
      && /subtle\.ConstantTimeCompare/.test(agentGo)
      && /agent\.json/.test(agentGo),
    'agent.go 缺少宿主管理员会话或内部密钥常量时间校验',
  );
  const guide22Path = path.join(ROOT, 'docs', 'plugin-development-guide', '22-resource-hub-agent-video-summary-experience-and-gates.md');
  const guideReadme = load('docs/plugin-development-guide/README.md');
  const guide22 = fs.existsSync(guide22Path) ? fs.readFileSync(guide22Path, 'utf8') : '';
  check(
    'RHUB-AGENT-GATE-05: 第 22 册经验书存在、四段式完整并已在指南 README 登记',
    guide22.length > 0
      && /## 一、分析与处理流程/.test(guide22)
      && /## 二、核心架构与契约设计/.test(guide22)
      && /## 三、本次真实踩坑与根治解法/.test(guide22)
      && /## 四、自动化门禁与验收清单/.test(guide22)
      && /22-resource-hub-agent-video-summary-experience-and-gates\.md/.test(guideReadme),
    '第 22 册经验书缺失、四段式不完整或未在 docs/plugin-development-guide/README.md 登记',
  );
}

verifyPopoverPersistence();
verifyEnhancerAtoms();
verifyAgentShims();
verifyPluginIframeBridge();
verifyPluginModuleLoads();
verifyDshWorkspaceHomeContract();
verifyNativeGoPluginPackaging();
verifyPaseoAgentsHubSyncContract();
verifyAgentsHubProbeAndCopyPathContracts();
verifyOrcaPluginContract();
verifyRepoWidePluginGates();
verifyRemoteHostErrorAndDiagnosticsSemantics();
verifyStoryStudioLinkageAndIsolationGates();
verifyUiAssistantAndPluginReliabilityGates();
verifyInfraPluginsAntiJitterAndBrokerGates();
verifyStoryStudioMarkdownWorkspaceAndRagBrokerGates();
function verifyObsidianBindingAndApiMcpGates() {
  console.log('[18] Obsidian 多插件一键绑定与外部 API/MCP 细粒度权限契约门禁');
  const load = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
  const walk = (relDir, out = []) => {
    const abs = path.join(ROOT, relDir);
    if (!fs.existsSync(abs)) return out;
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const rel = `${relDir}/${ent.name}`;
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === '.git') continue;
        walk(rel, out);
      } else if (ent.isFile()) {
        out.push(rel);
      }
    }
    return out;
  };
  const joinGo = (dir) =>
    walk(dir)
      .filter((f) => f.endsWith('.go'))
      .map((f) => load(f))
      .join('\n');

  const sourcePlugins = ['signal-watch', 'resource-hub', 'story-studio'];

  // --- GATE-01: go:embed 覆盖 index.html 引用的本地 ./*.js（根治真机 404） ---
  const goEmbedTokens = (content) => {
    const tokens = [];
    for (const line of content.split('\n')) {
      const m = line.match(/^\s*\/\/go:embed\s+(.+?)\s*$/);
      if (m) tokens.push(...m[1].split(/\s+/).filter(Boolean));
    }
    return tokens;
  };
  const globToRegExp = (pat) =>
    new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);
  const tokenCovers = (rawToken, target) => {
    const token = rawToken.replace(/^all:/, '').replace(/\/$/, '');
    if (globToRegExp(token).test(target)) return true;
    // 目录型 token（如 all:ui）覆盖其下全部文件
    if (!token.includes('*') && !/\.[A-Za-z0-9]+$/.test(token) && target.startsWith(`${token}/`)) return true;
    return false;
  };
  const localJsRefs = (html) => {
    const refs = new Set();
    const re = /<script[^>]*\ssrc\s*=\s*["']([^"']+)["']/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
      const raw = m[1].split('?')[0].split('#')[0].trim();
      if (raw.startsWith('./') && /\.js$/i.test(raw)) refs.add(raw.slice(2));
    }
    return [...refs];
  };
  const embedMisses = [];
  const pluginDirs = fs
    .readdirSync(path.join(ROOT, 'plugins'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  for (const plugin of pluginDirs) {
    const htmlRel = `plugins/${plugin}/ui/index.html`;
    if (!exists(htmlRel)) continue;
    const refs = localJsRefs(load(htmlRel)).filter((js) => exists(`plugins/${plugin}/ui/${js}`));
    if (refs.length === 0) continue;
    const candidates = [
      { file: `plugins/${plugin}/ui/embed.go`, pkgDir: 'ui' },
      { file: `plugins/${plugin}/embed.go`, pkgDir: '' },
    ].filter((c) => exists(c.file));
    if (candidates.length === 0) continue;
    for (const js of refs) {
      const covered = candidates.some((c) => {
        const target = c.pkgDir === 'ui' ? js : `ui/${js}`;
        return goEmbedTokens(load(c.file)).some((t) => tokenCovers(t, target));
      });
      if (!covered) embedMisses.push(`${plugin}:ui/${js}`);
    }
  }
  check(
    'OBS-BIND-GATE-01: 所有 plugins/*/ui/embed.go 的 //go:embed 列表覆盖 index.html 引用的本地 ./*.js 脚本',
    embedMisses.length === 0,
    `以下 index.html 引用的本地脚本未被 //go:embed 嵌入，真机将 404：${embedMisses.join(', ')}`,
  );

  // --- GATE-02: obsidian-vault internal/auth 权限内核 ---
  const authFiles = walk('plugins/obsidian-vault/internal/auth').map((f) => path.basename(f));
  const authSrc = joinGo('plugins/obsidian-vault/internal/auth');
  check(
    'OBS-BIND-GATE-02: obsidian-vault internal/auth 完整（Fail-Closed + Deny-Overrides + 4 预设 + 审计脱敏）',
    ['audit.go', 'authorizer.go', 'models.go', 'ratelimit.go', 'store.go', 'auth_test.go'].every((f) =>
      authFiles.includes(f),
    )
      && /PresetReadonlyAssistant/.test(authSrc)
      && /PresetEditorAgent/.test(authSrc)
      && /PresetVaultMaintainer/.test(authSrc)
      && /PresetAdmin/.test(authSrc)
      && /func \(r ApiKeyRecord\) Redacted\(\)/.test(authSrc)
      && /CapVaultRead/.test(authSrc)
      && /CapNoteWrite/.test(authSrc)
      && /CapMcpInvoke/.test(authSrc)
      && /verifyKeyHash|VerifyToken|subtle\.ConstantTimeCompare|sha256/.test(authSrc)
      && /deny/i.test(authSrc),
    'internal/auth 缺少必需源文件、4 套预设、Redacted 脱敏、Capability 常量或 Deny-Overrides 语义',
  );

  // --- GATE-03: internal/binding 状态机与注册表 ---
  const bindFiles = walk('plugins/obsidian-vault/internal/binding').map((f) => path.basename(f));
  const bindSrc = joinGo('plugins/obsidian-vault/internal/binding');
  check(
    'OBS-BIND-GATE-03: obsidian-vault internal/binding 具备 FSM、注册表原子持久化与回环抑制窗口',
    ['fsm.go', 'registry.go', 'strategy.go', 'binding_test.go'].every((f) => bindFiles.includes(f))
      && /bindings\.json/.test(bindSrc)
      && /func \(f \*BindingFSM\) CanTransition/.test(bindSrc)
      && /RecoverCrash/.test(bindSrc)
      && /SuppressionWindow/.test(bindSrc)
      && /AtomicSaveJSON|WriteFileAtomic/.test(bindSrc),
    'internal/binding 缺少 FSM/注册表/抑制窗口/原子持久化关键契约',
  );

  // --- GATE-04: 外部 /api/ext/v1/* 与 If-Match 428/412 ---
  const extApiSrc = load('plugins/obsidian-vault/internal/server/ext_api.go');
  check(
    'OBS-BIND-GATE-04: 外部 /api/ext/v1/* 路由就绪并强制 If-Match 乐观锁（428/412）',
    /\/api\/ext\/v1/.test(extApiSrc)
      && /If-Match/.test(extApiSrc)
      && /(StatusPreconditionRequired|428)/.test(extApiSrc)
      && /(StatusPreconditionFailed|412)/.test(extApiSrc)
      && exists('plugins/obsidian-vault/internal/server/ext_api_test.go'),
    'ext_api.go 缺少 /api/ext/v1 路由、If-Match 强校验（428/412）或端到端测试',
  );

  // --- GATE-05: MCP 动态 tools/list 裁剪 ---
  const mcpSrc = load('plugins/obsidian-vault/internal/mcp/handler.go');
  const mcpTestSrc = load('plugins/obsidian-vault/internal/mcp/mcp_auth_test.go');
  check(
    'OBS-BIND-GATE-05: MCP tools/list 按 Token 能力动态裁剪（CanInvokeTool + CapMcpInvoke + allowedTools）',
    /tools\/list/.test(mcpSrc)
      && /CanInvokeTool/.test(mcpSrc)
      && /CapMcpInvoke/.test(mcpSrc)
      && /allowedTools/.test(mcpTestSrc),
    'MCP handler 缺少 tools/list 动态裁剪、CapMcpInvoke 校验或 allowedTools 收窄测试',
  );

  // --- GATE-06: 三个源插件零侵入接入一致性 ---
  const missingSources = [];
  for (const plugin of sourcePlugins) {
    const widget = `plugins/${plugin}/ui/obsidian-bind-widget.js`;
    const html = `plugins/${plugin}/ui/index.html`;
    const adapter = walk(`plugins/${plugin}/internal`).filter((f) => f.includes('/obsidian/'));
    const routes = walk(`plugins/${plugin}/internal`)
      .filter((f) => f.endsWith('.go'))
      .some((f) => /\/api\/v1\/obsidian-binding\/bind/.test(load(f)));
    if (!exists(widget)) missingSources.push(`${plugin}:widget`);
    if (!exists(html) || !/obsidian-bind-widget\.js/.test(load(html))) missingSources.push(`${plugin}:index.html`);
    if (adapter.length === 0) missingSources.push(`${plugin}:internal/obsidian`);
    if (!routes) missingSources.push(`${plugin}:routes`);
  }
  check(
    'OBS-BIND-GATE-06: signal-watch / resource-hub / story-studio 均已接入挂件、internal/obsidian 适配器与绑定路由',
    missingSources.length === 0,
    `以下插件绑定接入不完整：${missingSources.join(', ')}`,
  );

  // --- GATE-07: lwtkit 共享契约（PluginInvokeClient + obsidianbind） ---
  const sharedSrc = joinGo('plugins/_shared');
  check(
    'OBS-BIND-GATE-07: lwtkit 提供共享 PluginInvokeClient（payload 字符串语义）与 obsidianbind 契约包',
    /PluginInvokeClient/.test(sharedSrc)
      && /payload/.test(sharedSrc)
      && /ObsidianPathAdapter/.test(sharedSrc)
      && /BindingState/.test(sharedSrc),
    'plugins/_shared 缺少 PluginInvokeClient 或 obsidianbind 公共契约（跨插件 DTO/payload 语义漂移风险）',
  );

  // --- GATE-08: 经验书存在并已登记 ---
  const guide23Rel = 'docs/plugin-development-guide/23-obsidian-binding-and-api-mcp-experience-and-gates.md';
  const guide23 = exists(guide23Rel) ? load(guide23Rel) : '';
  const guideReadme = load('docs/plugin-development-guide/README.md');
  check(
    'OBS-BIND-GATE-08: 第 23 册经验书存在、四段式完整并已在指南 README 登记',
    guide23.length > 0
      && /## 一、分析与处理流程/.test(guide23)
      && /## 二、核心架构与契约设计/.test(guide23)
      && /## 三、本次真实踩坑与根治解法/.test(guide23)
      && /## 四、自动化门禁与验收清单/.test(guide23)
      && /go:embed/.test(guide23)
      && /23-obsidian-binding-and-api-mcp-experience-and-gates\.md/.test(guideReadme),
    '第 23 册经验书缺失、四段式不完整或未在 docs/plugin-development-guide/README.md 登记',
  );
}

async function verifyPluginApiPrefixContract() {
  console.log('[Plugin API Prefix] /Plugins 控制面 API 与 /plugins/ 子路径反代前缀隔离契约');
  const configSrc = readApp('config.js');
  if (!configSrc) return;
  const configCode = configSrc.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  check(
    'API-PREFIX-01: config.js 禁止对 /plugins 使用大小写不敏感 (/i) 正则',
    !/\/[^/\n]*plugins[^/\n]*\/[a-z]*i[a-z]*/.test(configCode),
    'config.js 中检测到对 plugins 使用 /i 正则，会导致 /Plugins/* 控制面 API 漏拼 /api 前缀',
  );
  const configMod = await import(pathToFileURL(path.join(APP, 'config.js')).href);
  const requestUrlMod = await import(pathToFileURL(path.join(APP, 'api', 'requestUrl.js')).href);
  const badEntries = [];
  for (const [key, val] of Object.entries(configMod.API.plugins)) {
    const sample = typeof val === 'function' ? val('paseo', 'index.html') : val;
    const builtLocal = requestUrlMod.buildUrl(sample, undefined, null);
    if (key === 'gatewayUrl') {
      if (builtLocal !== '/plugins/paseo/') badEntries.push(`${key}=>${builtLocal}`);
    } else if (!builtLocal.startsWith('/api/Plugins')) {
      badEntries.push(`${key}(${sample})=>${builtLocal}`);
    }
  }
  check(
    'API-PREFIX-02: API.plugins 全部控制面端点本机解析必带 /api/Plugins 前缀',
    badEntries.length === 0,
    `以下端点漏拼 /api 前缀：${badEntries.join(', ')}`,
  );
  const ctrlLocal = requestUrlMod.buildUrl('/plugins/dsh/_control/versions?refresh=1', undefined, null);
  const ctrlRemote = requestUrlMod.buildUrl('/plugins/dsh/_control/versions?refresh=1', undefined, { id: 'node-1' });
  const restRemote = requestUrlMod.buildUrl('/Plugins/paseo', undefined, { id: 'node-1' });
  check(
    'API-PREFIX-03: 小写 /plugins/{id}/_control/* 保持子路径直通且远程代理正确改写',
    ctrlLocal === '/plugins/dsh/_control/versions?refresh=1'
      && ctrlRemote === '/api/Nodes/node-1/proxy/plugins/dsh/_control/versions?refresh=1'
      && restRemote === '/api/Nodes/node-1/proxy/api/Plugins/paseo',
    `解析异常: ctrlLocal=${ctrlLocal}, ctrlRemote=${ctrlRemote}, restRemote=${restRemote}`,
  );
}

verifyResourceHubAgentAndVideoGates();
verifyObsidianBindingAndApiMcpGates();
await verifyPluginApiPrefixContract();

if (failures.length > 0) {
  console.error(`\n❌ UI / agent 契约校验失败：${failures.length} 项`);
  process.exit(1);
}
console.log('\n✅ UI / agent 契约校验通过');
