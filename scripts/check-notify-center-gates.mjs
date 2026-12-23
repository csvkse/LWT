#!/usr/bin/env node
/**
 * 通知中心共性根因静态门禁（Notify Center Root-Cause Gate，零外部依赖）。
 *
 * 根治拦截以下同类问题：
 *  - NC-GATE-01: 跨层契约漂移（types.go / server.go / ui/index.html / 宿主 MCP Schemas 与 Notify 处理器）
 *  - NC-GATE-02: 只读统计与 dry-run 预检产生副作用（写盘 / 入库 / 广播 / 投递）
 *  - NC-GATE-03: 遗留彩色 emoji、请求历史泄露 e2ee.key/敏感凭据、Go 标签解析缺失非法格式丢弃
 *  - NC-GATE-04: 路由隔离与向后兼容字段缺失（omitempty / resolveTargets 显式处理 routeByTags）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FILES = {
  types: 'plugins/notify-center/internal/model/types.go',
  store: 'plugins/notify-center/internal/store/store.go',
  dispatcher: 'plugins/notify-center/internal/dispatcher/dispatcher.go',
  server: 'plugins/notify-center/internal/server/server.go',
  ui: 'plugins/notify-center/ui/index.html',
  notifyCs: 'src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/PluginsMcpToolProvider.Notify.cs',
  schemasCs: 'src/LinuxWebTool.WebHost/Features/Mcp/Engine/Providers/PluginsMcpToolProvider.Schemas.cs',
};

function readSource(relPath, issues) {
  const full = path.join(REPO_ROOT, relPath);
  if (!fs.existsSync(full)) {
    issues.push({ rule: 'NC-GATE-01', file: relPath, message: '目标文件不存在' });
    return '';
  }
  return fs.readFileSync(full, 'utf8');
}

/**
 * 提取 Go 顶层函数/方法源码（从 func 声明起按花括号深度匹配，跳过字符串与注释）。
 */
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

/** 提取括号配对的 JS 方法/函数体（从 function 关键字起）。 */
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

/** 提取 C# 静态 Schema 原始字符串（"""..."""）块。 */
function extractCSharpSchemaRaw(content, schemaName) {
  const startMatch = new RegExp(`${schemaName}\\s*=\\s*Schema\\(\\s*"""`).exec(content);
  if (!startMatch) return null;
  const start = startMatch.index;
  const end = content.indexOf('""")', startMatch.index + startMatch[0].length);
  return end < 0 ? content.slice(start) : content.slice(start, end + 4);
}

function hasStructField(structBody, fieldName) {
  if (!structBody) return false;
  return new RegExp(`\\b${fieldName}\\s+[^\\n]+?\`json:"[^"]+"\``).test(structBody);
}

function checkGate01(files, issues) {
  const rule = 'NC-GATE-01';
  const { types, server, ui, notifyCs, schemasCs } = files;

  const notification = extractGoStruct(types, 'Notification');
  const notifyRequest = extractGoStruct(types, 'NotifyRequest');
  const inboxFilter = extractGoStruct(types, 'InboxFilter');
  if (!notification || !/\bType\s+string\s+`json:"type(?:,omitempty)?"`/.test(notification)) {
    issues.push({ rule, file: FILES.types, message: 'model.Notification 缺少 Type 字段（json:type）' });
  }
  if (!notifyRequest || !hasStructField(notifyRequest, 'Type')) {
    issues.push({ rule, file: FILES.types, message: 'model.NotifyRequest 缺少 Type 字段' });
  }
  if (!notifyRequest || !hasStructField(notifyRequest, 'RouteByTags')) {
    issues.push({ rule, file: FILES.types, message: 'model.NotifyRequest 缺少 RouteByTags 字段' });
  }
  if (!inboxFilter || !/\bType\s+string\b/.test(inboxFilter) || !/\bTagGroup\s+string\b/.test(inboxFilter)) {
    issues.push({ rule, file: FILES.types, message: 'model.InboxFilter 缺少 Type / TagGroup 过滤字段' });
  }

  if (!/GET\s+\/api\/v1\/inbox\/stats/.test(server)) {
    issues.push({ rule, file: FILES.server, message: 'server.go 缺少 GET /api/v1/inbox/stats 路由' });
  }
  if (!/Query\(\)\.Get\("dryRun"\)/.test(server) || !/PreviewTargets\(/.test(server)) {
    issues.push({ rule, file: FILES.server, message: 'server.go 未将 dryRun 预检接入 dispatcher.PreviewTargets' });
  }
  if (!/q\.Get\("tagGroup"\)/.test(server) || !/collectCSV\(q,\s*"type"\)/.test(server)) {
    issues.push({ rule, file: FILES.server, message: 'server.go parseInboxFilter 未消费 tagGroup / type 查询参数' });
  }

  if (!/api\/v1\/inbox\/stats/.test(ui)) {
    issues.push({ rule, file: FILES.ui, message: 'ui/index.html 未调用 /api/v1/inbox/stats 统计端点' });
  }
  if (!/api\/v1\/notify\?dryRun=true/.test(ui)) {
    issues.push({ rule, file: FILES.ui, message: 'ui/index.html 缺少 dryRun 预检调用' });
  }
  if (!/routeByTags/.test(ui) || !/sendRouteByTags/.test(ui)) {
    issues.push({ rule, file: FILES.ui, message: 'ui/index.html 缺少 routeByTags 表单/请求契约' });
  }
  if (!/qs\.set\('tagGroup'/.test(ui)) {
    issues.push({ rule, file: FILES.ui, message: 'ui/index.html 未向收件箱接口传递 tagGroup 参数' });
  }
  if (!/sendType/.test(ui) || !/type:\s*val\('sendType'\)/.test(ui)) {
    issues.push({ rule, file: FILES.ui, message: 'ui/index.html 缺少 type 字段发送契约' });
  }

  const sendSchema = extractCSharpSchemaRaw(schemasCs, 'NotifySendSchema');
  const inboxSchema = extractCSharpSchemaRaw(schemasCs, 'NotifyInboxListSchema');
  if (!sendSchema || !/"type"\s*:\s*\{/.test(sendSchema)) {
    issues.push({ rule, file: FILES.schemasCs, message: 'NotifySendSchema 缺少 type 属性' });
  }
  if (!sendSchema || !/"route_by_tags"\s*:\s*\{/.test(sendSchema)) {
    issues.push({ rule, file: FILES.schemasCs, message: 'NotifySendSchema 缺少 route_by_tags 属性' });
  }
  if (!inboxSchema || !/"type"\s*:\s*\{/.test(inboxSchema) || !/"tag"\s*:\s*\{/.test(inboxSchema) || !/"tag_group"\s*:\s*\{/.test(inboxSchema)) {
    issues.push({ rule, file: FILES.schemasCs, message: 'NotifyInboxListSchema 缺少 type / tag / tag_group 属性' });
  }

  if (!/w\.WriteString\("type"/.test(notifyCs) || !/TryGetProperty\("type"/.test(notifyCs)) {
    issues.push({ rule, file: FILES.notifyCs, message: 'Notify.cs 未透传 type 参数' });
  }
  if (!/TryGetProperty\("route_by_tags"/.test(notifyCs) || !/w\.WriteBoolean\("routeByTags"/.test(notifyCs)) {
    issues.push({ rule, file: FILES.notifyCs, message: 'Notify.cs 未将 route_by_tags 映射为 routeByTags' });
  }
  if (!/TryGetProperty\("tag_group"/.test(notifyCs) || !/qs\.Add\(\$"tagGroup=/.test(notifyCs)) {
    issues.push({ rule, file: FILES.notifyCs, message: 'Notify.cs 未将 tag_group 映射为 tagGroup 查询参数' });
  }
  if (!/qs\.Add\(\$"type=/.test(notifyCs) || !/qs\.Add\(\$"tag=/.test(notifyCs)) {
    issues.push({ rule, file: FILES.notifyCs, message: 'Notify.cs 收件箱列表未透传 type / tag 查询参数' });
  }
}

function checkGate02(files, issues) {
  const rule = 'NC-GATE-02';
  const inboxStatsBody = extractGoFunction(files.store, 'InboxStats');
  if (!inboxStatsBody) {
    issues.push({ rule, file: FILES.store, message: '未找到 Store.InboxStats' });
  } else {
    if (/\b(saveStateLocked|saveChannelsLocked|saveDevicesLocked|writeFileAtomic)\s*\(/.test(inboxStatsBody)) {
      issues.push({ rule, file: FILES.store, message: 'InboxStats 禁止调用写盘函数（saveStateLocked / writeFileAtomic 等）' });
    }
    if (/\bos\.(WriteFile|Create|Remove|Rename|MkdirAll|OpenFile|CreateTemp)\s*\(/.test(inboxStatsBody)) {
      issues.push({ rule, file: FILES.store, message: 'InboxStats 禁止直接执行 os 文件写操作' });
    }
    if (/\.mu\.(?:Lock|Unlock)\(/.test(inboxStatsBody)) {
      issues.push({ rule, file: FILES.store, message: 'InboxStats 只读统计禁止获取写锁 .mu.Lock()' });
    }
    if (!/\.mu\.RLock\(/.test(inboxStatsBody)) {
      issues.push({ rule, file: FILES.store, message: 'InboxStats 必须以 .mu.RLock() 保护只读遍历' });
    }
  }

  const previewBody = extractGoFunction(files.dispatcher, 'PreviewTargets');
  if (!previewBody) {
    issues.push({ rule, file: FILES.dispatcher, message: '未找到 Dispatcher.PreviewTargets' });
  } else {
    const forbidden = /\b(TryAddNotification|AddNotification|insertNotificationLocked|saveStateLocked|UpdateDelivery|CreateDelivery|enqueue|executeDelivery|executeDeliveryWithOverride|BroadcastNotification|BroadcastNotificationExcept|BroadcastStateChanged|Broadcast)\s*\(/;
    if (forbidden.test(previewBody)) {
      issues.push({ rule, file: FILES.dispatcher, message: 'PreviewTargets 禁止调用入库/广播/投递函数' });
    }
    if (/d\.queue\s*<-|\.sseHub\b/.test(previewBody)) {
      issues.push({ rule, file: FILES.dispatcher, message: 'PreviewTargets 禁止入队投递或访问 SSE 广播通道' });
    }
    if (!/resolveTargets\(/.test(previewBody)) {
      issues.push({ rule, file: FILES.dispatcher, message: 'PreviewTargets 必须通过 resolveTargets 复用路由预检逻辑' });
    }
  }
}

function checkGate03(files, issues) {
  const rule = 'NC-GATE-03';
  const { ui, types } = files;

  // 遗留彩色标签类 emoji（如 🏷️）+ 变体选择符均视为回归
  const legacyEmojiPattern = /[\u{1F3F7}\u{1F516}\u{1F4CC}\u{1F4CE}\u{FE0F}]/gu;
  const matchedLegacy = ui.match(legacyEmojiPattern);
  if (matchedLegacy && matchedLegacy.length > 0) {
    const sample = [...new Set(matchedLegacy)].map((ch) => `${ch}(U+${ch.codePointAt(0).toString(16).toUpperCase()})`).join(', ');
    issues.push({ rule, file: FILES.ui, message: `ui/index.html 含遗留彩色 emoji: ${sample}` });
  }

  const sanitizeBody = extractJsFunction(ui, 'sanitizePayloadForHistory');
  if (!sanitizeBody) {
    issues.push({ rule, file: FILES.ui, message: 'ui/index.html 缺少 sanitizePayloadForHistory 历史脱敏函数' });
  } else {
    if (!/'e2ee'/.test(sanitizeBody) || !/'key'/.test(sanitizeBody) || !/delete\s+/.test(sanitizeBody)) {
      issues.push({ rule, file: FILES.ui, message: 'sanitizePayloadForHistory 必须剔除 e2ee.key' });
    }
    for (const key of ['secret', 'password', 'token', 'inlinesecrets']) {
      if (!sanitizeBody.includes(`'${key}'`)) {
        issues.push({ rule, file: FILES.ui, message: `sanitizePayloadForHistory 缺少敏感键剔除守卫: ${key}` });
      }
    }
  }
  const recordBody = extractJsFunction(ui, 'recordSendHistory');
  if (!recordBody || !/sanitizePayloadForHistory\(/.test(recordBody) || !/saveSendHistory\(/.test(recordBody)) {
    issues.push({ rule, file: FILES.ui, message: 'recordSendHistory 历史持久化前必须经过 sanitizePayloadForHistory' });
  }

  const parseTagBody = extractGoFunction(types, 'ParseTag');
  if (!parseTagBody) {
    issues.push({ rule, file: FILES.types, message: 'model 缺少两级标签解析函数 ParseTag' });
  } else {
    if (!/strings\.Count\(s,\s*"\/"\)/.test(parseTagBody) || !/slashCount\s*!=\s*1/.test(parseTagBody)) {
      issues.push({ rule, file: FILES.types, message: 'ParseTag 必须显式拒绝多斜杠等非法两级标签格式' });
    }
    if (!/DefaultTagGroup/.test(parseTagBody) || !/SplitN\(s,\s*"\/",\s*2\)/.test(parseTagBody)) {
      issues.push({ rule, file: FILES.types, message: 'ParseTag 必须支持 default 默认组与 group/label 两级拆分' });
    }
    if (!/MaxTagGroupLen/.test(parseTagBody) || !/MaxTagLabelLen/.test(parseTagBody)) {
      issues.push({ rule, file: FILES.types, message: 'ParseTag 必须限制 group/label 长度上限' });
    }
  }
  const normalizeTagsBody = extractGoFunction(types, 'NormalizeTags');
  if (!normalizeTagsBody) {
    issues.push({ rule, file: FILES.types, message: 'model 缺少标签归一化函数 NormalizeTags' });
  } else {
    if (!/ParseTag\(s\)/.test(normalizeTagsBody) || !/warnings\s*=\s*append\([^)]*dropped/.test(normalizeTagsBody) || !/continue/.test(normalizeTagsBody)) {
      issues.push({ rule, file: FILES.types, message: 'NormalizeTags 必须调用 ParseTag 并丢弃非法格式标签同时记录 warning' });
    }
  }
}

function checkGate04(files, issues) {
  const rule = 'NC-GATE-04';
  const { types, dispatcher } = files;

  const notification = extractGoStruct(types, 'Notification');
  if (!notification || !/\bType\s+string\s+`json:"type,omitempty"`/.test(notification)) {
    issues.push({ rule, file: FILES.types, message: 'Notification.Type 必须带 json:"type,omitempty" 以兼容历史无类型数据' });
  }
  const notifyRequest = extractGoStruct(types, 'NotifyRequest');
  if (!notifyRequest || !/\bRouteByTags\s+\*bool\s+`json:"routeByTags,omitempty"`/.test(notifyRequest)) {
    issues.push({ rule, file: FILES.types, message: 'NotifyRequest.RouteByTags 必须为 *bool 且带 json:"routeByTags,omitempty"' });
  }

  const resolveBody = extractGoFunction(dispatcher, 'resolveTargets');
  if (!resolveBody) {
    issues.push({ rule, file: FILES.dispatcher, message: '未找到 Dispatcher.resolveTargets' });
  } else {
    if (!/routeByTags\s+\*bool/.test(resolveBody)) {
      issues.push({ rule, file: FILES.dispatcher, message: 'resolveTargets 签名必须显式接收 routeByTags *bool' });
    }
    if (!/routeByTags\s*==\s*nil/.test(resolveBody) || !/\*routeByTags/.test(resolveBody)) {
      issues.push({ rule, file: FILES.dispatcher, message: 'resolveTargets 必须实现 routeByTags 默认 true / 显式 false 语义' });
    }
    if (!/useTagRouting/.test(resolveBody)) {
      issues.push({ rule, file: FILES.dispatcher, message: 'resolveTargets 必须显式使用 routeByTags 控制标签路由隔离' });
    }
  }
}

export function runAllChecks() {
  const issues = [];
  const files = {};
  for (const [key, relPath] of Object.entries(FILES)) {
    files[key] = readSource(relPath, issues);
  }
  checkGate01(files, issues);
  checkGate02(files, issues);
  checkGate03(files, issues);
  checkGate04(files, issues);
  return { issues, scannedFiles: Object.keys(FILES).length };
}

function main() {
  const { issues, scannedFiles } = runAllChecks();
  if (issues.length > 0) {
    console.error(`❌ [Notify Center Gate] 发现 ${issues.length} 项违规：`);
    for (const iss of issues) {
      console.error(`  [${iss.rule}] ${iss.file}: ${iss.message}`);
    }
    process.exit(1);
  }
  console.log(`✅ [Notify Center Gate] 验证通过（扫描 ${scannedFiles} 个文件，NC-GATE-01~04 共 4 项门禁，0 项违规）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
