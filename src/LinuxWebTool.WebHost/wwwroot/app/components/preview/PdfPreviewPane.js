// PDF 预览面板：全出血 iframe 舞台 + 轻量单行子栏（说明/新标签页/下载/全屏阅读）。
import { defineComponent, ref } from 'vue';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PdfPreviewPane',
  components: { AppIcon },
  props: {
    filePath: { type: String, default: '' },
    target: { type: String, default: 'container' },
    mediaUrl: { type: String, default: '' },
    isFullscreen: { type: Boolean, default: false },
  },
  emits: ['download', 'toggle-fullscreen'],
  setup(props, { emit }) {
    const hintOpen = ref(false);
    function openInNewTab() { if (typeof window !== 'undefined') window.open(props.mediaUrl, '_blank', 'noopener'); }
    return {
      hintOpen,
      openInNewTab,
      emitDownload: () => emit('download'),
      toggleFullscreen: () => emit('toggle-fullscreen'),
    };
  },
  template: `
    <div class="flex h-full min-h-0 w-full flex-col overflow-hidden" data-testid="pdf-stage">
      <div v-if="!isFullscreen" class="preview-toolbar w-full shrink-0 justify-between gap-1 border-b border-line-subtle bg-surface-1 px-2 py-1 text-xs" data-testid="pdf-toolbar">
        <span class="hidden min-w-0 flex-1 truncate text-fg-muted md:inline">若浏览器无法内联渲染 PDF，可点击新标签页打开或下载。</span>
        <button type="button" class="btn btn-xs hit-target shrink-0 md:hidden" :aria-expanded="hintOpen ? 'true' : 'false'" aria-controls="preview-pdf-hint" @click="hintOpen = !hintOpen"><AppIcon :name="hintOpen ? 'chevron-up' : 'chevron-down'" :size="14" /><span>说明</span></button>
        <div class="flex min-w-0 items-center gap-1">
          <button type="button" class="btn btn-xs hit-target preview-icon-btn shrink-0 sm:w-auto sm:px-3" aria-label="新标签页打开" title="新标签页打开" @click="openInNewTab()"><AppIcon name="external" :size="14" /><span class="hidden sm:inline">新标签页打开</span></button>
          <button type="button" class="btn btn-xs hit-target preview-icon-btn shrink-0 sm:w-auto sm:px-3" aria-label="下载 PDF" title="下载 PDF" @click="emitDownload()"><AppIcon name="download" :size="14" /><span class="hidden sm:inline">下载</span></button>
          <button type="button" class="btn btn-xs hit-target shrink-0" data-testid="pdf-fullscreen-btn" :aria-label="isFullscreen ? '退出全屏 (F / Esc)' : '全屏阅读 (F)'" :title="isFullscreen ? '退出全屏 (F / Esc)' : '全屏阅读 (F)'" @click="toggleFullscreen()"><AppIcon :name="isFullscreen ? 'minimize' : 'maximize'" :size="14" /><span class="hidden sm:inline">全屏阅读 (F)</span></button>
        </div>
      </div>
      <p v-if="!isFullscreen && hintOpen" id="preview-pdf-hint" class="w-full px-2 py-1 text-xs text-fg-muted md:hidden">若移动端或当前浏览器无法内联渲染 PDF，可点击「新标签页打开」，或下载后本地查看。</p>
      <iframe :src="mediaUrl" class="w-full flex-1 min-h-0 border-0 bg-surface-0" title="PDF 预览"></iframe>
    </div>
  `,
});
