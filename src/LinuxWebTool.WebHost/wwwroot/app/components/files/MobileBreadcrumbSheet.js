// 移动端路径层级跳转面板：Teleport 到 body，完整列出每一级目录，支持一键跳任意父级与手输/复制路径。
import { defineComponent, onBeforeUnmount, onMounted, ref } from 'vue';
import { copyToClipboard } from '../../utils/markdown.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'MobileBreadcrumbSheet',
  components: { AppIcon },
  props: {
    show: { type: Boolean, default: false },
    breadcrumbs: { type: Array, default: () => [] },
    currentPath: { type: String, default: '' },
  },
  emits: ['close', 'navigate', 'edit-path'],
  setup(props, { emit }) {
    const backdropPointerDown = ref(false);
    let listenerReady = false;

    function onWindowKeydown(event) {
      if (!props.show || !event) return;
      if (event.key === 'Escape') {
        event.preventDefault?.();
        event.stopPropagation?.();
        emit('close');
      }
    }
    function bindListener() {
      if (listenerReady || typeof window === 'undefined' || !window.addEventListener) return;
      window.addEventListener('keydown', onWindowKeydown, true);
      listenerReady = true;
    }
    function unbindListener() {
      if (!listenerReady || typeof window === 'undefined' || !window.removeEventListener) return;
      window.removeEventListener('keydown', onWindowKeydown, true);
      listenerReady = false;
    }
    function close() { emit('close'); }
    function onBackdropPointerDown(event) {
      backdropPointerDown.value = Boolean(event && event.target === event.currentTarget);
    }
    function onBackdropClick(event) {
      const started = backdropPointerDown.value;
      backdropPointerDown.value = false;
      if (!started || !event || event.target !== event.currentTarget) return;
      emit('close');
    }
    function isCurrent(crumb, index) {
      const last = props.breadcrumbs[props.breadcrumbs.length - 1];
      if (props.currentPath) return crumb?.path === props.currentPath;
      return index === props.breadcrumbs.length - 1 && crumb === last;
    }
    function navigate(crumb) {
      if (!crumb || isCurrent(crumb, props.breadcrumbs.indexOf(crumb))) return;
      emit('navigate', crumb.path);
      emit('close');
    }
    function requestEditPath() {
      emit('edit-path');
      emit('close');
    }
    async function copyCurrent() {
      const path = props.currentPath || props.breadcrumbs[props.breadcrumbs.length - 1]?.path || '/';
      const ok = await copyToClipboard(path);
      if (ok) toast.success('已复制当前路径');
      else toast.error('复制失败');
    }

    onMounted(bindListener);
    onBeforeUnmount(unbindListener);

    return { backdropPointerDown, close, onBackdropPointerDown, onBackdropClick, isCurrent, navigate, requestEditPath, copyCurrent };
  },
  template: `
    <Teleport to="body">
      <div
        v-if="show"
        class="fixed inset-0 z-toast flex items-end justify-center bg-scrim-strong sm:items-center"
        role="dialog"
        aria-modal="true"
        aria-label="目录层级跳转"
        data-testid="mobile-breadcrumb-sheet"
        @pointerdown.self="onBackdropPointerDown($event)"
        @click.self="onBackdropClick($event)"
      >
        <div class="panel w-full max-w-lg max-h-[80dvh] flex flex-col overflow-hidden rounded-t-lg sm:rounded-lg border border-line-subtle bg-surface-1" @click.stop>
          <div class="flex shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-3 py-2">
            <div class="flex min-w-0 flex-col">
              <span class="font-display text-sm text-fg-primary">跳转到目录</span>
              <span class="truncate font-mono text-fg-muted" data-testid="breadcrumb-current-path">{{ currentPath || '/' }}</span>
            </div>
            <button type="button" class="btn btn-xs hit-target preview-icon-btn shrink-0" aria-label="关闭目录跳转" title="关闭" @click="close()"><AppIcon name="close" :size="16" /></button>
          </div>
          <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
            <div class="lwt-tree" role="tree" aria-label="目录层级">
              <button
                v-for="(crumb, index) in breadcrumbs"
                :key="crumb.path"
                type="button"
                role="treeitem"
                class="lwt-tree-row hit-target w-full text-left"
                :class="isCurrent(crumb, index) ? 'is-current' : ''"
                :disabled="isCurrent(crumb, index)"
                :aria-current="isCurrent(crumb, index) ? 'location' : undefined"
                :data-testid="'breadcrumb-item-' + index"
                @click="navigate(crumb)"
              >
                <span v-for="lvl in index" :key="lvl" class="lwt-tree-rail" aria-hidden="true"></span>
                <AppIcon name="folder" :size="16" class="shrink-0" />
                <span class="min-w-0 flex-1 truncate font-mono">{{ crumb.name }}</span>
                <span v-if="isCurrent(crumb, index)" class="badge shrink-0">当前</span>
              </button>
            </div>
          </div>
          <div class="flex shrink-0 items-center gap-2 border-t border-line-subtle px-3 py-2">
            <button type="button" class="btn btn-xs hit-target flex-1" data-testid="breadcrumb-manual-input" @click="requestEditPath()"><AppIcon name="edit" :size="14" /><span>手动输入路径</span></button>
            <button type="button" class="btn btn-xs hit-target flex-1" data-testid="breadcrumb-copy-path" @click="copyCurrent()"><AppIcon name="copy" :size="14" /><span>复制当前路径</span></button>
          </div>
        </div>
      </div>
    </Teleport>
  `,
});
