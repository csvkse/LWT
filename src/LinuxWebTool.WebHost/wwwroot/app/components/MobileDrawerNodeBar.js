import { defineComponent, onMounted } from 'vue';
import { activeNode, nodes, refreshNodes, resetToLocal, setActiveNode } from '../store/activeNode.js';
import { toast } from '../store/toast.js';

/**
 * 移动端菜单抽屉顶部的紧凑单行节点切换条：抽屉关闭时零高度占位，
 * 保障低高度模式与软键盘弹起态（顶栏隐藏）仍可 2 步直切本机/远程节点。
 */
export default defineComponent({
  name: 'MobileDrawerNodeBar',
  emits: ['selected'],
  setup(_props, { emit }) {
    onMounted(() => { refreshNodes({ silent: true }); });

    function selectLocal() {
      const changed = Boolean(activeNode.value);
      resetToLocal();
      emit('selected');
      if (changed) toast.success('已切回本机节点');
    }

    function selectNode(node) {
      if (!node || !node.id) return;
      const changed = activeNode.value?.id !== node.id;
      setActiveNode(node);
      emit('selected');
      if (changed) toast.success(`已切换至远程节点「${node.name || node.id}」`);
    }

    function dotClass(node) {
      const st = String(node?.lastStatus || '').toLowerCase();
      if (st === 'online') return 'bg-success';
      if (st === 'auth_failed') return 'bg-warning';
      if (st === 'offline') return 'bg-danger';
      return 'bg-fg-muted';
    }

    return { activeNode, nodes, selectLocal, selectNode, dotClass };
  },
  template: `
    <div class="shrink-0 px-3 py-2 border-b border-line-subtle/60 flex items-center gap-2" data-testid="drawer-node-switcher">
      <div class="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
        <button
          type="button"
          class="btn btn-xs shrink-0 inline-flex items-center gap-1 whitespace-nowrap"
          :class="!activeNode ? 'border-action/50 text-action-soft bg-action/15' : 'text-fg-secondary'"
          @click="selectLocal()"
        >
          <span class="w-1.5 h-1.5 rounded-full bg-success shrink-0"></span>
          <span>本机</span>
        </button>
        <button
          v-for="n in nodes"
          :key="'dn-' + n.id"
          type="button"
          class="btn btn-xs shrink-0 inline-flex items-center gap-1 whitespace-nowrap"
          :class="activeNode?.id === n.id ? 'border-warning/50 text-warning bg-warning/15' : 'text-fg-secondary'"
          @click="selectNode(n)"
        >
          <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="dotClass(n)"></span>
          <span>{{ n.name }}</span>
        </button>
      </div>
      <span class="w-px h-4 bg-line-subtle/70 shrink-0" aria-hidden="true"></span>
      <router-link to="/nodes" class="btn btn-xs shrink-0 text-fg-secondary whitespace-nowrap" @click="$emit('selected')">管理</router-link>
    </div>
  `,
});
