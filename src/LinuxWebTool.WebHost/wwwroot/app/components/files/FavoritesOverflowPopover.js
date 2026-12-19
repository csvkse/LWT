import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppIcon from '../AppIcon.js';

export const FAV_REORDER_MIME = 'application/x-lwt-fav-reorder';

// 精确计算一行内可完整容纳的收藏项数量（杜绝半截裁切），全部可放下时无需预留溢出按钮宽度。
export function computeVisibleFavoriteCount(itemWidths, availableWidth, { gap = 6, overflowBtnWidth = 64 } = {}) {
  const widths = Array.isArray(itemWidths) ? itemWidths : [];
  const total = widths.length;
  if (total === 0) return 0;
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return total;

  let fullSum = 0;
  for (let i = 0; i < total; i += 1) {
    fullSum += (i > 0 ? gap : 0) + Math.max(0, Number(widths[i]) || 0);
  }
  if (fullSum <= availableWidth) return total;

  const budget = availableWidth - overflowBtnWidth - gap;
  if (budget <= 0) return 0;
  let used = 0;
  let count = 0;
  for (let i = 0; i < total; i += 1) {
    const step = (count > 0 ? gap : 0) + Math.max(0, Number(widths[i]) || 0);
    if (used + step > budget) break;
    used += step;
    count += 1;
  }
  return count;
}

// 计算拖拽插入目标索引（placeAfter 表示落点位于目标项后半区）。
export function computeFavoriteDropIndex(fromIndex, targetIndex, placeAfter) {
  if (!Number.isInteger(fromIndex) || !Number.isInteger(targetIndex)) return fromIndex;
  let insertAt = targetIndex + (placeAfter ? 1 : 0);
  if (fromIndex < insertAt) insertAt -= 1;
  return insertAt;
}

export default defineComponent({
  name: 'FavoritesOverflowPopover',
  components: { AppIcon },
  props: {
    show: { type: Boolean, default: false },
    mode: { type: String, default: 'overflow' }, // 'overflow' | 'group'
    title: { type: String, default: '' },
    items: { type: Array, default: () => [] },
    allCount: { type: Number, default: 0 },
    currentPath: { type: String, default: '/' },
    anchorRect: { type: Object, default: null },
  },
  emits: ['close', 'navigate', 'pin', 'ungroup', 'open-manage'],
  setup(props, { emit }) {
    const query = ref('');
    const searchInputRef = ref(null);
    const panelRef = ref(null);

    const showSearch = computed(() => props.items.length >= 6 || (props.mode === 'overflow' && props.allCount >= 8));
    const filteredItems = computed(() => {
      const q = query.value.trim().toLowerCase();
      if (!q) return props.items;
      return props.items.filter((item) => {
        const alias = String(item?.alias || '').toLowerCase();
        const path = String(item?.path || '').toLowerCase();
        const group = String(item?.group || '').toLowerCase();
        return alias.includes(q) || path.includes(q) || group.includes(q);
      });
    });

    const panelStyle = computed(() => {
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
      const width = Math.min(340, Math.max(240, vw - 24));
      const rect = props.anchorRect;
      const top = rect ? Math.min(Math.max(8, rect.bottom + 6), Math.max(8, vh - 160)) : 80;
      const rawLeft = props.mode === 'group' && rect ? rect.left : (rect ? rect.right - width : vw - width - 12);
      const left = Math.min(Math.max(12, rawLeft), Math.max(12, vw - width - 12));
      return { top: `${top}px`, left: `${left}px`, width: `${width}px` };
    });

    function onDocumentPointerDown(event) {
      if (!props.show) return;
      const el = panelRef.value;
      if (el && el.contains(event.target)) return;
      if (event.target?.closest?.('[data-fav-overflow-trigger="true"], [data-fav-group-trigger="true"]')) return;
      emit('close');
    }

    function onKeydown(event) {
      if (props.show && event?.key === 'Escape') {
        event.preventDefault?.();
        event.stopPropagation?.();
        emit('close');
      }
    }

    watch(() => props.show, (open) => {
      if (!open) { query.value = ''; return; }
      nextTick(() => { if (showSearch.value) searchInputRef.value?.focus?.(); });
    });

    onMounted(() => {
      if (typeof document !== 'undefined') document.addEventListener('pointerdown', onDocumentPointerDown, true);
      if (typeof window !== 'undefined') window.addEventListener('keydown', onKeydown, true);
    });

    onBeforeUnmount(() => {
      if (typeof document !== 'undefined') document.removeEventListener('pointerdown', onDocumentPointerDown, true);
      if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeydown, true);
    });

    return {
      query, searchInputRef, panelRef, showSearch, filteredItems, panelStyle,
      close: () => emit('close'),
      pick: (path) => { emit('navigate', path); emit('close'); },
      pin: (path) => emit('pin', path),
      ungroup: (path) => emit('ungroup', path),
      manage: () => { emit('close'); emit('open-manage'); },
    };
  },
  template: `
    <Teleport to="body">
      <div
        v-if="show"
        ref="panelRef"
        class="fixed z-dropdown panel panel-raised border border-line-strong shadow-2xl flex flex-col overflow-hidden"
        :style="panelStyle"
        role="menu"
        :aria-label="mode === 'group' && title ? '分组 ' + title : '更多收藏路径'"
        data-testid="favorites-overflow-popover"
      >
        <div v-if="mode === 'group' && title" class="flex items-center gap-1.5 px-2.5 py-1.5 border-b border-line-subtle bg-surface-1 text-xs font-medium text-fg-primary">
          <AppIcon name="folder" :size="13" class="text-action-soft shrink-0" />
          <span class="truncate">{{ title }}</span>
          <span class="text-fg-muted ml-auto shrink-0">{{ items.length }} 项</span>
        </div>
        <div v-if="showSearch" class="p-2 border-b border-line-subtle bg-surface-1">
          <input ref="searchInputRef" v-model="query" type="text" class="input w-full" placeholder="搜索收藏别名、路径或分组…" aria-label="搜索收藏路径" />
        </div>
        <div class="max-h-[55vh] overflow-y-auto py-1 flex flex-col">
          <div v-if="!filteredItems.length" class="px-3 py-4 text-center text-xs text-fg-muted">无匹配收藏路径</div>
          <div
            v-for="fav in filteredItems"
            :key="fav.path"
            role="menuitem"
            class="group flex items-center gap-2 px-2.5 py-1.5 hover:bg-surface-2/80 cursor-pointer transition-colors"
            :class="fav.path === currentPath ? 'bg-action/15 text-action-soft' : 'text-fg-secondary'"
            @click="pick(fav.path)"
          >
            <AppIcon name="folder" :size="13" class="shrink-0" :class="fav.path === currentPath ? 'text-action-soft' : 'text-fg-muted'" />
            <div class="flex flex-col min-w-0 flex-1">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-xs font-medium truncate" :class="fav.path === currentPath ? 'text-action-soft' : 'text-fg-primary'">{{ fav.alias }}</span>
                <span v-if="mode === 'overflow' && fav.group" class="badge !text-[0.6rem] !py-0 !px-1 shrink-0">{{ fav.group }}</span>
              </div>
              <span class="text-xs font-mono text-fg-muted truncate" :title="fav.path">{{ fav.path }}</span>
            </div>
            <button v-if="fav.group" type="button" class="btn btn-ghost btn-xs p-1 text-fg-muted hover:text-warning shrink-0" title="移出分组（回到收藏栏）" aria-label="移出分组" @click.stop="ungroup(fav.path)">
              <AppIcon name="arrowUp" :size="12" />
            </button>
            <button type="button" class="btn btn-ghost btn-xs p-1 text-fg-muted hover:text-action-soft shrink-0" title="置顶到首位" aria-label="置顶此收藏" @click.stop="pin(fav.path)">
              <AppIcon name="pin" :size="12" />
            </button>
          </div>
        </div>
        <div class="flex items-center justify-between gap-2 px-2.5 py-1.5 border-t border-line-subtle bg-surface-1 text-xs">
          <span class="text-fg-muted">共 {{ allCount }} 项收藏</span>
          <button type="button" class="btn btn-ghost btn-xs text-action-soft" @click="manage()">管理全部</button>
        </div>
      </div>
    </Teleport>
  `,
});
