import { computed, defineComponent, ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { useRouter } from 'vue-router';
import { PluginUrlResolver } from '../../utils/pluginUrlResolver.js';
import { auth } from '../../store/auth.js';
import { applyWorkbenchEnhancers } from '../../utils/workbenchEnhancer.js';
import { useFloatingDrag } from '../../composables/useFloatingDrag.js';
import { usePluginIframeBridge } from '../../composables/usePluginIframeBridge.js';
import WorkbenchEnhancePopover from './WorkbenchEnhancePopover.js';
import AppIcon from '../AppIcon.js';

const FLOAT_MARGIN = 8;
const DRAG_THRESHOLD_PX = 4;

export default defineComponent({
  name: 'PluginWebviewModal',
  components: { AppIcon, WorkbenchEnhancePopover },
  props: {
    show: { type: Boolean, default: false },
    plugin: { type: Object, default: null },
    closeOnBackdrop: { type: Boolean, default: true },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const router = useRouter();
    const iframeRef = ref(null);
    const floatRef = ref(null);
    const iframeKey = ref(0);
    const isFullscreen = ref(false);
    const overrideUrl = ref('');
    const overrideTitle = ref('');
    const enhanceStatus = ref({ status: 'idle' });

    // 悬浮控制条拖拽：rAF 合帧写 transform，拖拽期间零 Vue 重渲染、零布局重排。
    const floatDrag = useFloatingDrag(floatRef, {
      margin: FLOAT_MARGIN,
      threshold: DRAG_THRESHOLD_PX,
    });
    const isDraggingFloat = floatDrag.isDragging;
    const floatStyle = floatDrag.floatStyle;

    let enhanceCleanup = null;

    const assetUrl = computed(() => (props.plugin
      ? PluginUrlResolver.getWebviewUrl(props.plugin, auth.token)
      : ''));

    const activeUrl = computed(() => overrideUrl.value || assetUrl.value);

    const displayUrl = computed(() => (
      activeUrl.value ? activeUrl.value.replace(/([?&]token=)[^&]+/, '$1***') : ''
    ));

    function enterFullscreen() {
      isFullscreen.value = true;
    }

    function exitFullscreen() {
      isFullscreen.value = false;
      floatDrag.endDrag?.();
    }

    function resetFullscreenState() {
      isFullscreen.value = false;
      floatDrag.reset();
    }

    function disposeEnhancers() {
      if (typeof enhanceCleanup === 'function') {
        try { enhanceCleanup(); } catch { /* ignore */ }
      }
      enhanceCleanup = null;
    }

    async function applyEnhance() {
      disposeEnhancers();
      if (!iframeRef.value || !props.plugin) {
        enhanceStatus.value = { status: 'idle' };
        return;
      }
      const result = await applyWorkbenchEnhancers(iframeRef.value, props.plugin, activeUrl.value);
      enhanceStatus.value = result;
      enhanceCleanup = result.cleanup;
    }

    function closeWorkbench() {
      overrideUrl.value = '';
      overrideTitle.value = '';
      iframeKey.value++;
    }

    watch(
      () => [props.show, props.plugin?.id],
      ([visible, nextId], [, prevId]) => {
        if (!visible) {
          resetFullscreenState();
          overrideUrl.value = '';
          overrideTitle.value = '';
          disposeEnhancers();
          enhanceStatus.value = { status: 'idle' };
          return;
        }
        if (nextId !== prevId || overrideUrl.value) {
          overrideUrl.value = '';
          overrideTitle.value = '';
          disposeEnhancers();
          enhanceStatus.value = { status: 'idle' };
        }
      },
    );

    function handleClose() {
      resetFullscreenState();
      emit('close');
    }

    function handleKeyDown(event) {
      if (!props.show || !isFullscreen.value || event.key !== 'Escape') return;
      event.preventDefault();
      exitFullscreen();
    }

    function handleWindowResize() {
      if (isFullscreen.value) floatDrag.reposition();
    }

    const pluginRef = computed(() => props.plugin);
    const isActiveRef = computed(() => Boolean(props.show));

    const { postPluginEnv } = usePluginIframeBridge({
      iframeRef,
      pluginRef,
      isActiveRef,
      onOpenWorkbench: ({ url, title, auto }) => {
        if (auto) return;
        overrideUrl.value = url;
        overrideTitle.value = title;
        iframeKey.value++;
      },
      onNavigate: ({ path, query }) => {
        handleClose();
        if (path) router.push({ path, query });
      },
    });

    onMounted(() => {
      window.addEventListener('keydown', handleKeyDown);
      window.addEventListener('resize', handleWindowResize);
    });

    onBeforeUnmount(() => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleWindowResize);
      disposeEnhancers();
    });

    function handleReload() {
      iframeKey.value++;
    }

    function handleOpenTab() {
      if (activeUrl.value) window.open(activeUrl.value, '_blank');
    }

    function handleIframeLoad() {
      postPluginEnv(auth.token || '');
      applyEnhance();
    }

    return {
      iframeRef, floatRef, iframeKey, isFullscreen, isDraggingFloat, floatStyle,
      assetUrl, activeUrl, displayUrl, overrideUrl, overrideTitle, enhanceStatus,
      enterFullscreen, exitFullscreen,
      onFloatPointerDown: floatDrag.onPointerDown,
      onFloatPointerMove: floatDrag.onPointerMove,
      onFloatPointerUp: floatDrag.onPointerUp,
      onFloatClickCapture: floatDrag.onClickCapture,
      handleClose, handleReload, handleOpenTab,
      handleIframeLoad, applyEnhance, closeWorkbench,
    };
  },
  template: `
    <Teleport to="body">
      <div
        v-if="show && plugin"
        :data-fullscreen-overlay="isFullscreen ? 'true' : undefined"
        class="fixed inset-0 !m-0 z-modal flex items-center justify-center bg-scrim-strong backdrop-blur-sm"
        :class="isFullscreen ? 'p-0' : 'p-1.5 sm:p-3'"
        role="dialog"
        aria-modal="true"
        aria-label="插件 Webview 视图"
        @click.self="closeOnBackdrop && handleClose()"
      >
        <div
          class="p-0 flex flex-col overflow-hidden"
          :class="isFullscreen ? 'w-full h-full bg-surface-0' : 'panel w-full max-w-5xl h-[92dvh] sm:h-[88vh] border border-action/40 shadow-2xl'"
        >
          <div v-if="!isFullscreen" class="px-2 sm:px-4 py-1.5 sm:py-2.5 bg-surface-1 border-b border-line-subtle/60 flex items-center justify-between gap-1.5 sm:gap-3 shrink-0">
            <div class="flex items-center gap-1.5 sm:gap-2.5 min-w-0 flex-1">
              <button v-if="overrideUrl" type="button" class="btn btn-ghost btn-xs p-1 sm:px-2 text-fg-secondary hover:text-action-soft flex items-center gap-1 shrink-0" title="返回插件控制台" aria-label="返回插件控制台" @click="closeWorkbench()">
                <AppIcon name="back" :size="14" /><span class="hidden sm:inline whitespace-nowrap">返回控制台</span>
              </button>
              <AppIcon v-else class="text-lg shrink-0" name="server" :size="16" />
              <div class="min-w-0 flex-1">
                <div class="font-display font-semibold text-fg-primary text-xs sm:text-sm truncate">
                  {{ overrideTitle || plugin.name + ' - Webview 视图' }}
                </div>
                <div class="hidden sm:block text-xs text-fg-secondary font-mono truncate max-w-[360px] sm:max-w-lg md:max-w-xl" :title="displayUrl">
                  {{ displayUrl }}
                </div>
              </div>
            </div>

            <div class="flex items-center gap-0.5 sm:gap-2 shrink-0 flex-nowrap">
              <WorkbenchEnhancePopover :plugin="plugin" :status-info="enhanceStatus" @apply="applyEnhance()" />
              <button type="button" class="btn btn-ghost btn-xs p-1 sm:px-2.5 sm:py-1 text-fg-secondary hover:text-action-soft flex items-center gap-1 shrink-0 whitespace-nowrap" title="切换全屏工作台模式" aria-label="全屏" @click="enterFullscreen()">
                <AppIcon name="maximize" :size="14" /><span class="hidden sm:inline shrink-0 whitespace-nowrap">全屏</span>
              </button>
              <button type="button" class="btn btn-ghost btn-xs p-1 sm:px-2.5 sm:py-1 text-fg-secondary hover:text-fg-primary flex items-center gap-1 shrink-0 whitespace-nowrap" title="重新加载页面" aria-label="刷新" @click="handleReload()">
                <AppIcon name="refresh" :size="14" /><span class="hidden sm:inline shrink-0 whitespace-nowrap">刷新</span>
              </button>
              <button type="button" class="btn btn-ghost btn-xs p-1 sm:px-2.5 sm:py-1 text-fg-secondary hover:text-action-soft flex items-center gap-1 shrink-0 whitespace-nowrap" title="在新标签页中打开" aria-label="新标签页" @click="handleOpenTab()">
                <AppIcon name="external" :size="14" /><span class="hidden sm:inline shrink-0 whitespace-nowrap">新标签页</span>
              </button>
              <button type="button" class="btn btn-ghost btn-xs p-1 text-fg-secondary hover:text-fg-primary shrink-0" title="关闭" aria-label="关闭" @click="handleClose()">
                <AppIcon name="close" :size="16" />
              </button>
            </div>
          </div>

          <div class="flex-1 w-full bg-surface-0 relative">
            <iframe
              :key="iframeKey"
              ref="iframeRef"
              :src="activeUrl"
              class="w-full h-full border-0"
              :class="{ 'pointer-events-none': isDraggingFloat }"
              sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals"
              @load="handleIframeLoad()"
            ></iframe>

            <div
              v-if="isFullscreen"
              ref="floatRef"
              data-testid="webview-fullscreen-float"
              class="fixed z-toast flex items-center gap-0.5 sm:gap-1 px-1.5 sm:px-2 py-0.5 sm:py-1 rounded-full border border-line-strong/80 shadow-xl select-none touch-none"
              :class="isDraggingFloat ? 'bg-surface-1 opacity-100 cursor-grabbing transition-none' : 'bg-surface-1/85 hover:bg-surface-1 backdrop-blur-md opacity-75 hover:opacity-100 cursor-grab transition-opacity duration-150'"
              :style="floatStyle"
              title="拖拽可调整悬浮按钮位置"
              @pointerdown="onFloatPointerDown($event)"
              @pointermove="onFloatPointerMove($event)"
              @pointerup="onFloatPointerUp($event)"
              @pointercancel="onFloatPointerUp($event)"
              @click.capture="onFloatClickCapture($event)"
            >
              <span class="px-0.5 text-fg-muted flex items-center shrink-0" aria-hidden="true">
                <AppIcon name="more" :size="12" />
              </span>
              <button type="button" data-testid="webview-exit-fullscreen" class="btn btn-ghost btn-xs text-fg-primary hover:text-action-soft flex items-center gap-1 rounded-full shrink-0 whitespace-nowrap" title="退出全屏 (Esc)" aria-label="退出全屏" @click="exitFullscreen()">
                <AppIcon name="minimize" :size="14" /><span class="shrink-0 whitespace-nowrap">退出全屏</span>
              </button>
              <span class="w-px h-3.5 bg-line-subtle/80 shrink-0" aria-hidden="true"></span>
              <button type="button" class="btn btn-ghost btn-xs p-1 text-fg-secondary hover:text-fg-primary rounded-full shrink-0" title="重新加载页面" aria-label="重新加载页面" @click="handleReload()">
                <AppIcon name="refresh" :size="14" />
              </button>
              <button type="button" class="btn btn-ghost btn-xs p-1 text-fg-secondary hover:text-action-soft rounded-full shrink-0" title="在新标签页中打开" aria-label="在新标签页中打开" @click="handleOpenTab()">
                <AppIcon name="external" :size="14" />
              </button>
              <button type="button" class="btn btn-ghost btn-xs p-1 text-fg-secondary hover:text-danger rounded-full shrink-0" title="关闭视图" aria-label="关闭视图" @click="handleClose()">
                <AppIcon name="close" :size="14" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
  `,
});
