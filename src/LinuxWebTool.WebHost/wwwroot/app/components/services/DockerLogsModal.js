import { defineComponent } from 'vue';
import AppIcon from '../AppIcon.js';

// Docker 容器实时日志弹窗
export default defineComponent({
  name: 'DockerLogsModal',
  components: { AppIcon },
  props: {
    open: { type: Boolean, default: false },
    containerId: { type: String, default: '' },
    content: { type: String, default: '' },
    loading: { type: Boolean, default: false },
  },
  emits: ['close', 'refresh'],
  template: `
    <div v-if="open" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="容器实时日志" @click.self="$emit('close')">
      <div class="panel max-w-4xl w-full max-h-[85vh] flex flex-col border-action/40 shadow-2xl">
        <div class="p-3.5 border-b border-line-subtle/50 flex items-center justify-between">
          <span class="font-display font-semibold text-fg-primary text-sm">容器实时日志 ({{ containerId.slice(0, 12) }})</span>
          <button type="button" class="btn btn-xs" @click="$emit('close')"><AppIcon name="close" :size="14" /> 关闭</button>
        </div>
        <div class="p-4 flex-1 overflow-auto bg-surface-sunken">
          <pre class="font-mono text-xs text-fg-secondary whitespace-pre-wrap leading-relaxed select-text">{{ content }}</pre>
        </div>
        <div class="p-3 border-t border-line-subtle/50 flex justify-end gap-2">
          <button type="button" class="btn btn-xs" :disabled="loading" @click="$emit('refresh')"><AppIcon name="refresh" :size="14" /> 重新拉取</button>
          <button type="button" class="btn btn-xs btn-primary" @click="$emit('close')">完成</button>
        </div>
      </div>
    </div>
  `,
});
