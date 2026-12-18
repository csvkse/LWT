/**
 * LinuxWebTool 插件 URL 解析与 UI 模式决策策略机 (PluginUrlResolver)
 * 单一事实源 (Single Source of Truth)，统一治理插件中心各组件的 URL 拼装、降级回退与外链跳转逻辑。
 */

import { API } from '../config.js';

export const PluginUrlResolver = {
  /**
   * 判定插件是否具备 Webview 视图控制台 (模式 3)
   * @param {Object} plugin
   * @returns {boolean}
   */
  hasWebview(plugin) {
    if (!plugin || !plugin.manifest) return false;
    const ui = plugin.manifest.ui;
    return Boolean(ui && (ui.entry || ui.entryFile || ui.hasWebview));
  },

  /**
   * 判定插件是否具备面向普通浏览器的独立 HTTP Web/API 接口 (模式 2)
   * 严格过滤纯 TCP/SOCKS5 等底层代理端口，杜绝无 Web 站点的插件误渲染“访问网页”按钮
   * @param {Object} plugin
   * @returns {boolean}
   */
  hasIndependentHttpGateway(plugin) {
    if (!plugin || !plugin.manifest) return false;
    const isResident = plugin.profile === 0;
    if (!isResident) return false;

    const manifest = plugin.manifest;
    const net = manifest.network || {};
    const ui = manifest.ui || {};

    // 1. 若显式声明 ui.entry === 'web'，代表该插件以全功能 Web 页面为主界面
    if (ui.entry === 'web') return true;

    // 2. 若网络模式为 path 路径反代模式，代表挂载在宿主 HTTP 路由下
    if (net.mode === 'path') return true;

    // 3. 检查是否有明确的 HTTP 反向代理 Ingress 规则 (排除纯 WebSocket 双工流或非 HTTP 代理)
    //    仅当路由显式声明 purpose: "web"（返回 HTML 页面），或未声明 purpose 且插件没有静态
    //    ui.entry（纯服务）时才认定为可直访网页；purpose: "api" 的纯 JSON/API 路由不构成网页入口。
    const ingress = manifest.ingress;
    if (ingress && ingress.enabled && Array.isArray(ingress.routes)) {
      const hasStaticEntry = Boolean(ui.entry && ui.entry !== 'web');
      const hasWebRoute = ingress.routes.some(r => {
        const mode = r.transport?.mode?.toLowerCase();
        if (mode !== 'http_reverse_proxy' && mode !== 'subpath_proxy') return false;
        const purpose = typeof r.purpose === 'string' ? r.purpose.toLowerCase() : '';
        if (purpose === 'web') return true;
        if (purpose === 'api') return false;
        // 未声明 purpose：仅对无静态控制台的纯服务保留旧行为
        return !hasStaticEntry;
      });
      if (hasWebRoute) return true;
    }

    // 4. 若插件已拥有专门的静态 Webview 控制台 (如 socks5-proxy 的 ui/index.html)，
    // 且没有独立的 HTTP 反向代理路由，则该插件的主入口为 Webview，不呈现冗余的独立网页按钮
    if (this.hasWebview(plugin)) {
      return false;
    }

    // 5. 其他声明了 supportHttp 且未被 Webview 占用的微服务
    return Boolean(net.supportHttp);
  },

  /**
   * 获取插件 Webview 静态资产 URL
   * @param {Object} plugin
   * @param {string} [token]
   * @returns {string}
   */
  getWebviewUrl(plugin, token = '') {
    if (!plugin || !plugin.id) return '';
    let url = '';
    const rawEntry = plugin.manifest?.ui?.entry || plugin.manifest?.ui?.entryFile;

    if (rawEntry && rawEntry !== 'web') {
      const cleanEntry = rawEntry.replace(/^\/+/, '').replace(/^ui\//, '');
      url = API.plugins.asset(plugin.id, cleanEntry);
    } else if (rawEntry === 'web' || plugin.gatewayUrl || plugin.manifest?.network?.mode === 'path' || plugin.manifest?.network?.supportHttp) {
      url = this.getGatewayUrl(plugin);
    } else {
      url = API.plugins.asset(plugin.id, 'index.html');
    }

    if (url && token) {
      const sep = url.includes('?') ? '&' : '?';
      return `${url}${sep}token=${encodeURIComponent(token)}`;
    }
    return url;
  },

  /**
   * 获取插件独立 HTTP 网关直达 URL
   * 自动降级回退至 /plugins/{id}/，杜绝 gatewayUrl 为空时的静默失败
   * @param {Object} plugin
   * @param {string} [token]
   * @returns {string}
   */
  getGatewayUrl(plugin, token = '') {
    if (!plugin || !plugin.id) return '';

    // 优先读取下发的 gatewayUrl，若无或为 localhost/127.0.0.1 则自动转换为宿主反代网关 API.plugins.gatewayUrl(id) 兜底
    let url = plugin.gatewayUrl || API.plugins.gatewayUrl(plugin.id);
    if (url.startsWith('http://localhost') || url.startsWith('http://127.0.0.1') || url.startsWith('https://localhost') || url.startsWith('https://127.0.0.1')) {
      url = API.plugins.gatewayUrl(plugin.id);
    }

    if (url && token) {
      const sep = url.includes('?') ? '&' : '?';
      return `${url}${sep}token=${encodeURIComponent(token)}`;
    }
    return url;
  },

  /**
   * 判定插件是否拥有独立业务工作台（与控制台 Webview 分离的用途页面）。
   * 仅在插件同时满足：具备控制台 Webview、声明了名为 web 的额外端口、
   * 且 ingress 存在根路径 purpose=web 的 subpath_proxy 路由时成立。
   * 仅控制台 Webview 的普通插件（如 ai-gateway / ui-assistant / agents-hub）不命中。
   * @param {Object} plugin
   * @returns {boolean}
   */
  hasIndependentWorkbench(plugin) {
    if (!plugin || !plugin.manifest) return false;
    if (!this.hasWebview(plugin)) return false;
    const manifest = plugin.manifest;
    const extraPorts = Array.isArray(manifest.network?.extraPorts) ? manifest.network.extraPorts : [];
    const hasWebExtraPort = extraPorts.some(p => p && String(p.name || '').toLowerCase() === 'web');
    if (!hasWebExtraPort) return false;

    const ingress = manifest.ingress;
    if (!ingress || !ingress.enabled || !Array.isArray(ingress.routes)) return false;
    return ingress.routes.some(r => {
      const mode = String(r?.transport?.mode || '').toLowerCase();
      if (mode !== 'subpath_proxy') return false;
      const purpose = typeof r?.purpose === 'string' ? r.purpose.toLowerCase() : '';
      if (purpose !== 'web') return false;
      const routePath = r?.match?.path;
      return !routePath || routePath === '/';
    });
  },

  /**
   * 获取插件独立业务工作台的静态入口 URL（不可静态推导时返回空串）。
   * 同源子路径代理入口 /plugins/{id}/ 由各插件桥接层负责跳转到其内部工作台，
   * 宿主据此可在首次打开/刷新时一步直达工作台，跳过控制台闪烁。
   * @param {Object} plugin
   * @returns {string}
   */
  getWorkbenchUrl(plugin) {
    if (!this.hasIndependentWorkbench(plugin)) return '';
    const url = this.getGatewayUrl(plugin);
    return url || '';
  },

  /**
   * 智能打开插件的主操作页面 (具有完备错误拦截与 Toast 兜底)
   * @param {Object} plugin
   * @param {string} [token]
   * @param {Object} [toast]
   * @returns {boolean} 是否成功打开
   */
  openPluginGateway(plugin, token = '', toast = null) {
    if (!plugin) return false;

    let targetUrl = '';
    if (this.hasIndependentHttpGateway(plugin)) {
      targetUrl = this.getGatewayUrl(plugin, token);
    } else if (this.hasWebview(plugin)) {
      targetUrl = this.getWebviewUrl(plugin, token);
    }

    if (targetUrl) {
      window.open(targetUrl, '_blank');
      return true;
    }

    if (toast && typeof toast.warning === 'function') {
      toast.warning(`微服务 [${plugin.name || plugin.id}] 未提供可直接访问的 Web 页面接口`);
    } else {
      console.warn(`[PluginUrlResolver] Plugin ${plugin.id} has no accessible web endpoint.`);
    }
    return false;
  }
};
