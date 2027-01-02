#!/usr/bin/env node
/**
 * remote-build 多节点 / container-ssh / 部署脚本共性门禁（零依赖 Node ESM）。
 *
 * 对应共性根因：
 *  - G1-CROSS-PLATFORM-PWSH      跨平台 pwsh 假定（tar 路径、Start-Process 重定向 stdin）
 *  - G2-DYNAMIC-MOUNT-CONFIG     硬编码挂载白名单 / 静态节点路径
 *  - G3-DUAL-HOST-HYGIENE        remote-build-nodes.json 节点卫生与双 Host 标签隔离
 *  - G4-SDK-TAG-CONTRACT         sdk-* 标签与 verifyProbeMatchesTags 工具校验契约一致性
 *  - G5-AUDIT-REDACTION-CONTRACT 审计脱敏（含空格 CLI 参数/Bearer/多行私钥/嵌套键）与失败降级
 *
 * 用法：
 *   node scripts/check-remote-build-and-deploy-gates.mjs
 *   node scripts/check-remote-build-and-deploy-gates.mjs --json
 *
 * 退出码：0 = 全部门禁通过；1 = 存在违规；2 = 参数/读取错误。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as defaultAuditApi from './remote-build-audit.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_PATHS = {
  deployRemotePs1: path.join(REPO_ROOT, 'scripts', 'deploy-remote.ps1'),
  startExistingContainersSh: path.join(REPO_ROOT, 'scripts', 'start-existing-containers.sh'),
  nodesJson: path.join(REPO_ROOT, 'scripts', 'remote-build-nodes.json'),
  buildRemoteFirstMjs: path.join(REPO_ROOT, 'scripts', 'build-remote-first.mjs'),
  dockerfileDev: path.join(REPO_ROOT, 'Dockerfile.dev'),
};

export const GATE_IDS = {
  G1: 'G1-CROSS-PLATFORM-PWSH',
  G2: 'G2-DYNAMIC-MOUNT-CONFIG',
  G3: 'G3-DUAL-HOST-HYGIENE',
  G4: 'G4-SDK-TAG-CONTRACT',
  G5: 'G5-AUDIT-REDACTION-CONTRACT',
  G6: 'G6-ALPINE-OPTIONAL-APK',
};

function makeResult(id, violations) {
  const list = violations.filter(Boolean);
  return { id, ok: list.length === 0, violations: list };
}

/** 按 PowerShell 缩进块提取函数源码（支持顶层与 4 空格缩进的嵌套函数）。 */
export function extractPowerShellFunction(source, name) {
  const text = String(source || '').replace(/\r\n/g, '\n');
  const re = new RegExp(`(^|\\n)([ \\t]*)function\\s+${name}\\b[^\\n]*\\{`);
  const m = re.exec(text);
  if (!m) return null;
  const indent = m[2] || '';
  const bodyStart = m.index + m[0].length;
  const endRe = new RegExp(`\\n${indent}\\}(?=\\s*(?:\\n|$))`);
  const rest = text.slice(bodyStart);
  const em = endRe.exec(rest);
  if (!em) return text.slice(m.index);
  return text.slice(m.index, bodyStart + em.index + em[0].length);
}

/** 提取 JS 函数源码（简单花括号配对；目标函数不含嵌套正则花括号）。 */
export function extractJsFunction(source, name) {
  const text = String(source || '').replace(/\r\n/g, '\n');
  const re = new RegExp(`export\\s+function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`);
  const m = re.exec(text);
  if (!m) return null;
  let depth = 0;
  let inStr = null;
  let escaped = false;
  for (let i = m.index + m[0].length - 1; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(m.index, i + 1);
    }
  }
  return text.slice(m.index);
}

// ---------------------------------------------------------------------------
// G1: 跨平台 pwsh 假设
// ---------------------------------------------------------------------------
export function checkG1CrossPlatformPwsh({ deployRemotePs1 = '' } = {}) {
  const id = GATE_IDS.G1;
  const violations = [];
  const source = String(deployRemotePs1 || '');

  const tarBody = extractPowerShellFunction(source, 'Resolve-TarExe');
  if (!tarBody) {
    violations.push('未找到 Resolve-TarExe 函数');
  } else {
    if (!/Get-Command\s+['"]?tar['"]?/i.test(tarBody)) {
      violations.push('Resolve-TarExe 缺少非 Windows 的 `Get-Command tar` 回退');
    }
    if (!/(?:-not\s*\(\s*\$IsWindows|-not\s+\$IsWindows|\$IsLinux|\$IsMacOS)/i.test(tarBody)) {
      violations.push('Resolve-TarExe 未显式判定非 Windows 平台，Linux pwsh 下会只尝试 tar.exe');
    }
    if (!/\.Source\b/.test(tarBody)) {
      violations.push('Resolve-TarExe 未返回 unix tar 的 .Source 路径');
    }
  }

  for (const fn of ['Invoke-SshStream', 'Invoke-RemoteScriptText']) {
    const body = extractPowerShellFunction(source, fn);
    if (!body) {
      violations.push(`未找到 ${fn} 函数`);
      continue;
    }
    if (!/&?\s*sh\s+-c/i.test(body)) {
      violations.push(`${fn} 缺少非 Windows 的 'sh -c' 原生重定向分支`);
    }
    if (!/<\s*"\$stdin"\s*>\s*"\$stdout"\s*2>\s*"\$stderr"/.test(body)) {
      violations.push(`${fn} 非 Windows 分支未使用 '< "$stdin" > "$stdout" 2> "$stderr"' 文件描述符重定向`);
    }
    if (!/exec\s+ssh\s+"\$@"/.test(body)) {
      violations.push(`${fn} 非 Windows 分支未 exec ssh "$@"（避免 Start-Process -RedirectStandardInput 触发 Broken pipe）`);
    }
  }

  return makeResult(id, violations);
}

// ---------------------------------------------------------------------------
// G2: 动态挂载配置与防硬编码白名单
// ---------------------------------------------------------------------------
export function checkG2DynamicMountConfig({
  deployRemotePs1 = '',
  startExistingContainersSh = '',
} = {}) {
  const id = GATE_IDS.G2;
  const violations = [];
  const ps1 = String(deployRemotePs1 || '');
  const sh = String(startExistingContainersSh || '');

  const mountSpecs = [
    ['LWT_DATA_HOST_DIR', 'lwtDataHostDir'],
    ['DOCKER_DATA_HOST_DIR', 'dockerDataHostDir'],
    ['INCUS_DATA_HOST_DIR', 'incusDataHostDir'],
  ];
  for (const [envKey, localVar] of mountSpecs) {
    const assignRe = new RegExp(`\\$${localVar}\\s*=\\s*if\\s*\\([^\\n]*envMap\\['${envKey}'\\]`);
    if (!assignRe.test(ps1)) {
      violations.push(`deploy-remote.ps1 缺少由 ${envKey} 驱动的 $${localVar} 赋值`);
      continue;
    }
    const assignIdx = ps1.search(assignRe);
    const snippet = ps1.slice(assignIdx, assignIdx + 600);
    if (!/\belse\s*\{\s*\n\s*''\s*\n\s*\}/.test(snippet)) {
      violations.push(`$${localVar} 未配置时未显式回退为空字符串（应禁用该挂载）`);
    }
    const mountRe = new RegExp(`if\\s*\\(\\$${localVar}\\)\\s*\\{[^}]*\\$hostMountSpecs\\s*\\+=\\s*@\\{[^}]*Source\\s*=\\s*\\$${localVar}`);
    if (!mountRe.test(ps1)) {
      violations.push(`$hostMountSpecs 未在 if ($${localVar}) 保护下动态追加`);
    }
  }

  const codeLines = ps1.split(/\r?\n/).filter((line) => !/^\s*#/.test(line));
  for (const line of codeLines) {
    if (/\/vol2\/1000|\/mnt\/disk1/.test(line)) {
      violations.push(`deploy-remote.ps1 非注释代码包含硬编码宿主节点路径: ${line.trim().slice(0, 120)}`);
    }
  }

  if (/\/vol2\/1000|\/mnt\/disk1/.test(sh)) {
    violations.push('start-existing-containers.sh 包含硬编码节点路径白名单（如 /vol2/1000）');
  }
  if (/ALLOWED_(?:MOUNT|PATH)|(?:WHITELIST|ALLOWLIST)_(?:MOUNT|PATH)/i.test(sh)) {
    violations.push('start-existing-containers.sh 不应使用静态挂载路径白名单变量');
  }
  const shChecks = [
    [/case\s+"\$path"\s+in/, '缺少基于 case 的挂载路径校验'],
    [/\/\*\)\s*;;/, '缺少绝对路径 `/*)` 校验分支'],
    [/\*\.\.\*/, '缺少 `..` 路径穿越拒绝分支'],
    [/\[\[:space:\]\]/, '缺少空白字符拒绝规则'],
    [/readlink\s+-f/, '缺少 `readlink -f` 规范化后防逃逸校验'],
  ];
  for (const [re, msg] of shChecks) {
    if (!re.test(sh)) violations.push(`start-existing-containers.sh ${msg}`);
  }

  return makeResult(id, violations);
}

// ---------------------------------------------------------------------------
// G3: 双 Host 配置卫生
// ---------------------------------------------------------------------------
export function checkG3DualHostHygiene(configInput) {
  const id = GATE_IDS.G3;
  const violations = [];
  let rawText;
  let config;
  if (typeof configInput === 'string') {
    rawText = configInput;
    try {
      config = JSON.parse(configInput);
    } catch (err) {
      return makeResult(id, [`remote-build-nodes.json 非合法 JSON: ${err.message}`]);
    }
  } else if (configInput && typeof configInput === 'object') {
    config = configInput;
    rawText = JSON.stringify(configInput);
  } else {
    return makeResult(id, ['未提供 remote-build-nodes.json 配置']);
  }

  const secretPatterns = [
    [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, '疑似明文 PEM 私钥'], // security-gate:ignore SEC-PRIVATE-KEY reason=secret-scanner-pattern
    [/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/, '疑似明文 Bearer 凭据'],
    [/\bsk-[A-Za-z0-9_-]{6,}\b/, '疑似明文 sk-* API Key'],
  ];
  for (const [re, label] of secretPatterns) {
    if (re.test(rawText)) violations.push(`配置包含${label}`);
  }

  const nodes = Array.isArray(config.nodes) ? config.nodes : null;
  if (!nodes || nodes.length === 0) {
    violations.push('nodes 必须为非空数组');
    return makeResult(id, violations);
  }

  const seenIds = new Set();
  for (const node of nodes) {
    if (!node || typeof node !== 'object') {
      violations.push('nodes 包含非法节点项');
      continue;
    }
    const nid = typeof node.id === 'string' ? node.id.trim() : '';
    if (!nid) {
      violations.push('存在缺少 id 的节点');
      continue;
    }
    if (seenIds.has(nid)) violations.push(`重复节点 id: ${nid}`);
    seenIds.add(nid);

    if (typeof node.priority !== 'number' || !Number.isFinite(node.priority)) {
      violations.push(`节点 ${nid} 的 priority 必须为有限数值（当前: ${JSON.stringify(node.priority)}）`);
    }
    const envFile = typeof node.agentEnvFile === 'string' ? node.agentEnvFile.trim() : '';
    if (!envFile) {
      violations.push(`节点 ${nid} 缺少 agentEnvFile`);
    } else if (!/^env\/[^/]+$/.test(envFile.replace(/\\/g, '/')) || envFile.includes('..')) {
      violations.push(`节点 ${nid} 的 agentEnvFile 必须位于 env/ 下且不含路径穿越: ${envFile}`);
    }

    const tags = Array.isArray(node.tags) ? node.tags.map((t) => String(t).trim().toLowerCase()) : [];
    if (!Array.isArray(node.tags)) violations.push(`节点 ${nid} 缺少 tags 数组`);
    const sdkTags = tags.filter((t) => /^sdk-[a-z0-9-]+$/.test(t));
    const isSdkContainerNode = /(?:-sdk|-container)$/i.test(nid) || /(?:-sdk|-container)$/i.test(String(node.hostId || ''));
    const dockerAllowed = node.dockerCliBaked === true;
    if (isSdkContainerNode) {
      if (sdkTags.length === 0) {
        violations.push(`容器 SDK 节点 ${nid} 未声明任何 sdk-* 标签`);
      }
      if (tags.includes('docker') && !dockerAllowed) {
        violations.push(`容器 SDK 节点 ${nid} 不得声明 docker 标签（防止误派发 Docker 构建；仅 dockerCliBaked: true 允许）`);
      }
    }
    if (sdkTags.length > 0 && tags.includes('docker') && !dockerAllowed) {
      violations.push(`节点 ${nid} 同时声明 sdk-* 与 docker 标签，语义冲突`);
    }
  }

  return makeResult(id, violations);
}

// ---------------------------------------------------------------------------
// G4: sdk-* 标签与 verifyProbeMatchesTags 契约一致
// ---------------------------------------------------------------------------
export function parseSdkToolMap(buildRemoteFirstSource) {
  const body = extractJsFunction(buildRemoteFirstSource, 'verifyProbeMatchesTags');
  if (!body) return { found: false, body: null, map: {}, enforceable: new Set() };
  const mapMatch = /const\s+sdkToolMap\s*=\s*\{([\s\S]*?)\};/.exec(body);
  if (!mapMatch) return { found: true, body, map: null, enforceable: new Set() };
  const map = {};
  const pairRe = /['"]([^'"]+)['"]\s*:\s*['"]([^'"]*)['"]/g;
  let pm;
  while ((pm = pairRe.exec(mapMatch[1])) !== null) {
    map[pm[1].trim().toLowerCase()] = pm[2].trim();
  }
  const enfMatch = /const\s+enforceable\s*=\s*new\s+Set\s*\(\s*\[([\s\S]*?)\]\s*\)/.exec(body);
  const enforceable = new Set();
  if (enfMatch) {
    const strRe = /['"]([^'"]+)['"]/g;
    let sm;
    while ((sm = strRe.exec(enfMatch[1])) !== null) enforceable.add(sm[1].trim().toLowerCase());
  }
  return { found: true, body, map, enforceable };
}

export function checkG4SdkTagContract({ nodesConfig = null, nodesJsonText = '', buildRemoteFirstSource = '' } = {}) {
  const id = GATE_IDS.G4;
  const violations = [];
  let config = nodesConfig;
  if (!config && nodesJsonText) {
    try { config = JSON.parse(nodesJsonText); } catch (err) {
      return makeResult(id, [`remote-build-nodes.json 非合法 JSON: ${err.message}`]);
    }
  }
  const parsed = parseSdkToolMap(buildRemoteFirstSource);
  if (!parsed.found) {
    violations.push('build-remote-first.mjs 未找到 verifyProbeMatchesTags 函数');
    return makeResult(id, violations);
  }
  if (parsed.map === null) {
    violations.push('verifyProbeMatchesTags 中缺少 sdkToolMap 映射');
    return makeResult(id, violations);
  }
  if (!/sdkToolMap/.test(parsed.body) || !/tools\[[^\]]+\]/.test(parsed.body)) {
    violations.push('verifyProbeMatchesTags 未通过 sdkToolMap 查询 probe.tools');
  }

  const nodeTags = new Set();
  const nodes = config && Array.isArray(config.nodes) ? config.nodes : [];
  for (const node of nodes) {
    for (const tag of (node && Array.isArray(node.tags) ? node.tags : [])) {
      const t = String(tag).trim().toLowerCase();
      if (t.startsWith('sdk-')) nodeTags.add(t);
    }
  }
  for (const tag of [...nodeTags].sort()) {
    if (!(tag in parsed.map)) {
      violations.push(`nodes.json 使用了 ${tag}，但 verifyProbeMatchesTags 的 sdkToolMap 缺少对应工具校验`);
    } else if (!parsed.map[tag]) {
      violations.push(`sdkToolMap[${tag}] 对应工具名为空`);
    }
    if (parsed.enforceable.size > 0 && !parsed.enforceable.has(tag)) {
      violations.push(`${tag} 未列入 verifyProbeMatchesTags 的 enforceable 集合，不会被实时强校验`);
    }
  }
  for (const [tag, tool] of Object.entries(parsed.map)) {
    if (!tool) {
      violations.push(`sdkToolMap[${tag}] 工具名为空`);
      continue;
    }
    if (!/\btools\s*\[/.test(parsed.body)) {
      violations.push(`sdkToolMap[${tag}] -> ${tool} 未被 verifyProbeMatchesTags 的 probe.tools 校验逻辑使用`);
    }
  }
  if (nodeTags.size === 0) {
    violations.push('nodes.json 未声明任何 sdk-* 容器节点标签（双 Host 约定缺失）');
  }
  return makeResult(id, violations);
}

// ---------------------------------------------------------------------------
// G5: 审计脱敏与失败降级契约
// ---------------------------------------------------------------------------
export function checkG5AuditRedactionContract(auditApi = defaultAuditApi) {
  const id = GATE_IDS.G5;
  const violations = [];
  const api = auditApi || {};
  const redactText = api.redactSensitiveText;
  const redactObj = api.redactObject;
  const createSession = api.createAuditSession;
  if (typeof redactText !== 'function') violations.push('缺少 redactSensitiveText 导出');
  if (typeof redactObj !== 'function') violations.push('缺少 redactObject 导出');
  if (typeof createSession !== 'function') violations.push('缺少 createAuditSession 导出');
  if (violations.length > 0) return makeResult(id, violations);

  const fail = (name, detail) => violations.push(`${name}: ${detail}`);

  // 1) 文本脱敏：空格分隔 --api-key
  const spacedSecret = 'SPACED_CLI_SECRET_9f8e7d6c';
  const spacedOut = String(redactText(`lwt-rb probe --api-key ${spacedSecret} --host 127.0.0.1`));
  if (spacedOut.includes(spacedSecret)) fail('CLI 空格参数脱敏', '`--api-key <secret>` 原值泄漏');
  if (!spacedOut.includes('<REDACTED>')) fail('CLI 空格参数脱敏', '未输出 <REDACTED> 掩码');
  if (!spacedOut.includes('--host 127.0.0.1')) fail('CLI 空格参数脱敏', '非敏感参数被误伤');

  // 2) Authorization: Bearer <jwt>
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.SECRETSIGNATURE123456';
  const bearerOut = String(redactText(`Authorization: Bearer ${jwt}`));
  if (bearerOut.includes(jwt) || /eyJhbGciOiJIUzI1NiJ9/.test(bearerOut)) {
    fail('Bearer 脱敏', 'Authorization Bearer JWT 泄漏');
  }
  if (!bearerOut.includes('<REDACTED>')) fail('Bearer 脱敏', '未输出 <REDACTED>');

  // 3) 多行私钥块
  const pemBody = 'MIIE_PEM_BODY_SECRET_MARKER_0123456789';
  const pem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${pemBody}\n${pemBody}\n-----END OPENSSH PRIVATE KEY-----`; // security-gate:ignore SEC-PRIVATE-KEY reason=redaction-test-fixture
  const pemOut = String(redactText(`upload key:\n${pem}\ndone`));
  if (pemOut.includes(pemBody) || /BEGIN [A-Z ]*PRIVATE KEY/.test(pemOut)) {
    fail('私钥块脱敏', '多行 PEM 私钥块未完全脱敏');
  }
  if (!pemOut.includes('done')) fail('私钥块脱敏', '私钥后的正常文本被破坏');

  // 4) 嵌套对象敏感键
  const objSecrets = ['NESTED_API_KEY_SECRET', 'NESTED_TOKEN_SECRET', 'NESTED_PASS_SECRET'];
  const objInput = {
    outer: { apiKey: objSecrets[0], nested: [{ token: objSecrets[1] }] },
    password: objSecrets[2],
    safe: 'keep-me',
  };
  let objOut;
  try {
    objOut = redactObj(objInput);
  } catch (err) {
    objOut = null;
    fail('对象递归脱敏', `抛出异常: ${err.message}`);
  }
  if (objOut) {
    const objJson = JSON.stringify(objOut);
    for (const secret of objSecrets) {
      if (objJson.includes(secret)) fail('对象递归脱敏', `嵌套敏感键值泄漏: ${secret.slice(0, 14)}...`);
    }
    if (objOut.outer?.apiKey !== '<REDACTED>' || objOut.password !== '<REDACTED>') {
      fail('对象递归脱敏', '敏感键未替换为 <REDACTED>');
    }
    if (objOut.safe !== 'keep-me') fail('对象递归脱敏', '非敏感字段被错误修改');
  }

  // 5) createAuditSession 落盘脱敏 + 0600 + 失败降级不抛错
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-rb-gate-'));
  try {
    const env = {};
    const sessionSecrets = {
      arg: 'ARG_API_KEY_SECRET_11223344',
      log: 'LOG_BEARER_TOKEN_SECRET_55667788',
      warn: 'WARN_PASSWORD_SECRET_99aabb',
      pem: 'AUDIT_PEM_BODY_SECRET_ccddee',
    };
    const session = createSession({
      kind: 'gate-selfcheck',
      script: 'scripts/check-remote-build-and-deploy-gates.mjs',
      argv: ['--api-key', sessionSecrets.arg, '--host', '127.0.0.1'],
      cwd: tmpDir,
      repoRoot: tmpDir,
      rootDir: tmpDir,
      env,
      writeLog: () => {},
      now: () => 1700000000000,
      gitInfo: { commit: '0000000', branch: 'gate', dirty: false },
    });
    session.appendLog(`Authorization: Bearer ${sessionSecrets.log}`);
    session.appendLog(`-----BEGIN RSA PRIVATE KEY-----\n${sessionSecrets.pem}\n-----END RSA PRIVATE KEY-----`); // security-gate:ignore SEC-PRIVATE-KEY reason=redaction-test-fixture
    session.addWarning(`--password ${sessionSecrets.warn}`);
    session.setResult({ ok: true, exitCode: 0 });
    let res;
    try {
      res = session.finalize();
    } catch (err) {
      res = { status: 'threw', error: err.message, auditPath: null };
      fail('审计落盘', `finalize 抛出异常: ${err.message}`);
    }
    if (res && res.status === 'complete' && res.auditPath) {
      const fileText = fs.readFileSync(res.auditPath, 'utf8');
      for (const [name, secret] of Object.entries(sessionSecrets)) {
        if (fileText.includes(secret)) fail('审计落盘脱敏', `audit.json 泄漏 ${name} 原值`);
      }
      if (!fileText.includes('<REDACTED>')) fail('审计落盘脱敏', 'audit.json 未包含 <REDACTED> 掩码');
      const mode = fs.statSync(res.auditPath).mode & 0o777;
      if (process.platform !== 'win32' && (mode & 0o077) !== 0) {
        fail('审计落盘权限', `audit.json 权限过宽: 0${mode.toString(8)}`);
      }
    } else if (res && res.status === 'failed') {
      fail('审计落盘', `预期 complete/degraded，实际 failed: ${res.error || 'unknown'}`);
    }

    // 失败降级：fsImpl 写入异常时不得抛出，且返回 degraded
    const throwingFs = {
      mkdirSync() { throw new Error('EACCES sandbox denied'); },
      writeFileSync() { throw new Error('EACCES sandbox denied'); },
      chmodSync() { throw new Error('EACCES sandbox denied'); },
      renameSync() { throw new Error('EACCES sandbox denied'); },
      unlinkSync() { throw new Error('EACCES sandbox denied'); },
      existsSync() { return false; },
      readdirSync() { return []; },
    };
    const degradeSession = createSession({
      kind: 'gate-degrade',
      script: 'scripts/check-remote-build-and-deploy-gates.mjs',
      argv: [],
      cwd: tmpDir,
      repoRoot: tmpDir,
      rootDir: path.join(tmpDir, 'blocked'),
      env,
      fsImpl: throwingFs,
      writeLog: () => {},
      now: () => 1700000000000,
      gitInfo: { commit: '0000000', branch: 'gate', dirty: false },
    });
    degradeSession.appendLog('degrade probe');
    degradeSession.setResult({ ok: false, exitCode: 1 });
    let degradeRes;
    try {
      degradeRes = degradeSession.finalize();
    } catch (err) {
      degradeRes = null;
      fail('审计失败降级', `写入失败时 finalize 抛出异常: ${err.message}`);
    }
    if (degradeRes) {
      if (degradeRes.status !== 'degraded') {
        fail('审计失败降级', `预期 status=degraded，实际: ${degradeRes.status}`);
      }
      if (degradeRes.auditPath !== null) fail('审计失败降级', '降级时应返回 auditPath=null');
    }

    // 禁用开关：LWT_REMOTE_AUDIT=0 不得落盘
    const disabledSession = createSession({
      kind: 'gate-disabled',
      argv: [],
      cwd: tmpDir,
      repoRoot: tmpDir,
      rootDir: tmpDir,
      env: { LWT_REMOTE_AUDIT: '0' },
      writeLog: () => {},
      now: () => 1700000000000,
      gitInfo: { commit: '0000000', branch: 'gate', dirty: false },
    });
    let disabledRes;
    try {
      disabledRes = disabledSession.finalize();
    } catch (err) {
      disabledRes = null;
      fail('审计禁用开关', `LWT_REMOTE_AUDIT=0 时 finalize 抛出异常: ${err.message}`);
    }
    if (disabledRes && disabledRes.status !== 'disabled') {
      fail('审计禁用开关', `预期 status=disabled，实际: ${disabledRes.status}`);
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  return makeResult(id, violations);
}

// ---------------------------------------------------------------------------
// G6: Alpine 滚动基镜像非核心可选 apk 包防御 (AO-DOCKER-001)
// ---------------------------------------------------------------------------
const CORE_ALPINE_APK_ALLOWLIST = new Set([
  'bash', 'procps', 'usbutils', 'pciutils', 'kmod', 'util-linux-misc',
  'cifs-utils', 'rclone', 'fuse3', 'nethogs', 'findutils', 'openssh-client', 'git',
  'ffmpeg', 'libva', 'libva-utils', 'tzdata', 'icu-libs',
  'caddy', 'nodejs', 'npm', 'python3', 'py3-pip', 'powershell', 'go', 'g++', 'make', 'linux-headers',
  'build-base', 'mimalloc', 'curl', 'ca-certificates', 'jq', 'tar', 'gzip', 'xz',
]);

export function checkG6AlpineOptionalApk({ dockerfileDev = '' } = {}) {
  const id = GATE_IDS.G6;
  const violations = [];
  const merged = String(dockerfileDev || '').replace(/\r\n/g, '\n').replace(/\\\n[ \t]*/g, ' ');
  for (const rawLine of merged.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const segments = line.split(/&&|;/);
    for (const seg of segments) {
      const s = seg.trim();
      if (!/\bapk\s+add\b/.test(s)) continue;
      if (/\|\|\s*true\b/.test(s)) continue; // 已有可选兜底包裹
      if (/\$\(|\$\{/.test(s)) continue; // 动态包列表跳过
      const match = s.match(/\bapk\s+add\s+(.+)$/);
      if (!match) continue;
      const tokens = match[1].split(/\s+/).filter((t) => t && !t.startsWith('-'));
      const nonCore = tokens.filter((pkg) => !CORE_ALPINE_APK_ALLOWLIST.has(pkg));
      if (nonCore.length > 0) {
        violations.push(
          `[AO-DOCKER-001] Dockerfile.dev 存在未用 '|| true' 包裹的非核心 Alpine 包: ${nonCore.join(', ')}（上游 Alpine 滚动升级移除包时会阻断官方构建）`,
        );
      }
    }
  }
  return makeResult(id, violations);
}

// ---------------------------------------------------------------------------
// 汇总执行
// ---------------------------------------------------------------------------
export function runAllGates(overrides = {}) {
  const paths = { ...DEFAULT_PATHS, ...(overrides.paths || {}) };
  const read = (key, overrideKey) => {
    if (overrides[overrideKey] !== undefined) return overrides[overrideKey];
    return fs.readFileSync(paths[key], 'utf8');
  };

  const deployRemotePs1 = read('deployRemotePs1', 'deployRemotePs1');
  const startExistingContainersSh = read('startExistingContainersSh', 'startExistingContainersSh');
  const nodesJsonText = read('nodesJson', 'nodesJsonText');
  const buildRemoteFirstSource = read('buildRemoteFirstMjs', 'buildRemoteFirstSource');
  const dockerfileDev = read('dockerfileDev', 'dockerfileDev');
  let nodesConfig = null;
  if (overrides.nodesConfig !== undefined) {
    nodesConfig = overrides.nodesConfig;
  } else {
    try { nodesConfig = JSON.parse(nodesJsonText); } catch { nodesConfig = null; }
  }

  const gates = [
    checkG1CrossPlatformPwsh({ deployRemotePs1 }),
    checkG2DynamicMountConfig({ deployRemotePs1, startExistingContainersSh }),
    checkG3DualHostHygiene(overrides.nodesConfig !== undefined ? nodesConfig : nodesJsonText),
    checkG4SdkTagContract({ nodesConfig, nodesJsonText, buildRemoteFirstSource }),
    checkG5AuditRedactionContract(overrides.auditApi || defaultAuditApi),
    checkG6AlpineOptionalApk({ dockerfileDev }),
  ];
  return { ok: gates.every((g) => g.ok), gates };
}

function main(argv) {
  const json = argv.includes('--json');
  let report;
  try {
    report = runAllGates();
  } catch (err) {
    const msg = `门禁执行异常: ${err && err.message ? err.message : String(err)}`;
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    else process.stderr.write(`${msg}\n`);
    return 2;
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const gate of report.gates) {
      process.stdout.write(`[${gate.ok ? 'PASS' : 'FAIL'}] ${gate.id}\n`);
      for (const v of gate.violations) process.stdout.write(`  - ${v}\n`);
    }
    process.stdout.write(`\n总计: ${report.gates.filter((g) => g.ok).length}/${report.gates.length} 通过\n`);
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
