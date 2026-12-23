import { defineComponent, ref, watch, onMounted } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { formatBytes } from '../utils/format.js';
import AppIcon from './AppIcon.js';

/**
 * 会话级只读主机工具抽屉：仅调用只读 /Processes 与 /Network 端点。
 * 桌面端优先，不发送信号、不执行命令、不修改目标环境。
 */
export default defineComponent({
  name: 'TerminalHostTools',
  components: { AppIcon },
  props: {
    sessionId: { type: String, required: true },
    target: { type: String, default: '' },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const activeTab = ref('processes');
    const loading = ref(false);
    const error = ref('');
    const processes = ref([]);
    const connections = ref([]);
    const processSort = ref('cpu');
    const processQuery = ref('');
    const networkState = ref('');

    async function loadProcesses() {
      if (!props.sessionId) return;
      loading.value = true;
      error.value = '';
      try {
        const res = await http(API.terminal.sessionProcesses(props.sessionId), {
          method: 'GET',
          params: { sort: processSort.value, q: processQuery.value.trim(), limit: 20 },
        });
        if (res.ok && res.data) processes.value = Array.isArray(res.data.processes) ? res.data.processes : [];
        else { processes.value = []; error.value = res.status === 409 ? '当前会话目标环境暂不可用' : (res.message || '进程加载失败'); }
      } finally { loading.value = false; }
    }

    async function loadNetwork() {
      if (!props.sessionId) return;
      loading.value = true;
      error.value = '';
      try {
        const res = await http(API.terminal.sessionNetwork(props.sessionId), {
          method: 'GET',
          params: { state: networkState.value, limit: 50 },
        });
        if (res.ok && res.data) connections.value = Array.isArray(res.data.connections) ? res.data.connections : [];
        else { connections.value = []; error.value = res.status === 409 ? '当前会话目标环境暂不可用' : (res.message || '网络连接加载失败'); }
      } finally { loading.value = false; }
    }

    function reload() {
      if (activeTab.value === 'processes') loadProcesses();
      else loadNetwork();
    }

    function switchTab(tab) {
      activeTab.value = tab;
      reload();
    }

    function close() { emit('close'); }

    function setProcessSort(value) {
      if (processSort.value === value) return;
      processSort.value = value;
      loadProcesses();
    }

    function setNetworkState(value) {
      networkState.value = value;
      loadNetwork();
    }

    watch(() => props.sessionId, () => { reload(); });
    watch(() => props.target, () => { processes.value = []; connections.value = []; });
    onMounted(reload);

    return {
      activeTab, loading, error, processes, connections,
      processSort, processQuery, networkState,
      loadProcesses, loadNetwork, reload, switchTab, close, setProcessSort, setNetworkState,
      formatBytes,
    };
  },
  template: `
    <Teleport to="body">
      <div
        class="fixed inset-0 z-modal bg-scrim-strong backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
        data-scroll-lock="true"
        role="dialog"
        aria-modal="true"
        aria-label="会话主机工具"
        data-testid="terminal-host-tools"
        @click.self="close()"
      >
        <div class="w-full sm:max-w-3xl max-h-[85dvh] bg-surface-0 border-t sm:border border-line-subtle sm:rounded-xl shadow-2xl flex flex-col overflow-hidden">
          <div class="px-3.5 py-2.5 bg-surface-1 border-b border-line-subtle/60 flex items-center justify-between gap-2 shrink-0">
            <div class="flex items-center gap-2 min-w-0">
              <AppIcon name="server" :size="15" class="text-action-soft shrink-0" />
              <span class="font-semibold text-sm text-fg-primary truncate">主机工具（只读）</span>
              <span v-if="target" class="badge border-line-subtle/60 text-fg-muted font-mono">{{ target }}</span>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" class="btn btn-xs" :disabled="loading" @click="reload()">{{ loading ? '加载中…' : '刷新' }}</button>
              <button type="button" class="btn btn-xs !p-1 text-fg-secondary hover:text-fg-primary" aria-label="关闭主机工具" @click="close()"><AppIcon name="close" :size="15" /></button>
            </div>
          </div>

          <div class="w-full px-3.5 py-2 border-b border-line-subtle/40 flex items-center gap-1.5 flex-wrap shrink-0">
            <button type="button" class="btn btn-xs" :class="activeTab === 'processes' ? 'btn-primary' : ''" @click="switchTab('processes')">进程</button>
            <button type="button" class="btn btn-xs" :class="activeTab === 'network' ? 'btn-primary' : ''" @click="switchTab('network')">网络连接</button>
            <template v-if="activeTab === 'processes'">
              <input v-model="processQuery" type="search" class="input w-40" placeholder="过滤进程名或 PID…" aria-label="过滤进程" @keyup.enter="loadProcesses()" />
              <div class="ml-auto flex gap-1">
                <button type="button" class="btn btn-xs" :class="processSort === 'cpu' ? 'btn-primary' : ''" @click="setProcessSort('cpu')">CPU</button>
                <button type="button" class="btn btn-xs" :class="processSort === 'mem' ? 'btn-primary' : ''" @click="setProcessSort('mem')">内存</button>
              </div>
            </template>
            <template v-else>
              <div class="ml-auto flex gap-1 flex-wrap">
                <button v-for="s in ['', 'LISTEN', 'ESTABLISHED', 'TIME_WAIT']" :key="'s-' + s" type="button" class="btn btn-xs" :class="networkState === s ? 'btn-primary' : ''" @click="setNetworkState(s)">{{ s || '全部' }}</button>
              </div>
            </template>
          </div>

          <div class="p-3 overflow-y-auto overscroll-contain flex-1 min-h-0 max-h-[60dvh] card-list-viewport">
            <p v-if="error" role="alert" class="text-xs text-danger mb-2">{{ error }}</p>
            <template v-if="activeTab === 'processes'">
              <p v-if="!processes.length && !loading" class="text-xs text-fg-muted text-center py-6">暂无进程数据</p>
              <div class="flex flex-col gap-1 max-h-[52dvh] overflow-y-auto">
                <div v-for="p in processes" :key="'p-' + p.pid" class="grid grid-cols-[minmax(0,1fr)_4rem_5rem] gap-2 items-center text-xs py-1 border-b border-line-subtle/30">
                  <span class="text-fg-primary truncate" :title="p.name">{{ p.name }} <span class="text-fg-muted font-mono">({{ p.pid }})</span></span>
                  <span class="font-mono text-right" :class="(p.cpuPercent || 0) >= 80 ? 'text-danger' : 'text-fg-secondary'">{{ (p.cpuPercent || 0).toFixed(1) }}%</span>
                  <span class="font-mono text-right text-action-soft">{{ formatBytes(p.memBytes || 0) }}</span>
                </div>
              </div>
            </template>
            <template v-else>
              <p v-if="!connections.length && !loading" class="text-xs text-fg-muted text-center py-6">暂无网络连接数据</p>
              <div class="flex flex-col gap-1 max-h-[52dvh] overflow-y-auto">
                <div v-for="(c, i) in connections" :key="'c-' + i" class="flex items-center justify-between gap-2 text-xs py-1 border-b border-line-subtle/30 flex-wrap">
                  <span class="font-mono text-action-soft truncate min-w-0">{{ c.protocol }} {{ c.localAddress }}:{{ c.localPort }} → {{ c.remoteAddress }}:{{ c.remotePort }}</span>
                  <span class="flex items-center gap-1.5 shrink-0">
                    <span class="badge border-line-subtle/60 text-fg-muted">{{ c.state }}</span>
                    <span v-if="c.pid" class="text-fg-secondary font-mono truncate max-w-[10rem]" :title="c.processName">{{ c.processName }} ({{ c.pid }})</span>
                  </span>
                </div>
              </div>
            </template>
          </div>
          <div class="px-3.5 py-2 text-xs text-fg-muted border-t border-line-subtle/40 shrink-0">
            仅读取当前会话目标进程与连接元数据，不返回环境变量或完整命令行，不执行任何写操作。
          </div>
        </div>
      </div>
    </Teleport>
  `,
});
