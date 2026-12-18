/**
 * 路由空闲预热（零构建 Vanilla ESM）：
 * 1. 登录后浏览器空闲时按需 import 高频视图 ESM 模块，提前编译/缓存模块图；
 * 2. 从这些视图模板中提取静态/动态 class 原子类，写入一个离屏常驻预热节点。
 *    Tailwind Play CDN 每次编译都会收集当前 DOM 中全部 [class] 令牌并整体替换
 *    <style> 文本；预热节点常驻 DOM，后续重编译也会保留这些类，用户首次切换时
 *    不再出现 1~2 帧裸样式闪动（FOUC）。
 */
const HIGH_FREQUENCY_VIEWS = [
  () => import('../views/DashboardView.js'),
  () => import('../views/CommandsView.js'),
  () => import('../views/WorkflowsView.js'),
  () => import('../views/RemoteHostsView.js'),
  () => import('../views/SmbMountsView.js'),
  () => import('../views/GatewayView.js'),
  () => import('../views/ServicesView.js'),
  () => import('../views/SystemStatusView.js'),
];

const MAX_TOKENS = 6000;
const WARM_NODE_ID = 'lwt-tailwind-prewarm';

let scheduled = false;
let warmNode = null;

function addTokens(raw, sink) {
  if (!raw) return;
  for (const token of String(raw).split(/\s+/)) {
    if (!token || token.length > 120) continue;
    if (/[^!-~]/.test(token) || /[{}"'`\\<>=$;]/.test(token)) continue;
    sink.add(token);
    if (sink.size >= MAX_TOKENS) return;
  }
}

function collectFromClassValue(value, sink) {
  if (!value) return;
  // 绑定表达式中的字符串字面量（单引号 / 反引号 / 双引号）
  for (const match of value.matchAll(/['"`]([^'"`]+)['"`]/g)) {
    addTokens(match[1], sink);
  }
  // 纯静态 class 属性（不含绑定表达式语法）
  if (!/['"`{}]/.test(value)) addTokens(value, sink);
}

function extractClassTokens(template, sink) {
  if (typeof template !== 'string' || !template) return;
  for (const match of template.matchAll(/\bclass="([^"]*)"/g)) {
    collectFromClassValue(match[1], sink);
  }
}

function ensureWarmNode() {
  if (typeof document === 'undefined' || !document.body) return null;
  if (warmNode && warmNode.isConnected) return warmNode;
  warmNode = document.createElement('div');
  warmNode.id = WARM_NODE_ID;
  warmNode.setAttribute('aria-hidden', 'true');
  warmNode.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none';
  document.body.appendChild(warmNode);
  return warmNode;
}

function applyWarmClasses(tokens) {
  if (!tokens.size) return;
  const node = ensureWarmNode();
  if (!node) return;
  node.className = Array.from(tokens).join(' ');
}

function idle() {
  return new Promise((resolve) => {
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => resolve(), { timeout: 600 });
    } else {
      setTimeout(resolve, 32);
    }
  });
}

async function runPreload() {
  const tokens = new Set();
  for (const load of HIGH_FREQUENCY_VIEWS) {
    try {
      const mod = await load();
      const component = mod && mod.default ? mod.default : null;
      if (component && typeof component.template === 'string') {
        extractClassTokens(component.template, tokens);
      }
    } catch {
      // 单个高频视图预加载失败不阻塞其余预热
    }
    await idle();
  }
  applyWarmClasses(tokens);
}

/** 幂等调度：登录后空闲预热高频路由 ESM 与 Tailwind 原子类。 */
export function scheduleRoutePreload() {
  if (scheduled) return;
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  scheduled = true;
  const start = () => { void runPreload(); };
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(start, { timeout: 2000 });
  } else {
    setTimeout(start, 250);
  }
}
