import { onBeforeUnmount, onMounted } from 'vue';

function getHostOrigin() {
  try {
    const origin = window.location?.origin;
    return typeof origin === 'string' && origin && origin !== 'null' ? origin : '';
  } catch {
    return '';
  }
}

function resolveSameOriginTarget(iframe, hostOrigin) {
  if (!hostOrigin) return '';
  let rawSrc = '';
  try {
    rawSrc = typeof iframe?.src === 'string' ? iframe.src : '';
    if (!rawSrc && typeof iframe?.getAttribute === 'function') {
      rawSrc = iframe.getAttribute('src') || '';
    }
    if (iframe?.srcdoc || (typeof iframe?.getAttribute === 'function' && iframe.getAttribute('srcdoc'))) {
      return hostOrigin;
    }
  } catch {
    return '';
  }
  const src = rawSrc.trim();
  if (!src || src === 'about:blank' || src === 'about:srcdoc') return hostOrigin;
  try {
    const base = window.location?.href || hostOrigin;
    return new URL(src, base).origin === hostOrigin ? hostOrigin : '';
  } catch {
    return '';
  }
}

/**
 * 向指定 iframe 投递插件运行时环境（LWT_PLUGIN_ENV）。
 * 仅允许同源 iframe 接收，targetOrigin 严格限定为 window.location.origin；
 * 跨域/已销毁 frame 一律拒绝或静默降级，供持久 iframe 宿主的 load 回调复用。
 */
export function postPluginEnvToFrame(iframe, plugin, token = '') {
  const iframeWindow = iframe && iframe.contentWindow;
  if (!iframeWindow) return false;
  const hostOrigin = getHostOrigin();
  const targetOrigin = resolveSameOriginTarget(iframe, hostOrigin);
  if (!targetOrigin) return false;
  try {
    iframeWindow.postMessage({
      type: 'LWT_PLUGIN_ENV',
      pluginId: plugin?.id,
      allocatedPort: plugin?.allocatedPort,
      allocatedExtraPorts: plugin?.allocatedExtraPorts || {},
      configuredPort: plugin?.configuredPort || plugin?.manifest?.network?.port,
      isPortAvoided: Boolean(plugin?.isPortAvoided),
      portConflictReason: plugin?.portConflictReason,
      token: token || '',
      hostname: window.location.hostname || '127.0.0.1',
    }, hostOrigin);
    return true;
  } catch {
    return false;
  }
}

/**
 * 插件 iframe 与宿主之间的唯一 postMessage 桥。
 *
 * 宿主只接受当前 iframe 自己发出的消息：已失活（弹窗关闭 / 视图切走）时直接丢弃，
 * 且 event.source 必须等于 iframe.contentWindow，防止同页其它 frame 或 window 伪造。
 * 任何视图都必须通过本 composable 注册 message 监听（frontend-gate: FE-IFRAME-MSG-SOURCE）。
 */
export function usePluginIframeBridge({
  iframeRef,
  pluginRef,
  isActiveRef,
  onOpenWorkbench,
  onNavigate,
} = {}) {
  function isTrustedMessage(event) {
    if (isActiveRef && !isActiveRef.value) return false;
    const iframeWindow = iframeRef?.value?.contentWindow;
    if (!iframeWindow || event.source !== iframeWindow) return false;
    if (event.origin && event.origin !== window.location.origin) return false;
    return true;
  }

  function handleMessage(event) {
    if (!isTrustedMessage(event)) return;
    const data = event.data || {};
    if (data.type === 'LWT_NAVIGATE') {
      if (typeof onNavigate === 'function') onNavigate({ path: data.path, query: data.query || {} });
      return;
    }
    if (data.type === 'LWT_OPEN_WORKBENCH' && data.url) {
      if (typeof onOpenWorkbench === 'function') {
        onOpenWorkbench({
          url: String(data.url),
          title: data.title ? String(data.title) : '',
          auto: Boolean(data.auto),
        });
      }
    }
  }

  /**
   * 把插件运行时元数据投递给 iframe。跨域或被回收的 frame 一律静默降级，
   * 调用方无需 try/catch。
   */
  function postPluginEnv(token) {
    const iframe = iframeRef?.value;
    if (!iframe || !iframe.contentWindow) return false;
    return postPluginEnvToFrame(iframe, pluginRef?.value, token);
  }

  onMounted(() => {
    window.addEventListener('message', handleMessage);
  });

  onBeforeUnmount(() => {
    window.removeEventListener('message', handleMessage);
  });

  return { postPluginEnv, handleMessage };
}

export default usePluginIframeBridge;
