import { defineComponent, ref } from 'vue';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'RemoteHostGroupTree',
  components: { AppIcon },
  props: {
    groups: { type: Array, default: () => [] },
    tags: { type: Array, default: () => [] },
    groupFilter: { type: String, default: 'all' },
    tagFilter: { type: String, default: '' },
    hostCounts: { type: Object, default: () => ({}) },
  },
  emits: ['select-group', 'select-tag', 'create-group', 'delete-group'],
  setup(props, { emit }) {
    const newGroupName = ref('');
    const showCreate = ref(false);

    function selectGroup(id) { emit('select-group', id); }
    function selectTag(tag) { emit('select-tag', props.tagFilter === tag ? '' : tag); }
    function toggleCreate() { showCreate.value = !showCreate.value; newGroupName.value = ''; }
    function submitCreate() {
      const name = newGroupName.value.trim();
      if (!name) return;
      emit('create-group', name);
      newGroupName.value = '';
      showCreate.value = false;
    }
    function onDeleteGroup(group) { emit('delete-group', group); }

    return { newGroupName, showCreate, selectGroup, selectTag, toggleCreate, submitCreate, onDeleteGroup };
  },
  template: `
    <div class="flex flex-col gap-3 text-xs">
      <div class="flex items-center justify-between">
        <span class="font-semibold text-fg-primary">主机分组</span>
        <button type="button" class="text-action hover:text-action-soft" :aria-label="showCreate ? '收起新建分组' : '新建分组'" @click="toggleCreate()">
          <AppIcon name="plus" :size="14" />
        </button>
      </div>
      <div v-if="showCreate" class="flex items-center gap-1">
        <input v-model="newGroupName" type="text" class="input flex-1 min-w-0" placeholder="分组名称" @keyup.enter="submitCreate()" />
        <button type="button" class="btn btn-primary btn-xs shrink-0" @click="submitCreate()">建</button>
      </div>
      <div class="flex flex-col gap-1">
        <button
          type="button"
          class="flex items-center justify-between px-2 py-1.5 rounded cursor-pointer text-left"
          :class="groupFilter === 'all' ? 'bg-action/15 text-action-soft' : 'text-fg-secondary hover:bg-surface-1'"
          @click="selectGroup('all')">
          <span>全部主机</span>
          <span class="text-fg-muted">{{ hostCounts.all || 0 }}</span>
        </button>
        <button
          type="button"
          class="flex items-center justify-between px-2 py-1.5 rounded cursor-pointer text-left"
          :class="groupFilter === '__ungrouped__' ? 'bg-action/15 text-action-soft' : 'text-fg-secondary hover:bg-surface-1'"
          @click="selectGroup('__ungrouped__')">
          <span>未分组</span>
          <span class="text-fg-muted">{{ hostCounts.__ungrouped__ || 0 }}</span>
        </button>
        <div
          v-for="group in groups"
          :key="group.id"
          class="flex items-center justify-between gap-1 px-2 py-1.5 rounded"
          :class="groupFilter === group.id ? 'bg-action/15 text-action-soft' : 'text-fg-secondary hover:bg-surface-1'">
          <button type="button" class="flex-1 min-w-0 text-left truncate cursor-pointer" :title="group.name" @click="selectGroup(group.id)">
            {{ group.name }}
          </button>
          <span class="text-fg-muted shrink-0">{{ hostCounts[group.id] || 0 }}</span>
          <button type="button" class="text-fg-muted hover:text-danger shrink-0 cursor-pointer" title="删除分组" :aria-label="'删除分组 ' + group.name" @click="onDeleteGroup(group)">
            <AppIcon name="close" :size="12" />
          </button>
        </div>
      </div>
      <div v-if="tags.length" class="flex flex-col gap-1.5 border-t border-line-subtle/60 pt-2">
        <span class="font-semibold text-fg-primary">标签过滤</span>
        <div class="flex flex-wrap gap-1">
          <button
            v-for="tag in tags"
            :key="tag"
            type="button"
            class="badge cursor-pointer"
            :class="tagFilter === tag ? 'border-action/60 text-action-soft bg-action/15' : 'border-line-strong text-fg-secondary'"
            @click="selectTag(tag)">
            #{{ tag }}
          </button>
        </div>
      </div>
    </div>
  `,
});
