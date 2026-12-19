/**
 * 工作台持久 iframe 宿主（挂载于 AppLayout 顶层，永不在 KeepAlive / RouterView 内）。
 *
 * - 所有保活工作台 iframe 常驻 DOM，最小化/切换仅切 CSS 可见性，绝不移动或卸载节点
 * - :key 仅受显式 reloadKey 控制（刷新才重建 iframe）
 * - 仅通过 usePluginIframeBridge 投递环境消息，且后台帧消息由 activeId 过滤
 * - 负责工作台托盘悬浮入口注册、路由同步、Token 变化清理与增强/色彩生命周期
 */
import { computed, defineComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import WorkbenchTrayPopover from './WorkbenchTrayPopover.js';
import { auth } from '../store/auth.js';
import { toast } from '../store/toast.js';
import {
  activeEntry, activateFromRoute, clearOnAuthChange, getEntry, minimizeAll, registerTrayFloatingAction,
  setLastNonWorkbenchPath, setTrayNotifier, trayEntries, trayOpen, updateEntry,
} from '../store/workbenchTray.js';
import {
  disposeAllFrameControllers, getFrameController, getFrameElement, registerFrameController,
  setFrameElement, unregisterFrameController,
} from '../utils/workbenchFrameRegistry.js';
import { applyWorkbenchEnhancers, readPluginColorPreset } from '../utils/workbenchEnhancer.js';
import { buildWorkbenchPalette, paletteToCssVars, watchWorkbenchColor } from '../utils/workbenchColor.js';
import { postPluginEnvToFrame } from '../composables/usePluginIframeBridge.js';
import { useVisualViewport } from '../composables/useVisualViewport.js';

const LOGIN_TIMEOUT_MS = 30000;

function isWorkbenchErrorDocument(frame) {
  try {
    const doc = frame && frame.contentDocument;
    if (!doc) return false;
    const contentType = String(doc.contentType || '').toLowerCase();
    if (contentType.includes('application/json')) return true;
    const title = String(doc.title || '');
    if (title.includes('未运行')) return true;
    const text = String(doc.body && doc.body.innerText || '');
    return text.length <= 800 && /(插件后端服务访问失败|端口未就绪|未匹配到可用的子路径反代路由|工作台未运行)/.test(text);
  } catch {
    return false;
  }
}

export default defineComponent({
  name: 'WorkbenchTrayHost',
  components: { WorkbenchTrayPopover },
  props: {
    trayHosted: { type: Boolean, default: false },
  },
  setup(props) {
    const route = useRoute();
    const router = useRouter();
    const entries = trayEntries;
    const popoverOpen = trayOpen;
    const vp = useVisualViewport();

    let knownIds = new Set();
    const controllers = new Map();
    const enhanceTokens = new Map();
    const loadTimers = new Map();
    const frameBinders = new Map();
    let removeRouteHook = null;
    let unregisterTrayAction = null;

    function slotStyle(entry) {
      const top = Number.isFinite(Number(entry.frameTop)) ? Number(entry.frameTop) : 40;
      const palette = paletteToCssVars(buildWorkbenchPalette(entry.colorPreset, entry.sampledColor));
      if (vp.keyboardOpen && vp.height > 0) {
        return {
          top: `${vp.offsetTop + top}px`,
          height: `${Math.max(120, vp.height - top)}px`,
          bottom: 'auto',
          ...(palette || {}),
        };
      }
      return { top: `${top}px`, ...(palette || {}) };
    }

    function isEntryVisible(entry) {
      const active = activeEntry.value;
      return Boolean(active && active.pluginId === entry.pluginId && !entry.minimized);
    }

    function isPaneActive(entry, pane) {
      return entry.activePane === pane;
    }

    function frameRefBinder(pluginId, pane) {
      const key = `${pluginId}:${pane}`;
      if (!frameBinders.has(key)) frameBinders.set(key, (el) => setFrameElement(pluginId, pane, el));
      return frameBinders.get(key);
    }

    function clearLoadTimer(pluginId) {
      const timer = loadTimers.get(pluginId);
      if (timer) {
        clearTimeout(timer);
        loadTimers.delete(pluginId);
      }
    }

    function disposeEnhance(pluginId) {
      const state = enhanceTokens.get(pluginId) || 0;
      enhanceTokens.set(pluginId, state + 1);
      const controller = controllers.get(pluginId);
      if (!controller) return;
      if (controller.colorWatch && typeof controller.colorWatch.cleanup === 'function') {
        try { controller.colorWatch.cleanup(); } catch { /* ignore */ }
      }
      if (typeof controller.cleanup === 'function') {
        try { controller.cleanup(); } catch { /* ignore */ }
      }
      controllers.delete(pluginId);
    }

    function pauseColor(pluginId) {
      const controller = controllers.get(pluginId);
      if (!controller || !controller.colorWatch) return;
      try { controller.colorWatch.cleanup(); } catch { /* ignore */ }
      controller.colorWatch = null;
    }

    function resumeColor(pluginId) {
      const entry = getEntry(pluginId);
      const controller = controllers.get(pluginId);
      if (!entry || !controller || controller.colorWatch) return;
      if (entry.colorPreset !== 'follow') return;
      const frame = getFrameElement(pluginId, entry.activePane);
      if (!frame) return;
      controller.colorWatch = watchWorkbenchColor(frame, {
        onColor: (color) => { if (getEntry(pluginId)) updateEntry(pluginId, { sampledColor: color }); },
      });
    }

    async function applyEnhanceFor(entry, pane = '') {
      const pluginId = entry && entry.pluginId;
      const current = pluginId ? getEntry(pluginId) : null;
      if (!current) return { status: 'idle' };
      const activePane = pane || current.activePane || 'console';
      if (activePane !== current.activePane) return { status: 'idle' };
      const frame = getFrameElement(pluginId, activePane);
      if (!frame || !current.plugin) {
        updateEntry(pluginId, { enhanceStatus: { status: 'idle' } });
        return { status: 'idle' };
      }
      disposeEnhance(pluginId);
      const token = (enhanceTokens.get(pluginId) || 0) + 1;
      enhanceTokens.set(pluginId, token);
      const preset = readPluginColorPreset(pluginId);
      const url = activePane === 'workbench' ? current.workbenchUrl : current.consoleUrl;
      updateEntry(pluginId, { colorPreset: preset, sampledColor: null });
      let result;
      try {
        result = await applyWorkbenchEnhancers(frame, current.plugin, url);
      } catch (error) {
        result = { status: 'error', reason: error && error.message ? error.message : String(error) };
      }
      if (enhanceTokens.get(pluginId) !== token) {
        if (result && typeof result.cleanup === 'function') {
          try { result.cleanup(); } catch { /* ignore */ }
        }
        return { status: 'cancelled' };
      }
      const controller = {
        cleanup: result && typeof result.cleanup === 'function' ? result.cleanup : null,
        colorWatch: null,
      };
      controllers.set(pluginId, controller);
      updateEntry(pluginId, { enhanceStatus: result || { status: 'idle' } });
      if (preset === 'follow' && getEntry(pluginId)) {
        controller.colorWatch = watchWorkbenchColor(frame, {
          onColor: (color) => { if (getEntry(pluginId)) updateEntry(pluginId, { sampledColor: color }); },
        });
      }
      return result;
    }

    function ensureController(entry) {
      const pluginId = entry.pluginId;
      if (getFrameController(pluginId)) return;
      registerFrameController(pluginId, {
        applyEnhance: () => {
          const current = getEntry(pluginId);
          return current ? applyEnhanceFor(current) : Promise.resolve({ status: 'idle' });
        },
        dispose: () => disposeEnhance(pluginId),
      });
    }

    function updateLoadTimer(entry) {
      const pluginId = entry.pluginId;
      if (!entry.iframeLoading) {
        clearLoadTimer(pluginId);
        return;
      }
      if (loadTimers.has(pluginId)) return;
      const timer = setTimeout(() => {
        loadTimers.delete(pluginId);
        const current = getEntry(pluginId);
        if (!current || !current.iframeLoading) return;
        if (current.activePane === 'workbench') {
          fallbackToConsole(current, '工作台加载超时，已回退到控制台');
        } else {
          updateEntry(pluginId, { iframeLoading: false, iframeLoadError: '工作台加载超时，请重试' });
        }
      }, LOGIN_TIMEOUT_MS);
      loadTimers.set(pluginId, timer);
    }

    function syncEntries(list) {
      const ids = new Set(list.map((entry) => entry.pluginId));
      for (const id of knownIds) {
        if (!ids.has(id)) {
          clearLoadTimer(id);
          unregisterFrameController(id);
          disposeEnhance(id);
          enhanceTokens.delete(id);
        }
      }
      for (const entry of list) {
        if (!knownIds.has(entry.pluginId)) ensureController(entry);
        if (entry.minimized) pauseColor(entry.pluginId);
        else resumeColor(entry.pluginId);
        updateLoadTimer(entry);
      }
      knownIds = ids;
    }

    const entrySignature = computed(() => trayEntries.value.map((entry) => [
      entry.pluginId,
      entry.minimized ? 1 : 0,
      entry.iframeLoading ? 1 : 0,
      entry.consoleMounted ? 1 : 0,
      entry.workbenchMounted ? 1 : 0,
      entry.reloadKey,
    ].join(':')).join('|'));
    watch(entrySignature, () => syncEntries(trayEntries.value), { immediate: true });

    function fallbackToConsole(entry, message = '') {
      const pluginId = entry.pluginId;
      const current = getEntry(pluginId);
      if (!current) return;
      if (!current.consoleUrl) {
        updateEntry(pluginId, { iframeLoading: false, iframeLoadError: message || current.iframeLoadError });
        return;
      }
      updateEntry(pluginId, {
        workbenchReady: false,
        workbenchMounted: false,
        activePane: 'console',
        consoleMounted: true,
        consoleReady: false,
        iframeLoading: true,
        iframeLoadError: '',
      });
      if (message) toast.warning(message);
    }

    function handleIframeLoad(entry, pane, event) {
      const pluginId = entry && entry.pluginId;
      const current = pluginId ? getEntry(pluginId) : null;
      if (!current) return;
      const frame = event && event.currentTarget ? event.currentTarget : getFrameElement(pluginId, pane);
      if (!frame) return;
      if (pane === 'workbench' && isWorkbenchErrorDocument(frame)) {
        if (current.activePane === 'workbench') fallbackToConsole(current);
        return;
      }
      const activePane = current.activePane === pane;
      if (activePane) {
        postPluginEnvToFrame(frame, current.plugin, auth.token || '');
      } else {
        try {
          frame.contentWindow?.postMessage(
            { type: 'lwt:env', token: auth.token || '', pluginId: (current.plugin && current.plugin.id) || pluginId },
            window.location.origin,
          );
        } catch { /* ignore */ }
      }
      const patch = pane === 'workbench' ? { workbenchReady: true } : { consoleReady: true };
      if (activePane) {
        patch.iframeLoading = false;
        patch.iframeLoadError = '';
      }
      updateEntry(pluginId, patch);
      if (activePane) void applyEnhanceFor(current, pane);
    }

    function syncRoute(to) {
      if (!to) return;
      const path = String(to.path || '');
      const isWorkbench = to.name === 'workbench' || path === '/workbench' || path.startsWith('/workbench/');
      if (!isWorkbench) {
        setLastNonWorkbenchPath(path);
        minimizeAll();
        return;
      }
      const rawId = String((to.params && to.params.id) || path.replace(/^\/workbench\/?/, '')).trim();
      let pluginId = rawId;
      try { pluginId = decodeURIComponent(rawId); } catch { /* ignore */ }
      if (!pluginId) return;
      if (!activateFromRoute(pluginId)) minimizeAll();
    }

    function clearWorkbenchFrames() {
      for (const id of [...knownIds]) unregisterFrameController(id);
      disposeAllFrameControllers();
      for (const timer of loadTimers.values()) clearTimeout(timer);
      loadTimers.clear();
      enhanceTokens.clear();
      knownIds = new Set();
      clearOnAuthChange();
    }

    watch(() => auth.token, (next, prev) => {
      if (next === prev) return;
      clearWorkbenchFrames();
    });

    onMounted(() => {
      setTrayNotifier((message) => toast.warning(message));
      unregisterTrayAction = registerTrayFloatingAction({
        dockButton: !props.trayHosted,
        onOpen: () => {
          if (trayEntries.value.length > 0 && !trayOpen.value) trayOpen.value = true;
        },
      });
      if (router && typeof router.afterEach === 'function') {
        const remove = router.afterEach((to) => syncRoute(to));
        removeRouteHook = typeof remove === 'function' ? remove : null;
      }
      const current = router && router.currentRoute && router.currentRoute.value;
      if (current) syncRoute(current);
      else syncRoute({ path: route.path, name: route.name, params: route.params });
    });

    onBeforeUnmount(() => {
      if (typeof removeRouteHook === 'function') {
        try { removeRouteHook(); } catch { /* ignore */ }
        removeRouteHook = null;
      }
      if (typeof unregisterTrayAction === 'function') {
        try { unregisterTrayAction(); } catch { /* ignore */ }
        unregisterTrayAction = null;
      }
      clearWorkbenchFrames();
    });

    return {
      entries,
      popoverOpen,
      slotStyle,
      isEntryVisible,
      isPaneActive,
      frameRefBinder,
      handleIframeLoad,
      activeId: computed(() => (activeEntry.value ? activeEntry.value.pluginId : '')),
    };
  },
  template: `
    <div class="workbench-frame-host h-full" data-workbench-frame-host="true" data-assistant-fab="true">
      <div
        v-for="entry in entries"
        :key="entry.pluginId"
        class="workbench-frame-slot"
        :class="{ 'is-active': isEntryVisible(entry) && activeId === entry.pluginId, 'pointer-events-none': entry.dragging || popoverOpen }"
        :style="slotStyle(entry)"
        :inert="isEntryVisible(entry) ? null : true"
        :aria-hidden="isEntryVisible(entry) ? 'false' : 'true'"
        :data-plugin-id="entry.pluginId"
        data-workbench-frame-slot="true"
      >
        <iframe
          v-if="entry.consoleMounted && entry.consoleUrl"
          :ref="frameRefBinder(entry.pluginId, 'console')"
          :key="entry.pluginId + ':' + entry.reloadKey"
          :src="entry.consoleUrl"
          class="workbench-frame-iframe"
          :class="{ 'is-pane-active': isPaneActive(entry, 'console'), 'pointer-events-none': entry.dragging || popoverOpen || !isPaneActive(entry, 'console') }"
          sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals allow-popups"
          @load="handleIframeLoad(entry, 'console', $event)"
        ></iframe>
        <iframe
          v-if="entry.workbenchMounted && entry.workbenchUrl"
          :ref="frameRefBinder(entry.pluginId, 'workbench')"
          :key="entry.pluginId + ':' + entry.reloadKey + ':workbench'"
          :src="entry.workbenchUrl"
          class="workbench-frame-iframe"
          :class="{ 'is-pane-active': isPaneActive(entry, 'workbench'), 'pointer-events-none': entry.dragging || popoverOpen || !isPaneActive(entry, 'workbench') }"
          sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals allow-popups"
          @load="handleIframeLoad(entry, 'workbench', $event)"
        ></iframe>
      </div>
      <WorkbenchTrayPopover v-if="popoverOpen" />
    </div>
  `,
});
