import { computed, defineComponent, reactive, ref, watch } from 'vue';
import { CYBER_COLOR_PALETTE, getColorTokenSpec } from '../../utils/pluginVisualAdapter.js';
import {
  batchAssignPluginGroup,
  createPluginGroup,
  deletePluginGroup,
  pluginPrefsStore,
  updatePluginGroup,
} from '../../store/pluginPrefs.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginGroupManagerModal',
  components: { AppIcon },
  props: {
    show: { type: Boolean, default: false },
    plugins: { type: Array, default: () => [] },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const saving = ref(false);
    const editingId = ref('');
    const form = reactive({ name: '', icon: '', colorToken: 'cyan', sortOrder: 0 });

    const managingGroup = ref(null);
    const memberKeyword = ref('');
    const onlyUngroupedOrCurrent = ref(true);
    const selectedIds = ref([]);
    const originalMemberIds = ref([]);
    const savingMembers = ref(false);

    function startCreate() {
      editingId.value = '';
      Object.assign(form, { name: '', icon: '', colorToken: 'cyan', sortOrder: pluginPrefsStore.groups.length });
    }

    function startEdit(g) {
      editingId.value = g.id;
      Object.assign(form, { name: g.name, icon: g.icon || '', colorToken: g.colorToken || 'cyan', sortOrder: g.sortOrder || 0 });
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
        if (managingGroup.value && managingGroup.value.id === g.id) backToGroups();
      } else {
        toast.error(res.message || '删除失败');
      }
    }

    const allPlugins = computed(() => (Array.isArray(props.plugins) ? props.plugins : []));

    const groupList = computed(() => pluginPrefsStore.groups.filter((g) => g && g.id));

    function memberCount(groupId) {
      return allPlugins.value.filter((p) => (pluginPrefsStore.prefsMap[p.id]?.groupId || null) === groupId).length;
    }

    function displayName(plugin) {
      return pluginPrefsStore.prefsMap[plugin.id]?.alias || plugin.name || plugin.id;
    }

    function currentGroupLabel(plugin) {
      const gid = pluginPrefsStore.prefsMap[plugin.id]?.groupId || null;
      const group = gid ? pluginPrefsStore.groups.find((g) => g.id === gid) : null;
      return group ? `${group.icon ? group.icon + ' ' : ''}${group.name}` : '未分组';
    }

    const memberCandidates = computed(() => {
      const kw = memberKeyword.value.trim().toLowerCase();
      const managingId = managingGroup.value?.id || null;
      return allPlugins.value.filter((p) => {
        const gid = pluginPrefsStore.prefsMap[p.id]?.groupId || null;
        if (onlyUngroupedOrCurrent.value && gid && gid !== managingId) return false;
        if (!kw) return true;
        const alias = pluginPrefsStore.prefsMap[p.id]?.alias || '';
        return (p.name || '').toLowerCase().includes(kw)
          || alias.toLowerCase().includes(kw)
          || (p.id || '').toLowerCase().includes(kw);
      });
    });

    const selectedSet = computed(() => new Set(selectedIds.value));

    const selectedCandidateCount = computed(() => memberCandidates.value.filter((p) => selectedSet.value.has(p.id)).length);

    function isSelected(pluginId) {
      return selectedSet.value.has(pluginId);
    }

    function toggleMember(pluginId) {
      if (selectedSet.value.has(pluginId)) {
        selectedIds.value = selectedIds.value.filter((id) => id !== pluginId);
      } else {
        selectedIds.value = [...selectedIds.value, pluginId];
      }
    }

    function selectAllVisible() {
      const next = new Set(selectedIds.value);
      for (const p of memberCandidates.value) next.add(p.id);
      selectedIds.value = [...next];
    }

    function clearSelected() {
      selectedIds.value = [];
    }

    function startManageMembers(g) {
      managingGroup.value = g;
      editingId.value = '';
      memberKeyword.value = '';
      onlyUngroupedOrCurrent.value = true;
      const members = allPlugins.value
        .filter((p) => (pluginPrefsStore.prefsMap[p.id]?.groupId || null) === g.id)
        .map((p) => p.id);
      originalMemberIds.value = members;
      selectedIds.value = [...members];
    }

    function backToGroups() {
      managingGroup.value = null;
      memberKeyword.value = '';
      selectedIds.value = [];
      originalMemberIds.value = [];
    }

    async function saveMembers() {
      const group = managingGroup.value;
      if (!group || savingMembers.value) return;
      const original = new Set(originalMemberIds.value);
      const current = new Set(selectedIds.value);
      const toAdd = [...current].filter((id) => !original.has(id));
      const toRemove = [...original].filter((id) => !current.has(id));
      if (toAdd.length === 0 && toRemove.length === 0) {
        toast.info('成员无变更');
        backToGroups();
        return;
      }
      savingMembers.value = true;
      try {
        const addRes = toAdd.length > 0 ? await batchAssignPluginGroup(toAdd, group.id) : { ok: true, updated: 0, failed: 0 };
        const removeRes = toRemove.length > 0 ? await batchAssignPluginGroup(toRemove, null) : { ok: true, updated: 0, failed: 0 };
        const changed = (addRes?.updated || 0) + (removeRes?.updated || 0);
        const failed = (addRes?.failed || 0) + (removeRes?.failed || 0);
        if (failed > 0) {
          toast.error(`已更新 ${changed} 项，${failed} 项失败`);
        } else {
          toast.success(`成员已保存，共变更 ${changed} 项`);
        }
        backToGroups();
      } catch {
        toast.error('保存成员失败');
      } finally {
        savingMembers.value = false;
      }
    }

    watch(() => props.show, (open) => {
      if (!open) {
        backToGroups();
        startCreate();
      }
    });

    return {
      pluginPrefsStore,
      CYBER_COLOR_PALETTE,
      getColorTokenSpec,
      saving,
      editingId,
      form,
      startCreate,
      startEdit,
      submitGroup,
      removeGroup,
      managingGroup,
      memberKeyword,
      onlyUngroupedOrCurrent,
      selectedIds,
      savingMembers,
      groupList,
      memberCount,
      displayName,
      currentGroupLabel,
      memberCandidates,
      selectedCandidateCount,
      isSelected,
      toggleMember,
      selectAllVisible,
      clearSelected,
      startManageMembers,
      backToGroups,
      saveMembers,
      emit,
    };
  },
  template: `
    <div v-if="show" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" @click.self="emit('close')" role="dialog" aria-modal="true" aria-label="自定义插件分组管理">
      <div class="panel w-full p-5 space-y-4 bg-surface-0/95 border border-line-subtle" :class="managingGroup ? 'max-w-2xl' : 'max-w-lg'">
        <div class="flex items-center justify-between border-b border-line-subtle/50 pb-2.5">
          <h3 class="text-sm font-semibold text-fg-primary flex items-center gap-1.5">
            <AppIcon name="folder" :size="16" />
            <span v-if="managingGroup">管理成员 · {{ managingGroup.icon ? managingGroup.icon + ' ' : '' }}{{ managingGroup.name }}</span>
            <span v-else>自定义插件分组管理</span>
          </h3>
          <button type="button" class="text-fg-secondary hover:text-fg-primary text-sm" @click="emit('close')" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
        </div>

        <template v-if="managingGroup">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <button type="button" class="btn btn-ghost btn-xs text-action-soft border border-line-subtle/50 flex items-center gap-1" @click="backToGroups()">
              <AppIcon name="back" :size="14" /> 返回分组列表
            </button>
            <span class="text-xs text-fg-muted">已勾选 {{ selectedIds.length }} 项</span>
          </div>

          <div class="flex flex-wrap items-center gap-2 text-xs">
            <div class="relative flex-1 min-w-[160px]">
              <AppIcon class="absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted pointer-events-none" name="search" :size="14" />
              <input
                v-model="memberKeyword"
                type="text"
                class="input pl-7 pr-2 w-full bg-surface-1/90 border border-line-subtle/80 focus:border-action-hover text-fg-primary placeholder:text-fg-muted"
                placeholder="搜索插件名称、别名或 ID"
              />
            </div>
            <label class="inline-flex items-center gap-1.5 text-fg-secondary cursor-pointer select-none">
              <input type="checkbox" class="accent-action" :checked="onlyUngroupedOrCurrent" @change="onlyUngroupedOrCurrent = $event.target.checked" />
              <span>仅看未分组或本组</span>
            </label>
            <button type="button" class="btn btn-ghost btn-xs text-action-soft border border-line-subtle/50" @click="selectAllVisible()">全选当前</button>
            <button type="button" class="btn btn-ghost btn-xs text-fg-secondary border border-line-subtle/50" @click="clearSelected()">清空当前</button>
          </div>

          <div class="max-h-72 overflow-y-auto space-y-1 pr-1 border border-line-subtle/40 rounded-lg p-1.5 bg-surface-1/40">
            <div v-if="memberCandidates.length === 0" class="text-center text-xs text-fg-muted py-6">没有符合条件的插件</div>
            <label
              v-for="p in memberCandidates"
              :key="'mem-' + p.id"
              class="flex items-center gap-2 px-2.5 py-1.5 rounded border border-line-subtle/50 bg-surface-1/70 text-xs cursor-pointer transition-colors hover:border-action/40"
              :class="isSelected(p.id) ? 'ring-2 ring-action border-action/40' : ''"
            >
              <input type="checkbox" class="accent-action shrink-0" :checked="isSelected(p.id)" @change="toggleMember(p.id)" />
              <span class="text-fg-primary font-medium truncate">{{ displayName(p) }}</span>
              <span class="text-fg-muted font-mono truncate">{{ p.id }}</span>
              <span class="ml-auto shrink-0 px-2 py-0.5 rounded border text-xs" :class="pluginPrefsStore.prefsMap[p.id]?.groupId === managingGroup.id ? getColorTokenSpec(managingGroup.colorToken).badge : 'bg-surface-2/70 border-line-subtle/50 text-fg-secondary'">{{ currentGroupLabel(p) }}</span>
            </label>
          </div>

          <div class="flex justify-end gap-2 pt-1 border-t border-line-subtle/50">
            <button type="button" class="btn btn-xs" @click="backToGroups()">取消</button>
            <button type="button" class="btn btn-primary btn-xs" :disabled="savingMembers" @click="saveMembers()">{{ savingMembers ? '保存中...' : '保存成员' }}</button>
          </div>
        </template>

        <template v-else>
          <div class="max-h-56 overflow-y-auto space-y-1.5 pr-1">
            <div v-if="groupList.length === 0" class="text-center text-xs text-fg-muted py-4">暂无自定义分组，可在下方新建</div>
            <div v-for="g in groupList" :key="g.id" class="flex items-center justify-between gap-2 px-3 py-2 rounded border border-line-subtle/50 bg-surface-1/60 text-xs">
              <div class="flex items-center gap-2 min-w-0 flex-wrap">
                <span class="px-2 py-0.5 rounded border text-xs" :class="getColorTokenSpec(g.colorToken).badge">{{ g.icon }} {{ g.name }}</span>
                <span class="text-xs text-fg-muted font-mono">{{ memberCount(g.id) }} 个插件</span>
                <span class="text-xs text-fg-muted font-mono">排序 {{ g.sortOrder }}</span>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button type="button" class="btn btn-ghost btn-xs text-action-soft" @click="startManageMembers(g)">管理成员</button>
                <button type="button" class="btn btn-ghost btn-xs text-action-soft" @click="startEdit(g)">编辑</button>
                <button type="button" class="btn btn-ghost btn-xs text-danger" @click="removeGroup(g)">删除</button>
              </div>
            </div>
          </div>

          <div class="pt-3 border-t border-line-subtle/50 space-y-2.5 text-xs">
            <div class="font-medium text-fg-secondary">{{ editingId ? '编辑分组' : '新建分组' }}</div>
            <div class="grid grid-cols-12 gap-2">
              <input v-model="form.icon" type="text" class="input col-span-2 text-center bg-surface-1/90 border-line-subtle text-fg-primary" placeholder="图标 (可选)" />
              <input v-model="form.name" type="text" class="input col-span-7 bg-surface-1/90 border-line-subtle text-fg-primary" placeholder="分组名称（如：AI 网关 / 网络排障）" @keyup.enter="submitGroup()" />
              <input v-model.number="form.sortOrder" type="number" class="input col-span-3 bg-surface-1/90 border-line-subtle text-fg-primary" placeholder="排序" />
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
        </template>
      </div>
    </div>
  `,
});
