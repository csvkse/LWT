import { computed, defineComponent } from 'vue';
import { useRouter } from 'vue-router';
import { activeNode, resetToLocal } from '../store/activeNode.js';
import { toast } from '../store/toast.js';
import AppIcon from './AppIcon.js';

/**
 * 远程节点上下文提示条：仅在当前切至远程节点时出现在顶栏下方（本机态零占位）。
 * 通过空间分离把「节点全名 / 地址 / 切回本机」移出顶栏，避免撑爆主导航并防误操作。
 */
export default defineComponent({
  name: 'RemoteNodeBanner',
  components: { AppIcon },
  setup() {
    const router = useRouter();
    const visible = computed(() => Boolean(activeNode.value));
    const nodeName = computed(() => activeNode.value?.name || activeNode.value?.id || '');
    const nodeEndpoint = computed(() => activeNode.value?.endpoint || '');
    const modeLabel = computed(() => (
      String(activeNode.value?.mode || '').toLowerCase() === 'full' ? '完整模式' : '代理模式'
    ));
    const statusClass = computed(() => {
      const status = String(activeNode.value?.lastStatus || '').toLowerCase();
      if (status === 'online') return 'bg-success';
      if (status === 'auth_failed') return 'bg-warning';
      if (status === 'offline') return 'bg-danger';
      return 'bg-fg-muted';
    });

    function onResetLocal() {
      resetToLocal();
      toast.success('已切回本机节点');
    }

    function goNodes() {
      router.push('/nodes');
    }

    return { visible, nodeName, nodeEndpoint, modeLabel, statusClass, onResetLocal, goNodes };
  },
  template: `
    <div
      v-if="visible"
      data-testid="remote-node-banner"
      role="status"
      aria-live="polite"
      class="remote-node-banner bg-warning/10 border-b border-warning/30 text-warning text-xs"
    >
      <div class="max-w-7xl mx-auto px-2 sm:px-4 py-1.5 flex items-center justify-between gap-2 min-w-0">
        <div class="flex items-center gap-2 min-w-0 flex-1">
          <span class="w-2 h-2 rounded-full shrink-0" :class="statusClass" aria-hidden="true"></span>
          <span class="whitespace-nowrap text-fg-secondary hidden sm:inline">远程节点</span>
          <span class="font-semibold text-warning truncate">{{ nodeName }}</span>
          <span v-if="nodeEndpoint" class="hidden md:inline font-mono text-fg-muted truncate">{{ nodeEndpoint }}</span>
          <span class="hidden sm:inline-flex badge border-warning/40 text-warning shrink-0">{{ modeLabel }}</span>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            class="hidden sm:inline-flex btn btn-ghost btn-xs text-fg-secondary hover:text-action-soft whitespace-nowrap"
            @click="goNodes()"
          >管理节点</button>
          <button
            type="button"
            data-testid="remote-node-banner-reset"
            class="btn btn-xs border-warning/50 text-warning hover:bg-warning/15 inline-flex items-center gap-1 whitespace-nowrap"
            title="切回本机主控节点"
            @click="onResetLocal()"
          >
            <AppIcon name="back" :size="13" />
            <span>切回本机</span>
          </button>
        </div>
      </div>
    </div>
  `,
});
