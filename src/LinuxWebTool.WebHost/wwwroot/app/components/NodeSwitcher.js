import { computed, defineComponent, onMounted, onUnmounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { activeNode, nodes, refreshNodes, resetToLocal, setActiveNode } from '../store/activeNode.js';
import { isLoggedIn } from '../store/auth.js';
import { toast } from '../store/toast.js';
import AppIcon from './AppIcon.js';

export default defineComponent({
  name: 'NodeSwitcher',
  components: { AppIcon },
  setup() {
    const router = useRouter();
    const open = ref(false);
    const activeId = computed(() => activeNode.value?.id || '');
    const isRemote = computed(() => Boolean(activeNode.value));

    function toggle() {
      open.value = !open.value;
      if (open.value) refreshNodes({ silent: true });
    }

    function close() {
      open.value = false;
    }

    function selectLocal() {
      const changed = isRemote.value;
      resetToLocal();
      close();
      if (changed) toast.success('已切回本机节点');
    }

    function selectNode(node) {
      if (!node || !node.id) return;
      const changed = activeId.value !== node.id;
      if (changed) {
        setActiveNode(node);
        toast.success(`已切换至远程节点「${node.name || node.id}」`);
      }
      close();
    }

    function resetLocal() {
      resetToLocal();
      close();
      toast.success('已切回本机节点');
    }

    function goManage() {
      close();
      router.push('/nodes');
    }

    function modeLabel(mode) {
      return String(mode || '').toLowerCase() === 'full' ? '完整模式' : '代理模式';
    }

    function statusClass(node) {
      const status = String(node?.lastStatus || '').toLowerCase();
      if (status === 'online') return 'bg-success';
      if (status === 'auth_failed') return 'bg-warning';
      if (status === 'offline') return 'bg-danger';
      return 'bg-fg-muted';
    }

    function statusText(node) {
      const status = String(node?.lastStatus || '').toLowerCase();
      if (status === 'online') return '在线';
      if (status === 'auth_failed') return '鉴权失败';
      if (status === 'offline') return '离线';
      return '未探测';
    }

    function onDocumentClick() {
      if (open.value) close();
    }

    onMounted(() => {
      if (isLoggedIn()) refreshNodes({ silent: true });
      window.addEventListener('click', onDocumentClick);
    });

    onUnmounted(() => {
      window.removeEventListener('click', onDocumentClick);
    });

    return {
      open, activeNode, activeId, isRemote, nodes,
      toggle, close, selectLocal, selectNode, resetLocal, goManage,
      modeLabel, statusClass, statusText,
    };
  },
  template: `
    <div class="relative flex items-center shrink-0" data-testid="node-switcher">
      <button
        type="button"
        class="btn btn-xs hit-target inline-flex items-center gap-1.5 max-w-[10.5rem] sm:max-w-[11.5rem]"
        :class="isRemote ? 'border-warning/50 text-warning bg-warning/10' : 'text-fg-secondary'"
        :aria-expanded="open ? 'true' : 'false'"
        aria-haspopup="menu"
        :title="isRemote ? '当前操作节点：远程 ' + activeNode.name + (activeNode.endpoint ? ' (' + activeNode.endpoint + ')' : '') : '当前操作节点：本机节点'"
        @click.stop="toggle()"
      >
        <span v-if="isRemote" class="w-1.5 h-1.5 rounded-full shrink-0" :class="statusClass(activeNode)" aria-hidden="true"></span>
        <AppIcon v-else name="server" :size="14" class="shrink-0" />
        <span class="hidden sm:inline truncate">{{ isRemote ? activeNode.name : '本机节点' }}</span>
        <span class="sm:hidden whitespace-nowrap">{{ isRemote ? '远程' : '本机' }}</span>
        <AppIcon :name="open ? 'chevron-up' : 'chevron-down'" :size="14" class="shrink-0" />
      </button>

      <div
        v-if="open"
        class="absolute right-0 top-full mt-1.5 z-dropdown w-72 max-w-[calc(100vw-1rem)] panel p-1.5 shadow-2xl"
        role="menu"
        aria-label="选择操作节点"
        @click.stop
      >
        <div class="px-2 py-1.5 flex items-center justify-between gap-2 text-xs text-fg-muted border-b border-line-subtle/60">
          <span class="font-medium text-fg-secondary">操作节点</span>
          <button
            v-if="isRemote"
            type="button"
            class="btn btn-ghost btn-xs text-warning hover:bg-warning/10 inline-flex items-center gap-1 whitespace-nowrap"
            @click.stop="resetLocal()"
          >
            <AppIcon name="back" :size="12" />
            <span>切回本机</span>
          </button>
        </div>
        <div class="mt-1 flex flex-col gap-0.5 max-h-72 overflow-y-auto">
          <button
            type="button"
            class="w-full text-left px-2 py-2 rounded-md flex items-center gap-2 transition-colors"
            :class="!isRemote ? 'bg-action/15 text-action-soft border border-action/30' : 'hover:bg-surface-2/70 text-fg-secondary'"
            role="menuitemradio"
            :aria-checked="!isRemote ? 'true' : 'false'"
            @click.stop="selectLocal()"
          >
            <span class="w-2 h-2 rounded-full bg-success shrink-0"></span>
            <span class="min-w-0 flex-1">
              <span class="block text-xs font-medium truncate">本机节点</span>
              <span class="block text-xs text-fg-muted truncate">当前主控实例</span>
            </span>
            <AppIcon v-if="!isRemote" name="check" :size="14" class="shrink-0" />
          </button>

          <button
            v-for="node in nodes"
            :key="node.id"
            type="button"
            class="w-full text-left px-2 py-2 rounded-md flex items-center gap-2 transition-colors"
            :class="activeId === node.id ? 'bg-action/15 text-action-soft border border-action/30' : 'hover:bg-surface-2/70 text-fg-secondary'"
            role="menuitemradio"
            :aria-checked="activeId === node.id ? 'true' : 'false'"
            @click.stop="selectNode(node)"
          >
            <span class="w-2 h-2 rounded-full shrink-0" :class="statusClass(node)" :title="statusText(node)"></span>
            <span class="min-w-0 flex-1">
              <span class="flex items-center gap-1.5">
                <span class="text-xs font-medium text-fg-primary truncate">{{ node.name }}</span>
                <span class="badge shrink-0" :class="node.mode === 'full' ? 'badge-info' : 'badge-accent'">{{ modeLabel(node.mode) }}</span>
              </span>
              <span class="block text-xs text-fg-muted truncate mt-0.5">{{ node.endpoint }} · {{ statusText(node) }}</span>
            </span>
            <AppIcon v-if="activeId === node.id" name="check" :size="14" class="shrink-0" />
          </button>

          <div v-if="nodes.length === 0" class="px-2 py-3 text-xs text-fg-muted text-center">
            暂无已纳管的远程节点
          </div>
        </div>
        <div class="mt-1 pt-1 border-t border-line-subtle/60">
          <button
            type="button"
            class="w-full text-left px-2 py-2 rounded-md flex items-center gap-2 text-xs text-fg-secondary hover:bg-surface-2/70 transition-colors"
            role="menuitem"
            @click.stop="goManage()"
          >
            <AppIcon name="settings" :size="14" />
            <span>管理远程节点…</span>
          </button>
        </div>
      </div>
    </div>
  `,
});
