import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppIcon from './AppIcon.js';
import { partitionFavoritesForBar } from '../store/fileFavorites.js';
import FavoritesOverflowPopover, {
  FAV_REORDER_MIME,
  computeFavoriteDropIndex,
  computeVisibleFavoriteCount,
} from './files/FavoritesOverflowPopover.js';
import FavoritesManageModal from './files/FavoritesManageModal.js';

const CHIP_GAP_PX = 6;
const OVERFLOW_BTN_PX = 64;

export default defineComponent({
  name: 'FileFavoritesBar',
  components: { AppIcon, FavoritesOverflowPopover, FavoritesManageModal },
  props: {
    favorites: { type: Array, default: () => [] },
    currentPath: { type: String, default: '/' },
    disabled: { type: Boolean, default: false },
    syncing: { type: Boolean, default: false },
    dropZoneClass: { type: Function, default: null },
  },
  emits: ['navigate', 'rename', 'remove', 'move', 'pin', 'reorder', 'set-group', 'rename-group', 'dissolve-group', 'fav-dragover', 'fav-dragleave', 'fav-drop'],
  setup(props, { emit }) {
    const showManage = ref(false);
    const trackRef = ref(null);
    const probeRef = ref(null);
    const overflowBtnRef = ref(null);

    const barModel = computed(() => partitionFavoritesForBar(props.favorites));
    const barEntries = computed(() => barModel.value.entries);
    const visibleCount = ref(barEntries.value.length);

    const visibleEntries = computed(() => barEntries.value.slice(0, Math.max(0, visibleCount.value)));
    const overflowEntries = computed(() => barEntries.value.slice(Math.max(0, visibleCount.value)));
    const overflowItems = computed(() => {
      const out = [];
      for (const entry of overflowEntries.value) {
        if (entry.kind === 'item') out.push(entry.fav);
        else out.push(...entry.items);
      }
      return out;
    });
    const hasOverflow = computed(() => overflowItems.value.length > 0);
    const activeInOverflow = computed(() => overflowItems.value.some((f) => f?.path === props.currentPath));

    // 单一浮层状态：mode='overflow' | 'group'
    const popover = ref({ show: false, mode: 'overflow', groupName: '', anchorRect: null });
    const popoverItems = computed(() => {
      if (popover.value.mode === 'group') {
        return props.favorites.filter((f) => f.group === popover.value.groupName);
      }
      return overflowItems.value;
    });

    // 拖拽排序与跨组投放状态（通过 FAV_REORDER_MIME 与文件拖拽投放严格隔离）
    const draggingFavPath = ref('');
    const dropHint = ref(null); // { kind: 'item'|'group', key: string, after?: boolean }
    let resizeObserver = null;

    function isFavReorderEvent(event) {
      return Boolean(draggingFavPath.value || (event?.dataTransfer?.types && Array.from(event.dataTransfer.types).includes(FAV_REORDER_MIME)));
    }

    function measureVisibleCount() {
      const track = trackRef.value;
      const probe = probeRef.value;
      const available = track?.clientWidth || 0;
      if (!track || !probe || available <= 0) { visibleCount.value = barEntries.value.length; return; }
      const widths = Array.from(probe.querySelectorAll?.('[data-fav-probe="true"]') || [])
        .map((el) => Math.ceil(el.getBoundingClientRect().width || el.offsetWidth || 0));
      visibleCount.value = widths.length === barEntries.value.length
        ? computeVisibleFavoriteCount(widths, available, { gap: CHIP_GAP_PX, overflowBtnWidth: OVERFLOW_BTN_PX })
        : barEntries.value.length;
    }

    function isGroupActive(entry) {
      return entry.items.some((f) => f.path === props.currentPath);
    }

    function toggleOverflow() {
      if (popover.value.show && popover.value.mode === 'overflow') {
        popover.value.show = false;
        return;
      }
      popover.value = {
        show: true,
        mode: 'overflow',
        groupName: '',
        anchorRect: overflowBtnRef.value?.getBoundingClientRect?.() || null,
      };
    }

    function toggleGroupPopover(groupName, event) {
      if (popover.value.show && popover.value.mode === 'group' && popover.value.groupName === groupName) {
        popover.value.show = false;
        return;
      }
      popover.value = {
        show: true,
        mode: 'group',
        groupName,
        anchorRect: event?.currentTarget?.getBoundingClientRect?.() || null,
      };
    }

    function closePopover() {
      popover.value.show = false;
    }

    function onFavDragStart(fav, event) {
      if (!fav?.path) return;
      draggingFavPath.value = fav.path;
      dropHint.value = null;
      closePopover();
      if (event?.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(FAV_REORDER_MIME, fav.path);
        event.dataTransfer.setData('text/plain', fav.path);
      }
    }

    function onFavDragEnd() { draggingFavPath.value = ''; dropHint.value = null; }

    function onItemDragOver(fav, event) {
      if (!isFavReorderEvent(event)) { emit('fav-dragover', fav, event); return; }
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      const rect = event.currentTarget?.getBoundingClientRect?.();
      dropHint.value = { kind: 'item', key: fav.path, after: rect ? event.clientX >= rect.left + rect.width / 2 : false };
    }

    function onItemDragLeave(fav, event) {
      if (!isFavReorderEvent(event)) { emit('fav-dragleave', fav, event); return; }
      if (event.currentTarget?.contains?.(event.relatedTarget)) return;
      if (dropHint.value?.kind === 'item' && dropHint.value?.key === fav.path) dropHint.value = null;
    }

    function onItemDrop(fav, event) {
      if (!isFavReorderEvent(event)) { emit('fav-drop', fav, event); return; }
      event.preventDefault();
      event.stopPropagation();
      const fromPath = draggingFavPath.value;
      const after = Boolean(dropHint.value?.after);
      onFavDragEnd();
      if (!fromPath || fromPath === fav.path) return;
      const fromIndex = props.favorites.findIndex((f) => f.path === fromPath);
      const targetIndex = props.favorites.findIndex((f) => f.path === fav.path);
      if (fromIndex === -1 || targetIndex === -1) return;
      const toIndex = computeFavoriteDropIndex(fromIndex, targetIndex, after);
      if (toIndex !== fromIndex) emit('reorder', { fromIndex, toIndex });
    }

    function onGroupDragOver(groupName, event) {
      if (!isFavReorderEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      dropHint.value = { kind: 'group', key: groupName };
    }

    function onGroupDragLeave(groupName, event) {
      if (event.currentTarget?.contains?.(event.relatedTarget)) return;
      if (dropHint.value?.kind === 'group' && dropHint.value?.key === groupName) dropHint.value = null;
    }

    function onGroupDrop(groupName, event) {
      if (!isFavReorderEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const fromPath = draggingFavPath.value;
      onFavDragEnd();
      if (fromPath) emit('set-group', { path: fromPath, group: groupName });
    }

    function itemHintClass(path) {
      if (dropHint.value?.kind !== 'item' || dropHint.value?.key !== path) return '';
      return dropHint.value.after ? 'border-r-2 border-r-action' : 'border-l-2 border-l-action';
    }

    function openManage() { closePopover(); showManage.value = true; }
    function navigate(path) { if (!path) return; closePopover(); showManage.value = false; emit('navigate', path); }

    watch(() => props.favorites, () => nextTick(measureVisibleCount), { deep: true });
    watch(() => popoverItems.value.length, (len) => { if (len === 0 && popover.value.show) closePopover(); });

    onMounted(() => {
      nextTick(measureVisibleCount);
      if (typeof ResizeObserver !== 'undefined' && trackRef.value) {
        resizeObserver = new ResizeObserver(measureVisibleCount);
        resizeObserver.observe(trackRef.value);
      }
    });
    onBeforeUnmount(() => { if (resizeObserver) { resizeObserver.disconnect(); resizeObserver = null; } });

    return {
      showManage, trackRef, probeRef, overflowBtnRef,
      barEntries, visibleEntries, overflowItems, hasOverflow, activeInOverflow,
      popover, popoverItems, draggingFavPath, dropHint,
      isGroupActive, toggleOverflow, toggleGroupPopover, closePopover,
      onFavDragStart, onFavDragEnd, onItemDragOver, onItemDragLeave, onItemDrop,
      onGroupDragOver, onGroupDragLeave, onGroupDrop, itemHintClass,
      openManage, navigate,
      ungroup: (path) => emit('set-group', { path, group: '' }),
    };
  },
  template: `
    <div class="panel px-2.5 py-1.5 flex flex-col gap-2">
      <div class="relative flex items-center gap-1.5 min-w-0">
        <span class="inline-flex items-center gap-1 text-xs text-fg-muted shrink-0 whitespace-nowrap pr-1">
          <AppIcon name="star" :size="12" />
          <span>收藏夹</span>
        </span>

        <!-- 可见项轨道：未分组胶囊 + 分组胶囊，仅渲染完整可容纳项，绝不半截裁切 -->
        <div ref="trackRef" class="relative flex items-center gap-1.5 flex-1 min-w-0 py-0.5">
          <span v-if="!barEntries.length" class="text-xs text-fg-muted whitespace-nowrap">暂无收藏路径</span>

          <template v-for="entry in visibleEntries" :key="entry.key">
            <button
              v-if="entry.kind === 'item'"
              type="button"
              draggable="true"
              class="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs border transition-colors shrink-0 max-w-[10.5rem] cursor-pointer focus-visible:outline-offset-0"
              :class="[
                entry.fav.path === currentPath ? 'bg-action/15 text-action-soft border-action/40 font-medium' : 'bg-surface-0/40 text-fg-secondary border-transparent hover:bg-surface-2/60 hover:text-fg-primary',
                draggingFavPath === entry.fav.path ? 'opacity-50' : '',
                itemHintClass(entry.fav.path),
                dropZoneClass ? dropZoneClass(entry.fav.path) : '',
              ]"
              :title="entry.fav.alias + ' — ' + entry.fav.path + '（可拖拽调序/归组，或拖入文件）'"
              @click="navigate(entry.fav.path)"
              @dragstart="onFavDragStart(entry.fav, $event)"
              @dragend="onFavDragEnd()"
              @dragover="onItemDragOver(entry.fav, $event)"
              @dragleave="onItemDragLeave(entry.fav, $event)"
              @drop="onItemDrop(entry.fav, $event)"
            >
              <AppIcon name="folder" :size="12" class="shrink-0" />
              <span class="truncate">{{ entry.fav.alias }}</span>
            </button>

            <button
              v-else
              type="button"
              data-fav-group-trigger="true"
              class="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs border transition-colors shrink-0 max-w-[11rem] cursor-pointer focus-visible:outline-offset-0"
              :class="[
                dropHint?.kind === 'group' && dropHint?.key === entry.name ? 'bg-action/20 text-action-soft border-action'
                  : (isGroupActive(entry) || (popover.show && popover.mode === 'group' && popover.groupName === entry.name))
                    ? 'bg-action/15 text-action-soft border-action/40 font-medium'
                    : 'bg-surface-2/50 text-fg-primary border-line-subtle/70 hover:bg-surface-2',
              ]"
              :aria-expanded="popover.show && popover.mode === 'group' && popover.groupName === entry.name ? 'true' : 'false'"
              :title="'分组「' + entry.name + '」共 ' + entry.items.length + ' 项（点击展开，或拖拽收藏到此归组）'"
              @click="toggleGroupPopover(entry.name, $event)"
              @dragover="onGroupDragOver(entry.name, $event)"
              @dragleave="onGroupDragLeave(entry.name, $event)"
              @drop="onGroupDrop(entry.name, $event)"
            >
              <AppIcon name="folder" :size="12" class="shrink-0 text-action-soft" />
              <span class="truncate">{{ entry.name }}</span>
              <span class="text-fg-muted shrink-0">{{ entry.items.length }}</span>
              <AppIcon name="chevron-down" :size="11" class="shrink-0 text-fg-muted" />
            </button>
          </template>

          <button
            v-if="hasOverflow"
            ref="overflowBtnRef"
            type="button"
            data-fav-overflow-trigger="true"
            class="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs border transition-colors shrink-0 whitespace-nowrap focus-visible:outline-offset-0"
            :class="activeInOverflow || (popover.show && popover.mode === 'overflow') ? 'bg-action/15 text-action-soft border-action/40 font-medium' : 'bg-surface-0/40 text-fg-secondary border-line-subtle/70 hover:bg-surface-2/60 hover:text-fg-primary'"
            :aria-expanded="popover.show && popover.mode === 'overflow' ? 'true' : 'false'"
            :title="'展开其余 ' + overflowItems.length + ' 个收藏路径（支持搜索）'"
            @click="toggleOverflow()"
          >
            <span>» +{{ overflowItems.length }}</span>
          </button>
        </div>

        <!-- 离屏测量轨道：同步测量未分组胶囊与分组胶囊宽度 -->
        <div ref="probeRef" class="absolute inset-x-0 top-0 flex items-center gap-1.5 invisible pointer-events-none overflow-hidden" aria-hidden="true">
          <template v-for="entry in barEntries" :key="'probe-' + entry.key">
            <span v-if="entry.kind === 'item'" data-fav-probe="true" class="inline-flex items-center gap-1 px-2 py-1 text-xs border shrink-0 max-w-[10.5rem]">
              <AppIcon name="folder" :size="12" class="shrink-0" />
              <span class="truncate">{{ entry.fav.alias }}</span>
            </span>
            <span v-else data-fav-probe="true" class="inline-flex items-center gap-1 px-2 py-1 text-xs border shrink-0 max-w-[11rem]">
              <AppIcon name="folder" :size="12" class="shrink-0" />
              <span class="truncate">{{ entry.name }}</span>
              <span class="shrink-0">{{ entry.items.length }}</span>
              <AppIcon name="chevron-down" :size="11" class="shrink-0" />
            </span>
          </template>
        </div>

        <div class="flex items-center gap-1.5 shrink-0 pl-1.5 border-l border-line-subtle/60">
          <span v-if="syncing" class="text-xs text-fg-muted whitespace-nowrap shrink-0" aria-live="polite">同步中…</span>
          <button
            type="button"
            class="btn btn-xs shrink-0 inline-flex items-center gap-1 whitespace-nowrap"
            :title="'管理路径收藏夹与分组（共 ' + favorites.length + ' 项）'"
            @click="openManage()"
          >
            <AppIcon name="settings" :size="12" />
            <span>管理</span>
          </button>
        </div>
      </div>

      <FavoritesOverflowPopover
        :show="popover.show"
        :mode="popover.mode"
        :title="popover.groupName"
        :items="popoverItems"
        :all-count="favorites.length"
        :current-path="currentPath"
        :anchor-rect="popover.anchorRect"
        @close="closePopover()"
        @navigate="navigate($event)"
        @pin="$emit('pin', $event)"
        @ungroup="ungroup($event)"
        @open-manage="openManage()"
      />

      <FavoritesManageModal
        :show="showManage"
        :favorites="favorites"
        @close="showManage = false"
        @navigate="navigate($event)"
        @rename="$emit('rename', $event)"
        @remove="$emit('remove', $event)"
        @move="$emit('move', $event)"
        @pin="$emit('pin', $event)"
        @reorder="$emit('reorder', $event)"
        @set-group="$emit('set-group', $event)"
        @rename-group="$emit('rename-group', $event)"
        @dissolve-group="$emit('dissolve-group', $event)"
      />
    </div>
  `,
});
