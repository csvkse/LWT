import { defineComponent, ref, computed, onActivated, onDeactivated, onMounted, onBeforeUnmount } from 'vue';
import { toast } from '../store/toast.js';
import { formatTime, formatBytes } from '../utils/format.js';
import { stripAnsi } from '../utils/remoteHostFilters.js';
import Fab from '../components/Fab.js';
import EmptyState from '../components/EmptyState.js';
import AppIcon from '../components/AppIcon.js';
import RemoteHostCard from '../components/remote-hosts/RemoteHostCard.js';
import RemoteHostGroupTree from '../components/remote-hosts/RemoteHostGroupTree.js';
import RemoteHostEditorModal from '../components/remote-hosts/RemoteHostEditorModal.js';
import RemoteHostTerminalModal from '../components/remote-hosts/RemoteHostTerminalModal.js';
import RemoteHostExecModal from '../components/remote-hosts/RemoteHostExecModal.js';
import RemoteHostFilesPanel from '../components/remote-hosts/RemoteHostFilesPanel.js';
import RemoteHostMonitorPanel from '../components/remote-hosts/RemoteHostMonitorPanel.js';
import { useRemoteHosts } from '../composables/useRemoteHosts.js';
import { useRemoteHostMonitor } from '../composables/useRemoteHostMonitor.js';

export default defineComponent({
  name: 'RemoteHostsView',
  components: {
    AppIcon, Fab, EmptyState, RemoteHostCard, RemoteHostGroupTree, RemoteHostEditorModal,
    RemoteHostTerminalModal, RemoteHostExecModal, RemoteHostFilesPanel, RemoteHostMonitorPanel,
  },
  setup() {
    const loading = ref(true);
    const hostsState = useRemoteHosts({ loading });
    const {
      hosts, groups, searchQuery, protocolFilter, groupFilter, tagFilter, showMobileFilter,
      testingMap, latenciesMap, selectedIds, batchTesting,
      filteredHosts, allTags, groupNameMap,
      loadHosts, loadGroups, createGroup, deleteGroup, saveHost, testHostInline, testBatch, deleteHost,
      toggleSelect,
    } = hostsState;

    const monitor = useRemoteHostMonitor({ intervalMs: 15000 });
    const monitorHost = ref(null);
    const terminalHost = ref(null);
    const terminalModalRef = ref(null);
    const showEditModal = ref(false);
    const editingHost = ref(null);
    const savingEdit = ref(false);
    const execHost = ref(null);
    const filesHost = ref(null);

    const hostCounts = computed(() => {
      const counts = { all: hosts.value.length, __ungrouped__: 0 };
      for (const host of hosts.value) {
        if (!host.groupId) counts.__ungrouped__ += 1;
        else counts[host.groupId] = (counts[host.groupId] || 0) + 1;
      }
      return counts;
    });

    const monitorSnapshot = computed(() => (monitorHost.value ? monitor.snapshots[monitorHost.value.id] || null : null));
    const monitorHealth = computed(() => (monitorHost.value ? monitor.healthMap[monitorHost.value.id] || null : null));
    const monitorLoading = computed(() => (monitorHost.value ? Boolean(monitor.loadingIds[monitorHost.value.id]) : false));
    const monitorError = computed(() => {
      const id = monitorHost.value?.id;
      return (id && monitor.hostErrors[id]) || monitor.lastError.value || '';
    });

    function healthFor(hostId) {
      const health = monitor.healthMap[hostId];
      const snapshot = monitor.snapshots[hostId];
      if (!health && !snapshot) return null;
      return { ...(health || { overall: 'unknown', alerts: [] }), summary: snapshot?.summary || null };
    }

    function eligibleMonitorIds(list) {
      return (Array.isArray(list) ? list : [])
        .filter((h) => h.enabled !== false && h.monitorEnabled !== false)
        .map((h) => h.id)
        .slice(0, 20);
    }

    async function refreshHosts() {
      await loadHosts();
      const ids = eligibleMonitorIds(hosts.value);
      if (ids.length) void monitor.loadBatchMetrics(ids);
    }

    function copyText(text) {
      if (!text) return;
      if (navigator?.clipboard?.writeText) {
        navigator.clipboard.writeText(text)
          .then(() => toast.success('已复制到剪贴板'))
          .catch(() => toast.info(text));
      } else {
        toast.info(text);
      }
    }

    function openAddModal() {
      editingHost.value = null;
      showEditModal.value = true;
    }
    function openEditModal(host) {
      editingHost.value = host;
      showEditModal.value = true;
    }
    function closeEditModal() {
      showEditModal.value = false;
      editingHost.value = null;
    }
    async function onEditorSave(evt) {
      savingEdit.value = true;
      try {
        const ok = await saveHost(evt.payload, evt.editingId);
        if (ok) {
          closeEditModal();
          await loadGroups();
        }
      } finally {
        savingEdit.value = false;
      }
    }

    function openTerminal(host) {
      terminalHost.value = host;
    }
    function closeTerminal() {
      terminalHost.value = null;
    }
    function openTerminalFromFiles(host) {
      filesHost.value = null;
      terminalHost.value = host;
    }
    function openExec(host) {
      execHost.value = host;
    }
    function openFiles(host) {
      filesHost.value = host;
    }
    function closeFiles() {
      filesHost.value = null;
    }
    function openMonitor(host) {
      monitorHost.value = host;
      void monitor.loadHostMetrics(host.id, { silent: Boolean(monitor.snapshots[host.id]) });
      monitor.start([host.id]);
    }
    function closeMonitor() {
      monitor.stop();
      monitorHost.value = null;
    }
    function refreshMonitor() {
      if (monitorHost.value) void monitor.loadHostMetrics(monitorHost.value.id, { silent: true });
    }
    function acknowledgeMonitor(metricIds) {
      if (!monitorHost.value) return;
      monitor.acknowledge(monitorHost.value.id, Array.isArray(metricIds) && metricIds.length ? metricIds : null);
    }
    async function onTestBatch() {
      await testBatch(selectedIds.value.length ? selectedIds.value : null);
    }
    async function onDeleteGroup(group) {
      await deleteGroup(group);
    }

    // KeepAlive 失活：挂起交互终端与监控轮询；激活时按需恢复
    function suspendTerminal() {
      terminalModalRef.value?.suspend?.();
    }
    async function resumeTerminal() {
      await terminalModalRef.value?.resume?.();
    }

    let mountedOnce = false;
    let deactivated = false;
    onMounted(async () => {
      mountedOnce = true;
      await loadGroups();
      await refreshHosts();
    });

    onDeactivated(() => {
      deactivated = true;
      suspendTerminal();
      monitor.stop();
    });

    onActivated(async () => {
      if (!mountedOnce) return;
      if (!loading.value) await refreshHosts();
      if (deactivated) {
        deactivated = false;
        await resumeTerminal();
      }
      if (monitorHost.value) monitor.start([monitorHost.value.id]);
    });

    onBeforeUnmount(() => {
      terminalModalRef.value?.dispose?.();
      monitor.stop();
    });

    return {
      hosts, groups, searchQuery, protocolFilter, groupFilter, tagFilter, showMobileFilter,
      testingMap, latenciesMap, selectedIds, batchTesting, loading, filteredHosts, allTags, groupNameMap,
      hostCounts, monitorHost, monitorSnapshot, monitorHealth, monitorLoading, monitorError,
      terminalHost, terminalModalRef, showEditModal, editingHost, savingEdit, execHost, filesHost,
      stripAnsi, formatTime, formatBytes,
      loadHosts, loadGroups, createGroup, onDeleteGroup, testHostInline, deleteHost, toggleSelect,
      refreshHosts, copyText, healthFor,
      openAddModal, openEditModal, closeEditModal, onEditorSave,
      openTerminal, closeTerminal, openTerminalFromFiles, openExec, openFiles, closeFiles,
      openMonitor, closeMonitor, refreshMonitor, acknowledgeMonitor, onTestBatch,
      suspendTerminal, resumeTerminal,
    };
  },
  template: `
    <div class="flex flex-col gap-4">
      <div class="hidden md:flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2.5 flex-wrap">
            <h1 class="page-title truncate">远程主机管理</h1>
            <span class="badge border-action/50 text-action-soft bg-action/15 shrink-0">多协议纳管</span>
          </div>
          <p class="text-xs text-fg-secondary mt-1">
            支持 SSH 凭据与公钥认证、Web PTY 终端交互、非交互式自动化运维、SFTP 文件管理与无 Agent 硬件监控
          </p>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <button type="button" class="btn btn-xs btn-secondary hit-target" :disabled="batchTesting || !filteredHosts.length" @click="onTestBatch()">
            <span v-if="batchTesting" class="animate-spin"><AppIcon name="refresh" :size="14" /></span>
            <span v-else><AppIcon name="zap" :size="14" /></span>
            <span>批量测速{{ selectedIds.length ? ' (' + selectedIds.length + ')' : '' }}</span>
          </button>
          <button type="button" class="btn btn-xs btn-primary hit-target" @click="openAddModal()">
            <AppIcon name="plus" :size="14" />
            <span>添加远程主机</span>
          </button>
        </div>
      </div>
      <div class="md:hidden panel mobile-toolbar" data-testid="hosts-mobile-toolbar">
        <div class="relative flex-1 min-w-0">
          <AppIcon class="absolute left-2 top-1/2 -translate-y-1/2 text-fg-muted pointer-events-none" name="search" :size="14" />
          <input v-model="searchQuery" type="text" class="input pl-7 pr-2 w-full" placeholder="搜索主机…" aria-label="搜索主机" @keydown.esc="searchQuery = ''" />
        </div>
        <button type="button" class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1 whitespace-nowrap" :class="showMobileFilter ? '!border-action/50 text-action-soft bg-action/10' : ''" :aria-expanded="showMobileFilter ? 'true' : 'false'" aria-controls="hosts-mobile-filter" @click="showMobileFilter = !showMobileFilter">
          <AppIcon name="sliders" :size="14" />
          <span>筛选</span>
          <AppIcon :name="showMobileFilter ? 'chevron-up' : 'chevron-down'" :size="14" />
        </button>
        <button type="button" class="btn btn-xs hit-target shrink-0" :disabled="loading" aria-label="刷新主机列表" @click="refreshHosts()"><AppIcon name="refresh" :size="14" /></button>
        <button type="button" class="btn btn-xs btn-primary hit-target shrink-0" aria-label="添加远程主机" @click="openAddModal()"><AppIcon name="plus" :size="14" /></button>
      </div>
      <div v-if="showMobileFilter" id="hosts-mobile-filter" class="md:hidden panel p-2 flex flex-col gap-2 text-xs">
        <div class="flex items-center gap-2">
          <span class="text-fg-secondary whitespace-nowrap">协议过滤</span>
          <select v-model="protocolFilter" class="input flex-1 min-w-0">
            <option value="all">全部协议</option>
            <option value="ssh">SSH 协议</option>
            <option value="winrm" disabled>WinRM (规划中)</option>
            <option value="telnet" disabled>Telnet (规划中)</option>
            <option value="agent" disabled>LWT Agent (规划中)</option>
          </select>
        </div>
        <div class="flex items-center gap-2">
          <span class="text-fg-secondary whitespace-nowrap">所属分组</span>
          <select v-model="groupFilter" class="input flex-1 min-w-0">
            <option value="all">全部分组</option>
            <option value="__ungrouped__">未分组</option>
            <option v-for="g in groups" :key="g.id" :value="g.id">{{ g.name }}</option>
          </select>
        </div>
        <RemoteHostGroupTree :groups="groups" :tags="allTags" :group-filter="groupFilter" :tag-filter="tagFilter" :host-counts="hostCounts" @select-group="groupFilter = $event" @select-tag="tagFilter = $event" @create-group="createGroup($event)" @delete-group="onDeleteGroup($event)" />
      </div>
      <div class="hidden md:flex panel p-3 flex-col sm:flex-row sm:items-center gap-3 text-xs">
        <div class="flex items-center gap-2 min-w-0">
          <span class="text-fg-secondary whitespace-nowrap">协议过滤:</span>
          <select v-model="protocolFilter" class="input w-36">
            <option value="all">全部协议</option>
            <option value="ssh">SSH 协议</option>
            <option value="winrm" disabled>WinRM (规划中)</option>
            <option value="telnet" disabled>Telnet (规划中)</option>
            <option value="agent" disabled>LWT Agent (规划中)</option>
          </select>
          <button type="button" class="btn btn-xs btn-secondary hit-target ml-auto shrink-0" :disabled="loading" aria-label="刷新主机列表" @click="refreshHosts()">
            <span :class="{ 'animate-spin': loading }"><AppIcon name="refresh" :size="14" /></span>
            <span>刷新</span>
          </button>
        </div>
        <div class="relative w-full sm:flex-1 sm:max-w-md">
          <AppIcon class="absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted pointer-events-none" name="search" :size="14" />
          <input v-model="searchQuery" type="text" class="input pl-8 pr-7 w-full" placeholder="搜索名称、IP、端口、标签、备注..." @keydown.esc="searchQuery = ''" />
          <button v-if="searchQuery" type="button" class="absolute right-2 top-1/2 -translate-y-1/2 text-fg-muted hover:text-fg-primary" aria-label="清空搜索" @click="searchQuery = ''"><AppIcon name="close" :size="14" /></button>
        </div>
      </div>
      <div class="flex gap-4 items-start">
        <aside class="hidden lg:block panel p-3 w-56 shrink-0">
          <RemoteHostGroupTree :groups="groups" :tags="allTags" :group-filter="groupFilter" :tag-filter="tagFilter" :host-counts="hostCounts" @select-group="groupFilter = $event" @select-tag="tagFilter = $event" @create-group="createGroup($event)" @delete-group="onDeleteGroup($event)" />
        </aside>
        <div class="flex-1 min-w-0 flex flex-col gap-4">
          <div v-if="loading && filteredHosts.length === 0" class="panel p-8 min-h-[12rem] flex items-center justify-center text-fg-muted text-sm animate-pulse" data-testid="remote-hosts-loading">加载中…</div>
          <div v-else-if="!loading && filteredHosts.length === 0" class="panel">
            <EmptyState icon="ops" title="暂无匹配的远程主机资产" description="点击「添加远程主机」配置您的第一台 Linux 或网络服务器" action-label="立即添加" @action="openAddModal()" />
          </div>
          <div v-else class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 list-viewport p-1">
            <RemoteHostCard
              v-for="host in filteredHosts"
              :key="host.id"
              :host="host"
              :latency="latenciesMap[host.id]"
              :testing="Boolean(testingMap[host.id])"
              :selected="selectedIds.includes(host.id)"
              :group-name="host.groupId ? (groupNameMap[host.groupId] || '') : ''"
              :health="healthFor(host.id)"
              @terminal="openTerminal(host)"
              @exec="openExec(host)"
              @files="openFiles(host)"
              @monitor="openMonitor(host)"
              @edit="openEditModal(host)"
              @delete="deleteHost(host)"
              @test="testHostInline(host)"
              @select="toggleSelect(host.id)"
              @copy="copyText($event)" />
          </div>
        </div>
      </div>
      <Fab v-if="filteredHosts.length > 0" icon="plus" label="添加远程主机" @click="openAddModal()" />
      <RemoteHostEditorModal v-if="showEditModal" :host="editingHost" :groups="groups" :saving="savingEdit" @close="closeEditModal()" @save="onEditorSave($event)" />
      <RemoteHostTerminalModal v-if="terminalHost" ref="terminalModalRef" :host="terminalHost" @close="closeTerminal()" @open-files="openFiles($event)" />
      <RemoteHostExecModal v-if="execHost" :host="execHost" @close="execHost = null" />
      <RemoteHostFilesPanel :host="filesHost" @close="closeFiles()" @open-terminal="openTerminalFromFiles($event)" />
      <RemoteHostMonitorPanel v-if="monitorHost" :host="monitorHost" :snapshot="monitorSnapshot" :health="monitorHealth" :loading="monitorLoading" :error="monitorError" @close="closeMonitor()" @refresh="refreshMonitor()" @acknowledge="acknowledgeMonitor($event)" />
    </div>
  `,
});
