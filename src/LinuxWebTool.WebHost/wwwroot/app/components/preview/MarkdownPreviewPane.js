// Markdown 预览面板：复用共享安全渲染器 utils/markdown.js，代码块复制走事件委托。
import { computed, defineComponent } from 'vue';
import { copyToClipboard, renderMarkdown } from '../../utils/markdown.js';
import { toast } from '../../store/toast.js';
import EmptyState from '../EmptyState.js';

export default defineComponent({
  name: 'MarkdownPreviewPane',
  components: { EmptyState },
  props: {
    content: { type: String, default: '' },
    loading: { type: Boolean, default: false },
  },
  setup(props) {
    const html = computed(() => renderMarkdown(props.content));
    async function onContentClick(event) {
      const target = event?.target;
      const trigger = target && typeof target.closest === 'function' ? target.closest('[data-copy-code]') : null;
      if (!trigger) return;
      const block = trigger.closest ? trigger.closest('.assistant-code-block') : null;
      const code = block && typeof block.querySelector === 'function' ? block.querySelector('pre') : null;
      const text = code ? code.textContent || '' : '';
      const ok = await copyToClipboard(text);
      if (ok) toast.success('已复制代码');
      else toast.error('复制失败');
    }
    return { html, onContentClick };
  },
  template: `
    <div class="h-full min-h-0 overflow-auto overscroll-contain">
      <EmptyState v-if="!loading && !content" icon="file" title="空 Markdown 文件" description="当前文件没有可渲染内容。" />
      <div v-else class="p-4 preview-markdown" @click="onContentClick($event)" v-html="html"></div>
    </div>
  `,
});
