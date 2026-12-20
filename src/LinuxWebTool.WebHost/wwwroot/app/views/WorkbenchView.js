import { computed, defineComponent, onActivated, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { http, readUiStorage, writeUiStorage } from '../api/client.js';
import { API } from '../config.js';
import { PluginUrlResolver } from '../utils/pluginUrlResolver.js';
import { auth } from '../store/auth.js';
import { toast } from '../store/toast.js';
import { readPluginColorPreset, syncPluginWorkbenchPrefs } from '../utils/workbenchEnhancer.js';
import { buildWorkbenchPalette, paletteToCssVars } from '../utils/workbenchColor.js';
import { useFloatingDrag } from '../composables/useFloatingDrag.js';
import { useWorkbenchToolbarState } from '../composables/useWorkbenchToolbarState.js';
import { usePluginIframeBridge } from '../composables/usePluginIframeBridge.js';
import AppIcon from '../components/AppIcon.js';
import PluginConfigDrawer from '../components/plugins/PluginConfigDrawer.js';
import WorkbenchToolbar from '../components/WorkbenchToolbar.js';
import {
  close as closeTrayEntry, getEntry, getLastNonWorkbenchPath, hasEntry, minimize as minimizeEntry,
  minimizeAll, openOrActivate, refresh as refreshEntry, restore as restoreEntry, trayEntries, updateEntry,
} from '../store/workbenchTray.js';
import { toggleGlobalTray } from '../store/globalTray.js';
import { applyActiveEnhance, getActiveIframe } from '../utils/workbenchFrameRegistry.js';

const STATE_TEXT = { 1: '就绪', 2: '运行中', 3: '异常/降级', 4: '异常/降级', 5: '异常/降级' };
const WORKBENCH_STORAGE_KEY = 'lwt_workbench_entries';

function readWorkbenchEntries() {
  const raw = readUiStorage(WORKBENCH_STORAGE_KEY, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw;
}

function readSavedWorkbench(id) {
  if (!id) return null;
  const entry = readWorkbenchEntries()[id];
  return entry && typeof entry.url === 'string' && entry.url ? entry : null;
}

function saveWorkbench(id, url, title) {
  if (!id || !url) return;
  const entries = readWorkbenchEntries();
  entries[id] = { url, title: title || '' };
  const ids = Object.keys(entries);
  if (ids.length > 80) {
    for (const staleId of ids.slice(0, ids.length - 80)) delete entries[staleId];
  }
  writeUiStorage(WORKBENCH_STORAGE_KEY, entries);
}

function resolveConsoleUrl(pluginData) {
  if (!pluginData) return '';
  if (PluginUrlResolver.hasWebview(pluginData)) {
    return PluginUrlResolver.getWebviewUrl(pluginData, auth.token || '');
  }
  if (PluginUrlResolver.hasIndependentHttpGateway(pluginData)) {
    return PluginUrlResolver.getGatewayUrl(pluginData);
  }
  return '';
}

export default defineComponent({
  name: 'WorkbenchView',
  components: { AppIcon, PluginConfigDrawer, WorkbenchToolbar },
  setup() {
    const route = useRoute();
    const router = useRouter();

    const loading = ref(false);
    const loadError = ref('');
    const showConfigDrawer = ref(false);
    const floatRef = ref(null);
    const toolbarPrefs = useWorkbenchToolbarState();
    const setFloatRef = (el) => { floatRef.value = el || null; };

    const pluginId = computed(() => String(route.params.id || ''));
    const entry = computed(() => getEntry(pluginId.value));
    const plugin = computed(() => (entry.value && entry.value.plugin) || null);
    const loadedPluginId = ref('');
    const collapsed = computed(() => Boolean(entry.value && entry.value.collapsed));
    const barHeight = toolbarPrefs.barHeight;
    const isCompactBar = computed(() => Boolean(toolbarPrefs.state.compact));
    const hasCustomFloatPos = computed(() => Boolean(toolbarPrefs.state.floatPos));

    const activePane = computed(() => (entry.value && entry.value.activePane) || 'console');
    const consoleUrl = computed(() => (entry.value && entry.value.consoleUrl) || '');
    const workbenchUrl = computed(() => (entry.value && entry.value.workbenchUrl) || '');
    const workbenchTitle = computed(() => (entry.value && entry.value.workbenchTitle) || '');
    const hasWorkbench = computed(() => (
      Boolean(workbenchUrl.value && consoleUrl.value && workbenchUrl.value !== consoleUrl.value)
    ));
    const isWorkbenchPane = computed(() => activePane.value === 'workbench' && Boolean(workbenchUrl.value));
    const activeUrl = computed(() => (isWorkbenchPane.value ? workbenchUrl.value : consoleUrl.value));
    const activeReady = computed(() => {
      if (!entry.value) return false;
      return isWorkbenchPane.value ? entry.value.workbenchReady : entry.value.consoleReady;
    });
    const formatWorkbenchTitle = (rawName) => {
      const name = String(rawName || '').trim();
      if (!name) return '应用工作台';
      return /(工作台|workbench)$/i.test(name) ? name : `${name} 工作台`;
    };
    const activeTitle = computed(() => (
      isWorkbenchPane.value
        ? (workbenchTitle.value || (plugin.value ? formatWorkbenchTitle(plugin.value.name) : '应用工作台'))
        : (plugin.value ? plugin.value.name : '应用工作台')
    ));
    const loadingText = computed(() => {
      if (!plugin.value || isWorkbenchPane.value) return '正在加载应用工作台...';
      return '正在加载插件控制台...';
    });
    const iframeLoading = computed(() => Boolean(entry.value && entry.value.iframeLoading && !activeReady.value));
    const iframeLoadError = computed(() => (entry.value && entry.value.iframeLoadError) || '');
    const showLoading = computed(() => loading.value || iframeLoading.value);
    const enhanceStatus = computed(() => (entry.value && entry.value.enhanceStatus) || { status: 'idle' });
    const colorPreset = computed(() => (entry.value && entry.value.colorPreset) || 'follow');
    const sampledColor = computed(() => (entry.value && entry.value.sampledColor) || null);
    const workbenchPaletteStyle = computed(() => {
      if (!entry.value) return null;
      return paletteToCssVars(buildWorkbenchPalette(colorPreset.value, sampledColor.value));
    });
    const stateLabel = computed(() => STATE_TEXT[plugin.value?.state] || '未运行');
    const stateDotClass = computed(() => (
      plugin.value?.state === 2 ? 'bg-success' : (plugin.value?.state >= 3 ? 'bg-danger' : 'bg-fg-muted')
    ));

    const floatDrag = useFloatingDrag(floatRef, { anchor: { right: 16, top: 8 }, margin: 8, threshold: 4 });
    const isDraggingFloat = floatDrag.isDragging;
    const floatStyle = floatDrag.floatStyle;
    function applySavedFloatPos() {
      const saved = toolbarPrefs.state.floatPos;
      if (!saved || !floatDrag.position || typeof window === 'undefined') return;
      const vw = Number(window.innerWidth) || 1280;
      const vh = Number(window.innerHeight) || 720;
      floatDrag.position.value = {
        x: Math.min(Math.max(8, saved.x), Math.max(8, vw - 180)),
        y: Math.min(Math.max(8, saved.y), Math.max(8, vh - 44)),
      };
    }
    watch(isDraggingFloat, (dragging) => {
      const current = entry.value;
      if (current) updateEntry(current.pluginId, { dragging: Boolean(dragging) });
      if (!dragging && floatDrag.position?.value) {
        const pos = floatDrag.position.value;
        const saved = toolbarPrefs.state.floatPos;
        if (!saved || saved.x !== Math.round(pos.x) || saved.y !== Math.round(pos.y)) {
          toolbarPrefs.saveFloatPos(pos);
        }
      }
    });

    let loadSeq = 0;
    let inflightId = '';
    let inflightPromise = null;

    async function loadPluginMeta(id) {
      const seq = ++loadSeq;
      loading.value = true;
      loadError.value = '';
      try {
        const res = await http(API.plugins.item(id), { method: 'GET' });
        if (seq !== loadSeq || pluginId.value !== id) return null;
        if (!res || !res.ok || !res.data) {
          loadError.value = (res && res.message) || `未找到插件: ${id}`;
          return null;
        }
        const data = res.data;
        const consoleUrl = resolveConsoleUrl(data);
        const staticWorkbenchUrl = PluginUrlResolver.getWorkbenchUrl(data);
        const saved = readSavedWorkbench(id);
        const hasStatic = Boolean(staticWorkbenchUrl && staticWorkbenchUrl !== consoleUrl);
        const hasSaved = Boolean(saved && saved.url && saved.url !== consoleUrl);
        let nextWorkbenchUrl = '';
        let nextWorkbenchTitle = '';
        if (hasStatic || hasSaved) {
          nextWorkbenchUrl = hasSaved ? saved.url : staticWorkbenchUrl;
          nextWorkbenchTitle = hasSaved ? (saved.title || '') : '';
        }
        const nextHasWorkbench = Boolean(nextWorkbenchUrl && consoleUrl && nextWorkbenchUrl !== consoleUrl);
        const existing = getEntry(id);
        const directWorkbench = Boolean(
          nextHasWorkbench && data.state === 2 && !(existing && existing.userSwitchedToConsole),
        );
        const initialPane = directWorkbench ? 'workbench' : 'console';
        const initialEntryUrl = initialPane === 'workbench' ? nextWorkbenchUrl : consoleUrl || nextWorkbenchUrl;
        const nextEntry = openOrActivate({
          pluginId: id,
          plugin: data,
          pluginName: data.name || id,
          title: (data.state === 2 && nextHasWorkbench ? nextWorkbenchTitle || data.name : data.name) || id,
          icon: data.icon || 'layers',
          consoleUrl,
          workbenchUrl: nextWorkbenchUrl,
          workbenchTitle: nextWorkbenchTitle,
          hasWorkbench: nextHasWorkbench,
          activePane: existing ? existing.activePane : initialPane,
          pluginState: data.state,
          status: data.state === 2 ? 'running' : 'ready',
          entryUrl: existing ? existing.entryUrl : initialEntryUrl,
          consoleMounted: existing ? existing.consoleMounted : (initialPane === 'console' && Boolean(consoleUrl)),
          workbenchMounted: existing ? existing.workbenchMounted : (initialPane === 'workbench' && Boolean(nextWorkbenchUrl)),
          consoleReady: existing ? existing.consoleReady : false,
          workbenchReady: existing ? existing.workbenchReady : false,
          iframeLoading: existing ? existing.iframeLoading : Boolean(initialEntryUrl),
          bridgeState: 'ready',
          collapsed: existing ? existing.collapsed : Boolean(toolbarPrefs.state.collapsed),
          frameTop: toolbarPrefs.frameTopFor(existing ? existing.collapsed : Boolean(toolbarPrefs.state.collapsed)),
          userSwitchedToConsole: existing ? existing.userSwitchedToConsole : false,
        });
        loadedPluginId.value = id;
        void syncPluginWorkbenchPrefs(id).then(() => {
          if (seq !== loadSeq || pluginId.value !== id) return;
          const nextPreset = readPluginColorPreset(id);
          const current = getEntry(id);
          if (current && nextPreset !== current.colorPreset) updateEntry(id, { colorPreset: nextPreset });
        });
        return nextEntry;
      } catch (err) {
        if (seq !== loadSeq) return null;
        loadError.value = '加载插件异常: ' + ((err && err.message) || '请求失败');
        return null;
      } finally {
        if (seq === loadSeq) loading.value = false;
      }
    }

    async function activateOrLoadPlugin({ force = false } = {}) {
      const id = pluginId.value;
      if (!id) {
        loadError.value = '缺少插件 ID';
        loading.value = false;
        return;
      }
      if (!force && hasEntry(id)) {
        // Zero-request / zero-reload restore path: only toggle visibility state.
        loading.value = false;
        loadError.value = '';
        restoreEntry(id);
        return;
      }
      if (!force) minimizeAll();
      if (!force && inflightId === id && inflightPromise) {
        await inflightPromise;
        return;
      }
      const promise = loadPluginMeta(id);
      inflightId = id;
      inflightPromise = promise;
      try {
        await promise;
      } finally {
        if (inflightPromise === promise) {
          inflightPromise = null;
          inflightId = '';
        }
      }
    }

    function handleBack() {
      const id = pluginId.value;
      floatDrag.endDrag?.();
      if (id && entry.value) updateEntry(id, { dragging: false });
      if (id) minimizeEntry(id);
      minimizeAll();
      router.replace('/plugins');
    }

    function handleClose() {
      const id = pluginId.value;
      floatDrag.endDrag?.();
      if (id) closeTrayEntry(id);
      minimizeAll();
      router.replace('/plugins');
    }

    const trayCount = computed(() => trayEntries.value.length);
    function openTraySwitch() {
      toggleGlobalTray();
    }

    function handleMinimizeToTray() {
      const id = pluginId.value;
      if (!id) return;
      floatDrag.endDrag?.();
      if (entry.value) updateEntry(id, { dragging: false });
      minimizeEntry(id);
      const fallback = getLastNonWorkbenchPath();
      router.replace(fallback || '/plugins');
    }

    function handleConfig() {
      if (plugin.value) showConfigDrawer.value = true;
    }

    async function handleConfigSaved() {
      showConfigDrawer.value = false;
      const id = pluginId.value;
      if (!id) return;
      await activateOrLoadPlugin({ force: true });
      if (getEntry(id)) refreshEntry(id);
    }

    function handleReload() {
      const id = pluginId.value;
      if (!id) return;
      if (getEntry(id)) refreshEntry(id);
      else void activateOrLoadPlugin();
    }

    function handleOpenTab() {
      if (activeUrl.value) window.open(activeUrl.value, '_blank');
    }

    function toggleCollapsed() {
      const id = pluginId.value;
      const current = getEntry(id);
      if (!current) return;
      if (collapsed.value) floatDrag.endDrag?.();
      const next = !collapsed.value;
      toolbarPrefs.setCollapsed(next);
      updateEntry(id, { collapsed: next, frameTop: toolbarPrefs.frameTopFor(next) });
      if (next) applySavedFloatPos();
    }

    function toggleCompactBar() {
      toolbarPrefs.toggleCompact();
      const current = getEntry(pluginId.value);
      if (current && !current.collapsed) {
        updateEntry(current.pluginId, { frameTop: toolbarPrefs.frameTopFor(false) });
      }
    }

    function resetFloatPos() {
      toolbarPrefs.resetFloatPos();
      floatDrag.reset?.();
    }

    function handleWindowResize() {
      if (collapsed.value) floatDrag.reposition();
    }

    function handleWorkbenchKeydown(event) {
      if (!event || !event.altKey || !event.shiftKey) return;
      const key = String(event.key || '').toLowerCase();
      if (key === 'f') {
        event.preventDefault();
        toggleCollapsed();
      } else if (key === 'r') {
        event.preventDefault();
        handleReload();
      }
    }

    function switchToConsole() {
      const id = pluginId.value;
      const current = getEntry(id);
      if (!current) return;
      const patch = { userSwitchedToConsole: true, activePane: 'console' };
      if (current.consoleUrl) {
        patch.consoleMounted = true;
        if (!current.consoleReady) patch.iframeLoading = true;
      }
      updateEntry(id, patch);
      if (getEntry(id) && getEntry(id).consoleReady) void applyActiveEnhance(id);
    }

    function switchToWorkbench() {
      const id = pluginId.value;
      const current = getEntry(id);
      if (!current || !current.workbenchUrl) return;
      const patch = { userSwitchedToConsole: false, activePane: 'workbench', workbenchMounted: true };
      if (!current.workbenchReady) patch.iframeLoading = true;
      updateEntry(id, patch);
      if (getEntry(id) && getEntry(id).workbenchReady) void applyActiveEnhance(id);
    }

    async function applyEnhance() {
      const id = pluginId.value;
      if (!id) return { status: 'idle' };
      return applyActiveEnhance(id);
    }

    const bridgeIframeRef = {
      get value() {
        return getActiveIframe(pluginId.value, activePane.value);
      },
    };
    const pluginRef = computed(() => plugin.value);
    const isActiveRef = computed(() => Boolean(entry.value && !entry.value.minimized));

    usePluginIframeBridge({
      iframeRef: bridgeIframeRef,
      pluginRef,
      isActiveRef,
      onOpenWorkbench: ({ url, title, auto, pluginId: sourcePluginId }) => {
        if (!url) return;
        const currentId = pluginId.value;
        const current = getEntry(currentId);
        if (!current) return;
        if (sourcePluginId && sourcePluginId !== currentId) return;
        const sameUrl = current.workbenchUrl === url;
        const nextTitle = title || current.workbenchTitle || '';
        if (auto && current.userSwitchedToConsole) {
          if (!current.workbenchUrl) {
            const hasWb = Boolean(current.consoleUrl && url !== current.consoleUrl);
            updateEntry(currentId, {
              workbenchUrl: url,
              workbenchTitle: nextTitle,
              hasWorkbench: hasWb,
              entryUrl: hasWb ? url : current.entryUrl,
            });
            saveWorkbench(currentId, url, nextTitle);
          }
          return;
        }
        const hasWb = Boolean(current.consoleUrl && url !== current.consoleUrl);
        saveWorkbench(currentId, url, nextTitle);
        const patch = {
          workbenchUrl: url,
          workbenchTitle: nextTitle,
          hasWorkbench: hasWb,
          userSwitchedToConsole: false,
          entryUrl: hasWb ? url : current.entryUrl,
        };
        if (!(current.activePane === 'workbench' && sameUrl && current.workbenchMounted)) {
          patch.activePane = 'workbench';
          patch.workbenchMounted = true;
          if (!sameUrl || !current.workbenchReady) {
            patch.workbenchReady = false;
            patch.iframeLoading = true;
          }
        }
        updateEntry(currentId, patch);
      },
      onNavigate: ({ path, query }) => {
        if (path) router.push({ path, query });
      },
    });

    watch(pluginId, async (next, prev) => {
      if (!next || next === prev) return;
      await activateOrLoadPlugin();
      if (loadError.value) toast.error(loadError.value);
    });

    onMounted(async () => {
      window.addEventListener('resize', handleWindowResize);
      window.addEventListener('keydown', handleWorkbenchKeydown);
      applySavedFloatPos();
      await activateOrLoadPlugin();
      if (loadError.value) toast.error(loadError.value);
    });

    onActivated(async () => {
      applySavedFloatPos();
      await activateOrLoadPlugin();
      if (loadError.value) toast.error(loadError.value);
    });

    onBeforeUnmount(() => {
      window.removeEventListener('resize', handleWindowResize);
      window.removeEventListener('keydown', handleWorkbenchKeydown);
      floatDrag.reset?.();
      if (entry.value) updateEntry(entry.value.pluginId, { dragging: false });
    });

    return {
      plugin, loading, loadError, iframeLoading, iframeLoadError, showLoading, collapsed, showConfigDrawer,
      barHeight, isCompactBar, hasCustomFloatPos, setFloatRef,
      floatRef, activeEntry: entry, activePane, consoleUrl, workbenchUrl, workbenchTitle,
      activeUrl, activeTitle, loadingText, hasWorkbench, isWorkbenchPane,
      enhanceStatus, colorPreset, sampledColor, workbenchPaletteStyle, isDraggingFloat, floatStyle,
      onFloatPointerDown: floatDrag.onPointerDown,
      onFloatClickCapture: floatDrag.onClickCapture,
      stateLabel, stateDotClass, loadedPluginId,
      handleBack, handleClose, handleMinimizeToTray, handleConfig, handleConfigSaved,
      handleReload, handleOpenTab, toggleCollapsed, toggleCompactBar, resetFloatPos, applyEnhance,
      switchToConsole, switchToWorkbench, trayCount, openTraySwitch,
    };
  },
  template: `
    <div :class="'fixed inset-0 z-modal bg-transparent pointer-events-none flex flex-col overflow-hidden transition-colors duration-200'"
      data-fullscreen-overlay="true"
      :style="workbenchPaletteStyle" :data-workbench-color="colorPreset" role="region" aria-label="应用工作台">
      <h1 class="sr-only">{{ activeTitle }}</h1>
      <WorkbenchToolbar
        :plugin="plugin"
        :active-title="activeTitle"
        :state-label="stateLabel"
        :state-dot-class="stateDotClass"
        :has-workbench="hasWorkbench"
        :is-workbench-pane="isWorkbenchPane"
        :enhance-status="enhanceStatus"
        :tray-count="trayCount"
        :show-loading="showLoading"
        :collapsed="collapsed"
        :compact="isCompactBar"
        :bar-height="barHeight"
        :has-custom-float-pos="hasCustomFloatPos"
        :is-dragging-float="isDraggingFloat"
        :float-style="floatStyle"
        :set-float-ref="setFloatRef"
        @back="handleBack()"
        @minimize="handleMinimizeToTray()"
        @close="handleClose()"
        @open-tray="openTraySwitch()"
        @config="handleConfig()"
        @reload="handleReload()"
        @open-tab="handleOpenTab()"
        @toggle-collapsed="toggleCollapsed()"
        @toggle-compact="toggleCompactBar()"
        @reset-float-pos="resetFloatPos()"
        @apply-enhance="applyEnhance()"
        @switch-console="switchToConsole()"
        @switch-workbench="switchToWorkbench()"
        @float-pointerdown="onFloatPointerDown($event)"
        @float-click-capture="onFloatClickCapture($event)"
      />

      <div class="flex-1 min-h-0 w-full relative pointer-events-none">
        <div v-if="showLoading" role="status" class="absolute inset-0 bg-surface-0 pointer-events-auto flex flex-col items-center justify-center gap-2 text-fg-secondary text-xs">
          <div class="w-10 h-10 rounded-full border-2 border-action/20 border-t-action animate-spin"></div>
          <div>{{ loadingText }}</div>
        </div>

        <div v-else-if="iframeLoadError || loadError || !activeUrl" class="absolute inset-0 bg-surface-0 pointer-events-auto flex flex-col items-center justify-center gap-3 text-xs text-fg-secondary">
          <AppIcon name="alert" :size="24" />
          <div class="font-medium text-fg-primary">{{ iframeLoadError || loadError || '该插件没有可用的工作台页面' }}</div>
          <div class="flex items-center gap-2">
            <button v-if="iframeLoadError || loadError" type="button" class="btn btn-secondary btn-xs" @click="handleReload()">重试</button>
            <button v-if="isWorkbenchPane && consoleUrl" type="button" class="btn btn-secondary btn-xs" @click="switchToConsole()">切换到控制台</button>
            <button v-else type="button" class="btn btn-secondary btn-xs" @click="handleClose()">返回插件中心</button>
          </div>
        </div>
      </div>

      <PluginConfigDrawer :show="showConfigDrawer" :plugin="plugin" @close="showConfigDrawer = false" @saved="handleConfigSaved()" />
    </div>
  `,
});
