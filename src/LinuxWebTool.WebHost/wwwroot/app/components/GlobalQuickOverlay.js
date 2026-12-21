/**
 * 全局快捷工具原地浮窗宿主（Phase 2）。
 *
 * 在不离开当前页面的前提下，以右下浮动面板 / 移动端底部抽屉快速打开「终端」或「文件管理」，
 * 采用同源嵌入式视图（?embed=1）并保留当前目录记忆；支持展开全屏、切至完整页面与关闭。
 */
import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import AppIcon from './AppIcon.js';
import { attachKeyboardInset } from '../utils/visualViewport.js';
import {
  closeGlobalOverlay,
  globalOverlay,
  globalOverlayExpanded,
  setGlobalOverlayExpanded,
} from '../store/globalTray.js';
import { terminalLocation } from '../store/terminalLocation.js';
import { buildFilesSwitchQuery, buildTerminalSwitchQuery } from '../utils/filesTerminalNav.js';

export default defineComponent({
  name: 'GlobalQuickOverlay',
  components: { AppIcon },
  setup() {
    const router = useRouter();
    const kind = globalOverlay;
    const expanded = globalOverlayExpanded;
    const overlayRootEl = ref(null);
    let stopViewportObserver = null;

    function detachViewportObserver() {
      if (stopViewportObserver) {
        stopViewportObserver();
        stopViewportObserver = null;
      }
    }

    async function attachViewportObserver() {
      detachViewportObserver();
      await nextTick();
      if (!kind.value) return;
      stopViewportObserver = attachKeyboardInset(overlayRootEl.value);
    }

    const title = computed(() => (kind.value === 'terminal' ? '快捷终端' : (kind.value === 'files' ? '快捷文件' : '')));
    const icon = computed(() => (kind.value === 'terminal' ? 'terminal' : 'folder'));

    function buildTargetRoute(targetKind) {
      if (targetKind === 'terminal') {
        const query = buildTerminalSwitchQuery({ path: terminalLocation.path, target: terminalLocation.target });
        return { path: '/terminal', query };
      }
      const query = buildFilesSwitchQuery({ storedPath: terminalLocation.path, storedTarget: terminalLocation.target });
      return { path: '/files', query };
    }

    const iframeSrc = computed(() => {
      if (!kind.value) return '';
      const target = buildTargetRoute(kind.value);
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(target.query || {})) {
        if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
      }
      params.set('embed', '1');
      if (target.path === '/terminal') params.set('overlay', '1');
      const qs = params.toString();
      return `/app/#${target.path}${qs ? '?' + qs : ''}`;
    });

    function openFullPage() {
      const current = kind.value;
      if (!current) return;
      const target = buildTargetRoute(current);
      closeGlobalOverlay();
      router.push(target);
    }

    function toggleExpand() {
      setGlobalOverlayExpanded(!expanded.value);
    }

    function onKeydown(event) {
      if (kind.value && event?.key === 'Escape') {
        event.preventDefault?.();
        closeGlobalOverlay();
      }
    }

    watch(kind, (val) => {
      if (!val) {
        setGlobalOverlayExpanded(false);
        detachViewportObserver();
      } else {
        void attachViewportObserver();
      }
    });

    onMounted(() => {
      if (typeof window !== 'undefined') window.addEventListener('keydown', onKeydown);
      if (kind.value) void attachViewportObserver();
    });
    onBeforeUnmount(() => {
      detachViewportObserver();
      if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeydown);
    });

    return {
      kind,
      expanded,
      title,
      icon,
      iframeSrc,
      overlayRootEl,
      closeGlobalOverlay,
      openFullPage,
      toggleExpand,
    };
  },
  template: `
    <Teleport to="body">
      <div
        v-if="kind"
        ref="overlayRootEl"
        class="fixed inset-0 z-modal pointer-events-none flex items-end justify-end sm:p-4"
        :style="{ paddingBottom: 'var(--kb-inset, 0px)' }"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        data-global-overlay="true"
        :data-global-overlay-kind="kind"
        data-assistant-fab="true"
        data-backdrop-dismiss="locked"
      >
        <section
          class="pointer-events-auto panel panel-raised bg-surface-0 border border-line-strong shadow-2xl flex flex-col overflow-hidden"
          :style="{ maxHeight: 'calc(var(--vv-height, 100dvh) - env(safe-area-inset-bottom, 0px) - 0.5rem)' }"
          :class="expanded ? 'w-full h-[94dvh] sm:w-[94vw] sm:h-[90dvh] rounded-t-xl sm:rounded-xl' : 'w-full h-[68dvh] sm:w-[min(52rem,78vw)] sm:h-[min(36rem,72dvh)] rounded-t-xl sm:rounded-xl'"
        >
          <header class="flex items-center justify-between gap-2 px-3 py-2 border-b border-line-subtle bg-surface-1 shrink-0">
            <div class="flex items-center gap-2 min-w-0">
              <AppIcon :name="icon" :size="15" class="text-action-soft shrink-0" />
              <span class="text-xs font-semibold text-fg-primary truncate">{{ title }}</span>
              <span class="hidden sm:inline text-xs text-fg-muted font-mono truncate">浮窗模式</span>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button type="button" class="btn btn-ghost btn-xs hit-target" title="切换到完整页面" aria-label="切换到完整页面" @click="openFullPage()">
                <AppIcon name="external" :size="13" />
                <span class="hidden sm:inline">整页</span>
              </button>
              <button type="button" class="btn btn-ghost btn-xs hit-target" :title="expanded ? '还原大小' : '放大浮窗'" :aria-label="expanded ? '还原大小' : '放大浮窗'" @click="toggleExpand()">
                <AppIcon :name="expanded ? 'minimize' : 'maximize'" :size="13" />
              </button>
              <button type="button" class="btn btn-ghost btn-xs hit-target" title="关闭浮窗" aria-label="关闭浮窗" @click="closeGlobalOverlay()">
                <AppIcon name="close" :size="14" />
              </button>
            </div>
          </header>
          <div class="flex-1 min-h-0 relative bg-surface-0">
            <iframe
              :key="kind + ':' + iframeSrc"
              :src="iframeSrc"
              :title="title"
              class="w-full h-full border-0"
              data-global-overlay-frame="true"
            ></iframe>
          </div>
        </section>
      </div>
    </Teleport>
  `,
});
