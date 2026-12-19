import { computed, defineComponent, nextTick, ref, watch } from 'vue';
import AppIcon from '../AppIcon.js';
import { cleanFavoriteGroup, defaultAliasForPath, listFavoriteGroups } from '../../store/fileFavorites.js';
import { FAV_REORDER_MIME, computeFavoriteDropIndex } from './FavoritesOverflowPopover.js';

export default defineComponent({
  name: 'FavoritesManageModal',
  components: { AppIcon },
  props: {
    show: { type: Boolean, default: false },
    favorites: { type: Array, default: () => [] },
  },
  emits: ['close', 'navigate', 'rename', 'remove', 'move', 'pin', 'reorder', 'set-group', 'rename-group', 'dissolve-group'],
  setup(props, { emit }) {
    const query = ref('');
    const editingPath = ref('');
    const aliasInput = ref('');
    const aliasInputRef = ref(null);

    const newGroupName = ref('');
    const draftGroups = ref([]); // 新建但暂未拖入条目的空分组
    const editingGroup = ref('');
    const groupInput = ref('');

    const draggingPath = ref('');
    const dropHint = ref(null); // { kind: 'row'|'section', path?, group, after? }

    const allGroups = computed(() => {
      const merged = listFavoriteGroups(props.favorites).slice();
      for (const name of draftGroups.value) {
        if (name && !merged.includes(name)) merged.push(name);
      }
      return merged;
    });

    const filteredFavorites = computed(() => {
      const q = query.value.trim().toLowerCase();
      if (!q) return props.favorites;
      return props.favorites.filter((f) =>
        String(f?.alias || '').toLowerCase().includes(q)
        || String(f?.path || '').toLowerCase().includes(q)
        || String(f?.group || '').toLowerCase().includes(q),
      );
    });

    const sections = computed(() => {
      const q = query.value.trim();
      const list = filteredFavorites.value;
      const ungrouped = list.filter((f) => !f.group);
      const out = [{ name: '', label: '未分组', items: ungrouped }];
      for (const g of allGroups.value) {
        const items = list.filter((f) => f.group === g);
        if (!q || items.length > 0 || g.toLowerCase().includes(q.toLowerCase())) {
          out.push({ name: g, label: g, items });
        }
      }
      return out;
    });

    const canDrag = computed(() => !query.value.trim());

    watch(() => props.show, (open) => {
      if (open) { query.value = ''; editingPath.value = ''; editingGroup.value = ''; newGroupName.value = ''; }
      else { draggingPath.value = ''; dropHint.value = null; draftGroups.value = []; }
    });

    function createGroup() {
      const name = cleanFavoriteGroup(newGroupName.value);
      if (!name) return;
      if (!allGroups.value.includes(name)) draftGroups.value = [...draftGroups.value, name];
      newGroupName.value = '';
    }

    function startRenameGroup(name) { editingGroup.value = name; groupInput.value = name; }

    function submitRenameGroup(oldName) {
      const next = cleanFavoriteGroup(groupInput.value);
      editingGroup.value = '';
      if (!next || next === oldName) return;
      draftGroups.value = draftGroups.value.filter((g) => g !== oldName);
      if (props.favorites.some((f) => f.group === oldName)) emit('rename-group', { oldName, newName: next });
      else if (!allGroups.value.includes(next)) draftGroups.value = [...draftGroups.value, next];
    }

    function dissolveGroup(name) {
      draftGroups.value = draftGroups.value.filter((g) => g !== name);
      if (props.favorites.some((f) => f.group === name)) emit('dissolve-group', name);
    }

    function startRename(item) {
      editingPath.value = item.path;
      aliasInput.value = item.alias || defaultAliasForPath(item.path);
      nextTick(() => { aliasInputRef.value?.focus?.(); aliasInputRef.value?.select?.(); });
    }

    function submitRename(path) {
      const alias = aliasInput.value.trim();
      if (alias) emit('rename', { path, alias });
      editingPath.value = '';
      aliasInput.value = '';
    }

    function onDragStart(fav, event) {
      if (!canDrag.value || !fav?.path) return;
      draggingPath.value = fav.path;
      dropHint.value = null;
      if (event?.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(FAV_REORDER_MIME, fav.path);
        event.dataTransfer.setData('text/plain', fav.path);
      }
    }

    function onDragEnd() { draggingPath.value = ''; dropHint.value = null; }

    function isReorder(event) {
      return Boolean(draggingPath.value || (event?.dataTransfer?.types && Array.from(event.dataTransfer.types).includes(FAV_REORDER_MIME)));
    }

    function onRowDragOver(fav, event) {
      if (!canDrag.value || !isReorder(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = event.currentTarget?.getBoundingClientRect?.();
      dropHint.value = { kind: 'row', path: fav.path, group: fav.group || '', after: rect ? event.clientY >= rect.top + rect.height / 2 : false };
    }

    function onRowDrop(fav, event) {
      if (!canDrag.value || !isReorder(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const fromPath = draggingPath.value;
      const targetGroup = fav.group || '';
      const after = Boolean(dropHint.value?.after);
      onDragEnd();
      if (!fromPath || fromPath === fav.path) return;
      const fromItem = props.favorites.find((f) => f.path === fromPath);
      if (!fromItem) return;
      if ((fromItem.group || '') !== targetGroup) emit('set-group', { path: fromPath, group: targetGroup });
      const fromIndex = props.favorites.findIndex((f) => f.path === fromPath);
      const targetIndex = props.favorites.findIndex((f) => f.path === fav.path);
      const toIndex = computeFavoriteDropIndex(fromIndex, targetIndex, after);
      if (toIndex !== fromIndex) emit('reorder', { fromIndex, toIndex });
    }

    function onSectionDragOver(groupName, event) {
      if (!canDrag.value || !isReorder(event)) return;
      event.preventDefault();
      dropHint.value = { kind: 'section', group: groupName };
    }

    function onSectionDrop(groupName, event) {
      if (!canDrag.value || !isReorder(event)) return;
      event.preventDefault();
      const fromPath = draggingPath.value;
      onDragEnd();
      if (!fromPath) return;
      draftGroups.value = draftGroups.value.filter((g) => g !== groupName);
      emit('set-group', { path: fromPath, group: groupName });
    }

    function onSelectGroup(path, event) {
      const next = event?.target?.value || '';
      draftGroups.value = draftGroups.value.filter((g) => g !== next);
      emit('set-group', { path, group: next });
    }

    return {
      query, editingPath, aliasInput, aliasInputRef,
      newGroupName, editingGroup, groupInput, allGroups, sections, canDrag,
      draggingPath, dropHint,
      createGroup, startRenameGroup, submitRenameGroup, dissolveGroup,
      startRename, submitRename, cancelRename: () => { editingPath.value = ''; },
      onDragStart, onDragEnd, onRowDragOver, onRowDrop, onSectionDragOver, onSectionDrop, onSelectGroup,
      close: () => emit('close'),
      navigate: (path) => { emit('navigate', path); emit('close'); },
      move: (fav, offset) => emit('move', { path: fav.path, offset }),
    };
  },
  template: `
    <teleport to="body">
      <div
        v-if="show"
        class="fixed inset-0 z-sheet flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4"
        role="dialog"
        aria-modal="true"
        aria-label="路径收藏夹管理"
        @click.self="close()"
      >
        <div class="panel w-full max-w-2xl p-5 max-h-[90vh] flex flex-col">
          <div class="flex items-center gap-2 mb-3 shrink-0">
            <AppIcon name="star" :size="16" class="text-warning" />
            <h3 class="font-display text-base text-action-soft">路径收藏夹管理</h3>
            <span class="text-xs text-fg-muted">共 {{ favorites.length }} 项 · {{ allGroups.length }} 个分组</span>
            <button type="button" class="btn btn-xs ml-auto" aria-label="关闭收藏夹管理" @click="close()">
              <AppIcon name="close" :size="13" />
            </button>
          </div>

          <div class="w-full max-w-full flex flex-wrap items-center gap-2 mb-3 shrink-0">
            <input v-model="query" type="text" class="input flex-1 min-w-[10rem]" placeholder="搜索别名、路径或分组…" aria-label="筛选收藏夹" />
            <div class="flex items-center gap-1.5 shrink-0">
              <input v-model="newGroupName" type="text" class="input w-36" placeholder="新建分组名…" aria-label="新建分组名" @keyup.enter="createGroup()" />
              <button type="button" class="btn btn-xs shrink-0" :disabled="!newGroupName.trim()" @click="createGroup()">
                <AppIcon name="plus" :size="12" /> 新建分组
              </button>
            </div>
          </div>

          <p v-if="!favorites.length && !allGroups.length" class="text-xs text-fg-muted py-6 text-center">暂无收藏路径，可在路径栏点击「收藏当前路径」或目录行内收藏。</p>

          <div v-else class="flex flex-col gap-3 flex-1 min-h-0 max-h-[60vh] overflow-y-auto pr-1">
            <section
              v-for="sec in sections"
              :key="'sec-' + sec.name"
              class="rounded-lg border p-2 transition-colors"
              :class="dropHint?.kind === 'section' && dropHint?.group === sec.name ? 'border-action bg-action/10' : 'border-line-subtle/70 bg-surface-0/40'"
              @dragover="onSectionDragOver(sec.name, $event)"
              @drop="onSectionDrop(sec.name, $event)"
            >
              <div class="flex items-center gap-1.5 px-1 pb-1.5 mb-1.5 border-b border-line-subtle/50 text-xs">
                <AppIcon :name="sec.name ? 'folder' : 'star'" :size="12" :class="sec.name ? 'text-action-soft' : 'text-fg-muted'" />
                <template v-if="sec.name && editingGroup === sec.name">
                  <input v-model="groupInput" type="text" class="input w-40" @keyup.enter="submitRenameGroup(sec.name)" @keyup.esc="editingGroup = ''" @blur="submitRenameGroup(sec.name)" />
                </template>
                <span v-else class="font-medium text-fg-primary">{{ sec.label }}</span>
                <span class="text-fg-muted">({{ sec.items.length }})</span>
                <div v-if="sec.name" class="flex items-center gap-1 ml-auto">
                  <button type="button" class="btn btn-ghost btn-xs p-0.5 text-fg-muted hover:text-action-soft" title="重命名分组" aria-label="重命名分组" @click="startRenameGroup(sec.name)"><AppIcon name="edit" :size="12" /></button>
                  <button type="button" class="btn btn-ghost btn-xs p-0.5 text-fg-muted hover:text-warning" title="解散分组（保留收藏项并退回未分组）" aria-label="解散分组" @click="dissolveGroup(sec.name)"><AppIcon name="trash" :size="12" /></button>
                </div>
              </div>

              <div v-if="!sec.items.length" class="text-xs text-fg-muted px-2 py-2">将收藏项拖拽到此分组，或在条目右侧选择分组</div>
              <div v-else class="flex flex-col gap-1.5 max-h-[55dvh]">
                <div
                  v-for="fav in sec.items"
                  :key="fav.path"
                  :draggable="canDrag && editingPath !== fav.path"
                  class="flex flex-wrap sm:flex-nowrap items-center gap-2 bg-surface-1/70 border border-line-subtle/60 rounded-md px-2 py-1.5 transition-colors"
                  :class="[draggingPath === fav.path ? 'opacity-50' : '', dropHint?.kind === 'row' && dropHint?.path === fav.path ? (dropHint.after ? 'border-b-2 border-b-action' : 'border-t-2 border-t-action') : '']"
                  @dragstart="onDragStart(fav, $event)"
                  @dragend="onDragEnd()"
                  @dragover="onRowDragOver(fav, $event)"
                  @drop="onRowDrop(fav, $event)"
                >
                  <template v-if="editingPath === fav.path">
                    <input ref="aliasInputRef" v-model="aliasInput" type="text" class="input flex-1 min-w-0" placeholder="收藏别名" @keyup.enter="submitRename(fav.path)" @keyup.esc="cancelRename()" />
                    <button type="button" class="btn btn-xs shrink-0" @click="submitRename(fav.path)">保存</button>
                    <button type="button" class="btn btn-xs shrink-0" @click="cancelRename()">取消</button>
                  </template>
                  <template v-else>
                    <span v-if="canDrag" class="text-fg-muted cursor-grab shrink-0" title="拖拽跨组或组内排序" aria-hidden="true"><AppIcon name="more" :size="13" class="rotate-90" /></span>
                    <div class="flex flex-col min-w-0 flex-1">
                      <span class="text-xs text-fg-primary truncate">{{ fav.alias }}</span>
                      <span class="text-xs text-fg-muted font-mono truncate" :title="fav.path">{{ fav.path }}</span>
                    </div>
                    <select class="select text-xs max-w-[7.5rem] shrink-0" :value="fav.group || ''" aria-label="所属分组" @change="onSelectGroup(fav.path, $event)">
                      <option value="">未分组</option>
                      <option v-for="g in allGroups" :key="g" :value="g">{{ g }}</option>
                    </select>
                    <button type="button" class="btn btn-xs shrink-0" title="跳转" @click="navigate(fav.path)">跳转</button>
                    <button type="button" class="btn btn-xs shrink-0" title="编辑别名" aria-label="编辑别名" @click="startRename(fav)"><AppIcon name="edit" :size="12" /></button>
                    <button type="button" class="btn btn-xs shrink-0" :disabled="fav.path === favorites[0]?.path" title="置顶" aria-label="置顶" @click="$emit('pin', fav.path)"><AppIcon name="pin" :size="12" /></button>
                    <button type="button" class="btn btn-xs shrink-0" :disabled="fav.path === favorites[0]?.path" title="上移" aria-label="上移" @click="move(fav, -1)"><AppIcon name="arrowUp" :size="12" /></button>
                    <button type="button" class="btn btn-xs shrink-0" :disabled="fav.path === favorites[favorites.length - 1]?.path" title="下移" aria-label="下移" @click="move(fav, 1)"><AppIcon name="arrowDown" :size="12" /></button>
                    <button type="button" class="btn btn-xs btn-danger shrink-0" title="删除收藏" aria-label="删除收藏" @click="$emit('remove', fav.path)"><AppIcon name="trash" :size="12" /></button>
                  </template>
                </div>
              </div>
            </section>
          </div>

          <div class="flex items-center justify-between gap-2 mt-4 shrink-0">
            <span class="text-xs text-fg-muted">{{ canDrag ? '支持拖拽跨组移动或调整顺序；解散分组不会删除收藏' : '清空搜索后可拖拽排序' }}</span>
            <button type="button" class="btn" @click="close()">关闭</button>
          </div>
        </div>
      </div>
    </teleport>
  `,
});
