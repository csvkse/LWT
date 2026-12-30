#!/usr/bin/env node
/**
 * LinuxWebTool 前端架构门禁（零依赖，node frontend-gate.cjs）
 *
 * 规则（详见 docs/dev/architecture-gates.md）：
 *  FE-HTML-INLINE     index.html 禁止内联脚本（importmap 除外）与 on* 内联事件
 *  FE-API-OWNERSHIP   API 路径字符串只允许出现在 config.js
 *  FE-NO-FETCH        fetch() 只允许出现在 api/client.js
 *  FE-NO-RAW-DOWNLOAD 禁止在业务组件中创建 <a> 标签绕过认证下载，统一使用 api/client.js 的 httpDownload
 *  FE-STORAGE         localStorage / sessionStorage 只允许出现在 api/client.js、store/auth.js 与 store/theme.js
 *  FE-IMPORT-BOUNDARY 跨层 import 限制（store→views 禁止、api→views/components 禁止、views 互引禁止）
 *  FE-IMPORT-EXPORT   ESM 模块导入导出完整性检查（禁止导入目标模块未导出的符号）
 *  FE-TEMPLATE-REF    模板事件绑定必须使用内联调用（method()），避免运行时编译提升裸标识符导致 handler 丢失
 *  FE-API-METHOD      前端 HTTP 动词必须匹配 EndpointsMapper.g.cs 声明的后端路由
 *  FE-API-CLIENT-SHAPE 禁止对 api/client.js 导入符号使用 axios 风格成员方法（http.get/post/…、方括号/解构），统一 http(url, { method, body }) 或 httpGet/httpPost，并解包 {ok,data,status,message} 信封
 *  FE-TAILWIND-CLASS  禁止使用非标 Tailwind 边距/尺寸类名（如 p-4.5、gap-4.5），防止 padding 归零导致元素贴边与圆角内容剪切
 *  FE-OVERFLOW-CONFLICT 同一元素禁止混用 truncate 与 overflow-(auto|scroll)，防止横向滚动失效导致子项省略/截断冲突
 *  FE-TEMPLATE-WINDOW Vue 模板禁止直接访问全局 window.*，必须通过 setup 显式 return 暴露
 *  FE-TEMPLATE-VALUE-REF Vue 模板禁止访问 setup 暴露变量的 .value（模板自动解包，写 .value 为反模式）
 *  FE-TEMPLATE-TAG-BALANCE Vue 组件模板关键结构标签（div/table/thead/tbody/section/aside）必须严格开闭平衡
 *  FE-VUE-TEMPLATE-BINDING Vue 视图/组件模板引用的标识符必须来自 props/setup() 返回值/composable 展开/v-for 局部变量，静态拦截未导出绑定导致的白屏
 *  FE-TERMINAL-SESSION-HEAL TerminalView 必须具备失效会话自动重置与新建降级机制，防止服务重启后前端卡死
 *  FE-API-SIGNATURE   API 调用签名严格校验（禁止对字符串进行函数调用、禁止对函数作为纯值无参传递）
 *  FE-EASYTIER-IP-MODE EasyTier 新建/编辑提交必须保证静态 IPv4 优先于 DHCP（组件行为测试）
 *  FE-FILE-SIZE-LIMIT 单文件代码行数与单一职责门禁（views <= 2000 行，非 views <= 400 行）
 *  FE-CONTAINER-HEIGHT-LIMIT 列表容器必须有逻辑高度限制（禁止无界列表，需配置分页适配器、max-h-* 或 flex-1 min-h-0 + overflow-y-auto）
 *  FE-THEME-FORM-CONTROL-DARK 所有表单输入控件（input/select/textarea）必须显式具备暗黑主题类名或暗色底色，严禁回退至白底默认样式
 *  FE-PLUGIN-DATA-PURITY PluginsView 全局数据加载禁止传递响应式过滤参数，防止刷新冲垮宏观统计卡片与分类树事实源
 *  FE-PLUGIN-FILTER-FSM 插件中心策略模式多维过滤、有限状态机与暗黑搜索框契约行为门禁
 *  FE-PLUGIN-FILE-TREE 插件代码编辑文件树适配器与折叠状态机行为门禁（树状展开/折叠、Folders-First 排序与祖先自动聚焦）
 *  FE-KEEPALIVE-ROUTE AppLayout 必须渲染 <KeepAlive>，且 /plugins 路由必须声明 keepAlive: true（防工作台返回整页重刷）
 *  FE-IFRAME-DRAG-GUARD 同文件既有 iframe 又有浮层拖拽时，iframe 必须绑定 pointer-events-none（防 iframe 吞事件拖拽卡死）
 *  FE-IFRAME-MSG-SOURCE 视图与组件禁止裸注册 window.addEventListener('message')，必须走 usePluginIframeBridge 统一校验 source 与失活态
 *  FE-POPOVER-TELEPORT *Popover.js 含面板 fixed/absolute 定位时必须 Teleport 到 body（防祖先 overflow-hidden 裁切）
 *  FE-PLUGIN-GATEWAY-FALLBACK 插件网关与页面 URL 必须通过 PluginUrlResolver 解析，禁止组件裸读 gatewayUrl 造成坏死
 *  FE-NO-HARDCODED-NETWORK-MOCK 插件与组件生产视图中禁止硬编码静态私网 IP 与假数据，确保运行时元数据由后端 API 动态驱动
 *  FE-TOOLBAR-OVERFLOW-SAFETY 禁止在带横向滚动的 overflow-x-auto 容器内直接放置核心 CTA 按钮，且禁止单行不可折行工具栏控件超载死锁
 *  FE-STICKY-ANCESTOR-OVERFLOW 布局组件存在 sticky 时根容器禁止 overflow-x-hidden（须用 overflow-x-clip）
 *  FE-TAILWIND-SEMANTIC-BG bg-surface-* / bg-scrim* 必须对应 tailwind.config.js 已注册色阶
 *  FE-FLEX-WRAP-NO-SHRINK0 同一元素禁止 flex-wrap 与 shrink-0 并存（未配 w-full/max-w-full）
 *  FE-MOBILE-FIXED-BOTTOM-STACK .terminal-keybar bottom 必须计入 --tabbar-height，且 foundations.css 声明 data-scroll-lock 滚动锁
 *  FE-NAV-MOBILE-UI-GUARDS 上述四条桌面/移动端导航与布局门禁的行为验证（tests/frontend/navigation-and-mobile-ui-gates.test.mjs）
 *  FE-OVERFLOW-CLIP-GUARD 插件宽网格 minmax 防窄屏溢出、卡片/键值断字、主应用表格横向滚动与抽屉头部内边距门禁（tests/frontend/overflow-and-clip-guard.test.mjs）
 *  FE-FLICKER-GUARD   图片切图双缓冲、延迟加载提示与列表刷新防抖动门禁
 *  FE-DND-FLICKER-GUARD 拖拽提示横幅必须为 fixed/absolute + pointer-events-none（禁文档流插入推挤目标导致 60Hz 闪烁），dragleave 必须校验子元素穿越并去重状态，目录树需自动滚动选中节点并兼容 dirsOnly/hasSubdirs
 *  FE-BREADCRUMB-PATH-GUARD 路径面包屑禁止无条件渲染 "/" 分隔符或对 buildFileBreadcrumbs 结果仅判 index>0（防 "/ /" 双斜杠），且选择器路径栏不得在头部重复展示 currentPath
 *  FE-SCROLLBAR-STABILITY CSS 核心样式必须声明 scrollbar-gutter: stable 与 overflow-y: scroll 锁定视口槽位，根治长列表加载横向跳动
 *  FE-CROSS-MODULE-NAVIGATION 跨模块导航适配器与路径/聚焦解耦门禁（文件/目录解构、聚焦提取、事务 Nonce 与多环境分发）
 *  FE-TOKEN-ONLY   视图中禁止裸 Hex 色值与 9/10/11px 极小字号，必须使用设计令牌
 *  FE-TOKEN-COLOR  颜色只能走语义令牌：禁止 Tailwind 默认调色板、旧 cyber/neon 别名、纯白纯黑、任意 z 值与 transition-all
 *  FE-TOKEN-CONTRAST 语义色文字禁止叠不透明度，语义色底色不得超过 20%（两者都会把 4.5:1 拖破）
 *  FE-PAGE-HEADING 每个视图必须声明页面标题（<h1> 或 PageHeader 组件）
 *  FE-EMPTY-STATE  渲染为列表的 v-for 必须有对应空态（EmptyState 或 v-if 空数组分支）
 *  FE-ICON-EMOJI   业务视图的按钮/链接内禁止 emoji（含嵌套子元素），图标必须走 AppIcon
 *  FE-ARIA-DIALOG  模态/抽屉根节点必须有 role="dialog" + aria-modal="true" + 可访问名称
 *  FE-LOGO-REUSE   品牌标必须来自 icons.brand，禁止 "LWT" 文字块充当 Logo
 *  FE-STYLE-LAYERING 业务模块不得重定义全局组件类（.btn/.input/.panel 等）
 *  FE-MODAL-BACKDROP-DISMISS components/ 下 role="dialog" 的 fixed inset-0 遮罩必须绑定 @click.self
 *                    （经 closeOnBackdrop prop 或脏态保护 handler）或显式 data-backdrop-dismiss="locked"
 *  FE-MOBILE-TOOLBAR-COLLAPSE 视图顶部工具操作栏移动端必须支持单行折叠/收起（aria-expanded + aria-controls），极简单行页精准豁免
 *  FE-MOBILE-NO-HSCROLL-TABLE 宽表格（min-w >= 24rem）必须隐藏于移动端并提供 md/lg:hidden 卡片/列表替代
 *  FE-MOBILE-VIEWPORT-FILL    移动端列表与终端画布必须按 100dvh + --nav-height/--tabbar-height 动态填满，禁止 list-viewport 硬编码过大 pb-24..48
 *  PLUGIN-INGRESS-PURPOSE-GATE 带静态 ui.entry 的插件根 "/" 反代路由必须显式声明 purpose("web"|"api")
 *
 * 基线：frontend-gate-baseline.json 冻结存量债务，只允许删除条目，不允许新增。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

const appDir = path.join(__dirname, 'app');
const baselineFile = path.join(__dirname, 'frontend-gate-baseline.json');

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor' || entry.name === 'node_modules') continue;
      walk(full, files);
    } else if (/\.(js|html|css)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

function readBaseline() {
  try {
    return JSON.parse(fs.readFileSync(baselineFile, 'utf8')).violations || {};
  } catch {
    return {};
  }
}

const exportCache = new Map();
function getExportsOfFile(filePath) {
  if (exportCache.has(filePath)) return exportCache.get(filePath);
  const exported = new Set();
  if (!fs.existsSync(filePath)) {
    exportCache.set(filePath, exported);
    return exported;
  }
  const code = fs.readFileSync(filePath, 'utf8');
  // 1. export function / class / const / let / var
  const declMatches = code.matchAll(/export\s+(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z0-9_$]+)/g);
  for (const [, name] of declMatches) exported.add(name);

  // 2. export { a, b as c, d }
  const blockMatches = code.matchAll(/export\s*\{([\s\S]*?)\}(?:\s*from\s*["'][^"']+["'])?/g);
  for (const [, block] of blockMatches) {
    const items = block.split(',');
    for (let item of items) {
      item = item.trim();
      if (!item) continue;
      const parts = item.split(/\s+as\s+/);
      const exportedName = parts[parts.length - 1].trim();
      if (exportedName) exported.add(exportedName);
    }
  }

  // 3. export default
  if (/export\s+default\b/.test(code)) {
    exported.add('default');
  }

  exportCache.set(filePath, exported);
  return exported;
}

// 去除 JS 注释但保留字符串/模板与换行位置（供正则门禁避免注释误报）
function maskJsComments(source) {
  let out = '';
  let quote = null;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? source.length : end;
      out += ' '.repeat(stop - i);
      i = stop - 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function findCallEnd(source, start) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    const previous = source[i - 1];
    if (quote) {
      if (char === '\\') {
        i++;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '\'' || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '/' && source[i + 1] === '/') {
      const newline = source.indexOf('\n', i);
      if (newline === -1) break;
      i = newline;
      continue;
    }
    if (char === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (char === '(') depth++;
    if (char === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function normalizeRoute(pathValue) {
  return pathValue
    .replace(/^\/api(?=\/)/, '')
    .split('?')[0]
    .split('/')
    .filter(Boolean)
    .map((segment) => (segment.startsWith('{') || segment.startsWith(':') || /^%3a/i.test(segment) ? '*' : segment))
    .join('/');
}

function extractFormControls(tpl) {
  const results = [];
  const tagStartRegex = /<(input|select|textarea)\b/gi;
  let match;
  while ((match = tagStartRegex.exec(tpl))) {
    const tagName = match[1].toLowerCase();
    let i = match.index + match[0].length;
    let quote = null;
    let attrs = '';
    while (i < tpl.length) {
      const ch = tpl[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      attrs += ch;
      i++;
    }
    results.push({ tag: tagName, attrs, index: match.index });
  }
  return results;
}

// 轻量 Vue 模板标签栈解析（引号感知，兼容属性内 => / > 比较符），用于精确判断 v-for 的祖先容器约束。
function parseTemplateElements(tpl) {
  const elements = [];
  const stack = [];
  const voidTags = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'area', 'base', 'col', 'embed', 'param', 'source', 'track', 'wbr']);
  const tagRe = /<\/?([a-zA-Z][\w-]*)\b/g;
  let match;
  while ((match = tagRe.exec(tpl))) {
    const tag = match[1].toLowerCase();
    const closing = tpl[match.index + 1] === '/';
    let i = tagRe.lastIndex;
    let quote = null;
    while (i < tpl.length) {
      const ch = tpl[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      i++;
    }
    if (i >= tpl.length) break;
    const raw = tpl.slice(match.index, i + 1);
    tagRe.lastIndex = i + 1;
    if (closing) {
      for (let j = stack.length - 1; j >= 0; j--) {
        if (stack[j].tag === tag) {
          stack.length = j;
          break;
        }
      }
      continue;
    }
    const selfClosing = /\/\s*>$/.test(raw) || voidTags.has(tag);
    const parent = stack.length ? stack[stack.length - 1] : null;
    const element = { tag, attrs: raw, start: match.index, end: i + 1, parent };
    elements.push(element);
    if (!selfClosing) stack.push(element);
  }
  return elements;
}

function isElementBoundByAncestor(element) {
  const chain = [];
  for (let node = element; node; node = node.parent) chain.push(node);
  const classText = chain
    .map((node) => (node.attrs.match(/\bclass\s*=\s*["']([^"']*)["']/) || [])[1] || '')
    .join(' ');
  const boundedClass = /\b(output-block|bounded-list|list-viewport|modal-list-viewport|card-list-viewport)\b/.test(classText);
  const hasMaxHeight = chain.some((node) => /\b(?:max-h-|h-\[|h-full|h-screen)/.test(node.attrs));
  const hasOverflow = chain.some((node) => /\boverflow-(?:y-)?(?:auto|scroll)\b/.test(node.attrs));
  const hasFlexScroll = chain.some((node) => /\bflex-1\b/.test(node.attrs)) && hasOverflow;
  return boundedClass || hasMaxHeight || hasFlexScroll;
}

// ---- FE-VUE-TEMPLATE-BINDING helpers (inserted into frontend-gate.cjs) ----
const VUE_JS_GLOBALS = new Set([
  'Math','Number','String','Boolean','Array','Object','JSON','Date','parseInt','parseFloat',
  'isNaN','isFinite','encodeURIComponent','decodeURIComponent','RegExp','Intl','Error',
  'undefined','null','true','false','NaN','Infinity','BigInt','Map','Set','Symbol','Promise',
  'typeof','instanceof','in','of','new','void','delete','await','async','return','function','this',
  '$emit','$slots','$attrs','$event','$props','$refs','$route','$router','$parent','$root','$nextTick',
]);
const VUE_OPTIONS_EXPR_KEYS = /^(?:data|computed|methods)$/;

function skipQuoted(src, i) {
  const q = src[i];
  if (q === '\'' || q === '"') {
    i++;
    while (i < src.length) {
      if (src[i] === '\\') { i += 2; continue; }
      if (src[i] === q) return i + 1;
      i++;
    }
    return i;
  }
  // template literal, handles nested ${...}
  if (q === '`') {
    i++;
    while (i < src.length) {
      if (src[i] === '\\') { i += 2; continue; }
      if (src[i] === '`') return i + 1;
      if (src[i] === '$' && src[i + 1] === '{') {
        let depth = 1; i += 2;
        while (i < src.length && depth > 0) {
          const c = src[i];
          if (c === '\'' || c === '"' || c === '`') { i = skipQuoted(src, i); continue; }
          if (c === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); i = nl === -1 ? src.length : nl + 1; continue; }
          if (c === '/' && src[i + 1] === '*') { const en = src.indexOf('*/', i + 2); i = en === -1 ? src.length : en + 2; continue; }
          if (c === '{') depth++;
          else if (c === '}') depth--;
          i++;
        }
        continue;
      }
      i++;
    }
    return i;
  }
  return i + 1;
}

function isRegexStart(src, i) {
  let j = i - 1;
  while (j >= 0 && /\s/.test(src[j])) j--;
  if (j < 0) return true;
  const prev = src[j];
  if ('(,=:[!&|?{};+-*%<>~^'.includes(prev)) return true;
  const word = src.slice(Math.max(0, j - 6), j + 1).match(/([A-Za-z_$][\w$]*)$/);
  return Boolean(word && /^(?:return|typeof|instanceof|in|of|new|delete|void|case|do|else|yield|await)$/.test(word[1]));
}

function skipRegexLiteral(src, i) {
  i++;
  let inClass = false;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === '[') inClass = true;
    else if (src[i] === ']') inClass = false;
    else if (src[i] === '/' && !inClass) {
      i++;
      while (i < src.length && /[a-z]/i.test(src[i])) i++;
      return i;
    } else if (src[i] === '\n') return i;
    i++;
  }
  return i;
}

function skipJsNonCode(src, i) {
  const n = src[i + 1];
  if (src[i] === '/' && n === '/') { const nl = src.indexOf('\n', i); return nl === -1 ? src.length : nl; }
  if (src[i] === '/' && n === '*') { const en = src.indexOf('*/', i + 2); return en === -1 ? src.length : en + 2; }
  if (src[i] === '\'' || src[i] === '"' || src[i] === '`') return skipQuoted(src, i);
  if (src[i] === '/' && isRegexStart(src, i)) return skipRegexLiteral(src, i);
  return -1;
}

function findMatchingBrace(src, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < src.length; i++) {
    const skipped = skipJsNonCode(src, i);
    if (skipped !== -1) { i = skipped - 1; continue; }
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function splitTopLevelItems(text) {
  const items = [];
  let cur = ''; let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const skipped = skipJsNonCode(text, i);
    if (skipped !== -1) { cur += text.slice(i, skipped); i = skipped - 1; continue; }
    const ch = text[i];
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth--;
    if (ch === ',' && depth === 0) { items.push(cur); cur = ''; } else cur += ch;
  }
  if (cur.trim()) items.push(cur);
  return items;
}

function parseReturnedObjectKeys(objText) {
  const keys = new Set();
  const spreads = [];
  for (const raw of splitTopLevelItems(objText)) {
    const it = raw.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (!it) continue;
    if (it.startsWith('...')) { spreads.push(it.slice(3).trim()); continue; }
    const m = it.match(/^(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$]*))(?:\s*:|$|\s*\()/);
    if (m) keys.add(m[1] || m[2]);
  }
  return { keys, spreads };
}

function extractObjectPropertyKeys(objText) {
  const keys = new Set();
  for (const raw of splitTopLevelItems(objText)) {
    const it = raw.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (!it) continue;
    const m = it.match(/^(?:get\s+|set\s+|async\s+)?(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$]*))\s*(?:\(|:|$|,)/);
    if (m) keys.add(m[1] || m[2]);
  }
  return keys;
}

function findExportFunctionBody(source, name) {
  const fnRe = new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`);
  let m = source.match(fnRe);
  let bodyStart = -1;
  if (m) bodyStart = m.index + m[0].length - 1;
  else {
    const arrowRe = new RegExp(`export\\s+(?:const|let)\\s+${name}\\s*=[^\\n]*?=>\\s*\\{`);
    m = source.match(arrowRe);
    if (m) bodyStart = m.index + m[0].length - 1;
  }
  if (bodyStart < 0) return null;
  const end = findMatchingBrace(source, bodyStart);
  return end < 0 ? null : source.slice(bodyStart + 1, end);
}

function findTopLevelReturnObject(body) {
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const skipped = skipJsNonCode(body, i);
    if (skipped !== -1) { i = skipped - 1; continue; }
    const ch = body[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (depth === 0 && ch === 'r' && /^return\b/.test(body.slice(i, i + 6)) && (i === 0 || !/[\w$]/.test(body[i - 1]))) {
      let j = i + 6;
      while (j < body.length && /\s/.test(body[j])) j++;
      if (body[j] === '{') {
        const end = findMatchingBrace(body, j);
        return end < 0 ? null : body.slice(j + 1, end);
      }
    }
  }
  return null;
}

function resolveComposableSpreadKeys(spreadExpr, file, setupBody, cache, visited) {
  const name = spreadExpr.split(/[.\s(]/)[0];
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return [];
  const localAssign = setupBody.match(new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*([A-Za-z_$][\\w$]*)\\s*\\(`));
  if (!localAssign) return [];
  const fn = localAssign[1];
  const impMatch = file.source.match(new RegExp(`import\\s*\\{[^}]*\\b${fn}(?:\\s+as\\s+[A-Za-z_$][\\w$]*)?\\b[^}]*\\}\\s*from\\s*['"]([^'"]+)['"]`));
  if (!impMatch) return [];
  const target = path.resolve(path.dirname(file.path), impMatch[1]);
  if (!fs.existsSync(target)) return [];
  const visitKey = `${target}#${fn}`;
  if (visited.has(visitKey)) return [];
  visited.add(visitKey);
  let src = cache.get(target);
  if (src === undefined) { src = fs.readFileSync(target, 'utf8'); cache.set(target, src); }
  const body = findExportFunctionBody(src, fn);
  if (!body) return [];
  const ret = findTopLevelReturnObject(body);
  if (!ret) return [];
  const { keys, spreads } = parseReturnedObjectKeys(ret);
  const out = [...keys];
  for (const sp of spreads) out.push(...resolveComposableSpreadKeys(sp, { path: target, source: src }, body, cache, visited));
  return out;
}

function collectComponentSetupKeys(content, filePath, cache) {
  const file = { path: filePath, source: content };
  const keys = new Set();
  const setups = [];
  const re = /\bsetup\s*\([^)]*\)\s*\{/g;
  let m;
  while ((m = re.exec(content))) {
    const braceIdx = m.index + m[0].length - 1;
    const end = findMatchingBrace(content, braceIdx);
    if (end < 0) continue;
    setups.push(content.slice(braceIdx + 1, end));
    re.lastIndex = end;
  }
  for (const body of setups) {
    const ret = findTopLevelReturnObject(body);
    if (!ret) continue;
    const { keys: k, spreads } = parseReturnedObjectKeys(ret);
    for (const key of k) keys.add(key);
    for (const sp of spreads) {
      for (const key of resolveComposableSpreadKeys(sp, file, body, cache, new Set())) keys.add(key);
    }
  }
  // Options API companions (data/computed/methods) are also template-exposed
  for (const opt of ['data', 'computed', 'methods']) {
    const optRe = new RegExp(`\\b${opt}\\s*(?::\\s*)?(?:function\\b\\s*)?(?:\\([^)]*\\)\\s*)?\\{`, 'g');
    let om;
    while ((om = optRe.exec(content))) {
      const braceIdx = om.index + om[0].length - 1;
      const end = findMatchingBrace(content, braceIdx);
      if (end < 0) continue;
      const body = content.slice(braceIdx + 1, end);
      if (opt === 'data') {
        const ret = findTopLevelReturnObject(body);
        if (ret) for (const key of parseReturnedObjectKeys(ret).keys) keys.add(key);
      } else {
        for (const key of extractObjectPropertyKeys(body)) keys.add(key);
      }
      optRe.lastIndex = end;
    }
    const objRe = new RegExp(`\\b${opt}\\s*:\\s*\\{`, 'g');
    let or;
    while ((or = objRe.exec(content))) {
      const braceIdx = or.index + or[0].length - 1;
      const end = findMatchingBrace(content, braceIdx);
      if (end < 0) continue;
      for (const key of extractObjectPropertyKeys(content.slice(braceIdx + 1, end))) keys.add(key);
      objRe.lastIndex = end;
    }
  }
  return keys;
}

function collectPropsAndComponents(content) {
  const names = new Set(['props']);
  const propsRe = /\bprops\s*:\s*\{/g;
  let m;
  while ((m = propsRe.exec(content))) {
    const braceIdx = m.index + m[0].length - 1;
    const end = findMatchingBrace(content, braceIdx);
    if (end < 0) continue;
    for (const key of extractObjectPropertyKeys(content.slice(braceIdx + 1, end))) names.add(key);
    propsRe.lastIndex = end;
  }
  const propsArr = content.match(/\bprops\s*:\s*\[([\s\S]*?)\]/);
  if (propsArr) for (const pm of propsArr[1].matchAll(/['"]([A-Za-z_$][\w$]*)['"]/g)) names.add(pm[1]);
  const emitArr = content.match(/\bemits\s*:\s*\[([\s\S]*?)\]/);
  if (emitArr) for (const em of emitArr[1].matchAll(/['"]([A-Za-z_$][\w$]*)['"]/g)) names.add(em[1]);
  const emitsObj = content.match(/\bemits\s*:\s*\{/);
  if (emitsObj) {
    const braceIdx = emitsObj.index + emitsObj[0].length - 1;
    const end = findMatchingBrace(content, braceIdx);
    if (end >= 0) for (const key of extractObjectPropertyKeys(content.slice(braceIdx + 1, end))) names.add(key);
  }
  return names;
}

function tokenizeTemplateExpr(expr) {
  const toks = [];
  let i = 0;
  while (i < expr.length) {
    const skipped = skipJsNonCode(expr, i);
    if (skipped !== -1) {
      if (expr[i] === '\'' || expr[i] === '"' || expr[i] === '`') toks.push({ t: 'str' });
      i = skipped;
      continue;
    }
    const c = expr[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[A-Za-z_$]/.test(c)) { let j = i + 1; while (j < expr.length && /[\w$]/.test(expr[j])) j++; toks.push({ t: 'id', v: expr.slice(i, j) }); i = j; continue; }
    if (/[0-9]/.test(c)) { let j = i + 1; while (j < expr.length && /[\w.]/.test(expr[j])) j++; toks.push({ t: 'num' }); i = j; continue; }
    if (c === '.' && expr[i + 1] === '.' && expr[i + 2] === '.') { toks.push({ t: '...' }); i += 3; continue; }
    if (c === '?' && expr[i + 1] === '.') { toks.push({ t: '?.' }); i += 2; continue; }
    if (c === '=' && expr[i + 1] === '>') { toks.push({ t: '=>' }); i += 2; continue; }
    toks.push({ t: c }); i++;
  }
  return toks;
}

function collectExprIdentifiers(expr, locals, out) {
  const toks = tokenizeTemplateExpr(expr);
  const arrowLocals = new Set();
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].t !== '=>') continue;
    let j = i - 1;
    if (toks[j]?.t === ')') {
      let dep = 0;
      while (j >= 0) {
        if (toks[j].t === ')') dep++;
        else if (toks[j].t === '(') { dep--; if (dep === 0) break; }
        j--;
      }
      for (let k = j + 1; k < i - 1; k++) {
        if (toks[k].t !== 'id') continue;
        if (toks[k + 1]?.t === ':') continue;
        arrowLocals.add(toks[k].v);
      }
    } else if (toks[j]?.t === 'id') arrowLocals.add(toks[j].v);
  }
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i];
    if (tk.t !== 'id') continue;
    const prev = toks[i - 1];
    const next = toks[i + 1];
    if (prev && (prev.t === '.' || prev.t === '?.')) continue;
    if (next && next.t === '=>') continue;
    if (next && next.t === ':' && prev && (prev.t === '{' || prev.t === ',' || prev.t === '(' || prev.t === '[')) continue;
    if (tk.v.startsWith('$')) continue;
    if (VUE_JS_GLOBALS.has(tk.v) || arrowLocals.has(tk.v) || locals.has(tk.v)) continue;
    out.add(tk.v);
  }
}

function collectVueTemplateUnboundIdentifiers(tpl, available) {
  const locals = new Set(available);
  const unbound = new Set();
  const clean = tpl.replace(/<!--[\s\S]*?-->/g, ' ');
  // v-for / v-slot locals are scoped to subtrees; a conservative pre-pass over the
  // whole template avoids false positives while still catching truly undeclared names.
  for (const m of clean.matchAll(/\bv-for\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    const val = m[2] ?? m[3] ?? '';
    const inM = val.match(/^\s*(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s+(?:in|of)\s+([\s\S]+)$/);
    if (!inM) continue;
    for (const raw of (inM[1] || inM[2]).split(',')) {
      for (const part of raw.trim().replace(/^\{|\}$/g, '').split(/[:\s=]+/)) {
        if (/^[A-Za-z_$][\w$]*$/.test(part) && !part.startsWith('$')) locals.add(part);
      }
    }
  }
  for (const m of clean.matchAll(/(?:v-slot(?::[\w-]+)?|#[\w-]*)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    const val = (m[2] ?? m[3] ?? '').replace(/[{}]/g, ' ');
    for (const raw of val.split(',')) {
      const seg = raw.split('=').pop().trim();
      const parts = seg.split(':');
      const localName = parts[parts.length - 1].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(localName) && !localName.startsWith('$')) locals.add(localName);
    }
  }
  // mustache expressions
  for (const m of clean.matchAll(/\{\{([\s\S]*?)\}\}/g)) collectExprIdentifiers(m[1], locals, unbound);
  // tags + directives
  const tagMasked = clean.replace(/\{\{[\s\S]*?\}\}/g, (s) => ' '.repeat(s.length));
  let i = 0;
  while (i < tagMasked.length) {
    const lt = tagMasked.indexOf('<', i);
    if (lt < 0) break;
    if (tagMasked[lt + 1] === '!' || tagMasked[lt + 1] === '/') { i = lt + 2; continue; }
    let j = lt + 1;
    while (j < tagMasked.length && /[\w:.-]/.test(tagMasked[j])) j++;
    const tag = tagMasked.slice(lt + 1, j);
    if (!tag) { i = lt + 1; continue; }
    let k = j; let q = null;
    while (k < tagMasked.length) {
      const c = tagMasked[k];
      if (q) { if (c === q) q = null; }
      else if (c === '"' || c === '\'') q = c;
      else if (c === '>') break;
      k++;
    }
    const attrText = tagMasked.slice(j, k);
    const attrRe = /([:@#]?[\w:.-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;
    let am;
    while ((am = attrRe.exec(attrText))) {
      const name = am[1];
      const val = am[2] ?? am[3] ?? null;
      if (val === null) continue;
      if (name === 'v-for') {
        const inM = val.match(/^\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s+(?:in|of)\s+([\s\S]+)$/);
        if (inM) collectExprIdentifiers(inM[1], locals, unbound);
        continue;
      }
      if (name === 'v-slot' || name.startsWith('v-slot:') || name === '#default' || /^#[\w-]+$/.test(name)) continue;
      if (name.startsWith(':') || name.startsWith('@') || name.startsWith('#')) {
        const v = name.startsWith('#') ? null : val;
        if (v !== null) collectExprIdentifiers(v, locals, unbound);
        continue;
      }
      if (name.startsWith('v-')) {
        if (name === 'v-pre') continue;
        collectExprIdentifiers(val, locals, unbound);
        continue;
      }
    }
    i = k + 1;
  }
  return unbound;
}

// 识别对永不 reject 的 api/client.js 请求函数链式调用 .catch(...) 的反模式。
// 仅豁免「空函数 / 返回 null」的无副作用防御性兜底（不依赖 rejection 语义）；返回业务兜底值或带错误处理逻辑的 .catch 一律拦截。
function findClientCatchAntiPatterns(maskedContent, alias) {
  const hits = [];
  const callRe = new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`, 'g');
  for (const call of maskedContent.matchAll(callRe)) {
    const openParen = maskedContent.indexOf('(', call.index);
    const closeParen = findCallEnd(maskedContent, openParen);
    if (closeParen < 0) continue;
    const tail = maskedContent.slice(closeParen + 1);
    const catchMatch = tail.match(/^\s*\.\s*catch\s*\(/);
    if (!catchMatch) continue;
    const handlerOpen = closeParen + 1 + catchMatch[0].length - 1;
    const handlerClose = findCallEnd(maskedContent, handlerOpen);
    const handler = handlerClose > handlerOpen ? maskedContent.slice(handlerOpen + 1, handlerClose).trim() : '';
    const isNoopGuard = /^\(\s*\)\s*=>\s*(?:\{\s*\}|null)$/.test(handler) || /^function\s*\(\s*\)\s*\{\s*\}$/.test(handler);
    if (!isNoopGuard) hits.push({ index: call.index, handler });
  }
  return hits;
}

function loadApiConfig(configFile) {
  const source = fs.readFileSync(configFile, 'utf8').replace(/\bexport\s+const\s+/g, 'const ');
  const sandbox = {
    window: {
      location: {
        origin: 'http://frontend-gate.local',
        host: 'frontend-gate.local',
        protocol: 'http:',
      },
    },
    URLSearchParams: globalThis.URLSearchParams,
    encodeURIComponent: globalThis.encodeURIComponent,
    Boolean: globalThis.Boolean,
  };
  const result = new vm.Script(`${source}; ({ API });`).runInNewContext(sandbox);
  return result.API;
}

const globalApi = loadApiConfig(path.join(__dirname, 'app', 'config.js'));

function resolveApiPath(api, expression) {
  const match = expression.match(/^API\.([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/);
  if (!match) return null;

  let value = api;
  for (const segment of match[1].split('.')) {
    value = value?.[segment];
    if (value === undefined) return null;
  }
  if (typeof value === 'function') {
    value = value(...Array.from({ length: value.length }, () => ':param'));
  }
  return typeof value === 'string' ? value : null;
}

function loadBackendRouteTable(mapperFile) {
  const routes = new Map();
  let currentGroup = '';
  for (const line of fs.readFileSync(mapperFile, 'utf8').split(/\r?\n/)) {
    const group = line.match(/MapGroup\("([^"]+)"\)/);
    if (group) currentGroup = group[1];

    const endpoint = line.match(/\.Map(Get|Post|Put|Patch|Delete)\("([^"]*)"/);
    if (!endpoint) continue;

    const route = normalizeRoute(`${currentGroup}/${endpoint[2]}`);
    if (!routes.has(route)) routes.set(route, new Set());
    routes.get(route).add(endpoint[1].toUpperCase());
  }
  return routes;
}

// FE-TAILWIND-SEMANTIC-BG：从 tailwind.config.js 读取已注册的 surface/scrim 色阶，
// 未注册类名（如 bg-surface-sunken-strong）在运行时静默透明，只能靠静态校验兜住。
function loadSemanticColorRegistry() {
  const sandbox = { window: {} };
  vm.runInNewContext(`${fs.readFileSync(path.join(appDir, 'tailwind.config.js'), 'utf8')}\n;`, sandbox);
  const colors = sandbox.window?.tailwind?.config?.theme?.extend?.colors || {};
  const toKeys = (group) => new Set(Object.keys(colors[group] || {}).map((key) => key.toLowerCase()));
  return { surface: toKeys('surface'), scrim: toKeys('scrim') };
}
const semanticColors = loadSemanticColorRegistry();
const SEMANTIC_BG_RE = /\b(?:[\w-]+:)*bg-(surface|scrim)(?:-([a-z0-9-]+))?(?:\/\d{1,3})?\b/g;

const files = walk(appDir);
const violations = [];
const add = (rule, file, detail) => violations.push({ rule, file: path.relative(appDir, file).replace(/\\/g, '/'), detail });

const vueKeyCache = new Map();
for (const file of files) {
  const rel = path.relative(appDir, file).replace(/\\/g, '/');
  const content = fs.readFileSync(file, 'utf8');

  if (file.endsWith('.html')) {
    // FE-HTML-INLINE：除 importmap 外禁止无 src 的 script；禁止 on* 内联事件
    const scripts = content.matchAll(/<script\b([^>]*)>/g);
    for (const [, attrs] of scripts) {
      const isImportMap = /type\s*=\s*["']importmap["']/.test(attrs);
      const hasSrc = /\bsrc\s*=/.test(attrs);
      if (!isImportMap && !hasSrc) add('FE-HTML-INLINE', file, '存在内联 <script>（仅 importmap 允许）');
      if (/\bon[a-z]+\s*=/i.test(attrs)) add('FE-HTML-INLINE', file, '存在内联事件属性');
    }
    if (/\s(on[a-z]+)\s*=\s*["'][^"']*["']/i.test(content.replace(/<script[\s\S]*?<\/script>/g, ''))) {
      add('FE-HTML-INLINE', file, 'HTML 元素存在 on* 内联事件');
    }
    if (rel === 'index.html' && !/<base\s+href="\/app\/"/.test(content)) {
      add('FE-HTML-INLINE', file, 'index.html 缺少 <base href="/app/">');
    }
  }

  if (file.endsWith('.css')) {
    // FE-SCROLLBAR-STABILITY: 全局基础样式必须具备 scrollbar-gutter: stable 与 overflow-y: scroll
    // 令牌分层后，滚动条基线位于 design-system/foundations.css。
    if (path.basename(file) === 'foundations.css') {
      if (!content.includes('scrollbar-gutter: stable')) {
        add('FE-SCROLLBAR-STABILITY', file, 'foundations.css 必须声明 scrollbar-gutter: stable 锁定滚动条槽位，杜绝长列表加载横向抖动');
      }
      if (!content.includes('overflow-y: scroll')) {
        add('FE-SCROLLBAR-STABILITY', file, 'foundations.css 必须声明 html 容器 overflow-y: scroll 作为向下兼容兜底');
      }
      if (!content.includes('overflow-x: clip')) {
        add('FE-HTML-X-CLIP', file, 'foundations.css 必须声明 overflow-x: clip（而非 hidden，保留 sticky），防止 SE3 等窄屏因浮层或滚动槽出现横向滚动条');
      }
    }
  }

  if (file.endsWith('.js')) {
    // FE-API-OWNERSHIP
    if (!rel.endsWith('config.js') && /["'`]\/api\//.test(content)) {
      add('FE-API-OWNERSHIP', file, 'API 路径字符串只能出现在 config.js');
    }
    // FE-API-SIGNATURE：严格校验 API 调用签名与 callable 契约
    if (!rel.endsWith('config.js') && !rel.endsWith('client.js')) {
      const apiMatches = content.matchAll(/\bAPI\.([A-Za-z0-9_$]+(?:\.[A-Za-z0-9_$]+)+)(\s*\()?/g);
      for (const [, fullPath, isCall] of apiMatches) {
        const segments = fullPath.split('.');
        let val = globalApi;
        let valid = true;
        for (const seg of segments) {
          if (val === undefined || val === null) {
            valid = false;
            break;
          }
          val = val[seg];
        }
        if (!valid || val === undefined) {
          add('FE-API-SIGNATURE', file, `API 端点不存在: API.${fullPath}`);
          continue;
        }

        const isFuncInConfig = typeof val === 'function';
        if (isCall && !isFuncInConfig) {
          add('FE-API-SIGNATURE', file, `API.${fullPath} 在 config.js 中为 ${typeof val}，但代码中作为函数调用 API.${fullPath}(...)`);
        }
      }
    }
    // FE-NO-FETCH
    if (!rel.endsWith('client.js') && /\bfetch\s*\(/.test(content)) {
      add('FE-NO-FETCH', file, 'fetch() 只允许在 api/client.js 中调用');
    }
    // FE-API-CLIENT-SHAPE：禁止把 api/client.js 的函数导出当作 axios 实例访问成员方法
    if (rel !== 'api/client.js') {
      const clientFile = path.normalize(path.join(appDir, 'api', 'client.js'));
      const aliases = new Map();
      const namedClientImports = content.matchAll(/import\s*\{([^{};]*?)\}\s*from\s*["']([^"']+)["']/g);
      for (const [, namesBlock, spec] of namedClientImports) {
        const target = path.normalize(path.join(path.dirname(file), spec));
        if (target !== clientFile) continue;
        for (let rawName of namesBlock.split(',')) {
          rawName = rawName.trim();
          if (!rawName) continue;
          const parts = rawName.split(/\s+as\s+/);
          const importedName = parts[0].trim();
          const alias = (parts[1] || importedName).trim();
          if (importedName && alias) aliases.set(alias, importedName);
        }
      }
      const namespaceClientImports = content.matchAll(/import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/g);
      for (const [, alias, spec] of namespaceClientImports) {
        const target = path.normalize(path.join(path.dirname(file), spec));
        if (target === clientFile && alias) aliases.set(alias, '*');
      }
      const maskedContent = maskJsComments(content);
      const shapeHint = '请改用 http(url, { method, body }) 或 httpGet/httpPost，并注意返回值是 { ok, data, status, message } 信封（需判 ok 并解包 data）';
      for (const [alias, importedName] of aliases) {
        const escAlias = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const methodList = 'get|post|put|delete|patch|head|options';
        const dotRe = new RegExp(`\\b${escAlias}\\s*\\.\\s*(${methodList})\\s*\\(`, 'g');
        for (const m of maskedContent.matchAll(dotRe)) {
          const line = content.slice(0, m.index).split('\n').length;
          add('FE-API-CLIENT-SHAPE', file, `第 ${line} 行对 ${alias}.${m[1]} 进行了 axios 风格成员方法调用（api/client.js 的 ${importedName} 为函数导出，无该成员）；${shapeHint}`);
        }
        const bracketRe = new RegExp(`\\b${escAlias}\\s*\\[\\s*['"\`](${methodList})['"\`]\\s*\\]`, 'g');
        for (const m of maskedContent.matchAll(bracketRe)) {
          const line = content.slice(0, m.index).split('\n').length;
          add('FE-API-CLIENT-SHAPE', file, `第 ${line} 行通过 ${alias}['${m[1]}'] 访问 api/client.js 未导出的成员方法；${shapeHint}`);
        }
        const destructureRe = new RegExp(`\\b(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*${escAlias}\\b`, 'g');
        for (const m of maskedContent.matchAll(destructureRe)) {
          const verb = m[1].match(new RegExp(`\\b(${methodList})\\b`));
          if (!verb) continue;
          const line = content.slice(0, m.index).split('\n').length;
          add('FE-API-CLIENT-SHAPE', file, `第 ${line} 行通过解构 { ${verb[1]} } = ${alias} 获取 api/client.js 未导出的成员方法；${shapeHint}`);
        }
        // 非拒绝型信封契约：http/httpGet/httpPost 等永不因非 2xx reject，链式 .catch 不是错误分支
        if (['http', 'httpGet', 'httpPost', 'streamPost', 'httpUpload', 'httpDownload', 'fetchTextAsset', '*'].includes(importedName)) {
          for (const hit of findClientCatchAntiPatterns(maskedContent, alias)) {
            const line = content.slice(0, hit.index).split('\n').length;
            add('FE-API-CLIENT-SHAPE', file, `第 ${line} 行对 ${alias}(...) 链式调用 .catch(...)（无效错误语义：该客户端始终 resolve { ok, data, status, message } 信封，非 2xx 不会 reject），请改为显式判断 res.ok 并解包 res.data`);
          }
        }
      }
    }
    // FE-NO-RAW-DOWNLOAD: 文件下载禁止在业务视图中直接创建 <a> 标签绕过认证，必须统一使用 api/client.js 的 httpDownload
    if (rel !== 'api/client.js' && rel !== 'utils/format.js' && /document\.createElement\s*\(\s*['"]a['"]\s*\)/.test(content) && /\.(download|href)\b/.test(content)) {
      add('FE-NO-RAW-DOWNLOAD', file, '禁止在业务组件中直接创建 <a> 标签进行文件下载绕过认证体系，必须统一调用 api/client.js 的 httpDownload(...)');
    }
    // FE-STORAGE
    if (!['client.js', 'auth.js', 'theme.js'].includes(path.basename(rel)) && /\blocalStorage\b|\bsessionStorage\b/.test(content)) {
      add('FE-STORAGE', file, 'Web Storage 只允许在 api/client.js、store/auth.js 与 store/theme.js 中访问');
    }
    // FE-AUTH-01: 严禁前端将管理员令牌写入 localStorage/sessionStorage/document.cookie，或访问已废弃的 auth.token / LS_KEYS.token
    if (/\b(?:localStorage|sessionStorage)\.(?:setItem|getItem)\s*\(\s*['"]lwt_token['"]/.test(content) ||
        /\bdocument\.cookie\s*=[\s\S]{0,60}lwt_token\s*=/.test(content) ||
        /\bLS_KEYS\.token\b/.test(content)) {
      add('FE-AUTH-01', file, '禁止在前端脚本中读写 lwt_token 存储或镜像 Cookie（管理员会话已统一收口至服务端 HttpOnly Cookie）');
    }
    // FE-WEBVIEW-SANDBOX-MODALS: PluginWebview 弹窗的 iframe sandbox 必须显式声明 allow-modals 权限
    if (rel.includes('PluginWebviewModal.js') && content.includes('<iframe')) {
      if (!content.includes('allow-modals')) {
        add('FE-WEBVIEW-SANDBOX-MODALS', file, 'PluginWebviewModal 的 iframe sandbox 必须声明 allow-modals 权限');
      }
    }
    // FE-IMPORT-BOUNDARY
    const imports = [...content.matchAll(/import\s+(?:[\s\S]*?from\s+)?["'](\.[^"']+)["']/g)].map((m) => m[1]);
    for (const spec of imports) {
      const target = path.normalize(path.join(path.dirname(file), spec)).replace(/\\/g, '/');
      const targetRel = path.relative(appDir, target).replace(/\\/g, '/');
      if (rel.startsWith('store/') && /\/(views|components)\//.test(`/${targetRel}`)) {
        add('FE-IMPORT-BOUNDARY', file, `store 禁止 import ${targetRel}`);
      }
      if (rel.startsWith('api/') && /\/(views|components)\//.test(`/${targetRel}`)) {
        add('FE-IMPORT-BOUNDARY', file, `api 禁止 import ${targetRel}`);
      }
      if (rel.startsWith('views/') && targetRel.startsWith('views/') && targetRel !== rel) {
        add('FE-IMPORT-BOUNDARY', file, `views 禁止互相 import（${targetRel}）`);
      }
      if (rel.startsWith('components/') && /\/views\//.test(`/${targetRel}`)) {
        add('FE-IMPORT-BOUNDARY', file, `components 禁止 import views（${targetRel}）`);
      }
    }
    // FE-IMPORT-EXPORT: 校验本模块从相对路径模块导入的命名符号在目标模块中是否真实导出
    const namedImportMatches = content.matchAll(/import\s*\{([^{};]*?)\}\s*from\s*["'](\.[^"']+)["']/g);
    for (const [, namesBlock, spec] of namedImportMatches) {
      const target = path.normalize(path.join(path.dirname(file), spec));
      if (!fs.existsSync(target)) {
        add('FE-IMPORT-EXPORT', file, `导入的文件不存在: ${spec}`);
        continue;
      }
      const targetExports = getExportsOfFile(target);
      const rawNames = namesBlock.split(',');
      for (let rawName of rawNames) {
        rawName = rawName.trim();
        if (!rawName) continue;
        const originalName = rawName.split(/\s+as\s+/)[0].trim();
        if (originalName && !targetExports.has(originalName)) {
          add('FE-IMPORT-EXPORT', file, `目标模块 ${spec} 未导出符号 "${originalName}"`);
        }
      }
    }

    // 校验默认导入 (import X from './...')
    const defaultImportMatches = content.matchAll(/import\s+([A-Za-z0-9_$]+)\s+from\s*["'](\.[^"']+)["']/g);
    for (const [, defaultName, spec] of defaultImportMatches) {
      if (defaultName === 'type' || defaultName === '{') continue;
      const target = path.normalize(path.join(path.dirname(file), spec));
      if (fs.existsSync(target)) {
        const targetExports = getExportsOfFile(target);
        if (!targetExports.has('default')) {
          add('FE-IMPORT-EXPORT', file, `目标模块 ${spec} 未提供默认导出 (export default)，无法默认导入 "${defaultName}"`);
        }
      }
    }
    // FE-TEMPLATE-REF：模板事件绑定禁止裸标识符（运行时编译会错误提升导致 handler 丢失）
    const bare = content.matchAll(/@(?:click|blur|keyup(?:\.[a-z]+)*|submit(?:\.[a-z]+)*|change)\s*=\s*"([A-Za-z_$][\w$]*)"/g);
    for (const [, name] of bare) {
      add('FE-TEMPLATE-REF', file, `事件绑定使用了裸标识符 "${name}"，必须写成 "${name}()"`);
    }

    // FE-TAILWIND-CLASS：禁止使用未被默认 spacing 缩放支持的非标浮点类（例如 p-4.5、m-4.5 等，会导致样式失效为 0）
    const invalidTailwind = content.match(/\b(?:p|m|px|py|pt|pb|pl|pr|gap|w|h)-4\.5\b/g);
    if (invalidTailwind) {
      add('FE-TAILWIND-CLASS', file, `存在无效非标 Tailwind 类名 "${invalidTailwind[0]}"，请使用标准阶梯（如 p-4, p-5）或自定义方括号尺寸`);
    }

    // FE-TAILWIND-SEMANTIC-BG：bg-surface-* / bg-scrim* 必须对应 tailwind.config.js 已注册色阶
    if (rel !== 'tailwind.config.js') {
      for (const [raw, group, rawKey] of content.matchAll(SEMANTIC_BG_RE)) {
        const key = (rawKey || 'default').toLowerCase();
        if (!semanticColors[group].has(key)) {
          add('FE-TAILWIND-SEMANTIC-BG', file, `未注册语义底色类 "${raw}"（${group} 无 "${key}" 色阶，运行时静默透明）`);
        }
      }
    }

    // FE-FLEX-WRAP-NO-SHRINK0：同一元素禁止 flex-wrap 与 shrink-0 并存（未配 w-full/max-w-full 时子项永不收缩）
    for (const [, cls] of content.matchAll(/class\s*=\s*["']([^"']*)["']/g)) {
      if (/\bflex-wrap\b/.test(cls) && /\bshrink-0\b/.test(cls) && !/\bw-full\b/.test(cls) && !/\bmax-w-full\b/.test(cls)) {
        add('FE-FLEX-WRAP-NO-SHRINK0', file, `同一元素的 flex-wrap 与 shrink-0 冲突（"${cls}"），请移除 shrink-0 或补 w-full/max-w-full`);
      }
    }

    // FE-OVERFLOW-CONFLICT：同一 class 属性禁止混用 truncate 与 overflow-(auto|scroll)
    const classMatches = [...content.matchAll(/class\s*=\s*["']([^"']*)["']/g)];
    for (const [, cls] of classMatches) {
      if (/\btruncate\b/.test(cls) && /\boverflow-(?:x-|y-)?(?:auto|scroll)\b/.test(cls)) {
        add('FE-OVERFLOW-CONFLICT', file, `同一元素混用了 truncate 与 overflow-auto/scroll，两者 CSS 冲突导致横向滚动失效`);
      }
      if (/\b(?:list-viewport|modal-list-viewport|card-list-viewport|overflow-y-auto|overflow-y-scroll)\b/.test(cls) && /\boverflow-(?:hidden|y-hidden)\b/.test(cls)) {
        add('FE-SCROLL-VIEWPORT-CONFLICT', file, `同一纵向滚动容器混用了 overflow-hidden/overflow-y-hidden（"${cls}"），会覆盖纵向滚动导致列表无法滑动，请改用 overflow-x-hidden`);
      }
    }

    // FE-FIXED-OVERLAY-MARGIN：fixed inset-0 弹窗/抽屉/全屏层禁止声明非零外边距，且必须具备有效海拔类
    for (const [, cls] of classMatches) {
      if (/\bfixed\b/.test(cls) && /\binset-0\b/.test(cls)) {
        if (/(?:^|\s)!?-?m(?:[trblxy])?-(?!0(?:\s|$))[^\s]+/.test(cls)) {
          add('FE-FIXED-OVERLAY-MARGIN', file, `fixed inset-0 覆盖层禁止声明非零外边距类（"${cls}"），否则会导致顶部/边缘空隙`);
        }
        if (!/\bz-(?:overlay|dropdown|modal|sheet|toast|command)\b/.test(cls)) {
          add('FE-FIXED-OVERLAY-MARGIN', file, `fixed inset-0 覆盖层必须声明有效海拔类 (z-overlay..z-command)`);
        }
      }
    }

    // FE-FULLSCREEN-SCROLL-LOCK：所有全屏覆盖层（isFullscreen + fixed inset-0）必须绑定 data-fullscreen-overlay 锁定宿主滚动条
    if (/\bisFullscreen\b/.test(content) && /\bfixed\b/.test(content) && /\binset-0\b/.test(content)) {
      if (!/data-fullscreen-overlay/.test(content)) {
        add('FE-FULLSCREEN-SCROLL-LOCK', file, '全屏覆盖层必须绑定 :data-fullscreen-overlay="isFullscreen ? \'true\' : undefined" 以隐藏宿主全局滚动条');
      }
    }

    // FE-THEME-NO-RAW-BG-WHITE：禁止在暗黑主题下使用裸 bg-white（必须使用 .panel 或半透明指示如 bg-white/5）
    for (const [, cls] of classMatches) {
      if (/\bbg-white\b(?!\/)/.test(cls)) {
        add('FE-THEME-NO-RAW-BG-WHITE', file, `禁止使用裸 "bg-white"，请使用系统统一的 ".panel" 或透明指示类（如 bg-white/5）`);
      }
    }

    // 针对 Vue 组件 template: `...` 的静态模板检查
    const tplMatch = content.match(/template:\s*`([\s\S]*?)`/);
    if (tplMatch) {
      const tpl = tplMatch[1];

      // FE-TEMPLATE-STRING-ESCAPES：禁止在动态属性单引号内直接使用 \n 换行符（会被反引号解析为真实换行导致 Vue 编译器 Function 语法错误）
      if (/:[\w-]+\s*=\s*["'][^"']*'[^']*\n[^']*'[^"']*["']/.test(tpl)) {
        add('FE-TEMPLATE-STRING-ESCAPES', file, '动态属性内禁止直接使用未保护的真实换行符，反引号解析后将破坏 Vue 编译为 Function 时的语法解析');
      }

      // FE-TEMPLATE-WINDOW：模板禁止直接访问全局 window.*
      if (/\{\{[^}]*\bwindow\./.test(tpl) || /:[\w-]+\s*=\s*["'][^"']*\bwindow\./.test(tpl)) {
        add('FE-TEMPLATE-WINDOW', file, 'Vue 模板中禁止直接访问 window.*（Vue 模板沙箱无全局 window，运行时报错），请在 setup 中暴露');
      }

      // FE-TEMPLATE-VALUE-REF：模板禁止显式访问 setup 暴露变量的 .value（模板自动解包）
      const setupReturnMatch = content.match(/return\s*\{([\s\S]*?)\};?\s*\},?\s*(?:template|mounted)/);
      if (setupReturnMatch) {
        const returnedVars = setupReturnMatch[1]
          .split(',')
          .map((s) => s.trim().split(':')[0].trim())
          .filter((s) => /^[a-zA-Z_$][\w$]*$/.test(s) && !['formatTime', 'formatBytes', 'formatBps', 'formatDuration'].includes(s));

        if (returnedVars.length) {
          const varPattern = new RegExp(`\\b(${returnedVars.join('|')})\\.value\\b`);
          const valMatch = tpl.match(varPattern);
          if (valMatch) {
            add('FE-TEMPLATE-VALUE-REF', file, `模板中错误访问了 ref/computed 的 .value（"${valMatch[0]}"），Vue 模板已自动解包`);
          }
        }
      }

      // FE-TEMPLATE-TAG-BALANCE：Vue 组件模板关键标签必须开闭平衡
      const checkTags = ['div', 'table', 'thead', 'tbody', 'section', 'aside'];
      for (const tag of checkTags) {
        const openRegex = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
        const closeRegex = new RegExp(`</${tag}>`, 'gi');
        const opens = (tpl.match(openRegex) || []).length;
        const closes = (tpl.match(closeRegex) || []).length;
        if (opens !== closes) {
          add('FE-TEMPLATE-TAG-BALANCE', file, `<${tag}> 标签不平衡: ${opens} 处开启 vs ${closes} 处闭合，可能导致 DOM 树结构异常`);
        }
      }

      // FE-VUE-TEMPLATE-BINDING：模板标识符必须来自 props/setup() 返回/composable 展开/v-for 局部变量
      {
        const available = collectPropsAndComponents(content);
        for (const key of collectComponentSetupKeys(content, file, vueKeyCache)) available.add(key);
        const unbound = collectVueTemplateUnboundIdentifiers(tpl, available);
        if (unbound.size > 0) {
          add('FE-VUE-TEMPLATE-BINDING', file, `模板引用了未从 props/setup() 暴露的标识符 "${[...unbound].slice(0, 6).join(', ')}"（运行时渲染为 undefined 导致白屏/异常）`);
        }
      }

      // FE-THEME-FORM-CONTROL-DARK：所有表单输入控件（input/select/textarea）必须显式具备暗黑主题类名或暗色底色，严禁回退至白底默认样式
      const formControls = extractFormControls(tpl);
      for (const ctrl of formControls) {
        const typeMatch = ctrl.attrs.match(/\btype\s*=\s*['"]([^'"]+)['"]/i);
        const type = typeMatch ? typeMatch[1].toLowerCase() : (ctrl.tag === 'input' ? 'text' : ctrl.tag);
        if (['checkbox', 'radio', 'file', 'hidden', 'button', 'submit', 'range'].includes(type)) continue;

        const classMatch = ctrl.attrs.match(/\bclass\s*=\s*['"]([^'"]+)['"]/i);
        const cls = classMatch ? classMatch[1] : '';

        const hasInputClass = /(?:^|\s)(input|input-base|select)(?:$|\s)/.test(cls);
        // 设计令牌化后，暗色底只能来自语义表面令牌；旧 bg-slate-*/bg-cyber-* 已随 Clean-Break 移除。
        const hasDarkBg = /\bbg-surface-(0|1|2|3|4)\b/.test(cls) ||
                          /\bbg-transparent\b/.test(cls) ||
                          /\bbg-\[#0[0-9a-fA-F]{5}\]/.test(cls);

        if (!hasInputClass && !hasDarkBg) {
          add(
            'FE-THEME-FORM-CONTROL-DARK',
            file,
            `<${ctrl.tag} type="${type}"> 缺少系统主题类名（.input 或 bg-surface-*），会导致浏览器回退为刺眼白底默认样式`
          );
        }
      }

      // FE-TOOLBAR-OVERFLOW-SAFETY：工具栏与容器防溢出安全门禁
      // 1. 核心行动入口（btn-primary，新建/导入/创建/添加）严禁直接置于 overflow-x-auto 的横向截断容器内
      const overflowAutoBlocks = tpl.matchAll(/<([a-z0-9-]+)\b[^>]*?class\s*=\s*["']([^"']*?\boverflow-x-auto\b[^"']*)["'][^>]*>([\s\S]*?)<\/\1>/gi);
      for (const [, , , innerHtml] of overflowAutoBlocks) {
        if (/\bbtn-primary\b/.test(innerHtml) && /\b(?:新建|创建|导入|添加|保存|提交)\b/.test(innerHtml)) {
          add(
            'FE-TOOLBAR-OVERFLOW-SAFETY',
            file,
            '在声明了 "overflow-x-auto" 的横向滚动容器内检测到核心 CTA 按钮（btn-primary）。关键操作按钮严禁置于横向溢出容器内，必须提升至稳定层级，防止被滚动截断吞没'
          );
        }
      }

      // 2. 检查单行 flex 容器元素超载与 shrink-0 死锁（无 flex-wrap 且存在固定宽控件与 shrink-0 超载）
      const flexBlocks = tpl.matchAll(/<div\b[^>]*?class\s*=\s*["']([^"']*?\bflex\b[^"']*?\b(?:flex-nowrap|xl:flex-row)\b[^"']*)["'][^>]*>([\s\S]*?)<\/div>/gi);
      for (const [, cls, innerHtml] of flexBlocks) {
        if (!/\bflex-wrap\b/.test(cls)) {
          const fixedWidthControls = (innerHtml.match(/\bw-(?:24|28|32|36|40|48)\b/g) || []).length;
          const shrinkZeroButtons = (innerHtml.match(/\bshrink-0\b/g) || []).length;
          if (fixedWidthControls >= 4 && shrinkZeroButtons >= 4) {
            add(
              'FE-TOOLBAR-OVERFLOW-SAFETY',
              file,
              `检测到单行工具栏潜在的宽度超载死锁（${fixedWidthControls} 个固定宽控件 + ${shrinkZeroButtons} 个 shrink-0 子项处于单行不可折行容器内），极易在主流屏幕下溢出截断，请采用双层语义解耦或声明 flex-wrap`
            );
          }
        }
      }

      // FE-CONTAINER-HEIGHT-LIMIT：前端列表容器显示门禁（禁止无界无限长度列表，必须有逻辑高度限制或分页切片）
      const templateElements = parseTemplateElements(tpl);
      const forMatches = tpl.matchAll(/<([a-z0-9-]+)\b([^>]*?v-for\s*=\s*["']([^"']+)["'][^>]*)>/gi);
      for (const match of forMatches) {
        const tagName = match[1].toLowerCase();
        const forExpr = match[3];

        // 1. 豁免元素与短静态列表 (不属于长列表容器)
        const isExemptTag = ['option', 'button', 'span', 'label', 'router-link', 'template', 'a', 'kbd'].includes(tagName);
        const isExemptVar = /\b(tabs|groups|options|breadcrumbs|presets|columns|commonPresets|excludeChips|categories|distroOptions|TABS|RANGES|PROCESS_SORTS|QUICK_COMMANDS|EXEC_PRESETS|STATUS_OPTIONS|SOURCE_OPTIONS|PROTOCOL_OPTIONS|NAV_GROUPS|hardware|disks|networks|stages|steps|argumentBindings|artifactRules|fields|toastState\.items|moduleCatalog)\b/i.test(forExpr);
        if (isExemptTag || isExemptVar) continue;

        // 2. 检查数据源是否已接入逻辑数据有界控制 (分页切片 pagedUnits, pagination.pagedItems, slice, 或视图自带分页控制器)
        const isPagedData = /\b(paged\w*|slice\s*\(|pagination\.)/i.test(forExpr);
        const hasPaginationControl = /\b(PaginationBar|pagination-bar)\b/i.test(tpl) ||
          (/\b(page|pageSize)\b/i.test(content) && /\b(total|totalPages)\b/i.test(content));
        if (isPagedData || hasPaginationControl) continue;

        // 3. 按真实 DOM 祖先栈分析宿主容器是否有物理高度约束（替代 1800 字符回溯，防止被兄弟 max-h-* 容器掩盖）
        const matchIdx = match.index;
        const matchedEl = templateElements.find((el) => el.start === matchIdx);
        const isBounded = matchedEl
          ? isElementBoundByAncestor(matchedEl)
          : (() => {
            const snippet = tpl.slice(Math.max(0, matchIdx - 1800), matchIdx + match[0].length);
            return /\b(?:max-h-|h-\[|h-full|h-screen)/.test(snippet)
              || (/\bflex-1\b/.test(snippet) && /\boverflow-(?:y-)?(?:auto|scroll)\b/.test(snippet))
              || /\b(output-block|bounded-list|list-viewport|modal-list-viewport|card-list-viewport)\b/.test(snippet);
          })();

        if (!isBounded) {
          add(
            'FE-CONTAINER-HEIGHT-LIMIT',
            file,
            `列表循环 "${forExpr}" 所在容器未声明逻辑高度限制，且数据未分页。请添加分页适配器 (usePagination) 或添加视口约束类 (如 .list-viewport、max-h-[70vh] overflow-y-auto 或 flex-1 min-h-0)`
          );
        }
      }
    }

    // FE-TERMINAL-SESSION-HEAL：TerminalView 必须具备失效会话自动重置与新建降级机制，防止服务重启后前端卡死
    if (path.basename(file) === 'TerminalView.js') {
      if (!content.includes('API.terminal.sessions') || !content.includes("runtime.sessionId = ''")) {
        add('FE-TERMINAL-SESSION-HEAL', file, 'TerminalView 必须具备失效会话自动重置与新建降级机制，防止服务重启后前端卡死');
      }
    }

    // FE-PLUGIN-DATA-PURITY：PluginsView 必须保证全量事实源纯净性，严禁在全局数据加载时传入响应式过滤参数造成数据冲刷
    if (path.basename(file) === 'PluginsView.js') {
      if (/API\.plugins\.list\s*\(\s*(?:profileTab|searchKeyword)/.test(content)) {
        add(
          'FE-PLUGIN-DATA-PURITY',
          file,
          'PluginsView 全局数据加载函数禁止传递响应式过滤变量（profileTab/searchKeyword），防止增删改查刷新后冲垮统计卡片与分类树事实源'
        );
      }
    }

    // FE-TOKEN-ONLY：视图与组件禁止裸 Hex 与 9/10px 极小字号（必须走设计令牌）
    // design-system/ 与 tailwind.config.js 是令牌定义处，豁免。
    if (rel.startsWith('views/') || rel.startsWith('components/')) {
      const tplOnly = content;
      const hexMatches = tplOnly.match(/#[0-9a-fA-F]{6}\b/g) || [];
      // 允许在手写 style 属性中出现的透明叠加色以外的裸色值全部标记
      if (hexMatches.length > 0) {
        add('FE-TOKEN-ONLY', file, `禁止裸 Hex 色值（${hexMatches.slice(0, 3).join(', ')}），请使用设计令牌或 Tailwind 语义类`);
      }
      const tinyMatches = tplOnly.match(/text-\[(?:9|10)px\]/g) || [];
      if (tinyMatches.length > 0) {
        add('FE-TOKEN-ONLY', file, `禁止 ${tinyMatches[0]} 极小字号（最小 12px），请使用 --text-meta 或 text-xs`);
      }
    }

    // FE-TOKEN-COLOR：颜色只能走设计系统语义令牌。
    // Tailwind 默认调色板（slate/cyan/rose/...）与旧 cyber-*/neon 别名均已移除，
    // 任何残留都意味着颜色绕过了令牌层，深色/亮色主题会失真。
    // 前缀必须覆盖全部可带色的工具类：早期版本漏掉 accent-* / border-l|t|r|b-* / shadow-*，
    // 导致 87 处调色板类长期"合规"。
    if (rel.startsWith('views/') || rel.startsWith('components/') || rel.startsWith('utils/') || rel.startsWith('store/')) {
      const paletteHit = content.match(
        /(?<![\w-])(?:[\w-]+:)*(?:text|bg|border|border-[xytrblse]|ring|ring-offset|from|via|to|divide|placeholder|fill|stroke|outline|decoration|caret|accent|shadow)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d{1,3})?(?![\w-])/
      );
      if (paletteHit) {
        add('FE-TOKEN-COLOR', file, `禁止 Tailwind 默认调色板类（${paletteHit[0]}），请使用语义令牌（fg-* / surface-* / line-* / action* / success / warning / danger / info）`);
      }
      // 纯白/纯黑工具类同样绕过令牌：亮色主题下 text-white 会在浅底上失明，bg-black/* 遮罩不会随主题变化。
      const bwHit = content.match(
        /(?<![\w-])(?:[\w-]+:)*(?:text|bg|border|border-[xytrblse]|ring|from|via|to|divide|placeholder|fill|stroke|outline|decoration|caret|accent|shadow)-(?:white|black)(?:\/\d{1,3})?(?![\w-])/
      );
      if (bwHit) {
        add('FE-TOKEN-COLOR', file, `禁止纯白/纯黑工具类（${bwHit[0]}），请使用 text-fg-* / surface-* / --overlay-scrim 等语义令牌`);
      }
      const legacyHit = content.match(/(?<![\w-])(?:[\w-]+:)*(?:text|bg|border|ring|divide)-(?:cyber-[a-z0-9-]+|neon-soft|neon)(?![\w-])/);
      if (legacyHit) {
        add('FE-TOKEN-COLOR', file, `禁止旧赛博别名（${legacyHit[0]}），请使用语义令牌类`);
      }
      const tinyHit = content.match(/(?<![\w-])text-\[(?:9|10|11)px\](?![\w-])/);
      if (tinyHit) {
        add('FE-TOKEN-COLOR', file, `禁止 ${tinyHit[0]} 极小字号（最小 12px = text-xs）`);
      }
      const arbitraryZ = content.match(/(?<![\w-])z-\[(?:8\d|9\d|100)\](?![\w-])/);
      if (arbitraryZ) {
        add('FE-TOKEN-COLOR', file, `禁止任意层级 ${arbitraryZ[0]}，请使用 --z-* 对应的 .z-* 类`);
      }
      if (/(?<![\w-])transition-all(?![\w-])/.test(content)) {
        add('FE-TOKEN-COLOR', file, '禁止 transition-all，请显式声明过渡属性（background-color/border-color/color/box-shadow）');
      }

      // FE-TOKEN-CONTRAST：语义色文字与自着色底的组合必须保住 4.5:1。
      // 两条独立约束，均由 token-lint 的实算边界推出：
      //   1. 语义色文字禁止再叠不透明度（text-action/70 在亮色 surface-0 只有 3.18，
      //      令牌本身达标，是被 /70 拖垮的）。语义令牌已经按层级调过值，不需要减淡。
      //   2. 语义色底色不得超过 20%：text-action 在 bg-action/25 上亮色仅 4.22，
      //      在 /30 仅 3.89。需要更重的底色时用 text-action-soft（亮色为 theme-800）。
      const opHit = content.match(
        /(?<![\w-])(?:[\w-]+:)*(?:text-(?:fg-primary|fg-secondary|fg-muted|action|action-soft|accent|accent-soft|success|warning|danger|info))\/(?:\d{1,3})(?![\w-])/
      );
      if (opHit) {
        add('FE-TOKEN-CONTRAST', file, `语义色文字禁止叠加不透明度（${opHit[0]}），会跌破 4.5:1；请直接使用既有语义档位`);
      }
      const tintHit = content.match(
        /(?<![\w-])(?:[\w-]+:)*bg-(?:action|accent|success|warning|danger|info)\/(?:[3-9]\d|\d{3,})(?![\w-])/
      );
      if (tintHit) {
        add('FE-TOKEN-CONTRAST', file, `语义色底色不得超过 20%（${tintHit[0]}），深色底上文字无法保持 4.5:1`);
      }
    }

    // FE-PAGE-HEADING：每个路由视图必须有唯一页面标题
    if (rel.startsWith('views/') && rel !== 'views/LoginView.js' && rel !== 'views/CollectionView.js') {
      const hasHeading = /<h1\b/.test(content) || /<PageHeader\b/.test(content);
      if (!hasHeading) {
        add('FE-PAGE-HEADING', file, '视图缺少页面标题（<h1> 或 <PageHeader>），移动端无法建立视觉层级');
      }
    }

    // FE-ARIA-DIALOG：模态/抽屉根节点必须具备 dialog 语义与可访问名称
    if (rel.startsWith('views/') || rel.startsWith('components/')) {
      const tpl = (content.match(/template:\s*`([\s\S]*?)`/) || [])[1] || '';
      const overlays = tpl.match(/<div\b[^>]*class="[^"]*fixed inset-0[^"]*"[^>]*>/g) || [];
      // 全屏容器（不是模态，例如终端全屏）：其根节点的 fixed inset-0 由 :class 动态切换，不算对话框。
      const isFullscreenHost = (tag) => /:\s*class=/.test(tag) && /\bfixed inset-0\b/.test(tag) && !/\bbg-scrim/.test(tag);
      for (const tag of overlays) {
        if (isFullscreenHost(tag)) continue;
        if (!/\brole="dialog"/.test(tag)) {
          add('FE-ARIA-DIALOG', file, '覆盖层根节点缺少 role="dialog"，读屏无法识别模态边界');
          break;
        }
        if (!/\baria-modal="true"/.test(tag)) {
          add('FE-ARIA-DIALOG', file, '覆盖层根节点缺少 aria-modal="true"');
          break;
        }
        if (!/\baria-label(?:ledby)?=/.test(tag)) {
          add('FE-ARIA-DIALOG', file, '覆盖层根节点缺少 aria-label / aria-labelledby，读屏没有可播报的名称');
          break;
        }
      }
    }

    // FE-MODAL-BACKDROP-DISMISS：模态遮罩必须可点击关闭，或显式声明锁定
    // 只读/引导/日志/选择器类弹窗：遮罩绑定 @click.self="closeOnBackdrop && handleClose()"，
    // 由 closeOnBackdrop prop（默认 true）控制是否允许遮罩关闭；
    // 敏感/脏态弹窗：可绑定经脏态保护（!isDirty/!saving）的 handleBackdropClick()，
    // 或直接标注 data-backdrop-dismiss="locked" 表示遮罩永不关闭。
    if (rel.startsWith('components/')) {
      const tpl = (content.match(/template:\s*`([\s\S]*?)`/) || [])[1] || '';
      const overlays = tpl.match(/<div\b[^>]*class="[^"]*fixed inset-0[^"]*"[^>]*>/g) || [];
      for (const tag of overlays) {
        if (!/\brole="dialog"/.test(tag)) continue;
        if (/@click\.self=/.test(tag) || /data-backdrop-dismiss="locked"/.test(tag)) continue;
        add('FE-MODAL-BACKDROP-DISMISS', file,
          '模态遮罩未绑定 @click.self（遮罩点击无法关闭）。只读/引导/日志/选择器类请补 closeOnBackdrop prop 并绑定 @click.self="closeOnBackdrop && handleClose()"；敏感或脏态弹窗请绑定经脏态保护的 handleBackdropClick()，或显式标注 data-backdrop-dismiss="locked"');
        break;
      }
    }

    // FE-LOGO-REUSE：品牌标必须来自 icons.brand，禁止文字块充当 Logo
    if (rel.startsWith('components/')) {
      if (/(?:>(?:\s*)LWT(?:\s*)<)|class="[^"]*brand-word[^"]*">\s*LWT/.test(content)) {
        add('FE-LOGO-REUSE', file, '禁止用 "LWT" 文字块充当 Logo，必须渲染 <AppIcon name="brand">');
      }
    }

    // FE-STYLE-LAYERING：全局样式只能住在 design-system/，业务模块不得定义跨页组件类
    if (rel.startsWith('views/') || rel.startsWith('components/')) {
      const stylesBlock = content.match(/styles:\s*[`'"]([\s\S]*?)[`'"]\s*,?\s*\n/);
      const cssText = stylesBlock ? stylesBlock[1] : '';
      const crossPage = cssText.match(/(?:^|\n)\s*\.(?:btn|input|panel|badge|data-table|nav-link|output-block)\b/);
      if (crossPage) {
        add('FE-STYLE-LAYERING', file, `禁止在业务模块内重定义全局组件类（${crossPage[0].trim()}），请改用 design-system/ 的既有类`);
      }
    }

    // FE-EMPTY-STATE：列表渲染必须有空态分支
    if (rel.startsWith('views/')) {
      const tpl = (content.match(/template:\s*`([\s\S]*?)`/) || [])[1] || '';
      const listLoops = [...tpl.matchAll(/<([a-z0-9-]+)\b[^>]*?v-for\s*=\s*["'][^"']+["'][^>]*>/gi)]
        .filter((m) => !['option', 'span', 'template', 'label', 'kbd'].includes(m[1].toLowerCase()));
      if (listLoops.length > 0 && !/EmptyState|empty-state/.test(tpl)) {
        add('FE-EMPTY-STATE', file, '存在列表渲染但没有空态（EmptyState 组件或 v-if 空数组分支）');
      }
    }

    // FE-ICON-EMOJI：SVG 图标体系建立后，禁止在按钮/链接内用 emoji 充当图标。
    // 覆盖控件内任意层级（含子 span 与 mustache 字符串），不再只匹配紧贴开标签的字符。
    if (rel.startsWith('views/') || rel.startsWith('components/')) {
      const templateOnly = (content.match(/template:\s*`([\s\S]*?)`/) || [])[1] || '';
      const controlRe = /<(button|a|router-link)\b[^>]*>([\s\S]*?)<\/\1>/gi;
      for (let m; (m = controlRe.exec(templateOnly));) {
        const emoji = m[2].match(/[\u{1F300}-\u{1FAFF}\u{2190}-\u{21FF}\u{2300}-\u{23FF}\u{25A0}-\u{25FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{2705}\u{274C}]/u);
        if (emoji) {
          add('FE-ICON-EMOJI', file, `按钮内禁止用 emoji 充当图标（${emoji[0]}），请改用 <AppIcon>`);
          break;
        }
      }
    }

    // FE-FILE-SIZE-LIMIT：单文件代码行数与单一职责门禁
    const lineCount = content.split(/\r?\n/).length;
    if (rel.startsWith('views/')) {
      if (lineCount > 2000) {
        add('FE-FILE-SIZE-LIMIT', file, `视图组件行数 (${lineCount}) 超过上限 2000 行，请抽离子组件或 composable 逻辑`);
      }
    } else {
      if (lineCount > 400) {
        add('FE-FILE-SIZE-LIMIT', file, `非视图模块行数 (${lineCount}) 超过上限 400 行，请拆分为单一职责子模块`);
      }
    }
  }
}

// FE-KEEPALIVE-ROUTE：工作台关闭返回插件中心时必须命中 KeepAlive 缓存，
// 否则整页重建会丢失筛选、搜索与滚动位置（AppLayout 渲染 <KeepAlive> + 路由 meta.keepAlive 缺一不可）。
const appLayoutFile = path.join(appDir, 'components', 'AppLayout.js');
if (fs.existsSync(appLayoutFile) && !/<keep-?alive\b/i.test(fs.readFileSync(appLayoutFile, 'utf8'))) {
  add('FE-KEEPALIVE-ROUTE', appLayoutFile, 'AppLayout 必须渲染 <KeepAlive>，否则 keepAlive 路由无法缓存，返回插件页会整页重刷');
}
const routerFile = [path.join(appDir, 'router.js'), path.join(appDir, 'router', 'index.js')].find((file) => fs.existsSync(file));
if (routerFile) {
  const routerContent = fs.readFileSync(routerFile, 'utf8');
  const pluginsIndex = routerContent.search(/path\s*:\s*["']\/plugins["']/);
  if (pluginsIndex === -1) {
    add('FE-KEEPALIVE-ROUTE', routerFile, '路由表缺少 /plugins 路由声明');
  } else {
    // 路由对象可能跨多行：截到下一条 path 声明为止，避免读到相邻路由的配置。
    const rest = routerContent.slice(pluginsIndex);
    const nextRoute = rest.slice(1).search(/path\s*:\s*["']/);
    const routeBlock = nextRoute === -1 ? rest : rest.slice(0, nextRoute + 1);
    if (!/\bkeepAlive\s*:\s*true\b/.test(routeBlock)) {
      add('FE-KEEPALIVE-ROUTE', routerFile, '/plugins 路由必须声明 meta.keepAlive: true，防止工作台返回插件页时整页重刷');
    }
  }
}

for (const file of files) {
  if (!file.endsWith('.js')) continue;
  const rel = path.relative(appDir, file).replace(/\\/g, '/');
  if (!rel.startsWith('components/') && !rel.startsWith('views/')) continue;
  const content = fs.readFileSync(file, 'utf8');

  // FE-IFRAME-DRAG-GUARD：同一文件既有 iframe 又有浮层拖拽事件时，
  // iframe 会吞掉 pointer 事件导致拖拽卡死，必须给 <iframe> 绑定 pointer-events-none。
  if (/<iframe\b/i.test(content) && /@pointerdown\b|useFloatingDrag\b/.test(content)) {
    for (const [tag] of content.matchAll(/<iframe\b[^>]*>/gi)) {
      if (!/pointer-events-none/.test(tag)) {
        add('FE-IFRAME-DRAG-GUARD', file, '<iframe> 未绑定 pointer-events-none，iframe 会吞掉拖拽的 pointer 事件导致浮层卡死');
        break;
      }
    }
  }

  // FE-POPOVER-TELEPORT：含定位面板的 *Popover.js 必须 Teleport 到 body，
  // 否则祖先 overflow-hidden 会在窄屏裁切浮层。
  if (path.basename(file).endsWith('Popover.js') && /\bfixed\b|\babsolute\b/.test(content)
    && !/<teleport\s+to\s*=\s*["']body["']/i.test(content)) {
    add('FE-POPOVER-TELEPORT', file, 'Popover 面板使用了 fixed/absolute 定位但未 <Teleport to="body">，会被祖先 overflow-hidden 裁切');
  }

  // FE-IFRAME-MSG-SOURCE：插件 iframe 的 message 监听必须集中在 usePluginIframeBridge，
  // 由它统一校验 event.source 与失活态；裸注册会接受同页任意 frame 伪造的消息。
  if (/window\.addEventListener\s*\(\s*['"]message['"]/.test(content)
    && !/usePluginIframeBridge/.test(content)) {
    add('FE-IFRAME-MSG-SOURCE', file,
      '禁止在此裸注册 window.addEventListener("message")，必须使用 composables/usePluginIframeBridge.js 统一校验 event.source 与 isActiveRef');
  }
}

// FE-API-METHOD：以前端 config 为调用点索引、后端 mapper 为契约，防止 GET 默认值误调写接口。
const configFile = path.join(__dirname, 'app', 'config.js');
const mapperFile = path.join(__dirname, '..', 'MinimalApi', 'EndpointsMapper.g.cs');
try {
  const api = loadApiConfig(configFile);
  const backendRoutes = loadBackendRouteTable(mapperFile);

  for (const file of files) {
    if (!file.endsWith('.js') || path.relative(appDir, file).replace(/\\/g, '/') === 'api/client.js') continue;
    const content = fs.readFileSync(file, 'utf8');
    const callPattern = /\b(httpUpload|httpDownload|httpGet|httpPost|http)\s*\(/g;
    let callMatch;
    while ((callMatch = callPattern.exec(content))) {
      const openParen = callMatch.index + callMatch[0].length - 1;
      const endParen = findCallEnd(content, openParen);
      if (endParen === -1) continue;

      const call = content.slice(callMatch.index, endParen + 1);
      const apiExpression = call.slice(callMatch[0].length).match(/^API\.[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/);
      if (!apiExpression) continue;

      const configuredPath = resolveApiPath(api, apiExpression[0]);
      if (!configuredPath) {
        add('FE-API-METHOD', file, `无法解析 API 路径：${apiExpression[0]}`);
        continue;
      }

      const explicitMethod = call.match(/\bmethod\s*:\s*(['"])([A-Za-z]+)\1/)?.[2];
      const callee = callMatch[1];
      const actualMethod = callee === 'httpUpload' || callee === 'httpPost'
        ? 'POST'
        : callee === 'httpDownload' || callee === 'httpGet'
          ? 'GET'
          : (explicitMethod || 'GET').toUpperCase();
      const route = normalizeRoute(configuredPath);
      const allowedMethods = backendRoutes.get(route);

      if (!allowedMethods) {
        add('FE-API-METHOD', file, `${configuredPath} 在后端路由表中不存在`);
      } else if (!allowedMethods.has(actualMethod)) {
        add('FE-API-METHOD', file, `${actualMethod} ${configuredPath} 不匹配后端 ${[...allowedMethods].sort().join('/')} ${configuredPath}`);
      } else if (allowedMethods.size > 1 && !explicitMethod && callee === 'http') {
        add('FE-API-METHOD', file, `${configuredPath} 支持多个方法（${[...allowedMethods].sort().join('/')}），必须显式声明 method`);
      }
    }
  }
} catch (error) {
  add('FE-API-METHOD', configFile, `契约检查失败：${error.message}`);
}

// FE-CRLF-FORBIDDEN：前端源码严禁包含 \r (CRLF)，防止 Windows 检出污染跨平台静态资产与脚本。
for (const file of files) {
  const buf = fs.readFileSync(file);
  if (buf.includes(0x0d)) {
    add('FE-CRLF-FORBIDDEN', file, '文件包含 CRLF(\\r\\n) 换行符，必须规范为 Unix LF(\\n)');
  }
}

// FE-DISTRO-CMD-INTEGRITY：插件依赖安装指引必须严格区分 Linux 发行版包管理器，严禁 Alpine 混入 apt、Debian 混入 apk，且 .NET 必须与 net10 对齐。
const installGuideModalFile = path.join(__dirname, 'app', 'components', 'plugins', 'PluginInstallGuideModal.js');
if (fs.existsSync(installGuideModalFile)) {
  const content = fs.readFileSync(installGuideModalFile, 'utf8');
  const match = content.match(/const RUNTIME_DEFAULT_COMMANDS\s*=\s*(\{[\s\S]*?\n\};)/);
  if (match) {
    try {
      const fn = new Function(`return ${match[1]}`);
      const commands = fn();
      for (const [rtKey, distroMap] of Object.entries(commands)) {
        if (distroMap.alpine && (distroMap.alpine.includes('apt ') || distroMap.alpine.includes('apt-get '))) {
          add('FE-DISTRO-CMD-INTEGRITY', installGuideModalFile, `运行时 ${rtKey} 的 alpine 命令误用 apt：${distroMap.alpine}`);
        }
        if (distroMap.debian && distroMap.debian.includes('apk add')) {
          add('FE-DISTRO-CMD-INTEGRITY', installGuideModalFile, `运行时 ${rtKey} 的 debian 命令误用 apk：${distroMap.debian}`);
        }
        if (distroMap.rhel && (distroMap.rhel.includes('apk ') || distroMap.rhel.includes('apt '))) {
          add('FE-DISTRO-CMD-INTEGRITY', installGuideModalFile, `运行时 ${rtKey} 的 rhel 命令误用 apk/apt：${distroMap.rhel}`);
        }
      }
      if (commands[2]) {
        if (!commands[2].alpine?.includes('10') || !commands[2].debian?.includes('10')) {
          add('FE-DISTRO-CMD-INTEGRITY', installGuideModalFile, '.NET SDK 安装指引必须指向 .NET 10，严禁回退为 net8');
        }
      }
    } catch (e) {
      add('FE-DISTRO-CMD-INTEGRITY', installGuideModalFile, `解析 RUNTIME_DEFAULT_COMMANDS 失败：${e.message}`);
    }
  }
}

// FE-MCP-BRIDGE-ACTION-URL-PURITY：MCP Bridge 内嵌控制台严禁在 apiCall 首参拼接 ? 造成多问号畸变
const mcpBridgeHtmlFile = path.resolve(__dirname, '../../../../plugins/mcp-bridge/internal/web/index.html');
if (fs.existsSync(mcpBridgeHtmlFile)) {
  const mcpHtml = fs.readFileSync(mcpBridgeHtmlFile, 'utf8');
  const dirtyCallMatch = mcpHtml.match(/apiCall\(\s*['"][^'"]*?\?[^'"]*?['"]/g);
  if (dirtyCallMatch) {
    for (const matchStr of dirtyCallMatch) {
      add('FE-MCP-BRIDGE-ACTION-URL-PURITY', mcpBridgeHtmlFile, `apiCall 首参包含 '?' 畸变 URL 拼接：${matchStr}，必须使用第三参 queryParams 传递`);
    }
  }
}

// FE-PLUGIN-GATEWAY-FALLBACK：禁止在业务组件中直接读取未经兜底的 plugin.gatewayUrl，必须统一使用 PluginUrlResolver
for (const file of files) {
  if (!file.endsWith('.js')) continue;
  const relPath = path.relative(appDir, file).replace(/\\/g, '/');
  if (relPath === 'utils/pluginUrlResolver.js' || relPath === 'config.js') continue;
  const content = fs.readFileSync(file, 'utf8');
  const codeWithoutComments = content.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '');
  if (/\.gatewayUrl\b/.test(codeWithoutComments)) {
    add('FE-PLUGIN-GATEWAY-FALLBACK', file, '禁止直接读取 .gatewayUrl，必须使用 PluginUrlResolver 解析与自动降级');
  }
}

// FE-NO-HARDCODED-NETWORK-MOCK：禁止在生产视图代码中硬编码私网 IP 或测试伪数据（如 10.0.3.15），所有网络运行时元数据必须由后端 API 动态驱动
const FORBIDDEN_MOCK_IPS = [
  /10\.0\.3\.15/,
  /192\.168\.1\.100/
];
const lxcUiDir = path.resolve(__dirname, '../../../../plugins/lxc-manager/ui');
if (fs.existsSync(lxcUiDir)) {
  for (const entry of fs.readdirSync(lxcUiDir)) {
    if (/\.(js|html)$/.test(entry)) {
      const filePath = path.join(lxcUiDir, entry);
      const content = fs.readFileSync(filePath, 'utf8');
      for (const pattern of FORBIDDEN_MOCK_IPS) {
        if (pattern.test(content)) {
          add('FE-NO-HARDCODED-NETWORK-MOCK', filePath, `检测到硬编码测试私网伪数据 ${pattern}，必须由后端 Discovery 动态提供`);
        }
      }
    }
  }
}

// PLUGIN-INGRESS-PURPOSE-GATE：同时声明静态 ui.entry（非 "web"）与根 "/" HTTP 反代路由的插件清单，
// 必须显式声明该路由的 purpose("web" | "api")，禁止隐式歧义路由导致「访问微服务」按钮死链。
const pluginsRoot = path.resolve(__dirname, '../../../plugins');
if (!fs.existsSync(pluginsRoot)) {
  errors.push(`PLUGIN-GATE-CONFIG: pluginsRoot 不存在 (${pluginsRoot})`);
} else {
  for (const entry of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestFile = path.join(pluginsRoot, entry.name, 'plugin.json');
    if (!fs.existsSync(manifestFile)) continue;
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch (e) {
      add('PLUGIN-INGRESS-PURPOSE-GATE', manifestFile, `plugin.json 解析失败：${e.message}`);
      continue;
    }
    const uiEntry = manifest.ui && manifest.ui.entry;
    if (!uiEntry || uiEntry === 'web') continue;
    const routes = (manifest.ingress && Array.isArray(manifest.ingress.routes)) ? manifest.ingress.routes : [];
    for (const route of routes) {
      const routePath = route.match && route.match.path;
      const mode = route.transport && typeof route.transport.mode === 'string' ? route.transport.mode.toLowerCase() : '';
      if (routePath !== '/' || (mode !== 'http_reverse_proxy' && mode !== 'subpath_proxy')) continue;
      const purpose = typeof route.purpose === 'string' ? route.purpose.toLowerCase() : '';
      if (purpose !== 'web' && purpose !== 'api') {
        add('PLUGIN-INGRESS-PURPOSE-GATE', manifestFile,
          `路由 ${route.name || '(unnamed)'} 的 match.path="/" HTTP 反代必须显式声明 purpose: "web" 或 "api"`);
      }
    }
  }
}

// PLUGIN-WEBVIEW-RELATIVE-API-GATE：声明了根 "/" purpose="web" subpath_proxy/http_reverse_proxy 路由、
// 且 UI 使用相对 API 路径（./api/ 或 api("api/..."）的插件，禁止将 ui.entry 设为静态文件路径（如 ui/index.html），
// 否则 PluginUrlResolver 会加载 /api/Plugins/<id>/assets/index.html 导致全部相对 API 请求 HTTP 404。
if (fs.existsSync(pluginsRoot)) {
  for (const entry of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
    const manifestFile = path.join(pluginsRoot, entry.name, 'plugin.json');
    if (!fs.existsSync(manifestFile)) continue;
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { continue; }
    const uiEntry = manifest.ui && (manifest.ui.entry || manifest.ui.entryFile);
    if (!uiEntry || uiEntry === 'web') continue;
    const routes = (manifest.ingress && manifest.ingress.enabled && Array.isArray(manifest.ingress.routes))
      ? manifest.ingress.routes : [];
    const hasWebRootProxy = routes.some((route) => {
      const rp = route.match && route.match.path;
      const mode = route.transport && typeof route.transport.mode === 'string' ? route.transport.mode.toLowerCase() : '';
      const purpose = typeof route.purpose === 'string' ? route.purpose.toLowerCase() : '';
      return (rp === '/' || rp === '') && (mode === 'subpath_proxy' || mode === 'http_reverse_proxy') && purpose === 'web';
    });
    if (!hasWebRootProxy) continue;
    const uiDir = path.join(pluginsRoot, entry.name, 'ui');
    if (!fs.existsSync(uiDir)) continue;
    let relApiHit = null;
    for (const f of fs.readdirSync(uiDir)) {
      if (!/\.(js|mjs|html)$/i.test(f)) continue;
      const txt = fs.readFileSync(path.join(uiDir, f), 'utf8');
      const hasAssetsFallback = /\/api\/Plugins\/[^/]+\/assets\//i.test(txt);
      if (!hasAssetsFallback && (/["'`]\.\/api\//.test(txt) || /\b(?:fetch|api)\(\s*["'`]api\//.test(txt))) {
        relApiHit = f;
        break;
      }
    }
    if (relApiHit) {
      add('PLUGIN-WEBVIEW-RELATIVE-API-GATE', manifestFile,
        `ui.entry="${uiEntry}" 会经由静态资产路由加载，但 ui/${relApiHit} 使用了相对 API 路径且无 assets 路径兜底；请将 ui.entry 改为 "web" 以走 /plugins/${entry.name}/ 反代`);
    }
  }
}

// PLUGIN-CONTAINER-DEP-DOCKERFILE-GATE：非 demo 插件在 plugin.json 中声明的 scope="container" && required=true
// 二进制依赖，必须在 Dockerfile.prodfordev 中存在对应安装或基础镜像提供声明，防止底座遗漏导致运行期 MissingDependency (state=8)。
const prodfordevDockerfile = path.resolve(__dirname, '../../../Dockerfile.prodfordev');
if (fs.existsSync(pluginsRoot) && fs.existsSync(prodfordevDockerfile)) {
  const dfContent = fs.readFileSync(prodfordevDockerfile, 'utf8');
  const DEP_DOCKERFILE_PATTERNS = {
    bash: /\bbash\b/,
    node: /\bnode\b|NODE_VERSION/,
    caddy: /\bcaddy\b/,
    python3: /\bpython3\b/,
    docker: /\bdocker(?:\.io|-cli|-\$\{DOCKER_CLI_VERSION\})/,
    ss: /\biproute2\b/,
    who: /FROM\s+mcr\.microsoft\.com\/dotnet\/aspnet/i, // Ubuntu coreutils 内置
  };
  for (const entry of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_') || entry.name.startsWith('demo-')) continue;
    const manifestFile = path.join(pluginsRoot, entry.name, 'plugin.json');
    if (!fs.existsSync(manifestFile)) continue;
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { continue; }
    const deps = Array.isArray(manifest.dependencies) ? manifest.dependencies : [];
    for (const dep of deps) {
      if (!dep || !dep.required) continue;
      const scope = String(dep.scope || 'container').toLowerCase();
      if (scope !== 'container') continue;
      const cmd = String((dep.probe && dep.probe.command) || dep.id || '').trim();
      if (!cmd) continue;
      const pat = DEP_DOCKERFILE_PATTERNS[cmd] || new RegExp(`\\b${cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
      if (!pat.test(dfContent)) {
        add('PLUGIN-CONTAINER-DEP-DOCKERFILE-GATE', manifestFile,
          `声明了容器必需二进制依赖 "${cmd}"，但 Dockerfile.prodfordev 未检测到对应安装声明，易导致容器内 state=8 (MissingDependency)`);
      }
    }
  }
}

// FE-MOBILE-TOOLBAR-COLLAPSE：移动端顶部工具操作栏不得多层堆叠，
// 必须提供单行折叠/收起入口（含 aria-expanded / aria-controls），极简单行页精准豁免。
const MOBILE_TOOLBAR_EXEMPT = {
  'views/DashboardView.js': '2×2 紧凑 KPI 卡片，无多层操作工具栏',
  'views/SystemStatusView.js': '2×2 紧凑 KPI 卡片，无多层操作工具栏',
  'views/ServicesView.js': '顶部仅 lg:hidden 单行 Tab 条，无多层操作工具栏',
  'views/LoginView.js': '单卡片极简登录页，无多层操作工具栏',
  'views/WorkbenchView.js': '嵌入式插件工作台工具条已具备 collapsed 折叠/沉浸展开状态机',
};
for (const file of files) {
  if (!file.endsWith('.js')) continue;
  const rel = path.relative(appDir, file).replace(/\\/g, '/');
  if (!rel.startsWith('views/')) continue;
  const content = fs.readFileSync(file, 'utf8');
  const rawTpl = (content.match(/template:\s*`([\s\S]*?)`/) || [])[1] || '';
  const tpl = rawTpl.replace(/<!--[\s\S]*?-->/g, '');
  if (!tpl || MOBILE_TOOLBAR_EXEMPT[rel]) continue;
  const firstTable = tpl.indexOf('<table');
  const firstVFor = tpl.indexOf('v-for=');
  const cuts = [firstTable, firstVFor].filter((i) => i >= 0);
  const top = cuts.length ? tpl.slice(0, Math.min(...cuts)) : tpl;
  const hasAside = /<aside\b/.test(top);
  const statGrid = /class="[^"]*\bgrid\b[^"]*grid-cols-[^"]*"/.test(top)
    && (top.match(/class="[^"]*\bpanel\b[^"]*p-/g) || []).length >= 3;
  const controlCount = (top.match(/<(?:button|select|input|textarea)\b/g) || []).length;
  const panelControls = /<div[^>]*class="[^"]*\bpanel\b[^"]*"[\s\S]*?<(?:select|input)\b/.test(top)
    || (top.match(/<button\b/g) || []).length >= 3;
  const risk = hasAside || statGrid || controlCount >= 4 || panelControls;
  if (!risk) continue;
  const hasCollapse = /(?:sm|md|lg):hidden/.test(tpl)
    && /:?aria-expanded=/.test(tpl)
    && /aria-controls=/.test(tpl);
  if (!hasCollapse) {
    add('FE-MOBILE-TOOLBAR-COLLAPSE', file,
      '顶部工具操作栏在移动端存在多层堆叠风险，但缺少单行折叠/收起入口（(sm|md|lg):hidden + aria-expanded + aria-controls）');
  }
}

// FE-MOBILE-NO-HSCROLL-TABLE：宽表格（min-w >= 24rem）桌面端必须 hidden md/lg:block，
// 同时提供 md/lg:hidden 卡片/列表替代，阻断裸露横向滚动大表。
for (const file of files) {
  if (!file.endsWith('.js')) continue;
  const rel = path.relative(appDir, file).replace(/\\/g, '/');
  if (!rel.startsWith('views/') && !rel.startsWith('components/')) continue;
  const content = fs.readFileSync(file, 'utf8');
  const rawTpl = (content.match(/template:\s*`([\s\S]*?)`/) || [])[1] || '';
  const tpl = rawTpl.replace(/<!--[\s\S]*?-->/g, '');
  if (!tpl) continue;
  const tableRe = /<table\b[^>]*>/gi;
  let match;
  let flagged = false;
  while ((match = tableRe.exec(tpl))) {
    const tag = match[0];
    const minW = tag.match(/min-w-\[(\d+(?:\.\d+)?)rem\]/);
    if (!minW || parseFloat(minW[1]) < 24) continue;
    const before = tpl.slice(Math.max(0, match.index - 500), match.index);
    const hiddenTable = /hidden\s+(?:sm|md|lg):table/.test(tag)
      || /hidden\s+(?:md|lg):(?:block|flex|grid)/.test(before);
    if (!hiddenTable) {
      add('FE-MOBILE-NO-HSCROLL-TABLE', file,
        '宽表格 min-w >= 24rem 未在移动端隐藏（需外层 hidden md:block 或 table hidden md:table）');
      flagged = true;
      break;
    }
  }
  if (flagged) continue;
  const hasWide = [...tpl.matchAll(/<table\b[^>]*>/gi)].some((m) => {
    const w = m[0].match(/min-w-\[(\d+(?:\.\d+)?)rem\]/);
    return w && parseFloat(w[1]) >= 24;
  });
  if (!hasWide) continue;
  const hasMobileFallback = /data-testid="[^"]*mobile-list"/.test(tpl)
    || /(?:sm|md|lg):hidden[^>]*>[\s\S]{0,500}?v-for=/.test(tpl)
    || /<div[^>]*v-for=[^>]*class="[^"]*(?:sm|md|lg):hidden/.test(tpl);
  if (!hasMobileFallback) {
    add('FE-MOBILE-NO-HSCROLL-TABLE', file,
      '宽表格缺少移动端无横向滚动卡片/列表替代（需 md/lg:hidden + v-for 列表）');
  }
}

// FE-MOBILE-VIEWPORT-FILL：防止移动端列表/终端容器被静态 70vh 或手写 pb-36 截短留下底部大片黑边
{
  const compCss = fs.readFileSync(path.join(appDir, 'design-system/components.css'), 'utf8');
  const shellCss = fs.readFileSync(path.join(appDir, 'design-system/shell.css'), 'utf8');
  if (!/@media\s*\(max-width:\s*767px\)[\s\S]*?\.list-viewport\s*\{[\s\S]*?max-height:\s*calc\([\s\S]*?100dvh[\s\S]*?--nav-height[\s\S]*?--tabbar-height/.test(compCss)) {
    add('FE-MOBILE-VIEWPORT-FILL', 'design-system/components.css',
      '移动端 .list-viewport 必须按 100dvh 与 --nav-height/--tabbar-height 动态计算 max-height，避免底部大片空白');
  }
  if (!/\.terminal-stage-mobile\s*\{[\s\S]*?100dvh[\s\S]*?--kb-bar-height/.test(shellCss)) {
    add('FE-MOBILE-VIEWPORT-FILL', 'design-system/shell.css',
      '.terminal-stage-mobile 必须按 100dvh 与 --kb-bar-height 动态计算高度');
  }
  for (const full of files) {
    const file = path.relative(appDir, full).replace(/\\/g, '/');
    if (!/^(?:views|components)\/.*\.js$/.test(file)) continue;
    const src = fs.readFileSync(full, 'utf8');
    if (/class="[^"]*\blist-viewport\b[^"]*\bpb-(?:2[48]|3[26]|4[048])\b|class="[^"]*\bpb-(?:2[48]|3[26]|4[048])\b[^"]*\blist-viewport\b/.test(src)) {
      add('FE-MOBILE-VIEWPORT-FILL', file,
        '.list-viewport 禁止手写过大底部内边距（pb-24..48），应统一由 design-system/components.css 控制');
    }
  }
}

// 基线比对
const baseline = readBaseline();
const baselineSet = new Set();
for (const [rule, entries] of Object.entries(baseline)) {
  for (const entry of entries) baselineSet.add(`${rule}|${entry}`);
}
const fresh = violations.filter((v) => !baselineSet.has(`${v.rule}|${v.file}:${v.detail}`));
const unusedBaseline = [...baselineSet].filter((key) => {
  const [rule, rest] = key.split('|');
  const idx = rest.lastIndexOf(':');
  return !violations.some((v) => v.rule === rule && `${v.file}:${v.detail}` === rest);
});

console.log(`前端架构门禁：扫描 ${files.length} 个文件`);
for (const v of fresh) {
  console.error(`  [${v.rule}] ${v.file} — ${v.detail}`);
}
if (fresh.length > 0) {
  console.error(`\n❌ 前端门禁失败：${fresh.length} 个新违规。修复依赖，不得扩充基线。`);
  process.exit(1);
}
if (unusedBaseline.length > 0) {
  console.warn(`⚠ 基线中 ${unusedBaseline.length} 条已失效，请从 frontend-gate-baseline.json 删除（基线只减不增）：`);
  for (const key of unusedBaseline) console.warn(`   - ${key}`);
}
// 行为门禁不加入静态扫描基线：测试失败、缺失或超时均阻止通过。
// 在 2~4 vCPU 远端构建机/CI 环境下单组 node --test 可能略超 30s，统一提升默认预算并支持环境变量覆盖。
const GATE_SUBTEST_TIMEOUT_MS = Math.max(30000, Number(process.env.LWT_GATE_TIMEOUT_MS) || 90000);
const easyTierTests = path.resolve(__dirname, '../../../tests/frontend/easytier-static-ip.test.mjs');
const easyTierResult = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', easyTierTests], {
  encoding: 'utf8',
  timeout: GATE_SUBTEST_TIMEOUT_MS,
  windowsHide: true,
});
if (easyTierResult.error || easyTierResult.status !== 0) {
  console.error('[FE-EASYTIER-IP-MODE] EasyTier 静态 IPv4 / DHCP 行为门禁失败');
  if (easyTierResult.stdout) console.error(easyTierResult.stdout);
  if (easyTierResult.stderr) console.error(easyTierResult.stderr);
  if (easyTierResult.error) console.error(easyTierResult.error.message);
  process.exit(1);
}
console.log('✅ FE-EASYTIER-IP-MODE：EasyTier 静态 IPv4 / DHCP 行为门禁通过');
const refreshTests = path.resolve(__dirname, '../../../tests/frontend/easytier-refresh-safety.test.mjs');
const refreshResult = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', refreshTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (refreshResult.error || refreshResult.status !== 0) {
  console.error('[FE-EASYTIER-REFRESH] EasyTier 轮询并发行为门禁失败');
  console.error(refreshResult.stdout || refreshResult.stderr || refreshResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-EASYTIER-REFRESH：EasyTier 单次在途轮询行为门禁通过');
const apiSigTests = path.resolve(__dirname, '../../../tests/frontend/api-signatures-and-callability.test.mjs');
const apiSigResult = spawnSync(process.execPath, ['--test', apiSigTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (apiSigResult.error || apiSigResult.status !== 0) {
  console.error('[FE-API-SIGNATURE] API 签名与 callable 契约行为门禁失败');
  console.error(apiSigResult.stdout || apiSigResult.stderr || apiSigResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-API-SIGNATURE：API 签名与 callable 契约行为门禁通过');
const apiClientShapeTests = path.resolve(__dirname, '../../../tests/frontend/api-client-shape.test.mjs');
const apiClientShapeResult = spawnSync(process.execPath, ['--test', apiClientShapeTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (apiClientShapeResult.error || apiClientShapeResult.status !== 0) {
  console.error('[FE-API-CLIENT-SHAPE] API 客户端调用形状（禁止 http.get/post 等）行为门禁失败');
  console.error(apiClientShapeResult.stdout || apiClientShapeResult.stderr || apiClientShapeResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-API-CLIENT-SHAPE：API 客户端调用形状与信封契约行为门禁通过');
const esmIntegrityTests = path.resolve(__dirname, '../../../tests/frontend/esm-import-integrity.test.mjs');
const esmIntegrityResult = spawnSync(process.execPath, ['--test', esmIntegrityTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (esmIntegrityResult.error || esmIntegrityResult.status !== 0) {
  console.error('[FE-IMPORT-EXPORT] ESM 导入导出符号完整性门禁失败');
  console.error(esmIntegrityResult.stdout || esmIntegrityResult.stderr || esmIntegrityResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-IMPORT-EXPORT：ESM 导入导出符号完整性门禁通过');
const containerHeightTests = path.resolve(__dirname, '../../../tests/frontend/container-height-guard.test.mjs');
const containerHeightResult = spawnSync(process.execPath, ['--test', containerHeightTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (containerHeightResult.error || containerHeightResult.status !== 0) {
  console.error('[FE-CONTAINER-HEIGHT-LIMIT] 前端列表容器高度限制行为门禁失败');
  console.error(containerHeightResult.stdout || containerHeightResult.stderr || containerHeightResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-CONTAINER-HEIGHT-LIMIT：前端列表容器逻辑高度限制门禁通过');

const pluginTests = path.resolve(__dirname, '../../../tests/frontend/plugin-filter-and-state-machine.test.mjs');
const pluginResult = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', pluginTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (pluginResult.error || pluginResult.status !== 0) {
  console.error('[FE-PLUGIN-FILTER-FSM] 插件策略过滤、状态机与暗黑主题行为门禁失败');
  console.error(pluginResult.stdout || pluginResult.stderr || pluginResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-PLUGIN-FILTER-FSM：插件策略过滤、状态机与暗黑主题门禁通过');

const fileTreeTests = path.resolve(__dirname, '../../../tests/frontend/file-tree-adapter.test.mjs');
const fileTreeResult = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', fileTreeTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (fileTreeResult.error || fileTreeResult.status !== 0) {
  console.error('[FE-PLUGIN-FILE-TREE] 插件文件树适配器与状态机行为门禁失败');
  console.error(fileTreeResult.stdout || fileTreeResult.stderr || fileTreeResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-PLUGIN-FILE-TREE：插件文件树适配器与状态机行为门禁通过');

const urlResolverTests = path.resolve(__dirname, '../../../tests/frontend/plugin-url-resolver.test.mjs');
const urlResolverResult = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', urlResolverTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (urlResolverResult.error || urlResolverResult.status !== 0) {
  console.error('[FE-PLUGIN-URL-RESOLVER] 插件多维 URL 解析器与策略仲裁门禁失败');
  console.error(urlResolverResult.stdout || urlResolverResult.stderr || urlResolverResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-PLUGIN-URL-RESOLVER：插件多维 URL 解析器与策略仲裁门禁通过');

const toolbarTests = path.resolve(__dirname, '../../../tests/frontend/toolbar-overflow-and-responsive.test.mjs');
const toolbarResult = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', toolbarTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (toolbarResult.error || toolbarResult.status !== 0) {
  console.error('[FE-TOOLBAR-OVERFLOW-SAFETY] 标签过滤栏防溢出与响应式行为门禁失败');
  console.error(toolbarResult.stdout || toolbarResult.stderr || toolbarResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-TOOLBAR-OVERFLOW-SAFETY：标签过滤栏防溢出与响应式行为门禁通过');
const navTests = path.resolve(__dirname, '../../../tests/frontend/cross-module-navigation.test.mjs');
const navResult = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', navTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (navResult.error || navResult.status !== 0) {
  console.error('[FE-CROSS-MODULE-NAVIGATION] 跨模块导航适配器与路径/聚焦解耦门禁失败');
  console.error(navResult.stdout || navResult.stderr || navResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-CROSS-MODULE-NAVIGATION：跨模块导航适配器与路径/聚焦解耦门禁通过');

const fixedOverlayTests = path.resolve(__dirname, '../../../tests/frontend/fixed-overlay-margin-guard.test.mjs');
const fixedOverlayResult = spawnSync(process.execPath, ['--test', fixedOverlayTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (fixedOverlayResult.error || fixedOverlayResult.status !== 0) {
  console.error('[FE-FIXED-OVERLAY-MARGIN] 固定定位覆盖层防偏移门禁失败');
  console.error(fixedOverlayResult.stdout || fixedOverlayResult.stderr || fixedOverlayResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-FIXED-OVERLAY-MARGIN：固定定位覆盖层防偏移与海拔契约门禁通过');

const navMobileUiTests = path.resolve(__dirname, '../../../tests/frontend/navigation-and-mobile-ui-gates.test.mjs');
const navMobileUiResult = spawnSync(process.execPath, ['--test', navMobileUiTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (navMobileUiResult.error || navMobileUiResult.status !== 0) {
  console.error('[FE-NAV-MOBILE-UI-GUARDS] 桌面/移动端导航与布局防回归门禁失败');
  console.error(navMobileUiResult.stdout || navMobileUiResult.stderr || navMobileUiResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-NAV-MOBILE-UI-GUARDS：sticky 祖先溢出、语义底色、flex-wrap 收缩与移动端底部堆叠门禁通过');

const overflowClipTests = path.resolve(__dirname, '../../../tests/frontend/overflow-and-clip-guard.test.mjs');
const overflowClipResult = spawnSync(process.execPath, ['--test', overflowClipTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (overflowClipResult.error || overflowClipResult.status !== 0) {
  console.error('[FE-OVERFLOW-CLIP-GUARD] 前端防溢出与防剪切门禁失败');
  console.error(overflowClipResult.stdout || overflowClipResult.stderr || overflowClipResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-OVERFLOW-CLIP-GUARD：插件宽网格、卡片断字、表格横向滚动与抽屉头部内边距门禁通过');

const flickerGuardTests = path.resolve(__dirname, '../../../tests/frontend/flicker-guard.test.mjs');
const flickerGuardResult = spawnSync(process.execPath, ['--test', flickerGuardTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (flickerGuardResult.error || flickerGuardResult.status !== 0) {
  console.error('[FE-FLICKER-GUARD] 前端防闪烁与加载抖动门禁失败');
  console.error(flickerGuardResult.stdout || flickerGuardResult.stderr || flickerGuardResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-FLICKER-GUARD：图片切图双缓冲、延迟加载提示与列表刷新防抖动门禁通过');

// FE-WS-REMOTE-AUTH：WebSocket 必须经由 buildActiveNodeWsUrl 透明代理且严禁向 URL 拼接明文 token（由同源 HttpOnly Cookie 承载鉴权）
const gateAppRoot = path.join(__dirname, 'app');
const configSource = fs.readFileSync(path.join(gateAppRoot, 'config.js'), 'utf8');
const wsHelperMatch = configSource.match(/export const buildActiveNodeWsUrl\s*=\s*\(([^)]*)\)/);
if (!wsHelperMatch) {
  console.error('[FE-WS-REMOTE-AUTH] config.js 必须导出 buildActiveNodeWsUrl 以支持远程节点代理');
  process.exit(1);
}
if (/[?&]token=/.test(configSource)) {
  console.error('[FE-WS-REMOTE-AUTH] config.js 严禁向 WebSocket URL 拼接明文 ?token=（已收口至同源 HttpOnly Cookie）');
  process.exit(1);
}
const terminalViewSource = fs.readFileSync(path.join(gateAppRoot, 'views/TerminalView.js'), 'utf8');
if (/API\.terminal\.ws\([^)]*auth\.token/.test(terminalViewSource)) {
  console.error('[FE-WS-REMOTE-AUTH] TerminalView.js 调用 API.terminal.ws 严禁传入明文 auth.token');
  process.exit(1);
}
console.log('✅ FE-WS-REMOTE-AUTH：远程代理 WebSocket 同源 HttpOnly Cookie 与零明文 token 门禁通过');

// FE-DRAWER-SHRINK-GUARD：防止受限高度 Flex 抽屉内横滚工具条缺 shrink-0 被压扁裁切边框
const appLayoutSource = fs.readFileSync(path.join(gateAppRoot, 'components/AppLayout.js'), 'utf8');
if (!/max-h-\[85dvh\] overflow-hidden flex flex-col/.test(appLayoutSource)
    || !/flex-1 min-h-0 overflow-y-auto overscroll-contain/.test(appLayoutSource)) {
  console.error('[FE-DRAWER-SHRINK-GUARD] AppLayout.js 移动端抽屉必须隔离滚动容器（外层 overflow-hidden，内层 flex-1 min-h-0 overflow-y-auto）');
  process.exit(1);
}
if (!/<div v-else class="shrink-0 rounded-lg border border-line-subtle\/40 bg-surface-1\/50 overflow-hidden">/.test(appLayoutSource)
    || !/<div class="shrink-0 mt-1 pt-2 border-t border-line-subtle\/50 flex flex-col gap-1">/.test(appLayoutSource)
    || !/<router-link\s+v-if="group\.isDirect"\s+:to="group\.path"\s+class="shrink-0 /.test(appLayoutSource)) {
  console.error('[FE-DRAWER-SHRINK-GUARD] AppLayout.js 移动端抽屉纵向滚动列表的直接子项（直达入口 / 分组卡片 / 底部账号区）必须全部声明 shrink-0，防止展开长分组时把其他分组压扁裁切');
  process.exit(1);
}
const drawerNodeBarSource = fs.readFileSync(path.join(gateAppRoot, 'components/MobileDrawerNodeBar.js'), 'utf8');
if (!/class="shrink-0 [^"]*" data-testid="drawer-node-switcher"/.test(drawerNodeBarSource)) {
  console.error('[FE-DRAWER-SHRINK-GUARD] MobileDrawerNodeBar.js 根节点必须声明 shrink-0 防止被纵向 Flex 压缩裁切边框');
  process.exit(1);
}
console.log('✅ FE-DRAWER-SHRINK-GUARD：移动端抽屉固定头与防边框裁切门禁通过');

// FE-DND-FLICKER-GUARD：全仓扫描拖拽提示横幅须脱离文档流 + pointer-events-none，并执行拖拽防闪烁与目录树行为门禁
{
  const scanDirs = [path.join(gateAppRoot, 'views'), path.join(gateAppRoot, 'components')];
  const walkJs = (dir, out = []) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkJs(full, out);
      else if (entry.name.endsWith('.js')) out.push(full);
    }
    return out;
  };
  for (const dir of scanDirs) {
    for (const file of walkJs(dir)) {
      const src = fs.readFileSync(file, 'utf8');
      const banners = src.match(/<div\b[^>]*(?:data-testid="[^"]*drag-banner[^"]*"|v-if="[^"]*dragBanner[^"]*")[^>]*>/gi) || [];
      for (const tag of banners) {
        if (!/\b(?:fixed|absolute)\b/.test(tag) || !/\bpointer-events-none\b/.test(tag)) {
          console.error(`[FE-DND-FLICKER-GUARD] ${path.relative(__dirname, file)} 拖拽提示横幅必须声明 fixed/absolute 与 pointer-events-none，防止推挤目标导致拖拽闪烁: ${tag.slice(0, 140)}`);
          process.exit(1);
        }
      }
    }
  }
  const dndTests = path.resolve(__dirname, '../../../tests/frontend/directory-tree-and-dnd.test.mjs');
  const dndResult = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', dndTests], {
    encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
  });
  if (dndResult.error || dndResult.status !== 0) {
    console.error('[FE-DND-FLICKER-GUARD] 文件拖拽防闪烁与目录树行为门禁失败');
    console.error(dndResult.stdout || dndResult.stderr || dndResult.error?.message);
    process.exit(1);
  }
}
console.log('✅ FE-DND-FLICKER-GUARD：拖拽提示零位移浮层、dragleave 防误清与目录树契约门禁通过');

const breadcrumbPathTests = path.resolve(__dirname, '../../../tests/frontend/breadcrumb-path-guard.test.mjs');
const breadcrumbPathResult = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', breadcrumbPathTests], {
  encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
});
if (breadcrumbPathResult.error || breadcrumbPathResult.status !== 0) {
  console.error('[FE-BREADCRUMB-PATH-GUARD] 面包屑分隔符与路径规范化门禁失败');
  console.error(breadcrumbPathResult.stdout || breadcrumbPathResult.stderr || breadcrumbPathResult.error?.message);
  process.exit(1);
}
console.log('✅ FE-BREADCRUMB-PATH-GUARD：面包屑防双斜杠、路径规范化与选择器交互契约门禁通过');

// FE-SE3-SCROLL-AND-TRAY-GUARD：防止 SE3 窄屏横竖滚动条、工作台工具条拥挤、悬浮坞遮挡与托盘嵌套滚动回归
{
  const failGuard = (rule, msg) => {
    console.error(`[${rule}] ${msg}`);
    process.exit(1);
  };
  const wbViewSrc = fs.readFileSync(path.join(gateAppRoot, 'views/WorkbenchView.js'), 'utf8');
  if (!/data-fullscreen-overlay="true"/.test(wbViewSrc) || !/role="region"\s+aria-label="应用工作台"/.test(wbViewSrc)) {
    failGuard('FE-FULLSCREEN-LOCK', 'WorkbenchView.js 根容器必须声明 data-fullscreen-overlay="true"，否则底层 html overflow-y: scroll 会在工作台内露出竖向滚动条');
  }
  const floatDragSrc = fs.readFileSync(path.join(gateAppRoot, 'composables/useFloatingDrag.js'), 'utf8');
  if (/calc\(\s*(?:100vw|50vw|100vh)\s*-/.test(floatDragSrc)) {
    failGuard('FE-FLOATING-NO-100VW-OFFSET', 'useFloatingDrag.js 禁止使用 calc(100vw/50vw/100vh - ...) 计算默认锚点，经典滚动条宽度会引发 SE3 横向溢出');
  }
  const enhanceSrc = fs.readFileSync(path.join(gateAppRoot, 'components/plugins/WorkbenchEnhancePopover.js'), 'utf8');
  if (!/<span class="hidden sm:inline">增强<\/span>/.test(enhanceSrc)) {
    failGuard('FE-WB-ENHANCE-COMPACT', 'WorkbenchEnhancePopover.js 移动端必须隐藏「增强」文字标签（hidden sm:inline），防止 375px 顶栏横向溢出');
  }
  const wbToolbarSrc = fs.readFileSync(path.join(gateAppRoot, 'components/WorkbenchToolbar.js'), 'utf8');
  if (!/class="workbench-toolbar[^"]*\bmax-w-full\b[^"]*\boverflow-hidden\b/.test(wbToolbarSrc)
      || /@pointermove|@pointerup|@pointercancel/.test(wbToolbarSrc)
      || !/<Teleport\s+to="body">[\s\S]*?role="menu"/.test(wbToolbarSrc)) {
    failGuard('FE-WB-TOOLBAR-GUARD', 'WorkbenchToolbar.js 必须声明 max-w-full overflow-hidden、禁止冗余 pointermove/up/cancel 监听，并将更多菜单 Teleport 至 body');
  }
  const traySrc = fs.readFileSync(path.join(gateAppRoot, 'components/GlobalTrayPopover.js'), 'utf8');
  if (!/data-scroll-lock="true"/.test(traySrc)) {
    failGuard('FE-TRAY-SCROLL-LOCK', 'GlobalTrayPopover.js 遮罩必须声明 data-scroll-lock="true" 锁定底层页面滚动');
  }
  const wbSectionIdx = traySrc.indexOf('data-tray-section="workbenches"');
  const groupsIdx = traySrc.indexOf('v-for="group in groups"');
  if (wbSectionIdx < 0 || groupsIdx < 0 || wbSectionIdx > groupsIdx) {
    failGuard('FE-TRAY-ORDER', 'GlobalTrayPopover.js 必须将后台工作区 (workbenches) 置于快捷工具 (groups) 之前，避免窄屏首屏截断');
  }
  if (/class="grid grid-cols-1 gap-1\.5[^"]*overflow-y-auto/.test(traySrc)
      || /class="flex flex-col gap-1\.5[^"]*overflow-y-auto[^"]*">\s*<div v-for="entry in sortedWorkbenches"/.test(traySrc)) {
    failGuard('FE-TRAY-NO-NESTED-SCROLL', 'GlobalTrayPopover.js 禁止在 global-tray-body 内对快捷工具或后台工作区叠加嵌套 overflow-y-auto 滚动条');
  }
  if (!/<span class="hidden sm:inline[^"]*">\s*\{\{\s*quickHintSummary\s*\}\}\s*<\/span>/.test(traySrc)) {
    failGuard('FE-TRAY-MOBILE-HINTS', 'GlobalTrayPopover.js 必须在移动端隐藏桌面快捷键提示 quickHintSummary (hidden sm:inline)');
  }
  const compCssSrc = fs.readFileSync(path.join(gateAppRoot, 'design-system/components.css'), 'utf8');
  if (!/@media\s*\(hover:\s*hover\)\s*\{[\s\S]*?\.global-tray-item:hover/.test(compCssSrc)
      || !/\.workspace-tray-overlay\s*\{[\s\S]*?env\(safe-area-inset-bottom/.test(compCssSrc)
      || !/\.global-tray-body\s*\{[\s\S]*?scrollbar-gutter:\s*auto;[\s\S]*?scrollbar-width:\s*none;/.test(compCssSrc)) {
    failGuard('FE-TRAY-MOBILE-CSS', 'components.css 必须将 .global-tray-item:hover 放入 @media (hover: hover)、移动端托盘补 env(safe-area-inset-bottom) 并隐藏 .global-tray-body 移动端滚动槽');
  }
  const dockSrc = fs.readFileSync(path.join(gateAppRoot, 'components/FloatingActionDock.js'), 'utf8');
  if (!/data-dock-collapsed/.test(dockSrc) || !/data-dock-edge/.test(dockSrc)) {
    failGuard('FE-DOCK-COLLAPSE-GUARD', 'FloatingActionDock.js 必须保留 data-dock-collapsed / data-dock-edge 贴边收起契约');
  }
  const vvSrc = fs.readFileSync(path.join(gateAppRoot, 'composables/useVisualViewport.js'), 'utf8');
  const wbHostSrc = fs.readFileSync(path.join(gateAppRoot, 'components/WorkbenchTrayHost.js'), 'utf8');
  if (!/window\.visualViewport/.test(vvSrc)
      || !/removeEventListener\('resize'/.test(vvSrc)
      || !/useVisualViewport\(\)/.test(wbHostSrc)
      || !/vp\.keyboardOpen/.test(wbHostSrc)) {
    failGuard('FE-IFRAME-VISUAL-VIEWPORT-GUARD', 'useVisualViewport.js 必须监听并清理 visualViewport 事件，且 WorkbenchTrayHost.js 须按 vp.keyboardOpen 调整 iframe 槽位高度，防止 iOS 软键盘弹起时光标错位');
  }
  const paletteSrc = fs.readFileSync(path.join(gateAppRoot, 'components/CommandPalette.js'), 'utf8');
  if (!/data-scroll-lock="true"/.test(paletteSrc) || /(?:pt|max-h)-\[\d+vh\]/.test(paletteSrc) || !/no-scrollbar/.test(paletteSrc)) {
    failGuard('FE-CMD-PALETTE-GUARD', 'CommandPalette.js 必须声明 data-scroll-lock="true"、使用 dvh 而非 vh、并隐藏移动端滚动条 (no-scrollbar)');
  }
  const indexHtmlSrc = fs.readFileSync(path.join(gateAppRoot, 'index.html'), 'utf8');
  const foundationsSrc = fs.readFileSync(path.join(gateAppRoot, 'design-system/foundations.css'), 'utf8');
  const shellSrc = fs.readFileSync(path.join(gateAppRoot, 'design-system/shell.css'), 'utf8');
  if (/body[^>]*min-h-screen/.test(indexHtmlSrc)
      || /\.boot-splash\s*\{[^}]*min-height:\s*100vh/.test(shellSrc)
      || !/@media\s*\(max-width:\s*767px\)\s*\{[\s\S]*?html\s*\{[\s\S]*?overflow-y:\s*auto;[\s\S]*?scrollbar-gutter:\s*auto;/.test(foundationsSrc)) {
    failGuard('FE-MOBILE-NO-100VH-SCROLL', 'index.html body 与 .boot-splash 必须使用 dvh 替代 100vh，且 foundations.css 移动端须关闭常驻 scrollbar-gutter/overflow-y:scroll');
  }
  if (!/@media\s*\(max-width:\s*767px\)\s*\{[\s\S]*?input:not\(\[type="checkbox"\]\)[\s\S]*?font-size:\s*16px\s*!important;/.test(foundationsSrc)
      || !/text-base sm:text-sm/.test(paletteSrc)) {
    failGuard('FE-IOS-INPUT-NO-ZOOM', 'foundations.css 移动端须强制 input/select/textarea 字号 >= 16px，CommandPalette 输入框须使用 text-base sm:text-sm，防止 iOS 自动放大导致页面裁剪与滚动条');
  }
  if (/maximum-scale\s*=\s*1|user-scalable\s*=\s*no/i.test(indexHtmlSrc)) {
    failGuard('FE-VIEWPORT-A11Y', 'index.html 禁止使用 maximum-scale=1 / user-scalable=no 阻断无障碍缩放，须通过 >=16px 字号解决 iOS 自动放大');
  }
  const wbTrayPopoverSrc = fs.readFileSync(path.join(gateAppRoot, 'components/WorkbenchTrayPopover.js'), 'utf8');
  if (!/data-scroll-lock="true"/.test(wbTrayPopoverSrc)) {
    failGuard('FE-TRAY-SCROLL-LOCK', 'WorkbenchTrayPopover.js 遮罩必须声明 data-scroll-lock="true" 锁定底层页面滚动');
  }
  // 全仓扫描：禁止任何非 vendor JS 使用 calc(100vw/50vw/100vh - 100%/50%) 偏移；禁止 design-system CSS 使用 100vh / min-h-screen。
  const walkAll = (dir, ext, out = []) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'vendor') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkAll(full, ext, out);
      else if (ent.name.endsWith(ext)) out.push(full);
    }
    return out;
  };
  for (const jsFile of walkAll(gateAppRoot, '.js')) {
    const jsTxt = fs.readFileSync(jsFile, 'utf8');
    if (/calc\(\s*(?:100vw|50vw|100vh)\s*-\s*(?:100%|50%)/.test(jsTxt)) {
      failGuard('FE-NO-100VW-OFFSET-GLOBAL', `${path.relative(gateAppRoot, jsFile)} 含 calc(100vw/50vw/100vh - 100%/50%)，请改为 right/left/bottom/top 定位或 left:50% + translateX(-50%)`);
    }
  }
  for (const cssFile of walkAll(path.join(gateAppRoot, 'design-system'), '.css')) {
    const cssTxt = fs.readFileSync(cssFile, 'utf8');
    if (/(?:min-)?height:\s*100vh\b/.test(cssTxt)) {
      failGuard('FE-NO-UNSCALED-100VH-GLOBAL', `${path.relative(gateAppRoot, cssFile)} 含静态 100vh 高度，请改用 dvh 避免移动端地址栏导致刷新溢出滚动条`);
    }
  }
  if (/\bmin-h-screen\b/.test(indexHtmlSrc)) {
    failGuard('FE-NO-UNSCALED-100VH-GLOBAL', 'index.html 禁止使用 min-h-screen (100vh)，请改用 min-h-dvh');
  }
  const dockTrayTests = [
    path.resolve(__dirname, '../../../tests/frontend/floating-dock.test.mjs'),
    path.resolve(__dirname, '../../../tests/frontend/workbench-tray.test.mjs'),
    path.resolve(__dirname, '../../../tests/frontend/global-tray.test.mjs'),
  ];
  const dockTrayResult = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', ...dockTrayTests], {
    encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
  });
  if (dockTrayResult.error || dockTrayResult.status !== 0) {
    console.error('[FE-SE3-SCROLL-AND-TRAY-GUARD] 悬浮坞 / 工作台工具条 / 托盘行为回归失败');
    console.error(dockTrayResult.stdout || dockTrayResult.stderr || dockTrayResult.error?.message);
    process.exit(1);
  }
}
console.log('✅ FE-SE3-SCROLL-AND-TRAY-GUARD：SE3 滚动锁、无 100vw 溢出、工具条防拥挤、悬浮坞贴边收起与托盘防嵌套滚动门禁通过');

// FE-FILES-COPY-PATH-GUARD：文件管理器双端一键复制路径入口 + 禁止绕过 copyToClipboard（确保 HTTP 环境兜底）
{
  const filesViewFile = path.join(gateAppRoot, 'views', 'FilesView.js');
  const copyBtnFile = path.join(gateAppRoot, 'components', 'files', 'CopyPathButton.js');
  const crumbSheetFile = path.join(gateAppRoot, 'components', 'files', 'MobileBreadcrumbSheet.js');
  const filesCompDir = path.join(gateAppRoot, 'components', 'files');

  if (!fs.existsSync(copyBtnFile)) {
    failGuard('FE-FILES-COPY-PATH-GUARD', '缺少 components/files/CopyPathButton.js 通用复制路径按钮组件');
  } else {
    const copyBtnSrc = fs.readFileSync(copyBtnFile, 'utf8');
    if (!copyBtnSrc.includes('copyToClipboard') || !copyBtnSrc.includes('clearTimeout(timer)')
      || !copyBtnSrc.includes("copied ? 'check' : 'copy'") || !copyBtnSrc.includes('aria-label="复制当前路径"')) {
      failGuard('FE-FILES-COPY-PATH-GUARD', 'CopyPathButton.js 必须复用 copyToClipboard、提供 check/copy 反馈、声明 aria-label 并在卸载时清理 timer');
    }
  }

  const filesViewSrc = fs.readFileSync(filesViewFile, 'utf8');
  if (!filesViewSrc.includes('CopyPathButton')
    || !filesViewSrc.includes('test-id="files-copy-path"')
    || !filesViewSrc.includes('test-id="files-copy-path-mobile"')) {
    failGuard('FE-FILES-COPY-PATH-GUARD', 'FilesView.js 必须同时在桌面端面包屑栏与移动端工具区接入 CopyPathButton');
  }

  if (fs.existsSync(crumbSheetFile)) {
    const crumbSrc = fs.readFileSync(crumbSheetFile, 'utf8');
    if (!crumbSrc.includes('data-testid="breadcrumb-copy-path"') || !crumbSrc.includes('copyToClipboard')) {
      failGuard('FE-FILES-COPY-PATH-GUARD', 'MobileBreadcrumbSheet.js 必须保留 breadcrumb-copy-path 按钮并复用 copyToClipboard');
    }
  }

  const clipboardAuditFiles = [filesViewFile];
  if (fs.existsSync(filesCompDir)) {
    for (const name of fs.readdirSync(filesCompDir)) {
      if (name.endsWith('.js')) clipboardAuditFiles.push(path.join(filesCompDir, name));
    }
  }
  for (const file of clipboardAuditFiles) {
    const src = fs.readFileSync(file, 'utf8');
    if (/navigator\.clipboard\.writeText\s*\(/.test(src)) {
      failGuard('FE-FILES-COPY-PATH-GUARD', `${path.relative(gateAppRoot, file)} 禁止直接调用 navigator.clipboard.writeText（HTTP 局域网地址会静默失效），请改用 utils/markdown.js 的 copyToClipboard`);
    }
  }

  const copyPathTest = path.resolve(__dirname, '../../../tests/frontend/files-copy-path.test.mjs');
  const copyPathResult = spawnSync(process.execPath, ['--test', copyPathTest], {
    encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
  });
  if (copyPathResult.error || copyPathResult.status !== 0) {
    console.error('[FE-FILES-COPY-PATH-GUARD] 文件管理器复制路径行为门禁失败');
    console.error(copyPathResult.stdout || copyPathResult.stderr || copyPathResult.error?.message);
    process.exit(1);
  }
}
console.log('✅ FE-FILES-COPY-PATH-GUARD：文件管理器双端复制路径入口与 HTTP 剪贴板兜底门禁通过');

// FE-FILES-RO-SEMANTICS：只读目录允许复制/压缩/解压/链接到可写目录，禁止误禁用只读源操作并要求弹窗引导选择可写目标
{
  const filesOpsTest = path.resolve(__dirname, '../../../tests/frontend/files-ops.test.mjs');
  const filesOpsResult = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', filesOpsTest], {
    encoding: 'utf8', timeout: GATE_SUBTEST_TIMEOUT_MS, windowsHide: true,
  });
  if (filesOpsResult.error || filesOpsResult.status !== 0) {
    console.error('[FE-FILES-RO-SEMANTICS] 文件管理器只读/可写操作语义门禁失败');
    console.error(filesOpsResult.stdout || filesOpsResult.stderr || filesOpsResult.error?.message);
    process.exit(1);
  }
}
console.log('✅ FE-FILES-RO-SEMANTICS：文件管理器只读源→可写目标语义与弹窗引导门禁通过');

// TIME-NO-RAW-UTC / TIME-NO-ADHOC-ZERO-GUARD / TIME-SHARED-COPY-SYNC：
// 统一时间格式化防回归门禁（覆盖主站 wwwroot/app 与全部 plugins/*/ui + mcp-bridge/internal/web）
{
  const crypto = require('node:crypto');
  const failTimeGuard = (code, msg) => {
    console.error(`[${code}] ${msg}`);
    process.exit(1);
  };
  const repoRoot = path.resolve(__dirname, '../../..');
  const pluginsDir = path.join(repoRoot, 'plugins');

  function collectTimeAuditFiles() {
    const files = [];
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'vendor') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(js|mjs|html)$/i.test(entry.name)) files.push(full);
      }
    };
    walk(gateAppRoot);
    if (fs.existsSync(pluginsDir)) {
      for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        walk(path.join(pluginsDir, entry.name, 'ui'));
      }
      const mcpWeb = path.join(pluginsDir, 'mcp-bridge', 'internal', 'web');
      walk(mcpWeb);
    }
    return files;
  }

  const timeFiles = collectTimeAuditFiles();
  const rawUtcViolations = [];
  const adhocZeroViolations = [];
  const zeroGuardAllow = new Set([
    path.normalize(path.join(gateAppRoot, 'utils', 'format.js')),
    path.normalize(path.join(gateAppRoot, 'utils', 'filePermissions.js')),
    path.normalize(path.join(pluginsDir, '_runtime', 'ui', 'timeFormat.js')),
    path.normalize(path.join(pluginsDir, 'notify-center', 'ui', 'timeFormat.js')),
  ]);

  for (const file of timeFiles) {
    const norm = path.normalize(file);
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes('time-gate-ignore')) continue;
      if (/\.replace\s*\(\s*['"]T['"]\s*,\s*['"] ['"]\s*\)/.test(line)
        || /\.replace\s*\(\s*\/\\\.\\d\+Z\$\/\s*,\s*['"]Z['"]\s*\)/.test(line)) {
        rawUtcViolations.push(`${rel}:${i + 1}`);
      }
      if (!zeroGuardAllow.has(norm) && /\.startsWith\s*\(\s*['"]0001-['"]\s*\)/.test(line)) {
        adhocZeroViolations.push(`${rel}:${i + 1}`);
      }
    }
  }

  if (rawUtcViolations.length > 0) {
    failTimeGuard('TIME-NO-RAW-UTC', `发现直接截取/替换 ISO UTC 字符串的反模式（请改为本地时间格式化或标注 time-gate-ignore）：\n  - ${rawUtcViolations.join('\n  - ')}`);
  }
  if (adhocZeroViolations.length > 0) {
    failTimeGuard('TIME-NO-ADHOC-ZERO-GUARD', `发现重复手写 startsWith('0001-')（请统一收口到 format.js / timeFormat.js）：\n  - ${adhocZeroViolations.join('\n  - ')}`);
  }

  // 验证插件 timeFormat.js 副本与唯一规范源 plugins/_runtime/ui/timeFormat.js 字节一致
  const canonicalTimeUtil = path.join(pluginsDir, '_runtime', 'ui', 'timeFormat.js');
  if (!fs.existsSync(canonicalTimeUtil)) {
    failTimeGuard('TIME-SHARED-COPY-SYNC', '缺失规范源 plugins/_runtime/ui/timeFormat.js');
  }
  const canonicalHash = crypto.createHash('sha256').update(fs.readFileSync(canonicalTimeUtil)).digest('hex');
  for (const file of timeFiles) {
    if (path.basename(file) !== 'timeFormat.js') continue;
    const norm = path.normalize(file);
    if (norm === path.normalize(canonicalTimeUtil)) continue;
    const h = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (h !== canonicalHash) {
      failTimeGuard('TIME-SHARED-COPY-SYNC', `${path.relative(repoRoot, file).replace(/\\/g, '/')} 与规范源 plugins/_runtime/ui/timeFormat.js 内容不一致`);
    }
  }
}
console.log('✅ TIME-NO-RAW-UTC / TIME-NO-ADHOC-ZERO-GUARD / TIME-SHARED-COPY-SYNC：全仓统一时间格式门禁通过');

// =========================================================================
// FE-QUICK-TOOLS-SSOT：托盘/快捷栏快捷工具单一事实源与归档过滤门禁
// =========================================================================
{
  const failQuickTools = (msg) => {
    console.error(`❌ [FE-QUICK-TOOLS-SSOT] ${msg}`);
    process.exit(1);
  };
  const adapterFile = path.join(__dirname, 'app', 'utils', 'pluginVisualAdapter.js');
  const trayFile = path.join(__dirname, 'app', 'components', 'GlobalTrayPopover.js');
  const dockFile = path.join(__dirname, 'app', 'components', 'plugins', 'PluginQuickDock.js');
  const inspectorFile = path.join(__dirname, 'app', 'components', 'plugins', 'PluginInspectorSheet.js');

  const adapterSrc = fs.readFileSync(adapterFile, 'utf8');
  if (!/export\s+function\s+selectQuickTools\s*\(/.test(adapterSrc)) {
    failQuickTools('pluginVisualAdapter.js 缺少共享纯函数 export function selectQuickTools(...)');
  }

  for (const [label, filePath] of [
    ['GlobalTrayPopover.js', trayFile],
    ['PluginQuickDock.js', dockFile],
  ]) {
    const src = fs.readFileSync(filePath, 'utf8');
    if (!/\bselectQuickTools\b/.test(src) || !/\bisPluginArchived\b/.test(src)) {
      failQuickTools(`${label} 必须统一调用 selectQuickTools(..., isPluginArchived)，禁止各自手写过滤逻辑导致已归档插件残留`);
    }
    if (/\.pinToDock\b/.test(src) && /\bfavs\.slice\b/.test(src)) {
      failQuickTools(`${label} 检测到散落的手写 pinToDock/favs.slice 筛选，请收口到 selectQuickTools`);
    }
  }

  const inspectorSrc = fs.readFileSync(inspectorFile, 'utf8');
  if (!/@click\s*=\s*["']togglePin\(\)["']/.test(inspectorSrc)) {
    failQuickTools('PluginInspectorSheet.js 缺少显式调用 @click="togglePin()" 的移动端一键固定入口');
  }
}
console.log('✅ FE-QUICK-TOOLS-SSOT：托盘/快捷栏单一事实源、归档过滤与移动端一键固定门禁通过');

// =========================================================================
// FE-TRAY-COLOR-FOLLOW-CONTRACT：工作台浮层动态配色一致性与采样契约
// 根因：浮层各自手写取色、采样器只按 DOM 面积打分、视图白名单写死 workbench、
//      浮层按钮继承全局颜色 transition，故以「契约」而非「单点补丁」立规。
// =========================================================================
{
  const failTrayColor = (msg) => {
    console.error(`❌ [FE-TRAY-COLOR-FOLLOW-CONTRACT] ${msg}`);
    process.exit(1);
  };
  const trayColorUtil = path.join(gateAppRoot, 'utils', 'globalTrayColor.js');
  const workbenchColorUtil = path.join(gateAppRoot, 'utils', 'workbenchColor.js');
  const trayPopoverFile = path.join(gateAppRoot, 'components', 'GlobalTrayPopover.js');
  const enhancePopoverFile = path.join(gateAppRoot, 'components', 'plugins', 'WorkbenchEnhancePopover.js');
  const componentsCssFile = path.join(gateAppRoot, 'design-system', 'components.css');

  // ① 单一取色入口：任何工作台内弹层都必须复用 resolveTrayColor + readTrayTheme，禁止各自手写取色
  for (const [label, filePath] of [
    ['GlobalTrayPopover.js', trayPopoverFile],
    ['WorkbenchEnhancePopover.js', enhancePopoverFile],
  ]) {
    const src = fs.readFileSync(filePath, 'utf8');
    if (!/\bresolveTrayColor\s*\(/.test(src) || !/\breadTrayTheme\s*\(/.test(src)) {
      failTrayColor(`${label} 必须复用 utils/globalTrayColor.js 的 resolveTrayColor + readTrayTheme，禁止自行拼装动态配色变量`);
    }
    if (/sampledColor\s*\./.test(src)) {
      failTrayColor(`${label} 直接消费 entry.sampledColor，绕过 resolveTrayColor 会导致托盘与增强弹窗视觉割裂`);
    }
  }

  // ② 视图白名单：只允许排除 terminal，禁止按 activePane === 'workbench' 白名单误杀 console 视图同源插件
  const trayColorSrc = fs.readFileSync(trayColorUtil, 'utf8');
  if (/activePane\s*===\s*['"]workbench['"]/.test(trayColorSrc)) {
    failTrayColor('globalTrayColor.js 禁止用 activePane === \'workbench\' 白名单，console 视图同源插件（如 ao-vis）会被整体回退到默认主题；应只排除 terminal');
  }
  if (!/activePane\s*===\s*['"]terminal['"]/.test(trayColorSrc)) {
    failTrayColor('globalTrayColor.js 必须以 activePane === \'terminal\' 作为唯一排除项');
  }
  if (!/export\s+function\s+resolveTrayColor\s*\(/.test(trayColorSrc)) {
    failTrayColor('globalTrayColor.js 必须导出 resolveTrayColor 作为唯一取色契约入口');
  }

  // ③ 采样器契约：显式有彩强调色优先，且前缀扫描覆盖 --*-accent / --*-brand
  const workbenchColorSrc = fs.readFileSync(workbenchColorUtil, 'utf8');
  if (!/--\[a-z0-9-\]\+-\(accent\|brand\)/.test(workbenchColorSrc)) {
    failTrayColor('workbenchColor.js 必须具备 --*-accent / --*-brand 前缀变量扫描（如 --ao-accent），否则大面积灰白前景会淹没显式强调色');
  }
  if (!/\bsaturation\s*\(/.test(workbenchColorSrc)
    || !/\b(?:ensureContrast|contrastRatio)\s*\(/.test(workbenchColorSrc)
    || !/ensureContrast\s*\([^)]*,\s*4\.5\)/.test(workbenchColorSrc)) {
    failTrayColor('workbenchColor.js 必须保留饱和度判据与对比度护栏（ensureContrast 4.5:1 文本 / 3:1 控件）');
  }

  // ④ 过渡闪烁：动态配色浮层内按钮必须关闭颜色过渡，避免切主题瞬间残留旧色
  const cssSrc = fs.readFileSync(componentsCssFile, 'utf8');
  if (!/\[data-global-tray\]\s+\.btn\s*\{[^}]*transition(?:-property)?:\s*(?:none|border-color)/.test(cssSrc)) {
    failTrayColor('components.css 必须为 [data-global-tray] .btn 限制颜色过渡（transition: none 或 transition-property: border-color）');
  }
  if (!/\.workbench-enhance-panel\s+\.btn-primary[\s\S]{0,160}?\{[^}]*transition:\s*none/.test(cssSrc)) {
    failTrayColor('components.css 必须为 .workbench-enhance-panel 的 .btn-primary/.btn-secondary 声明 transition: none');
  }
}
console.log('✅ FE-TRAY-COLOR-FOLLOW-CONTRACT：浮层动态配色复用 resolveTrayColor、视图白名单仅排除 terminal、强调色前缀采样与按钮无过渡门禁通过');

// =========================================================================
// FE-DOCK-VIEWPORT-INSET-CONTRACT：移动端视口/软键盘避让与防重复叠加契约
// 根因：Android resizes-content 下布局视口已缩，再用 threshold=0 + innerHeight 会把
//      浏览器工具栏差值与键盘 inset 重复叠加；移动端新 CSS 未命中时又会回退到旧短屏规则。
// =========================================================================
{
  const failDockViewport = (msg) => {
    console.error(`❌ [FE-DOCK-VIEWPORT-INSET-CONTRACT] ${msg}`);
    process.exit(1);
  };
  const dockFile = path.join(gateAppRoot, 'components', 'FloatingActionDock.js');
  const componentsCssFile = path.join(gateAppRoot, 'design-system', 'components.css');
  const dockSrc = fs.readFileSync(dockFile, 'utf8');

  // ① 禁止 threshold=0 调用（Edge/Chrome 工具栏 20~56px 视口差值会被当作键盘高度重复叠加）
  if (/computeKeyboardInset\s*\([^)]*,\s*0\s*[,)]/.test(dockSrc)) {
    failDockViewport('FloatingActionDock.js 禁止以 threshold=0 调用 computeKeyboardInset，工具栏显隐差值会被重复叠加到基准底距上');
  }
  if (!/computeKeyboardInset\s*\(\s*vv\s*,\s*layoutHeight\s*\)/.test(dockSrc)) {
    failDockViewport('FloatingActionDock.js 必须以默认阈值调用 computeKeyboardInset(vv, layoutHeight)');
  }

  // ② 布局高度必须以 documentElement.clientHeight 兜底（innerHeight 含工具栏，会放大差值）
  if (!/document\.documentElement\??\.clientHeight/.test(dockSrc)) {
    failDockViewport('FloatingActionDock.js 必须以 document.documentElement.clientHeight 兜底布局高度，禁止直接用 window.innerHeight');
  }

  // ③ 移动端工作台统一 JS 内联写入底距（避免清空内联 bottom 后命中旧 CSS 缓存短屏规则）
  if (!/bottom:\s*keyboardBottom\.value\s*\+\s*['"]px['"]/.test(dockSrc)) {
    failDockViewport('FloatingActionDock.js 在移动端工作台下必须内联写入 bottom = inset + clearance（px），不得把底距交回 CSS');
  }
  if (!/isMobile\.value\s*&&\s*overWorkbenchRef\.value/.test(dockSrc)) {
    failDockViewport('FloatingActionDock.js 必须以「移动端 + 工作台」组合条件收敛内联底距');
  }
  if (!/Math\.min\(\s*108\s*,/.test(dockSrc)) {
    failDockViewport('FloatingActionDock.js 必须保留极短屏 clearance 限幅（Math.min(108, height - 96)），防止顶出屏幕上沿');
  }

  // ④ CSS 基准底距与新契约对齐（108px），避免新旧基线上漂
  const cssSrc = fs.readFileSync(componentsCssFile, 'utf8');
  if (!/\.floating-dock\[data-over-workbench=["']true["']\]\s*\{[^}]*108px/.test(cssSrc)) {
    failDockViewport('components.css 的 .floating-dock[data-over-workbench="true"] 基准底距必须与 JS 一致为 108px');
  }

  // ⑤ 移动端触摸拖拽子契约：拖拽逻辑必须独立成 useMobileDockDrag（宿主 ≤400 行预算），
  //    移动端不得注册桌面碰撞协调器（translate3d 叠加 fixed 会把按钮推出视口）。
  const mobileDragFile = path.join(gateAppRoot, 'composables', 'useMobileDockDrag.js');
  if (!fs.existsSync(mobileDragFile)) {
    failDockViewport('缺少 app/composables/useMobileDockDrag.js —— 移动端拖拽必须抽离为独立 composable（FloatingActionDock.js 需守住 400 行预算）');
  }
  const mobileDragSrc = fs.readFileSync(mobileDragFile, 'utf8');
  if (!/import\s*\{[^}]*\buseMobileDockDrag\b[^}]*\}\s*from\s*['"][^'"]*useMobileDockDrag\.js['"]/.test(dockSrc)
    || !/\buseMobileDockDrag\s*\(/.test(dockSrc)) {
    failDockViewport('FloatingActionDock.js 必须复用 useMobileDockDrag，禁止内联第二套移动端拖拽实现');
  }
  if (!/dragEnabled\s*=\s*computed\(\(\)\s*=>\s*!isMobile\.value\s*&&/.test(dockSrc)
    || !/dragTargetRef\s*=\s*computed\(\(\)\s*=>\s*\(?\s*dragEnabled\.value[^)]*\?\s*rootRef\.value/.test(dockSrc)) {
    failDockViewport('FloatingActionDock.js 桌面拖拽/碰撞协调器必须以 !isMobile.value 门控（dragTargetRef 走 dragEnabled），移动端不得注册 getFloatingCoordinator');
  }

  // ⑥ 手势仲裁：拖拽阈值（>= 6px 才进入拖拽，避免吃掉单击/双击/长按）
  const thresholdMatch = mobileDragSrc.match(/DRAG_THRESHOLD\s*=\s*(\d+)/);
  if (!thresholdMatch || Number(thresholdMatch[1]) < 6) {
    failDockViewport('useMobileDockDrag.js 必须声明 DRAG_THRESHOLD >= 6px，小于该位移仍属点击/双击/长按手势');
  }

  // ⑦ pointer capture + touch-action: none：防工作台 iframe 吞 pointermove / 页面误滚动
  if (!/setPointerCapture/.test(mobileDragSrc)) {
    failDockViewport('useMobileDockDrag.js 进入拖拽后必须 setPointerCapture，否则 iframe/子元素会吞掉 pointermove 导致拖拽中断');
  }
  if (!/touchAction:\s*['"]none['"]/.test(mobileDragSrc)) {
    failDockViewport('useMobileDockDrag.js 必须声明 touchAction: \'none\'，否则移动端拖拽期间页面会被手势滚动');
  }

  // ⑧ 松手后短暂屏蔽 click（防拖拽末尾误触执行动作），且 window 级监听在卸载时清理
  if (!/suppressClick/.test(mobileDragSrc) || !/onClickCapture/.test(mobileDragSrc)) {
    failDockViewport('useMobileDockDrag.js 松手后必须屏蔽一次 click（suppressClick + onClickCapture 捕获阶段拦截），防拖拽误触动作');
  }
  if (!/onUnmounted\s*\(\(\)\s*=>\s*\{[^}]*cleanupListeners/.test(mobileDragSrc)) {
    failDockViewport('useMobileDockDrag.js 必须在 onUnmounted 清理 window 级 pointermove/pointerup/pointercancel 监听，防止组件销毁后泄漏');
  }

  // ⑨ 松手贴边吸附 + 纵向底距持久化（左/右边缘与底距是同一事实源，必须一次写回）
  if (!/\?\s*['"]left['"]\s*:\s*['"]right['"]/.test(mobileDragSrc)) {
    failDockViewport('useMobileDockDrag.js 松手必须按中线判定贴左/贴右边（left/right 由位置推导，不得硬编码单边）');
  }
  if (!/lwt\.floatingDock\.mobilePos\.v1/.test(mobileDragSrc) || !/writeUiStorage\s*\(/.test(mobileDragSrc)) {
    failDockViewport('useMobileDockDrag.js 必须持久化纵向底距（lwt.floatingDock.mobilePos.v1 + writeUiStorage），并在短屏/键盘弹出时按可视高度夹紧');
  }
}
console.log('✅ FE-DOCK-VIEWPORT-INSET-CONTRACT：禁用 threshold=0 调用、clientHeight 兜底、移动端工作台内联底距、108px 基准对齐与移动端触摸拖拽子契约（useMobileDockDrag 复用/阈值/pointer capture/贴边持久化/卸载清理）门禁通过');

console.log('✅ 前端架构门禁通过');
