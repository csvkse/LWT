import { defineComponent } from 'vue';
import AppIcon from '../AppIcon.js';
import { formatBytes } from '../../utils/format.js';

export default defineComponent({
  name: 'RemoteHostUploadTray',
  components: { AppIcon },
  props: { items: { type: Array, default: () => [] } },
  emits: ['cancel', 'retry', 'remove', 'clear'],
  setup(props, { emit }) {
    const statusText = (status) => (
      status === 'queued' ? '排队中' : status === 'uploading' ? '上传中' : status === 'success' ? '已完成' : status === 'cancelled' ? '已取消' : '失败'
    );
    const statusClass = (status) => (
      status === 'success' ? 'text-success' : status === 'error' ? 'text-danger' : status === 'cancelled' ? 'text-fg-muted' : 'text-action-soft'
    );
    function cancel(id) { emit('cancel', id); }
    function retry(id) { emit('retry', id); }
    function remove(id) { emit('remove', id); }
    function clear() { emit('clear'); }
    return { formatBytes, statusText, statusClass, cancel, retry, remove, clear };
  },
  template: `
    <div v-if="items.length" class="border-b border-line-subtle/80 bg-surface-0/70 px-4 py-2 shrink-0 text-xs">
      <div class="flex items-center justify-between mb-1">
        <span class="text-fg-secondary">上传队列 ({{ items.length }})</span>
        <button type="button" class="btn btn-xs" @click="clear()">清理已结束</button>
      </div>
      <div class="max-h-32 overflow-y-auto flex flex-col gap-1">
        <div v-for="item in items" :key="item.id" class="flex items-center gap-2">
          <span class="truncate min-w-0 flex-1" :title="item.name">{{ item.name }}</span>
          <span class="text-fg-muted shrink-0">{{ formatBytes(item.size) }}</span>
          <span class="shrink-0" :class="statusClass(item.status)">{{ statusText(item.status) }} {{ item.status === 'uploading' ? item.progress + '%' : '' }}</span>
          <span v-if="item.error" class="text-danger truncate max-w-[10rem]" :title="item.error">{{ item.error }}</span>
          <button v-if="item.status === 'uploading' || item.status === 'queued'" type="button" class="btn btn-xs shrink-0" @click="cancel(item.id)">取消</button>
          <button v-if="item.status === 'error' || item.status === 'cancelled'" type="button" class="btn btn-xs shrink-0" @click="retry(item.id)">重试</button>
          <button v-if="item.status !== 'uploading'" type="button" class="text-fg-muted hover:text-danger shrink-0" aria-label="移除任务" @click="remove(item.id)"><AppIcon name="close" :size="12" /></button>
        </div>
      </div>
    </div>
  `,
});
