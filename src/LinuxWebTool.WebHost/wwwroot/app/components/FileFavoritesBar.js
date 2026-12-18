import { defineComponent, nextTick, ref } from 'vue';
import AppIcon from './AppIcon.js';
import { defaultAliasForPath } from '../store/fileFavorites.js';

export default defineComponent({
  name: 'FileFavoritesBar',
  components: { AppIcon },
  props: {
    favorites: { type: Array, default: () => [] },
    currentPath: { type: String, default: '/' },
    disabled: { type: Boolean, default: false },
    syncing: { type: Boolean, default: false },
  },
  emits: ['navigate', 'rename', 'remove', 'move', 'pin'],
  setup(props, { emit }) {
    const showManage = ref(false);
    const editingPath = ref('');
    const aliasInput = ref('');
    const aliasInputRef = ref(null);

    function navigate(path) {
      if (!path) return;
      showManage.value = false;
      emit('navigate', path);
    }

    function openManage() {
      editingPath.value = '';
      showManage.value = true;
    }

    function closeManage() {
      showManage.value = false;
      editingPath.value = '';
    }

    function startRename(item) {
      editingPath.value = item.path;
      aliasInput.value = item.alias || defaultAliasForPath(item.path);
      nextTick(() => {
        aliasInputRef.value?.focus();
        aliasInputRef.value?.select();
      });
    }

    function cancelRename() {
      editingPath.value = '';
      aliasInput.value = '';
    }

    function submitRename(path) {
      const alias = aliasInput.value.trim();
      if (alias) emit('rename', { path, alias });
      cancelRename();
    }

    function move(item, offset) {
      emit('move', { path: item.path, offset });
    }

    return {
      showManage, editingPath, aliasInput, aliasInputRef,
      navigate, openManage, closeManage,
      startRename, cancelRename, submitRename, move,
    };
  },
  template: `
    <div class="panel px-2.5 py-2 flex flex-col gap-2">
      <div class="flex items-center gap-1.5 min-w-0">
        <div class="flex items-center gap-1.5 flex-1 min-w-0 overflow-x-auto no-scrollbar">
          <span class="inline-flex items-center gap-1 text-xs text-fg-muted shrink-0 whitespace-nowrap">
            <AppIcon name="star" :size="12" />
            <span>收藏夹</span>
          </span>
          <span v-if="!favorites.length" class="text-xs text-fg-muted whitespace-nowrap">暂无收藏路径</span>
          <button
            v-for="fav in favorites"
            :key="fav.path"
            type="button"
            class="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs border transition-colors shrink-0 max-w-[14rem]"
            :class="fav.path === currentPath ? 'bg-action/15 text-action-soft border-action/40' : 'bg-surface-0/40 text-fg-secondary border-transparent hover:bg-surface-2/60 hover:text-fg-primary'"
            :title="fav.alias + ' — ' + fav.path"
            @click="navigate(fav.path)"
          >
            <AppIcon name="folder" :size="12" class="shrink-0" />
            <span class="truncate">{{ fav.alias }}</span>
          </button>
        </div>

        <span v-if="syncing" class="text-xs text-fg-muted whitespace-nowrap shrink-0" aria-live="polite">同步中…</span>

        <button
          type="button"
          class="btn btn-xs shrink-0 inline-flex items-center gap-1 whitespace-nowrap"
          :title="'管理路径收藏夹（共 ' + favorites.length + ' 项）'"
          @click="openManage()"
        >
          <AppIcon name="settings" :size="12" />
          <span>管理</span>
        </button>
      </div>

      <teleport to="body">
        <div
          v-if="showManage"
          class="fixed inset-0 z-sheet flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-label="路径收藏夹管理"
          @click.self="closeManage()"
        >
          <div class="panel w-full max-w-lg p-5 max-h-[90vh] overflow-y-auto">
            <div class="flex items-center gap-2 mb-3">
              <AppIcon name="star" :size="16" class="text-warning" />
              <h3 class="font-display text-base text-action-soft">路径收藏夹管理</h3>
              <button type="button" class="btn btn-xs ml-auto" aria-label="关闭收藏夹管理" @click="closeManage()">
                <AppIcon name="close" :size="13" />
              </button>
            </div>

            <p v-if="!favorites.length" class="text-xs text-fg-muted py-6 text-center">暂无收藏路径，可在路径栏点击「收藏当前路径」或目录行内收藏。</p>

            <div v-else class="flex flex-col gap-1.5 md:max-h-[60vh] md:overflow-y-auto md:pr-1">
              <div
                v-for="(fav, index) in favorites"
                :key="fav.path"
                class="flex items-center gap-2 bg-surface-0/60 border border-line-subtle/70 rounded-lg px-2.5 py-2"
              >
                <template v-if="editingPath === fav.path">
                  <input
                    ref="aliasInputRef"
                    v-model="aliasInput"
                    type="text"
                    class="input flex-1 min-w-0"
                    placeholder="收藏别名，如 日志目录"
                    @keyup.enter="submitRename(fav.path)"
                    @keyup.esc="cancelRename()"
                  />
                  <button type="button" class="btn btn-xs shrink-0" @click="submitRename(fav.path)">保存</button>
                  <button type="button" class="btn btn-xs shrink-0" @click="cancelRename()">取消</button>
                </template>
                <template v-else>
                  <div class="flex flex-col min-w-0 flex-1">
                    <span class="text-xs text-fg-primary truncate">{{ fav.alias }}</span>
                    <span class="text-xs text-fg-muted font-mono truncate" :title="fav.path">{{ fav.path }}</span>
                  </div>
                  <button type="button" class="btn btn-xs shrink-0" title="跳转到此路径" @click="navigate(fav.path)">跳转</button>
                  <button type="button" class="btn btn-xs shrink-0" title="编辑别名" @click="startRename(fav)" aria-label="编辑别名">
                    <AppIcon name="edit" :size="12" />
                  </button>
                  <button type="button" class="btn btn-xs shrink-0" :disabled="index === 0" title="置顶" aria-label="置顶" @click="$emit('pin', fav.path)">
                    <AppIcon name="pin" :size="12" />
                  </button>
                  <button type="button" class="btn btn-xs shrink-0" :disabled="index === 0" title="上移" aria-label="上移" @click="move(fav, -1)">
                    <AppIcon name="arrowUp" :size="12" />
                  </button>
                  <button type="button" class="btn btn-xs shrink-0" :disabled="index === favorites.length - 1" title="下移" aria-label="下移" @click="move(fav, 1)">
                    <AppIcon name="arrowDown" :size="12" />
                  </button>
                  <button type="button" class="btn btn-xs btn-danger shrink-0" title="删除收藏" aria-label="删除收藏" @click="$emit('remove', fav.path)">
                    <AppIcon name="trash" :size="12" />
                  </button>
                </template>
              </div>
            </div>

            <div class="flex justify-end mt-4">
              <button type="button" class="btn" @click="closeManage()">关闭</button>
            </div>
          </div>
        </div>
      </teleport>
    </div>
  `,
});
