// 历史会话列表：搜索过滤、续聊恢复、重命名、分支、导出 Markdown/JSON 与彻底删除。
import { computed, defineComponent, ref } from 'vue';
import AppIcon from '../components/AppIcon.js';
import { filterHistoryItems, normalizeHistoryTitle } from './AssistantHistoryState.js';

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

export default defineComponent({
  name: 'AssistantHistory',
  components: { AppIcon },
  props: {
    open: { type: Boolean, default: false },
    items: { type: Array, default: () => [] },
    loading: { type: Boolean, default: false },
    currentSessionId: { type: String, default: '' },
  },
  emits: ['close', 'refresh', 'select', 'rename', 'remove', 'export', 'fork'],
  setup(props, { emit }) {
    const query = ref('');
    const editingId = ref('');
    const editingTitle = ref('');
    const errorText = ref('');
    const filteredItems = computed(() => filterHistoryItems(props.items, query.value));
    const hasItems = computed(() => props.items.length > 0);
    const hasFiltered = computed(() => filteredItems.value.length > 0);
    function onSearchInput(event) { query.value = String(event?.target?.value ?? ''); }
    function clearQuery() { query.value = ''; }
    function startRename(item) {
      editingId.value = item.sessionId;
      editingTitle.value = item.title || '';
      errorText.value = '';
    }
    function cancelRename() { editingId.value = ''; editingTitle.value = ''; errorText.value = ''; }
    function onRenameInput(event) { editingTitle.value = String(event?.target?.value ?? ''); }
    function saveRename(item) {
      const checked = normalizeHistoryTitle(editingTitle.value);
      if (!checked.ok) { errorText.value = checked.message; return; }
      emit('rename', { item, title: checked.title });
      cancelRename();
    }
    return {
      query, editingId, editingTitle, errorText, filteredItems, hasItems, hasFiltered, formatTime,
      onSearchInput, clearQuery, startRename, cancelRename, onRenameInput, saveRename,
      refresh: () => emit('refresh'), close: () => emit('close'),
      select: (item) => emit('select', item),
      remove: (item) => emit('remove', item),
      exportItem: (item, format) => emit('export', { item, format }),
      fork: (item) => emit('fork', item),
    };
  },
  template: `
    <div v-if="open" class="absolute inset-0 z-overlay bg-surface-1 flex flex-col" role="dialog" aria-modal="true" aria-label="历史会话">
      <header class="flex items-center justify-between gap-2 px-3 py-2 border-b border-line-subtle bg-surface-2">
        <div class="flex items-center gap-2 min-w-0">
          <AppIcon name="clock" :size="15" />
          <span class="text-sm font-semibold text-fg-primary truncate">历史会话</span>
        </div>
        <div class="flex items-center gap-1 shrink-0">
          <button type="button" class="btn btn-xs" :disabled="loading" aria-label="刷新历史会话" @click="refresh()">
            <AppIcon name="refresh" :size="14" /><span class="ml-1">{{ loading ? '加载中…' : '刷新' }}</span>
          </button>
          <button type="button" class="btn btn-xs" aria-label="关闭历史会话" @click="close()">
            <AppIcon name="close" :size="14" />
          </button>
        </div>
      </header>
      <div class="px-3 py-2 border-b border-line-subtle bg-surface-2 flex items-center gap-1.5">
        <input :value="query" type="search" class="input flex-1 min-w-0 text-xs" placeholder="搜索标题、ID 或摘要" aria-label="搜索历史会话" @input="onSearchInput" />
        <button v-if="query" type="button" class="btn btn-xs shrink-0" aria-label="清空历史搜索" @click="clearQuery()"><AppIcon name="close" :size="13" /></button>
      </div>
      <div v-if="errorText" class="px-3 py-1.5 text-xs text-danger border-b border-line-subtle">{{ errorText }}</div>
      <div class="flex-1 min-h-0 overflow-y-auto p-3 flex flex-col gap-2">
        <div v-if="!hasItems" class="text-xs text-fg-muted py-6 text-center">{{ loading ? '正在加载历史会话…' : '暂无历史会话' }}</div>
        <div v-else-if="!hasFiltered" class="text-xs text-fg-muted py-6 text-center">没有匹配的历史会话</div>
        <template v-else>
          <div v-for="item in filteredItems" :key="item.sessionId" class="rounded-lg border flex flex-col min-w-0" :class="item.sessionId === currentSessionId ? 'border-action bg-action/10' : 'border-line-subtle bg-surface-0'">
            <button type="button" class="text-left px-2.5 py-2 flex flex-col gap-1 hover:bg-surface-2 min-w-0" :aria-label="'打开历史会话 ' + (item.title || item.sessionId)" @click="select(item)">
              <span class="text-sm text-fg-primary truncate">{{ item.title || item.sessionId }}</span>
              <span class="text-xs text-fg-muted truncate">{{ item.lastMessage || item.sessionId }}</span>
              <span class="text-xs text-fg-muted flex items-center gap-2 min-w-0">
                <span>{{ item.messageCount || 0 }} 条消息</span>
                <span class="truncate">{{ item.state || 'IDLE' }} · {{ item.mode || 'read_only' }}</span>
                <span class="ml-auto shrink-0">{{ formatTime(item.updatedAt || item.createdAt) }}</span>
              </span>
            </button>
            <div v-if="editingId === item.sessionId" class="border-t border-line-subtle px-2.5 py-2 flex flex-col gap-1.5">
              <input :value="editingTitle" type="text" maxlength="120" class="input w-full text-xs" aria-label="会话新标题" @input="onRenameInput" @keydown.enter.prevent="saveRename(item)" />
              <div class="flex items-center justify-end gap-1">
                <button type="button" class="btn btn-xs" @click="cancelRename()">取消</button>
                <button type="button" class="btn btn-primary btn-xs" @click="saveRename(item)">保存</button>
              </div>
            </div>
            <div class="border-t border-line-subtle px-2 py-1 flex items-center gap-1 flex-wrap">
              <button type="button" class="btn btn-xs" aria-label="重命名会话" title="重命名" @click="startRename(item)"><AppIcon name="edit" :size="13" /><span class="ml-1">重命名</span></button>
              <button type="button" class="btn btn-xs" aria-label="创建会话分支" title="分支" @click="fork(item)"><AppIcon name="copy" :size="13" /><span class="ml-1">分支</span></button>
              <button type="button" class="btn btn-xs" aria-label="导出 Markdown" title="导出 Markdown" @click="exportItem(item, 'md')"><AppIcon name="download" :size="13" /><span class="ml-1">MD</span></button>
              <button type="button" class="btn btn-xs" aria-label="导出 JSON" title="导出 JSON" @click="exportItem(item, 'json')"><AppIcon name="download" :size="13" /><span class="ml-1">JSON</span></button>
              <button type="button" class="btn btn-xs text-danger ml-auto" aria-label="删除会话及其历史" title="彻底删除" @click="remove(item)"><AppIcon name="trash" :size="13" /><span class="ml-1">删除</span></button>
            </div>
          </div>
        </template>
      </div>
    </div>
  `,
});
