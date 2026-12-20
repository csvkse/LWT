// 运行时网关路径与鉴权令牌统一解析（复用宿主 plugins/ai-gateway/ui/index.html 既有规范）：
// 1. 当通过 LWT Webview 静态资产入口 /api/Plugins/<id>/Assets/index.html 打开时，
//    所有 API / SSE / MCP / 附件请求必须路由至 /plugins/<id>/ 子路径反代网关，避免 ./api/v1/* 命中静态目录报 404。
// 2. 当通过 /plugins/<id>（无尾斜杠）或 /plugins/<id>/ 打开时，均归一化为 /plugins/<id>/。
// 3. 独立本地调试时回退为当前目录。

export function resolvePluginBase(pathname = window.location.pathname) {
  const assetsMatch = String(pathname || '').match(/^\/api\/Plugins\/([^/]+)\/Assets(?:\/|$)/i);
  if (assetsMatch) {
    return `/plugins/${encodeURIComponent(decodeURIComponent(assetsMatch[1]))}/`;
  }
  const gwMatch = String(pathname || '').match(/^\/plugins\/([^/]+)(?:\/|$)/i);
  if (gwMatch) {
    return `/plugins/${encodeURIComponent(decodeURIComponent(gwMatch[1]))}/`;
  }
  let base = String(pathname || '/');
  if (base.endsWith('/index.html')) base = base.slice(0, -'index.html'.length);
  if (!base.endsWith('/')) base = base.slice(0, base.lastIndexOf('/') + 1) || '/';
  if (base.endsWith('/ui/')) base = base.slice(0, -3);
  return base;
}

export const PLUGIN_BASE = resolvePluginBase();
export const AUTH_TOKEN = new URLSearchParams(window.location.search).get('token') || '';

export function withAuthQuery(url) {
  if (!AUTH_TOKEN) return url;
  if (/[?&]token=/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(AUTH_TOKEN)}`;
}

export function apiUrl(path) {
  return `${PLUGIN_BASE}api/v1/${String(path || '').replace(/^\/+/, '')}`;
}

export function mcpUrl() {
  return new URL(`${PLUGIN_BASE}mcp`, window.location.origin).href;
}

export function rewriteAssetUrl(rawSrc) {
  const s = String(rawSrc || '').trim();
  if (!s) return s;
  const m = s.match(/^\.\/api\/v1\/(.+)$/);
  if (m) return withAuthQuery(apiUrl(m[1]));
  if (s.startsWith(`${PLUGIN_BASE}api/v1/asset`)) return withAuthQuery(s);
  return s;
}
