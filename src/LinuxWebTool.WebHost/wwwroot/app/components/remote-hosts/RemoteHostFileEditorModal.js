import { defineComponent, ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import { openConfirm } from '../../store/modal.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'RemoteHostFileEditorModal',
  components: { AppIcon },
  props: {
    hostId: { type: String, required: true },
    path: { type: String, required: true },
    name: { type: String, default: '' },
  },
  emits: ['close', 'saved'],
  setup(props, { emit }) {
    const content = ref('');
    const original = ref('');
    const loading = ref(true);
    const saving = ref(false);
    const dirty = computed(() => content.value !== original.value);

    async function load() {
      loading.value = true;
      try {
        const res = await http(API.remoteHosts.fileContent(props.hostId), {
          method: 'GET',
          params: { path: props.path },
          timeoutMs: 30000,
        });
        if (res.ok && res.data) {
          content.value = res.data.content ?? '';
          original.value = content.value;
        } else {
          toast.error(res.message || '读取文件内容失败');
          emit('close');
        }
      } catch (err) {
        toast.error(err?.message || '读取文件内容异常');
        emit('close');
      } finally {
        loading.value = false;
      }
    }

    async function save() {
      if (saving.value) return;
      saving.value = true;
      try {
        const res = await http(API.remoteHosts.fileContent(props.hostId), {
          method: 'PUT',
          body: { path: props.path, content: content.value },
          timeoutMs: 30000,
        });
        if (res.ok) {
          original.value = content.value;
          toast.success('文件保存成功');
          emit('saved');
        } else {
          toast.error(res.message || '保存失败');
        }
      } catch (err) {
        toast.error(err?.message || '保存文件请求异常');
      } finally {
        saving.value = false;
      }
    }

    function close() {
      if (!dirty.value) { emit('close'); return; }
      openConfirm({
        title: '放弃未保存修改',
        message: '文件内容已修改但尚未保存，确定要关闭吗？',
        confirmText: '放弃修改',
        danger: true,
        onConfirm: () => emit('close'),
      });
    }

    function onKeydown(event) {
      const mod = event.ctrlKey || event.metaKey;
      if (mod && String(event.key || '').toLowerCase() === 's') {
        event.preventDefault();
        void save();
      }
    }

    let beforeUnload = null;
    onMounted(() => {
      void load();
      if (typeof window !== 'undefined') {
        beforeUnload = (event) => {
          if (!dirty.value) return undefined;
          event.preventDefault();
          event.returnValue = '';
          return '';
        };
        window.addEventListener('beforeunload', beforeUnload);
      }
    });
    onBeforeUnmount(() => {
      if (beforeUnload && typeof window !== 'undefined') window.removeEventListener('beforeunload', beforeUnload);
    });

    return { content, loading, saving, dirty, save, close, onKeydown };
  },
  template: `
    <div class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="远程文件编辑器" data-backdrop-dismiss="locked">
      <div class="panel w-full max-w-4xl h-[85vh] flex flex-col border-action/40 shadow-2xl overflow-hidden">
        <div class="flex items-center justify-between px-4 py-2.5 bg-surface-1 border-b border-line-subtle shrink-0">
          <div class="flex items-center gap-2 text-xs min-w-0">
            <AppIcon class="text-action" name="file" :size="16" />
            <span class="font-semibold text-fg-primary truncate">{{ name }}</span>
            <span class="text-fg-muted font-mono truncate text-xs">{{ path }}</span>
            <span v-if="dirty" class="badge border-warning/50 text-warning">未保存</span>
          </div>
          <button type="button" class="text-fg-secondary hover:text-fg-primary text-lg px-2 cursor-pointer" aria-label="关闭编辑器" @click="close()">×</button>
        </div>
        <div class="flex-1 bg-surface-sunken p-3 overflow-hidden flex flex-col">
          <div v-if="loading" class="flex items-center justify-center h-full text-fg-secondary text-xs">
            <span class="animate-spin text-lg mr-2">↻</span>
            <span>正在拉取远程文件内容...</span>
          </div>
          <textarea
            v-else
            v-model="content"
            class="w-full h-full bg-transparent text-fg-primary font-mono text-xs outline-none resize-none leading-relaxed p-1"
            placeholder="文件为空"
            @keydown="onKeydown($event)">
          </textarea>
        </div>
        <div class="flex items-center justify-between px-4 py-2.5 bg-surface-1 border-t border-line-subtle shrink-0">
          <span class="text-xs text-fg-secondary">字符数: {{ content.length }} · UTF-8 · Ctrl+S 保存</span>
          <div class="flex items-center gap-2">
            <button type="button" class="btn btn-secondary btn-xs" @click="close()">取消</button>
            <button type="button" class="btn btn-primary btn-xs flex items-center gap-1" :disabled="saving" @click="save()">
              <span v-if="saving" class="animate-spin"><AppIcon name="refresh" :size="16" /></span>
              <AppIcon v-else name="save" :size="14" />
              <span>{{ saving ? '保存中...' : '保存更改' }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  `,
});
