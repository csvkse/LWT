import { defineComponent, reactive, ref } from 'vue';
import { CYBER_COLOR_PALETTE, getColorTokenSpec } from '../../utils/pluginVisualAdapter.js';
import { createPluginGroup, deletePluginGroup, pluginPrefsStore, updatePluginGroup } from '../../store/pluginPrefs.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginGroupManagerModal',
  components: { AppIcon },
  props: {
    show: { type: Boolean, default: false },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const saving = ref(false);
    const editingId = ref('');
    const form = reactive({ name: '', icon: '📁', colorToken: 'cyan', sortOrder: 0 });

    function startCreate() {
      editingId.value = '';
      Object.assign(form, { name: '', icon: '📁', colorToken: 'cyan', sortOrder: pluginPrefsStore.groups.length });
    }

    function startEdit(g) {
      editingId.value = g.id;
      Object.assign(form, { name: g.name, icon: g.icon || '📁', colorToken: g.colorToken || 'cyan', sortOrder: g.sortOrder || 0 });
    }

    async function submitGroup() {
      if (!form.name.trim()) return toast.error('请输入分组名称');
      saving.value = true;
      try {
        const res = editingId.value
          ? await updatePluginGroup(editingId.value, { ...form })
          : await createPluginGroup({ ...form });
        if (res.ok) {
          toast.success(editingId.value ? '分组已更新' : '分组已创建');
          startCreate();
        } else {
          toast.error(res.message || '操作失败');
        }
      } finally {
        saving.value = false;
      }
    }

    async function removeGroup(g) {
      const res = await deletePluginGroup(g.id);
      if (res.ok) {
        toast.info(`已删除分组 [${g.name}]`);
        if (editingId.value === g.id) startCreate();
      } else {
        toast.error(res.message || '删除失败');
      }
    }

    return { pluginPrefsStore, CYBER_COLOR_PALETTE, getColorTokenSpec, saving, editingId, form, startCreate, startEdit, submitGroup, removeGroup, emit };
  },
  template: `
    <div v-if="show" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" @click.self="emit('close')" role="dialog" aria-modal="true" aria-label="自定义插件分组管理">
      <div class="panel w-full max-w-lg p-5 space-y-4 bg-surface-0/95 border border-line-subtle">
        <div class="flex items-center justify-between border-b border-line-subtle/50 pb-2.5">
          <h3 class="text-sm font-semibold text-fg-primary flex items-center gap-1.5"><AppIcon name="folder" :size="16" /> 自定义插件分组管理</h3>
          <button type="button" class="text-fg-secondary hover:text-fg-primary text-sm" @click="emit('close')" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
        </div>

        <div class="max-h-56 overflow-y-auto space-y-1.5 pr-1">
          <div v-if="pluginPrefsStore.groups.length === 0" class="text-center text-xs text-fg-muted py-4">暂无自定义分组，可在下方新建</div>
          <div v-for="g in pluginPrefsStore.groups" :key="g.id" class="flex items-center justify-between gap-2 px-3 py-2 rounded border border-line-subtle/50 bg-surface-1/60 text-xs">
            <div class="flex items-center gap-2 min-w-0">
              <span class="px-2 py-0.5 rounded border text-xs" :class="getColorTokenSpec(g.colorToken).badge">{{ g.icon }} {{ g.name }}</span>
              <span class="text-xs text-fg-muted font-mono">排序 {{ g.sortOrder }}</span>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button type="button" class="btn-ghost px-2 py-0.5 text-xs text-action-soft" @click="startEdit(g)">编辑</button>
              <button type="button" class="btn-ghost px-2 py-0.5 text-xs text-danger" @click="removeGroup(g)">删除</button>
            </div>
          </div>
        </div>

        <div class="pt-3 border-t border-line-subtle/50 space-y-2.5 text-xs">
          <div class="font-medium text-fg-secondary">{{ editingId ? '编辑分组' : '新建分组' }}</div>
          <div class="grid grid-cols-12 gap-2">
            <input v-model="form.icon" type="text" class="input col-span-2 text-center text-xs bg-surface-1/90 border-line-subtle text-fg-primary" placeholder="📁" />
            <input v-model="form.name" type="text" class="input col-span-7 text-xs bg-surface-1/90 border-line-subtle text-fg-primary" placeholder="分组名称（如：AI 网关 / 网络排障）" @keyup.enter="submitGroup()" />
            <input v-model.number="form.sortOrder" type="number" class="input col-span-3 text-xs bg-surface-1/90 border-line-subtle text-fg-primary" placeholder="排序" />
          </div>
          <div class="flex flex-wrap gap-1.5">
            <button v-for="c in CYBER_COLOR_PALETTE" :key="c.key" type="button" class="flex items-center gap-1 px-2 py-0.5 rounded border text-xs"
              :class="form.colorToken === c.key ? 'border-action-hover bg-surface-2 text-fg-primary' : 'border-line-subtle/60 bg-surface-1/70 text-fg-secondary'"
              @click="form.colorToken = c.key">
              <span class="w-2 h-2 rounded-full" :class="c.swatch"></span>
              <span>{{ c.label }}</span>
            </button>
          </div>
          <div class="flex justify-end gap-2 pt-1">
            <button v-if="editingId" type="button" class="btn btn-xs" @click="startCreate()">取消编辑</button>
            <button type="button" class="btn btn-primary btn-xs" :disabled="saving" @click="submitGroup()">{{ editingId ? '保存修改' : '+ 添加分组' }}</button>
          </div>
        </div>
      </div>
    </div>
  `,
});
