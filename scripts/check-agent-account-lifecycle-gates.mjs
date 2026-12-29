#!/usr/bin/env node
/**
 * Agent 官方订阅账号生命周期共性根因静态门禁（Agent Account Lifecycle Gates，零外部依赖）。
 *
 * 按共性根因合并本次排障暴露的全部问题，机检 4 条规则：
 *  - GATE-ACCT-REFRESHABLE:    OAuth 静态状态判定与额度查询必须区分
 *                              “短期 access_token 到期但含有效 refresh_token”（refreshable）
 *                              与“无 refresh_token 真正过期”（expired），禁止短路判 expired。
 *  - GATE-ACCT-IDENTITY-GUARD: 多 HOME 镜像收敛（ReconcileActiveAccountMirrors）与切号前
 *                              自动回写（autoWritebackActiveAccountLocked）必须校验身份哈希
 *                              （credentialEmailHash），禁止仅按 mtime/expiry 盲目覆盖。
 *  - GATE-ACCT-RESIDENT-RECYCLE: switchAccount 必须联动回收 Paseo 长驻子进程
 *                              （POST /api/v1/recycle-agent），且该路由必须通过
 *                              `await readBody(req, ...)` 读取 JSON 请求体。
 *  - GATE-ACCT-NO-PLAIN-SECRET: 账号存储结构（store/accounts.go）与状态响应
 *                              （account_status.go）不得持久化或返回明文 email / raw token。
 *
 * 用法：node scripts/check-agent-account-lifecycle-gates.mjs
 * 退出码：0 全部通过；1 发现违规（逐条打印规则/文件/定位）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FILES = {
  accountStatus: 'plugins/agents-hub/internal/hub/account_status.go',
  accounts: 'plugins/agents-hub/internal/hub/accounts.go',
  accountQuota: 'plugins/agents-hub/internal/hub/account_quota.go',
  storeAccounts: 'plugins/agents-hub/internal/store/accounts.go',
  bridge: 'plugins/paseo/lib/bridge.js',
};

function readSource(relPath, issues) {
  const full = path.join(REPO_ROOT, relPath);
  if (!fs.existsSync(full)) {
    issues.push({ rule: 'GATE-ACCT-FILES', file: relPath, message: '目标文件不存在' });
    return '';
  }
  return fs.readFileSync(full, 'utf8');
}

/** 提取 Go 顶层函数/方法源码（从 func 声明起按花括号深度匹配，跳过字符串与注释）。 */
export function extractGoFunction(content, funcName) {
  const decl = new RegExp(`func\\s*(?:\\([^)]*\\)\\s*)?${funcName}\\s*\\(`);
  const m = decl.exec(content);
  if (!m) return null;
  const start = m.index;
  let i = content.indexOf('{', m.index);
  if (i < 0) return null;
  let depth = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;
  let inRawString = false;
  let inRune = false;
  for (; i < content.length; i += 1) {
    const ch = content[i];
    const next = content[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (inRawString) {
      if (ch === '`') inRawString = false;
      continue;
    }
    if (inRune) {
      if (ch === '\\') i += 1;
      else if (ch === "'") inRune = false;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '`') {
      inRawString = true;
      continue;
    }
    if (ch === "'") {
      inRune = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return content.slice(start, i + 1);
    }
  }
  return content.slice(start);
}

/** 提取 Go 结构体声明源码。 */
export function extractGoStruct(content, structName) {
  const decl = new RegExp(`type\\s+${structName}\\s+struct\\s*\\{`);
  const m = decl.exec(content);
  if (!m) return null;
  let depth = 0;
  for (let i = content.indexOf('{', m.index); i < content.length; i += 1) {
    if (content[i] === '{') depth += 1;
    else if (content[i] === '}') {
      depth -= 1;
      if (depth === 0) return content.slice(m.index, i + 1);
    }
  }
  return content.slice(m.index);
}

/** 提取括号配对的 JS 函数体（从 function 关键字起）。 */
function extractJsFunction(content, name) {
  const startMatch = new RegExp(`function\\s+${name}\\s*\\(`).exec(content);
  if (!startMatch) return null;
  let depth = 0;
  let seenBrace = false;
  for (let i = startMatch.index; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === '{') {
      depth += 1;
      seenBrace = true;
    } else if (ch === '}') {
      depth -= 1;
      if (seenBrace && depth === 0) return content.slice(startMatch.index, i + 1);
    }
  }
  return content.slice(startMatch.index);
}

/** 从 Go 源码中截取 `case <expr>:` 分支体（到下一个同级 case/default 为止）。 */
function extractGoCaseBlock(body, caseExprPattern) {
  const re = new RegExp(`case\\s+${caseExprPattern}\\s*:`);
  const m = re.exec(body);
  if (!m) return null;
  const rest = body.slice(m.index + m[0].length);
  const endMatch = /\n\s*(?:case\s|default\s*:)/.exec(rest);
  return endMatch ? rest.slice(0, endMatch.index) : rest;
}

// ---------------------------------------------------------------------------
// GATE-ACCT-REFRESHABLE
// ---------------------------------------------------------------------------
function checkRefreshable(files, issues) {
  const rule = 'GATE-ACCT-REFRESHABLE';
  const { accountStatus, accountQuota } = files;

  const hasRefreshFn = extractGoFunction(accountStatus, 'credentialHasRefreshToken');
  if (!hasRefreshFn) {
    issues.push({
      rule,
      file: FILES.accountStatus,
      message: '缺少 credentialHasRefreshToken：无法判定 OAuth 凭据是否含有效 refresh token',
    });
  } else {
    const required = [
      ['agy refresh_token', /tok\["refresh_token"\]|parsed\["refresh_token"\]/],
      ['claude refreshToken', /oauth\["refreshToken"\]/],
      ['codex tokens.refresh_token', /tokens\["refresh_token"\]/],
      ['cmdc refreshToken/refresh_token', /"refreshToken"[\s\S]*"refresh_token"/],
    ];
    for (const [label, pattern] of required) {
      if (!pattern.test(hasRefreshFn)) {
        issues.push({
          rule,
          file: FILES.accountStatus,
          message: `credentialHasRefreshToken 未覆盖 ${label} 字段（跨 Agent 一致性缺失）`,
        });
      }
    }
  }

  const derive = extractGoFunction(accountStatus, 'deriveStaticStatus');
  if (!derive) {
    issues.push({ rule, file: FILES.accountStatus, message: '未找到 deriveStaticStatus 静态状态机' });
  } else {
    if (!/hasRefresh\s*:?=\s*credentialHasRefreshToken\(/.test(derive)) {
      issues.push({
        rule,
        file: FILES.accountStatus,
        message: 'deriveStaticStatus 必须通过 credentialHasRefreshToken 判定 refresh 能力，禁止只看 expiry',
      });
    }
    const expiredCase = extractGoCaseBlock(derive, 'now\\.After\\(exp\\)');
    if (!expiredCase) {
      issues.push({
        rule,
        file: FILES.accountStatus,
        message: 'deriveStaticStatus 缺少 `case now.After(exp):` 到期分支',
      });
    } else {
      const idxRefreshable = expiredCase.indexOf('accountStateRefreshable');
      const idxExpired = expiredCase.indexOf('accountStateExpired');
      if (idxRefreshable < 0) {
        issues.push({
          rule,
          file: FILES.accountStatus,
          message: 'deriveStaticStatus 的 access_token 到期分支未区分 refreshable（带 refresh_token 被误判 expired）',
        });
      }
      if (idxExpired < 0) {
        issues.push({
          rule,
          file: FILES.accountStatus,
          message: 'deriveStaticStatus 的 access_token 到期分支缺少无 refresh_token 时的 expired 终态',
        });
      }
      if (idxRefreshable >= 0 && idxExpired >= 0 && idxRefreshable > idxExpired) {
        issues.push({
          rule,
          file: FILES.accountStatus,
          message: 'deriveStaticStatus 必须先判 refreshable 再判 expired，否则带 refresh_token 会被短路判为 expired',
        });
      }
      if (!/if\s+hasRefresh\s*\{/.test(expiredCase)) {
        issues.push({
          rule,
          file: FILES.accountStatus,
          message: 'deriveStaticStatus 到期分支必须以 `if hasRefresh` 守卫返回 refreshable',
        });
      }
    }
  }

  const quota = extractGoFunction(accountQuota, 'fetchAgyQuota');
  if (!quota) {
    issues.push({ rule, file: FILES.accountQuota, message: '未找到 fetchAgyQuota 额度查询函数' });
  } else {
    const idxRefreshCheck = quota.indexOf('credentialHasRefreshToken(');
    const idxQuotaExpired = quota.indexOf('quotaStateExpired');
    if (idxRefreshCheck < 0) {
      issues.push({
        rule,
        file: FILES.accountQuota,
        message: 'fetchAgyQuota 必须调用 credentialHasRefreshToken 判定可续期性',
      });
    }
    if (idxQuotaExpired >= 0 && (idxRefreshCheck < 0 || idxRefreshCheck > idxQuotaExpired)) {
      issues.push({
        rule,
        file: FILES.accountQuota,
        message: 'fetchAgyQuota 在置为 quotaStateExpired 前必须先做 credentialHasRefreshToken 判定',
      });
    }
  }
}

// ---------------------------------------------------------------------------
// GATE-ACCT-IDENTITY-GUARD
// ---------------------------------------------------------------------------
function checkIdentityGuard(files, issues) {
  const rule = 'GATE-ACCT-IDENTITY-GUARD';
  const { accounts, accountStatus } = files;

  const identityFn = extractGoFunction(accountStatus, 'credentialEmailHash');
  if (!identityFn) {
    issues.push({
      rule,
      file: FILES.accountStatus,
      message: '缺少 credentialEmailHash 身份哈希函数：多 HOME 收敛与回写失去身份守卫基础',
    });
  } else {
    if (!/sha256Hex\(/.test(identityFn)) {
      issues.push({
        rule,
        file: FILES.accountStatus,
        message: 'credentialEmailHash 必须返回 SHA-256 哈希而非明文身份字段',
      });
    }
    if (!/tokens\["account_id"\]/.test(identityFn) || !/id_token_email/.test(identityFn)) {
      issues.push({
        rule,
        file: FILES.accountStatus,
        message: 'credentialEmailHash 必须覆盖 agy(id_token_email) 与 codex(tokens.account_id) 身份字段',
      });
    }
  }

  const reconcile = extractGoFunction(accounts, 'ReconcileActiveAccountMirrors');
  if (!reconcile) {
    issues.push({
      rule,
      file: FILES.accounts,
      message: '未找到 ReconcileActiveAccountMirrors 多 HOME 镜像收敛函数',
    });
  } else {
    if (!/credentialEmailHash\(/.test(reconcile)) {
      issues.push({
        rule,
        file: FILES.accounts,
        message: 'ReconcileActiveAccountMirrors 必须调用 credentialEmailHash 校验身份，禁止仅按 mtime/expiry 择优',
      });
    }
    if (!/if\s+sameIdentity\s*&&/.test(reconcile)) {
      issues.push({
        rule,
        file: FILES.accounts,
        message: 'ReconcileActiveAccountMirrors 的 live 候选晋升必须以 sameIdentity 为前置条件（防旧进程反向覆写）',
      });
    }
    if (!/snapIdentity\s*:?=\s*credentialEmailHash\(/.test(reconcile) || !/liveIdentity\s*:?=\s*credentialEmailHash\(/.test(reconcile)) {
      issues.push({
        rule,
        file: FILES.accounts,
        message: 'ReconcileActiveAccountMirrors 必须同时计算快照与 live 文件身份哈希后再比较',
      });
    }
  }

  const writeback = extractGoFunction(accounts, 'autoWritebackActiveAccountLocked');
  if (!writeback) {
    issues.push({
      rule,
      file: FILES.accounts,
      message: '未找到 autoWritebackActiveAccountLocked 切号前自动回写函数',
    });
  } else {
    if (!/credentialEmailHash\(/.test(writeback)) {
      issues.push({
        rule,
        file: FILES.accounts,
        message: 'autoWritebackActiveAccountLocked 必须校验身份哈希，禁止盲目回写 live 文件',
      });
    }
    if (!/if\s+liveEmail\s*==\s*""\s*\|\|\s*snapEmail\s*!=\s*liveEmail\s*\{\s*return false/.test(writeback)) {
      issues.push({
        rule,
        file: FILES.accounts,
        message: 'autoWritebackActiveAccountLocked 遇到无身份或跨账号 live 文件必须 return false 拦截（防串号）',
      });
    }
    if (!/if\s+snapEmail\s*==\s*""\s*\{[\s\S]*?return false/.test(writeback)) {
      issues.push({
        rule,
        file: FILES.accounts,
        message: 'autoWritebackActiveAccountLocked 在快照缺少可验证身份时必须放弃回写以保持 ACCOUNT_DRIFT 严格性',
      });
    }
  }

  const checkSwitch = extractGoFunction(accounts, 'checkAccountSwitchLocked');
  if (!checkSwitch) {
    issues.push({ rule, file: FILES.accounts, message: '未找到 checkAccountSwitchLocked 切号前置检查' });
  } else {
    const idxWriteback = checkSwitch.indexOf('autoWritebackActiveAccountLocked(');
    const idxDrift = checkSwitch.indexOf('accountDriftPathsLocked(');
    if (idxWriteback < 0) {
      issues.push({
        rule,
        file: FILES.accounts,
        message: 'checkAccountSwitchLocked 必须在漂移检查前调用 autoWritebackActiveAccountLocked 保存最新刷新态',
      });
    } else if (idxDrift >= 0 && idxWriteback > idxDrift) {
      issues.push({
        rule,
        file: FILES.accounts,
        message: 'autoWritebackActiveAccountLocked 必须早于 accountDriftPathsLocked 执行，否则强切会丢弃老账号刷新成果',
      });
    }
  }
}

// ---------------------------------------------------------------------------
// GATE-ACCT-RESIDENT-RECYCLE
// ---------------------------------------------------------------------------
function checkResidentRecycle(files, issues) {
  const rule = 'GATE-ACCT-RESIDENT-RECYCLE';
  const { accounts, bridge } = files;

  const switchFn = extractGoFunction(accounts, 'switchAccount');
  if (!switchFn) {
    issues.push({ rule, file: FILES.accounts, message: '未找到 switchAccount 切号流程' });
  } else {
    if (!/recyclePaseoAgentBestEffort\(/.test(switchFn)) {
      issues.push({
        rule,
        file: FILES.accounts,
        message: 'switchAccount 成功后必须联动回收 Paseo 长驻子进程（recyclePaseoAgentBestEffort）',
      });
    }
    if (!/"paseoRecycled"/.test(switchFn)) {
      issues.push({
        rule,
        file: FILES.accounts,
        message: 'switchAccount 返回体必须透出 paseoRecycled 便于验收与排障',
      });
    }
  }

  const recycleHelper = extractGoFunction(accounts, 'recyclePaseoAgentBestEffort');
  if (!recycleHelper) {
    issues.push({ rule, file: FILES.accounts, message: '未找到 recyclePaseoAgentBestEffort 回收调用方' });
  } else {
    if (!/\/api\/v1\/recycle-agent/.test(recycleHelper)) {
      issues.push({
        rule,
        file: FILES.accounts,
        message: 'recyclePaseoAgentBestEffort 必须调用 Paseo /api/v1/recycle-agent 契约端点',
      });
    }
  }

  const recycleFn = extractJsFunction(bridge, 'recyclePaseoAgentProcesses');
  if (!recycleFn) {
    issues.push({
      rule,
      file: FILES.bridge,
      message: 'paseo bridge 缺少 recyclePaseoAgentProcesses 长驻子进程回收函数',
    });
  } else {
    if (!/'SIGTERM'/.test(recycleFn)) {
      issues.push({
        rule,
        file: FILES.bridge,
        message: 'recyclePaseoAgentProcesses 必须使用 SIGTERM 优雅回收旧常驻进程',
      });
    }
    if (!/\/proc/.test(recycleFn) || !/cmdline/.test(recycleFn)) {
      issues.push({
        rule,
        file: FILES.bridge,
        message: 'recyclePaseoAgentProcesses 必须基于 /proc 进程树与 cmdline 精准匹配 Agent 进程',
      });
    }
    if (!/agy\\s\+acp|agy\\s\+acp/.test(recycleFn) || !/codex\\s\+app-server|codex\\s\+app-server/.test(recycleFn)) {
      issues.push({
        rule,
        file: FILES.bridge,
        message: 'recyclePaseoAgentProcesses 必须覆盖 agy acp 与 codex app-server 常驻形态',
      });
    }
  }

  // 路由契约：POST /api/v1/recycle-agent 必须用 await readBody(req, ...) 读 JSON 请求体
  const routeMatch = /'POST \/api\/v1\/recycle-agent'\s*:\s*async\s*\(req,\s*res\)\s*=>\s*\{/.exec(bridge);
  if (!routeMatch) {
    issues.push({
      rule,
      file: FILES.bridge,
      message: "paseo bridge 缺少 'POST /api/v1/recycle-agent' 路由",
    });
  } else {
    const routeStart = routeMatch.index;
    const nextRouteIdx = bridge.indexOf('\n  \'', routeStart + routeMatch[0].length);
    const routeBody = nextRouteIdx > 0 ? bridge.slice(routeStart, nextRouteIdx) : bridge.slice(routeStart);
    if (!/await\s+readBody\(\s*req\s*,/.test(routeBody)) {
      issues.push({
        rule,
        file: FILES.bridge,
        message: 'recycle-agent 路由必须通过 `await readBody(req, MAX_BODY_BYTES)` 读取 JSON 请求体',
      });
    }
    if (/req\.on\(\s*['"](?:data|end)['"]/.test(routeBody)) {
      issues.push({
        rule,
        file: FILES.bridge,
        message: 'recycle-agent 路由禁止手写 req.on("data") 流式读体（与 bridge 读体中间件冲突）',
      });
    }
    if (!/recyclePaseoAgentProcesses\(/.test(routeBody)) {
      issues.push({
        rule,
        file: FILES.bridge,
        message: 'recycle-agent 路由必须委托 recyclePaseoAgentProcesses 执行回收',
      });
    }
  }
}

// ---------------------------------------------------------------------------
// GATE-ACCT-NO-PLAIN-SECRET
// ---------------------------------------------------------------------------
function checkNoPlainSecret(files, issues) {
  const rule = 'GATE-ACCT-NO-PLAIN-SECRET';
  const { storeAccounts, accountStatus } = files;

  const accountStruct = extractGoStruct(storeAccounts, 'Account');
  if (!accountStruct) {
    issues.push({
      rule,
      file: FILES.storeAccounts,
      message: '未找到 store.Account 结构体声明',
    });
  } else {
    const forbiddenFields = [
      ['明文 email 字段', /\bEmail\s+string\s+`json:"[^"]*"`/],
      ['明文 access_token 字段', /\b(?:AccessToken|Token)\s+string\s+`json:"[^"]*"`/],
      ['明文 refresh_token 字段', /\bRefreshToken\s+string\s+`json:"[^"]*"`/],
      ['明文 password/secret 字段', /\b(?:Password|Secret|APIKey)\s+string\s+`json:"[^"]*"`/],
    ];
    for (const [label, pattern] of forbiddenFields) {
      if (pattern.test(accountStruct)) {
        issues.push({
          rule,
          file: FILES.storeAccounts,
          message: `store.Account 禁止持久化${label}（只允许哈希，如 EmailHash）`,
        });
      }
    }
    if (!/\bEmailHash\s+string\s+`json:"emailHash,omitempty"`/.test(accountStruct)) {
      issues.push({
        rule,
        file: FILES.storeAccounts,
        message: 'store.Account 必须保留 EmailHash 哈希字段（json:"emailHash,omitempty"）用于身份守卫',
      });
    }
  }

  const stateStruct = extractGoStruct(storeAccounts, 'AccountsState');
  if (stateStruct && /\b(?:AccessToken|RefreshToken|Tokens|CredentialBytes|Secret)\s+/.test(stateStruct)) {
    issues.push({
      rule,
      file: FILES.storeAccounts,
      message: 'store.AccountsState 禁止内联原始凭据字段（凭据字节只允许落 account-snapshots/）',
    });
  }

  for (const structName of ['accountStatusInfo', 'accountHomeStatus']) {
    const body = extractGoStruct(accountStatus, structName);
    if (!body) {
      issues.push({
        rule,
        file: FILES.accountStatus,
        message: `未找到状态响应结构 ${structName}`,
      });
      continue;
    }
    if (/\bEmail\s+string\s+`json:"email[,"]/.test(body)) {
      issues.push({
        rule,
        file: FILES.accountStatus,
        message: `${structName} 禁止返回明文 email 字段（必须用 emailMasked）`,
      });
    }
    if (!/\bEmailMasked\s+string\s+`json:"emailMasked,omitempty"`/.test(body)) {
      issues.push({
        rule,
        file: FILES.accountStatus,
        message: `${structName} 必须以 emailMasked（omitempty）暴露脱敏邮箱`,
      });
    }
    const tokenField = /\b\w*(?:AccessToken|RefreshToken|RawToken|IdToken)\w*\s+string\s+`json:"[^"]*"`/.exec(body);
    if (tokenField) {
      issues.push({
        rule,
        file: FILES.accountStatus,
        message: `${structName} 禁止包含原始 token 字段：${tokenField[0].trim()}`,
      });
    }
  }

  // 状态模块必须只做脱敏/哈希：maskEmail 与 sha256Hex 必须被实际使用
  if (!/maskEmail\(/.test(accountStatus)) {
    issues.push({
      rule,
      file: FILES.accountStatus,
      message: 'account_status.go 必须通过 maskEmail 输出脱敏邮箱',
    });
  }
  if (!/sha256Hex\(/.test(accountStatus)) {
    issues.push({
      rule,
      file: FILES.accountStatus,
      message: 'account_status.go 必须通过 sha256Hex 生成身份哈希，禁止回传明文身份',
    });
  }
  // 响应体禁止直接以 "email": / "access_token": 等明文键返回
  const plainJsonKeys = ['"email":', '"access_token":', '"refresh_token":', '"id_token":'];
  for (const key of plainJsonKeys) {
    if (accountStatus.includes(key)) {
      issues.push({
        rule,
        file: FILES.accountStatus,
        message: `account_status.go 禁止以明文键 ${key} 构造响应`,
      });
    }
  }
}

export function runAllChecks() {
  const issues = [];
  const files = {};
  for (const [key, relPath] of Object.entries(FILES)) {
    files[key] = readSource(relPath, issues);
  }
  return { ...runChecksOn(files, issues), scannedFiles: Object.keys(FILES).length };
}

/** 对给定源码集合运行 4 条门禁（供单测/回归自检注入变异源码）。 */
export function runChecksOn(files, seedIssues = []) {
  const issues = [...seedIssues];
  checkRefreshable(files, issues);
  checkIdentityGuard(files, issues);
  checkResidentRecycle(files, issues);
  checkNoPlainSecret(files, issues);
  return { issues };
}

function main() {
  const { issues, scannedFiles } = runAllChecks();
  if (issues.length > 0) {
    console.error(`❌ [Agent Account Lifecycle Gate] 发现 ${issues.length} 项违规：`);
    for (const iss of issues) {
      console.error(`  [${iss.rule}] ${iss.file}: ${iss.message}`);
    }
    process.exit(1);
  }
  console.log(`✅ [Agent Account Lifecycle Gate] 验证通过（扫描 ${scannedFiles} 个文件，GATE-ACCT-REFRESHABLE / IDENTITY-GUARD / RESIDENT-RECYCLE / NO-PLAIN-SECRET 共 4 项门禁，0 项违规）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
