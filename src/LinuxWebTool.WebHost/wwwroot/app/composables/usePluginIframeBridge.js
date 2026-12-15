import { onBeforeUnmount, onMounted } from 'vue';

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
    if (iframeWindow && event.source !== iframeWindow) return false;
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
    const iframeWindow = iframeRef?.value?.contentWindow;
    if (!iframeWindow) return false;
    const plugin = pluginRef?.value;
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
      }, '*');
      return true;
    } catch {
      // 跨域宿主无法访问 contentWindow 时静默降级
      return false;
    }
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
