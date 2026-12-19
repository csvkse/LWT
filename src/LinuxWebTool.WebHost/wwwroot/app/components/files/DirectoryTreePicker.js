import { computed, defineComponent, nextTick, ref, watch } from 'vue';
import AppIcon from '../AppIcon.js';
import { toast } from '../../store/toast.js';
import { normalizeRemotePath } from '../../composables/useFileOps.js';
import { useDirectoryTree } from '../../composables/useDirectoryTree.js';

export default defineComponent({
  name: 'DirectoryTreePicker',
  components: { AppIcon },
  props: {
    modelValue: { type: String, default: '/' },
    target: { type: String, default: 'container' },
    favorites: { type: Array, default: () => [] },
    disabledPaths: { type: Array, default: () => [] },
    allowMkdir: { type: Boolean, default: true },
    showInput: { type: Boolean, default: true },
    heightClass: { type: String, default: 'max-h-56' },
    placeholder: { type: String, default: '/目标目录' },
    inputId: { type: String, default: '' },
    label: { type: String, default: '' },
    testId: { type: String, default: 'directory-tree-picker' },
  },
  emits: ['update:modelValue', 'select', 'mkdir'],
  setup(props, { emit }) {
    const draftPath = ref(normalizeRemotePath(props.modelValue || '/'));
    const newFolderName = ref('');
    const newFolderRef = ref(null);
    const treeScrollRef = ref(null);
    const showMkdirBar = ref(false);
    const mkdirError = ref('');

    function scrollSelectedIntoView() {
      nextTick(() => {
        const host = treeScrollRef.value;
        if (!host) return;
        const active = host.querySelector('[aria-selected="true"]');
        active?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
      });
    }

    const tree = useDirectoryTree({
      getTarget: () => props.target || 'container',
      getDisabledPaths: () => props.disabledPaths,
      onSelect: (path) => {
        draftPath.value = path;
        emit('update:modelValue', path);
        emit('select', path);
      },
    });

    const {
      nodesByPath,
      selectedPath,
      filterText,
      creatingBusy,
      visibleNodes,
      isPathDisabled,
      loadChildren,
    } = tree;

    const targetBadge = computed(() => {
      const t = String(props.target || 'container');
      if (t === 'host') return { text: '宿主', cls: 'border-warning/50 text-warning' };
      if (t.startsWith('docker:')) return { text: `容器 ${t.slice(7, 15)}`, cls: 'border-action/40 text-action-soft' };
      return null;
    });

    const favoriteList = computed(() => (Array.isArray(props.favorites) ? props.favorites.filter((f) => f && f.path) : []));
    const selectedDisabled = computed(() => isPathDisabled(selectedPath.value));
    const currentNodeReadOnly = computed(() => Boolean(nodesByPath.value[selectedPath.value]?.isReadOnly));

    watch(() => props.modelValue, (val) => {
      const norm = normalizeRemotePath(val || '/');
      if (norm !== draftPath.value) draftPath.value = norm;
      if (norm !== selectedPath.value) selectedPath.value = norm;
    });

    watch(() => props.target, () => {
      tree.reset();
      void tree.expandPathChain(props.modelValue || '/', { select: false });
    });

    watch(() => props.modelValue, () => {
      const norm = normalizeRemotePath(props.modelValue || '/');
      if (!nodesByPath.value[norm]) {
        void tree.expandPathChain(norm, { select: false });
      }
    }, { immediate: false });

    // 初始化时按当前路径展开祖先链并滚入可视区
    selectedPath.value = normalizeRemotePath(props.modelValue || '/');
    void tree.expandPathChain(selectedPath.value, { select: false }).then(scrollSelectedIntoView);

    function onDraftInput(event) {
      const val = event?.target?.value ?? '';
      draftPath.value = val;
      emit('update:modelValue', val);
    }

    async function jumpToDraft() {
      const norm = normalizeRemotePath(draftPath.value || '/');
      draftPath.value = norm;
      await tree.expandPathChain(norm, { select: true });
      scrollSelectedIntoView();
    }

    function onNodeRowClick(node) {
      if (!node) return;
      if (!isPathDisabled(node.path)) {
        tree.selectPath(node.path);
      }
      if (!node.isExpanded && node.hasSubdirs !== false) {
        void tree.toggleExpand(node.path);
      }
    }

    function onToggleArrow(node) {
      if (!node) return;
      void tree.toggleExpand(node.path);
    }

    async function jumpToFavorite(fav) {
      if (!fav?.path) return;
      const norm = normalizeRemotePath(fav.path);
      draftPath.value = norm;
      await tree.expandPathChain(norm, { select: true });
      scrollSelectedIntoView();
    }

    async function refreshSelected() {
      const p = normalizeRemotePath(selectedPath.value || '/');
      await loadChildren(p, { force: true });
    }

    function openMkdirBar() {
      mkdirError.value = '';
      newFolderName.value = '';
      showMkdirBar.value = !showMkdirBar.value;
      if (showMkdirBar.value) {
        nextTick(() => { newFolderRef.value?.focus?.(); });
      }
    }

    async function submitMkdir() {
      mkdirError.value = '';
      const parent = normalizeRemotePath(selectedPath.value || '/');
      const res = await tree.createFolder(parent, newFolderName.value);
      if (!res.ok) {
        mkdirError.value = res.message || '创建失败';
        return;
      }
      newFolderName.value = '';
      showMkdirBar.value = false;
      toast.success('已创建文件夹');
      emit('mkdir', res.path);
    }

    return {
      draftPath,
      newFolderName,
      newFolderRef,
      treeScrollRef,
      showMkdirBar,
      mkdirError,
      selectedPath,
      filterText,
      creatingBusy,
      visibleNodes,
      isPathDisabled,
      loadChildren,
      targetBadge,
      favoriteList,
      selectedDisabled,
      currentNodeReadOnly,
      onDraftInput,
      jumpToDraft,
      onNodeRowClick,
      onToggleArrow,
      jumpToFavorite,
      refreshSelected,
      openMkdirBar,
      submitMkdir,
    };
  },
  template: `
    <div class="flex flex-col gap-2 min-w-0" :data-testid="testId">
      <div v-if="label || targetBadge" class="flex items-center gap-2 min-w-0">
        <label v-if="label" class="text-xs text-fg-secondary" :for="inputId || undefined">{{ label }}</label>
        <span v-if="targetBadge" class="badge text-xs" :class="targetBadge.cls">{{ targetBadge.text }}</span>
      </div>

      <div v-if="showInput" class="flex items-center gap-1.5 min-w-0">
        <input
          :id="inputId || undefined"
          :value="draftPath"
          type="text"
          class="input font-mono flex-1 min-w-0"
          :placeholder="placeholder"
          @input="onDraftInput($event)"
          @keyup.enter="jumpToDraft()"
        />
        <button type="button" class="btn btn-xs shrink-0" title="定位并在树中展开此路径" @click="jumpToDraft()">定位</button>
      </div>

      <div v-if="favoriteList.length" class="flex items-center gap-1 overflow-x-auto no-scrollbar pb-0.5">
        <span class="inline-flex items-center gap-1 text-xs text-fg-muted shrink-0">
          <AppIcon name="star" :size="12" />
        </span>
        <button
          v-for="fav in favoriteList"
          :key="fav.path"
          type="button"
          class="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-xs shrink-0 transition-colors max-w-[10rem]"
          :class="fav.path === selectedPath ? 'bg-action/15 text-action-soft border-action/40' : 'bg-surface-0/50 text-fg-secondary border-line-subtle hover:bg-surface-2/60 hover:text-fg-primary'"
          :title="fav.alias + ' — ' + fav.path"
          @click="jumpToFavorite(fav)"
        >
          <AppIcon name="folder" :size="11" class="shrink-0" />
          <span class="truncate">{{ fav.alias }}</span>
        </button>
      </div>

      <div class="border border-line-subtle rounded-lg bg-surface-0/40 overflow-hidden flex flex-col">
        <div class="flex items-center gap-1.5 px-2 py-1.5 border-b border-line-subtle/70 bg-surface-1/70">
          <input
            v-model="filterText"
            type="text"
            class="input flex-1 min-w-0"
            placeholder="过滤已展开目录…"
            aria-label="过滤目录树"
          />
          <button
            v-if="allowMkdir"
            type="button"
            class="btn btn-xs shrink-0 inline-flex items-center gap-1"
            :disabled="selectedDisabled || currentNodeReadOnly"
            title="在当前选中目录下新建文件夹"
            @click="openMkdirBar()"
          >
            <AppIcon name="plus" :size="12" />
            <span>新建</span>
          </button>
          <button
            type="button"
            class="btn btn-xs shrink-0"
            title="刷新当前目录节点"
            aria-label="刷新目录树"
            @click="refreshSelected()"
          >
            <AppIcon name="refresh" :size="12" />
          </button>
        </div>

        <div v-if="showMkdirBar" class="flex flex-col gap-1 px-2 py-1.5 border-b border-line-subtle/70 bg-surface-1/40">
          <div class="flex items-center gap-1.5">
            <input
              ref="newFolderRef"
              v-model="newFolderName"
              type="text"
              class="input font-mono flex-1 min-w-0"
              :placeholder="'新建到 ' + selectedPath"
              @keyup.enter="submitMkdir()"
              @keyup.esc="showMkdirBar = false"
            />
            <button type="button" class="btn btn-xs btn-primary shrink-0" :disabled="creatingBusy || !newFolderName.trim()" @click="submitMkdir()">
              {{ creatingBusy ? '创建中…' : '创建' }}
            </button>
            <button type="button" class="btn btn-xs shrink-0" @click="showMkdirBar = false">取消</button>
          </div>
          <p v-if="mkdirError" class="text-xs text-danger">{{ mkdirError }}</p>
        </div>

        <div ref="treeScrollRef" class="overflow-y-auto overscroll-contain p-1 lwt-tree" :class="heightClass" role="tree" aria-label="目录选择树">
          <div v-if="!visibleNodes.length" class="py-6 text-center text-xs text-fg-muted">无匹配目录</div>
          <div
            v-for="node in visibleNodes"
            :key="node.path"
            role="treeitem"
            class="lwt-tree-row !min-h-[34px] !py-1 !px-2 text-xs select-none"
            :class="[
              selectedPath === node.path ? 'is-current' : '',
              isPathDisabled(node.path) ? 'opacity-50 cursor-not-allowed' : ''
            ]"
            :aria-expanded="node.isExpanded ? 'true' : 'false'"
            :aria-selected="selectedPath === node.path ? 'true' : 'false'"
            :aria-disabled="isPathDisabled(node.path) ? 'true' : undefined"
            :data-tree-path="node.path"
            @click="onNodeRowClick(node)"
          >
            <span v-for="lvl in node.depth" :key="lvl" class="lwt-tree-rail" aria-hidden="true"></span>
            <button
              v-if="node.hasSubdirs !== false"
              type="button"
              class="w-4 h-4 inline-flex items-center justify-center rounded hover:bg-surface-2 text-fg-muted shrink-0"
              :aria-label="node.isExpanded ? '折叠' : '展开'"
              @click.stop="onToggleArrow(node)"
            >
              <AppIcon :name="node.isExpanded ? 'chevron-down' : 'chevron-right'" :size="12" />
            </button>
            <span v-else class="w-4 h-4 inline-flex items-center justify-center shrink-0" aria-hidden="true"></span>
            <AppIcon name="folder" :size="14" class="shrink-0 text-warning" />
            <span class="font-mono truncate flex-1 min-w-0" :title="node.path">{{ node.name }}</span>
            <span v-if="node.loading" class="text-xs text-fg-muted shrink-0">加载中…</span>
            <button
              v-else-if="node.error"
              type="button"
              class="badge border-danger/50 text-danger shrink-0"
              :title="node.error"
              @click.stop="loadChildren(node.path, { force: true })"
            >重试</button>
            <span v-else-if="node.isSymlink" class="badge border-line-strong/40 text-fg-secondary shrink-0">链接</span>
            <span v-else-if="node.isReadOnly" class="badge border-warning/50 text-warning shrink-0">只读</span>
            <span v-else-if="isPathDisabled(node.path)" class="badge border-danger/40 text-danger shrink-0">不可选</span>
          </div>
        </div>
      </div>

      <p v-if="selectedDisabled" class="text-xs text-danger">不能选择源目录自身或其子目录</p>
    </div>
  `,
});
