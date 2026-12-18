// 预览统一状态区：加载骨架、错误重试/下载、二进制提示、截断分块栏与 EmptyState 空态。
import { computed, defineComponent, onBeforeUnmount, ref, watch } from 'vue';
import EmptyState from '../EmptyState.js';

function formatSize(value) {
  const size = Number(value);
  if (!Number.isFinite(size) || size < 0) return '—';
  if (size < 1024) return `${Math.round(size)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let scaled = size / 1024;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  return `${scaled >= 10 ? scaled.toFixed(0) : scaled.toFixed(1)} ${units[unit]}`;
}

const PreviewStatus = defineComponent({
  name: 'PreviewStatus',
  components: { EmptyState },
  props: {
    loading: { type: Boolean, default: false },
    error: { type: String, default: '' },
    binary: { type: Boolean, default: false },
    showBinary: { type: Boolean, default: null },
    mode: { type: String, default: '' },
    truncated: { type: Boolean, default: false },
    offset: { type: Number, default: 0 },
    totalBytes: { type: Number, default: 0 },
    totalSize: { type: Number, default: 0 },
    empty: { type: Boolean, default: false },
    emptyIcon: { type: String, default: 'file' },
    emptyTitle: { type: String, default: '暂无内容' },
    emptyDescription: { type: String, default: '' },
    emptyActionLabel: { type: String, default: '' },
    loadingLabel: { type: String, default: '加载中…' },
  },
  emits: ['retry', 'download', 'switch-hex', 'load-more', 'load-tail', 'empty-action'],
  setup(props, { emit }) {
    const binaryVisible = computed(() => {
      if (props.showBinary !== null) return props.showBinary;
      return props.binary && !['text', 'media', 'epub', 'archive', 'hex'].includes(props.mode);
    });
    const truncationVisible = computed(() => (
      props.truncated && !['media', 'epub', 'archive'].includes(props.mode)
    ));
    const totalSizeValue = computed(() => Number(props.totalBytes || props.totalSize || 0));
    const showLoading = ref(false);
    let loadingTimer = null;
    function clearLoadingTimer() {
      if (loadingTimer) { clearTimeout(loadingTimer); loadingTimer = null; }
    }
    watch(() => props.loading, (next) => {
      clearLoadingTimer();
      if (!next) { showLoading.value = false; return; }
      loadingTimer = setTimeout(() => { if (props.loading) showLoading.value = true; }, 180);
    }, { immediate: true });
    onBeforeUnmount(() => clearLoadingTimer());
    return {
      binaryVisible,
      truncationVisible,
      totalSizeValue,
      showLoading,
      formatSize,
      onRetry: () => emit('retry'),
      onDownload: () => emit('download'),
      onSwitchHex: () => emit('switch-hex'),
      onLoadMore: () => emit('load-more'),
      onLoadTail: () => emit('load-tail'),
      onEmptyAction: () => emit('empty-action'),
    };
  },
  template: `
    <div class="preview-status flex min-h-0 min-w-0 flex-1 flex-col">
      <div v-if="showLoading" class="preview-status-loading px-3 sm:px-4 py-3 border-b border-line-subtle bg-surface-1" aria-busy="true" role="status" data-testid="preview-loading">
        <div class="flex flex-col gap-2 min-w-0">
          <span class="sr-only">{{ loadingLabel }}</span>
          <div class="h-3 w-2/3 max-w-xs rounded bg-surface-3 animate-pulse"></div>
          <div class="h-3 w-1/2 max-w-[16rem] rounded bg-surface-3 animate-pulse"></div>
          <div class="h-3 w-5/6 max-w-sm rounded bg-surface-3 animate-pulse"></div>
        </div>
      </div>
      <div v-if="error" class="px-3 sm:px-4 py-2 border-b border-line-subtle bg-surface-1 flex flex-wrap items-center gap-2 text-xs" role="alert" data-testid="preview-error">
        <span class="min-w-0 flex-1 basis-full sm:basis-auto text-danger break-words">{{ error }}</span>
        <div class="preview-toolbar">
          <button type="button" class="btn btn-xs hit-target" @click="onRetry()">重试</button>
          <button type="button" class="btn btn-xs hit-target" @click="onDownload()">下载</button>
        </div>
      </div>
      <div v-if="binaryVisible" class="px-3 sm:px-4 py-2 border-b border-line-subtle bg-surface-1 flex flex-wrap items-center gap-2 text-xs text-warning" data-testid="preview-binary-bar">
        <span class="min-w-0 flex-1 basis-full sm:basis-auto">检测到二进制文件，已以十六进制只读展示；可切换打开方式或下载文件。</span>
        <div class="preview-toolbar">
          <button v-if="mode !== 'hex'" type="button" class="btn btn-xs hit-target" @click="onSwitchHex()">切换十六进制</button>
          <button type="button" class="btn btn-xs hit-target" @click="onDownload()">下载</button>
        </div>
      </div>
      <slot></slot>
      <EmptyState
        v-if="empty"
        :icon="emptyIcon"
        :title="emptyTitle"
        :description="emptyDescription"
        :action-label="emptyActionLabel"
        @action="onEmptyAction()"
      />
      <div v-if="truncationVisible" class="w-full shrink-0 px-3 sm:px-4 py-2 border-t border-line-subtle bg-surface-1 text-xs text-fg-secondary preview-toolbar" data-testid="preview-truncation-bar">
        <span class="min-w-0 flex-1">已加载 {{ formatSize(offset) }} / {{ formatSize(totalSizeValue) }}（当前分段只读，已禁用保存）</span>
        <button type="button" class="btn btn-xs hit-target" :disabled="loading" @click="onLoadTail()">跳至尾部</button>
        <button type="button" class="btn btn-xs btn-primary hit-target" :disabled="loading" @click="onLoadMore()">{{ loading ? '加载中…' : '加载更多' }}</button>
      </div>
    </div>
  `,
});

export default PreviewStatus;
export { PreviewStatus };
