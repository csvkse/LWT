// 视频播放列表抽屉：复用当前目录 siblings、播放进度存储与播放模式状态，零第三方依赖。
import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { readUiStorage, writeUiStorage } from '../../api/client.js';
import { formatBytes } from '../../utils/format.js';
import AppIcon from '../AppIcon.js';
import EmptyState from '../EmptyState.js';
import { videoProgressKey } from './videoPlayerCore.js';
import {
  PLAYLIST_SORT_META,
  buildPlaylistItems,
  cyclePlaylistSort,
  normalizePlaylistSort,
} from './videoPlaylistCore.js';

const PLAYLIST_SORT_KEY = 'lwt.video.playlistSort';
const SEARCH_THRESHOLD = 6;

export default defineComponent({
  name: 'VideoPlaylistDrawer',
  components: { AppIcon, EmptyState },
  props: {
    open: { type: Boolean, default: false },
    filePath: { type: String, default: '' },
    target: { type: String, default: 'container' },
    siblings: { type: Array, default: () => [] },
    siblingIndex: { type: Number, default: -1 },
    playing: { type: Boolean, default: false },
    playModeMeta: { type: Object, default: () => ({ label: '看完暂停', icon: 'pause' }) },
    currentProgress: { type: Object, default: null },
  },
  emits: ['close', 'select-entry', 'cycle-play-mode', 'step'],
  setup(props, { emit }) {
    const query = ref('');
    const sortMode = ref(normalizePlaylistSort(readUiStorage(PLAYLIST_SORT_KEY, 'default')));
    const progressRev = ref(0);
    const listRef = ref(null);
    const closeBtnRef = ref(null);

    const sortMeta = computed(() => PLAYLIST_SORT_META[sortMode.value] || PLAYLIST_SORT_META.default);
    const totalCount = computed(() => (Array.isArray(props.siblings) ? props.siblings.length : 0));
    const showSearch = computed(() => totalCount.value >= SEARCH_THRESHOLD);
    const activePosition = computed(() => (props.siblingIndex >= 0 ? props.siblingIndex + 1 : 0));

    const items = computed(() => {
      // 依赖 progressRev 以便每次打开抽屉或切集时刷新已看进度。
      void progressRev.value;
      const target = props.target || 'container';
      const currentPath = props.filePath || '';
      return buildPlaylistItems({
        siblings: props.siblings,
        currentPath,
        sortMode: sortMode.value,
        query: query.value,
        progressLookup: (path) => {
          if (currentPath && path === currentPath && props.currentProgress && Number(props.currentProgress.duration) > 0) {
            return props.currentProgress;
          }
          return path ? readUiStorage(videoProgressKey(target, path), null) : null;
        },
      });
    });

    const headerCountText = computed(() => {
      if (query.value.trim()) return `${items.value.length}/${totalCount.value}`;
      return `${activePosition.value}/${totalCount.value}`;
    });

    function scrollActiveIntoView() {
      nextTick(() => {
        const container = listRef.value;
        if (!container || typeof container.querySelector !== 'function') return;
        const active = container.querySelector('[aria-current="true"]');
        if (active && typeof active.scrollIntoView === 'function') {
          active.scrollIntoView({ block: 'nearest' });
        }
      });
    }

    function close() {
      emit('close');
    }

    function toggleSort() {
      sortMode.value = cyclePlaylistSort(sortMode.value);
      writeUiStorage(PLAYLIST_SORT_KEY, sortMode.value);
      scrollActiveIntoView();
    }

    function clearQuery() {
      query.value = '';
    }

    function selectItem(item) {
      if (!item || !item.entry) return;
      emit('select-entry', item.entry);
      if (typeof window !== 'undefined' && Number(window.innerWidth) > 0 && window.innerWidth < 640) {
        emit('close');
      }
    }

    function onWindowKeydown(event) {
      if (!props.open || !event) return;
      if (event.key === 'Escape') {
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
        emit('close');
      }
    }

    watch(() => props.open, (isOpen) => {
      if (isOpen) {
        progressRev.value += 1;
        nextTick(() => {
          scrollActiveIntoView();
          if (closeBtnRef.value && typeof closeBtnRef.value.focus === 'function') {
            closeBtnRef.value.focus();
          }
        });
      }
    });

    watch(() => props.filePath, () => {
      if (props.open) {
        progressRev.value += 1;
        scrollActiveIntoView();
      }
    });

    onMounted(() => {
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('keydown', onWindowKeydown, true);
      }
    });

    onBeforeUnmount(() => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('keydown', onWindowKeydown, true);
      }
    });

    return {
      query, sortMode, sortMeta, totalCount, showSearch, items, headerCountText,
      listRef, closeBtnRef, formatBytes,
      close, toggleSort, clearQuery, selectItem,
      cyclePlayMode: () => emit('cycle-play-mode'),
      step: (delta) => emit('step', delta),
    };
  },
  template: `
    <div v-if="open" class="lwt-vp-playlist-backdrop" data-testid="video-playlist-backdrop" @pointerdown.stop @click.self="close()">
      <aside id="video-playlist-drawer" class="lwt-vp-playlist-panel" role="dialog" aria-modal="true" aria-label="播放列表" data-testid="video-playlist-drawer" @pointerdown.stop @click.stop>
        <div class="lwt-vp-playlist-header">
          <div class="flex items-center gap-2 min-w-0">
            <AppIcon name="listOrdered" :size="16" class="text-action-soft shrink-0" />
            <span class="font-display text-sm text-fg-primary truncate">播放列表</span>
            <span class="badge shrink-0 border-line-subtle bg-surface-2 text-fg-muted tabular-nums" data-testid="video-playlist-count">{{ headerCountText }}</span>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <button type="button" class="lwt-vp-iconbtn hit-target" data-testid="video-playlist-mode" :aria-label="'播放模式：' + playModeMeta.label" :title="'播放模式：' + playModeMeta.label + '（点击切换）'" @click="cyclePlayMode()">
              <AppIcon :name="playModeMeta.icon" :size="15" />
            </button>
            <button type="button" class="lwt-vp-iconbtn hit-target" data-testid="video-playlist-sort" :aria-label="'排序：' + sortMeta.label" :title="sortMeta.title" @click="toggleSort()">
              <AppIcon name="sort" :size="15" />
            </button>
            <button ref="closeBtnRef" type="button" class="lwt-vp-iconbtn hit-target" data-testid="video-playlist-close" aria-label="关闭播放列表" title="关闭播放列表 (Esc)" @click="close()">
              <AppIcon name="close" :size="16" />
            </button>
          </div>
        </div>
        <div v-if="showSearch" class="lwt-vp-playlist-search">
          <div class="relative flex items-center">
            <AppIcon name="search" :size="14" class="absolute left-2.5 text-fg-muted pointer-events-none" />
            <input v-model="query" type="text" class="input w-full pl-8 pr-8" data-testid="video-playlist-search" placeholder="筛选当前目录视频…" aria-label="筛选视频列表" @keydown.stop />
            <button v-if="query" type="button" class="lwt-vp-playlist-clear hit-target" aria-label="清空筛选" title="清空筛选" @click="clearQuery()">
              <AppIcon name="close" :size="14" />
            </button>
          </div>
        </div>
        <div ref="listRef" class="lwt-vp-playlist-list flex-1 min-h-0 overflow-y-auto overscroll-contain" role="list">
          <template v-if="items.length">
            <button
              v-for="item in items"
              :key="item.key"
              type="button"
              role="listitem"
              class="lwt-vp-playlist-item"
              :class="item.isCurrent ? 'is-active' : ''"
              :aria-current="item.isCurrent ? 'true' : undefined"
              :title="item.name"
              data-testid="video-playlist-item"
              @click="selectItem(item)"
            >
              <span class="lwt-vp-playlist-idx tabular-nums">
                <AppIcon v-if="item.isCurrent" :name="playing ? 'play' : 'pause'" :size="14" class="text-action-soft" />
                <span v-else>{{ item.indexLabel }}</span>
              </span>
              <span class="lwt-vp-playlist-body min-w-0 flex-1">
                <span class="lwt-vp-playlist-title">{{ item.name }}</span>
                <span class="lwt-vp-playlist-meta tabular-nums">
                  <span v-if="item.ext" class="lwt-vp-playlist-ext">{{ item.ext }}</span>
                  <span v-if="item.size">{{ formatBytes(item.size) }}</span>
                  <span v-if="item.progress.durationLabel">{{ item.progress.durationLabel }}</span>
                  <span v-if="item.isCurrent" class="text-action-soft">{{ playing ? '播放中' : '当前' }}</span>
                  <span v-else-if="item.progress.label" :class="item.progress.status === 'watched' ? 'text-success' : 'text-fg-secondary'">{{ item.progress.label }}</span>
                </span>
                <span v-if="item.progress.percent > 0" class="lwt-vp-playlist-prog" aria-hidden="true">
                  <span class="lwt-vp-playlist-prog-bar" :class="item.progress.status === 'watched' ? 'is-watched' : ''" :style="{ width: item.progress.percent + '%' }"></span>
                </span>
              </span>
            </button>
          </template>
          <EmptyState
            v-else
            icon="film"
            :title="query.trim() ? '无匹配视频' : '列表为空'"
            :description="query.trim() ? '没有找到包含「' + query.trim() + '」的视频文件。' : '当前目录下暂无可播放的视频。'"
            :action-label="query.trim() ? '清空筛选' : ''"
            @action="clearQuery()"
          />
        </div>
        <div v-if="totalCount > 1" class="lwt-vp-playlist-footer">
          <button type="button" class="btn btn-xs hit-target flex-1 justify-center" data-testid="video-playlist-prev" aria-label="上一个视频" @click="step(-1)">
            <AppIcon name="chevron-left" :size="14" /><span>上一集</span>
          </button>
          <span class="text-xs text-fg-muted shrink-0 truncate" :title="'当前排序：' + sortMeta.label">{{ playModeMeta.label }} · {{ sortMeta.label }}</span>
          <button type="button" class="btn btn-xs hit-target flex-1 justify-center" data-testid="video-playlist-next" aria-label="下一个视频" @click="step(1)">
            <span>下一集</span><AppIcon name="chevron-right" :size="14" />
          </button>
        </div>
      </aside>
    </div>
  `,
});
