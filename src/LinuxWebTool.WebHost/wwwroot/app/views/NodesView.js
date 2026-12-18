import { computed, defineComponent, onMounted, onUnmounted, reactive, ref } from 'vue';
import { http, streamPost } from '../api/client.js';
import { API } from '../config.js';
import { toast } from '../store/toast.js';
import { activeNode, nodes, refreshNodes, resetToLocal, setActiveNode } from '../store/activeNode.js';
import { formatTime } from '../utils/format.js';
import AppIcon from '../components/AppIcon.js';
import EmptyState from '../components/EmptyState.js';
import DangerConfirmModal from '../components/services/DangerConfirmModal.js';
import NodeOpsDrawer from '../components/nodes/NodeOpsDrawer.js';

function emptyForm() {
  return { name: '', endpoint: '', mode: 'agent', token: '', nodeId: '', tags: '', remark: '' };
}

export default defineComponent({
  name: 'NodesView',
  components: { AppIcon, EmptyState, DangerConfirmModal, NodeOpsDrawer },
  setup() {
    const loading = ref(true);
    let loadInFlight = false;
    const showMobileTools = ref(false);
    const probingMap = reactive({});
    const selfNodeId = ref('');
    const showOps = ref(false);
    const opsNode = ref(null);
    const showDeleteConfirm = ref(false);
    const deleteTarget = ref(null);
    const deletePrepareUrl = computed(() => (deleteTarget.value ? API.nodes.opsPrepare(deleteTarget.value.id) : ''));

    const showForm = ref(false);
    const editingId = ref(null);
    const saving = ref(false);
    const form = reactive(emptyForm());

    const showAdvancedScan = ref(false);
    const scanning = ref(false);
    const scanResult = ref(null);
    const scanProgress = reactive({ phase: 'udp', message: '等待开始', completed: 0, total: 0, discovered: 0, elapsedMs: 0 });
    let scanController = null;
    let scanStartedAt = 0;
    let scanTimer = null;
    const scanForm = reactive({
      cidrs: '',
      ports: '5270,5271,5272',
      includeEasyTier: false,
      includeUdpBroadcast: true,
    });

    const list = computed(() => nodes.value || []);
    const onlineCount = computed(() => list.value.filter((node) => String(node.lastStatus || '').toLowerCase() === 'online').length);
    const agentCount = computed(() => list.value.filter((node) => String(node.mode || '').toLowerCase() !== 'full').length);
    const currentLabel = computed(() => (activeNode.value ? activeNode.value.name : '本机节点'));

    async function loadNodes() {
      if (loadInFlight) return;
      loadInFlight = true;
      loading.value = true;
      try {
        await refreshNodes({ silent: false });
      } finally {
        loading.value = false;
        loadInFlight = false;
      }
    }

    function isActiveNode(node) {
      return Boolean(activeNode.value && node && activeNode.value.id === node.id);
    }

    function isSelfNode(node) {
      if (!selfNodeId.value || !node?.nodeId) return false;
      return String(node.nodeId).trim().toLowerCase() === String(selfNodeId.value).trim().toLowerCase();
    }

    function isMaintenance(node) {
      return Boolean(node && (node.maintenancePaused === true || node.maintenance === true));
    }

    async function loadSelfId() {
      try {
        const result = await http(API.nodes.self, { suppressErrorToast: true });
        if (result.ok && result.data?.nodeId) selfNodeId.value = String(result.data.nodeId);
      } catch { /* 非致命：无法读取自身 NodeId 时仍保留后端防自删校验。 */ }
    }

    function openOps(node) {
      if (!node) return;
      opsNode.value = node;
      showOps.value = true;
    }

    function closeOps() {
      showOps.value = false;
    }

    async function onNodeChanged() {
      await refreshNodes({ silent: true });
    }

    function modeLabel(mode) {
      return String(mode || '').toLowerCase() === 'full' ? '完整模式' : '代理模式';
    }

    function statusLabel(node) {
      const status = String(node?.lastStatus || '').toLowerCase();
      if (status === 'online') return '在线';
      if (status === 'auth_failed') return '鉴权失败';
      if (status === 'offline') return '离线';
      return '未探测';
    }

    function statusBadgeClass(node) {
      const status = String(node?.lastStatus || '').toLowerCase();
      if (status === 'online') return 'badge-success';
      if (status === 'auth_failed') return 'badge-warning';
      if (status === 'offline') return 'badge-danger';
      return 'badge';
    }

    function latencyText(node) {
      return node && node.lastLatencyMs != null ? `${node.lastLatencyMs} ms` : '-';
    }

    function tagList(node) {
      return String(node?.tags || '')
        .split(/[,，]/)
        .map((tag) => tag.trim())
        .filter(Boolean);
    }

    function openCreate(prefill = null) {
      editingId.value = null;
      Object.assign(form, emptyForm());
      if (prefill && typeof prefill === 'object') {
        form.name = String(prefill.name || '');
        form.endpoint = String(prefill.endpoint || '');
        form.mode = String(prefill.mode || 'agent') === 'full' ? 'full' : 'agent';
        form.nodeId = String(prefill.nodeId || '');
      }
      showForm.value = true;
    }

    function openEdit(node) {
      if (!node) return;
      editingId.value = node.id;
      Object.assign(form, emptyForm(), {
        name: node.name || '',
        endpoint: node.endpoint || '',
        mode: String(node.mode || 'agent') === 'full' ? 'full' : 'agent',
        nodeId: node.nodeId || '',
        tags: node.tags || '',
        remark: node.remark || '',
      });
      showForm.value = true;
    }

    function closeForm() {
      if (saving.value) return;
      showForm.value = false;
    }

    function markScanManaged(saved) {
      if (!scanResult.value || !Array.isArray(scanResult.value.nodes) || !saved) return;
      scanResult.value.nodes = scanResult.value.nodes.map((found) => {
        const sameEndpoint = String(found.endpoint || '').toLowerCase() === String(saved.endpoint || '').toLowerCase();
        const sameNodeId = Boolean(saved.nodeId && found.nodeId && saved.nodeId === found.nodeId);
        if (!sameEndpoint && !sameNodeId) return found;
        return { ...found, alreadyManaged: true, managedNodeId: saved.id };
      });
    }

    async function submitForm() {
      if (saving.value) return;
      const name = form.name.trim();
      const endpoint = form.endpoint.trim();
      if (!name) {
        toast.error('请输入节点名称');
        return;
      }
      if (!/^https?:\/\/[^\s]+$/i.test(endpoint)) {
        toast.error('节点地址必须是合法的 HTTP/HTTPS URL');
        return;
      }
      const body = {
        name,
        endpoint,
        mode: form.mode === 'full' ? 'full' : 'agent',
        nodeId: form.nodeId.trim(),
        tags: form.tags.trim() || null,
        remark: form.remark.trim() || null,
      };
      const token = form.token.trim();
      if (token) body.agentToken = token;
      saving.value = true;
      try {
        const result = editingId.value
          ? await http(API.nodes.item(editingId.value), { method: 'PUT', body })
          : await http(API.nodes.list, { method: 'POST', body });
        if (!result.ok) return;
        toast.success(editingId.value ? '节点已更新' : '节点已纳管');
        markScanManaged(result.data);
        showForm.value = false;
        await refreshNodes({ silent: true });
      } finally {
        saving.value = false;
      }
    }

    async function probeNode(node) {
      if (!node || probingMap[node.id]) return;
      probingMap[node.id] = true;
      try {
        const result = await http(API.nodes.probe(node.id), { method: 'POST' });
        if (result.ok && result.data) {
          const status = String(result.data.lastStatus || '').toLowerCase();
          const latency = result.data.lastLatencyMs != null ? `，延迟 ${result.data.lastLatencyMs} ms` : '';
          const reason = result.data.message ? `：${result.data.message}` : '';
          if (status === 'online') toast.success(`节点「${node.name}」在线${latency}`);
          else if (status === 'auth_failed') toast.warning(`节点「${node.name}」鉴权失败${reason}`);
          else toast.error(`节点「${node.name}」不可达${reason}`);
          await refreshNodes({ silent: true });
        }
      } finally {
        delete probingMap[node.id];
      }
    }

    function switchToNode(node) {
      if (!node || isActiveNode(node)) return;
      setActiveNode(node);
      toast.success(`已切换至远程节点「${node.name}」`);
    }

    function backToLocal() {
      if (!activeNode.value) return;
      resetToLocal();
      toast.success('已切回本机节点');
    }

    function deleteNode(node) {
      if (!node || isSelfNode(node)) return;
      deleteTarget.value = node;
      showDeleteConfirm.value = true;
    }

    function closeDeleteConfirm() {
      showDeleteConfirm.value = false;
      deleteTarget.value = null;
    }

    async function onDeleteConfirm(payload = {}) {
      const node = deleteTarget.value;
      if (!node || isSelfNode(node)) {
        closeDeleteConfirm();
        return;
      }
      try {
        const result = await http(API.nodes.item(node.id), {
          method: 'DELETE',
          body: { confirmToken: payload.confirmToken || null, typedTarget: payload.typedTarget || null },
        });
        if (!result.ok) return;
        toast.success('节点已删除');
        if (isActiveNode(node)) resetToLocal();
        closeDeleteConfirm();
        await refreshNodes({ silent: true });
      } catch (err) {
        toast.error('删除节点异常: ' + err.message);
      }
    }

    function parseScanInput() {
      const cidrs = scanForm.cidrs.split(/[\s,，]+/).map((item) => item.trim()).filter(Boolean);
      const rawPorts = scanForm.ports.split(/[\s,，]+/).map((item) => item.trim()).filter(Boolean);
      if (rawPorts.length === 0) return { error: '请至少填写一个候选端口' };
      const ports = [];
      for (const raw of rawPorts) {
        const port = Number(raw);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          return { error: `端口无效：${raw}（范围 1~65535）` };
        }
        if (!ports.includes(port)) ports.push(port);
      }
      return { cidrs, ports };
    }

    async function startScan() {
      if (scanning.value) return;
      const parsed = parseScanInput();
      if (parsed.error) {
        toast.error(parsed.error);
        return;
      }
      scanning.value = true;
      scanResult.value = { nodes: [] };
      Object.assign(scanProgress, { phase: 'udp', message: '正在通过 UDP 广播发现局域网节点…', completed: 0, total: 0, discovered: 0, elapsedMs: 0 });
      scanController = new AbortController();
      scanStartedAt = Date.now();
      scanTimer = setInterval(() => { scanProgress.elapsedMs = Date.now() - scanStartedAt; }, 250);
      try {
        const result = await streamPost(API.nodes.scanStream, {
            cidrs: parsed.cidrs,
            ports: parsed.ports,
            includeEasyTier: scanForm.includeEasyTier,
            includeUdpBroadcast: scanForm.includeUdpBroadcast,
          }, { signal: scanController.signal, onEvent: (type, data) => {
            if (type === 'started') { scanProgress.total = data.totalTargets || 0; if (data.bridgeNetworkHint) scanResult.value.bridgeNetworkHint = true; }
            if (type === 'stage') Object.assign(scanProgress, { phase: data.stage || data.phase || scanProgress.phase, message: data.message || scanProgress.message });
            if (type === 'progress') Object.assign(scanProgress, { completed: data.completed || 0, total: data.total || scanProgress.total, discovered: data.foundCount || 0, elapsedMs: data.elapsedMs || scanProgress.elapsedMs });
            if (type === 'discovered' && data) {
              const found = data.node || data;
              const foundNodes = scanResult.value?.nodes || [];
              const key = String(found.nodeId || '').toLowerCase();
              const endpoint = String(found.endpoint || '').toLowerCase();
              if (!foundNodes.some(item => (key && String(item.nodeId || '').toLowerCase() === key) || (endpoint && String(item.endpoint || '').toLowerCase() === endpoint))) foundNodes.push(found);
              scanResult.value = { ...(scanResult.value || {}), nodes: [...foundNodes] };
            }
            if (type === 'completed') scanResult.value = { ...(scanResult.value || {}), ...(data || {}) };
          } },
        );
        if (!result.ok && !result.aborted) toast.error(result.message || '扫描失败');
        const count = scanResult.value?.nodes?.length || 0;
        if (result.ok) toast.success(`扫描完成，发现 ${count} 个节点`);
      } finally {
        if (scanTimer) clearInterval(scanTimer);
        scanTimer = null;
        scanController = null;
        scanning.value = false;
      }
    }

    function stopScan() { scanController?.abort(); }

    function adoptScanned(found) {
      if (!found) return;
      openCreate({
        name: found.hostname || found.nodeId || found.endpoint,
        endpoint: found.endpoint,
        mode: found.mode === 'full' ? 'full' : 'agent',
        nodeId: found.nodeId,
      });
    }

    onMounted(() => { loadSelfId(); loadNodes(); });
    onUnmounted(() => { scanController?.abort(); if (scanTimer) clearInterval(scanTimer); });

    return {
      loading, showMobileTools, probingMap, showForm, editingId, saving, form,
      showAdvancedScan, scanning, scanResult, scanProgress, scanForm, list,
      onlineCount, agentCount, currentLabel, activeNode,
      showOps, opsNode, showDeleteConfirm, deleteTarget, deletePrepareUrl, selfNodeId,
      loadNodes, isActiveNode, isSelfNode, isMaintenance, modeLabel, statusLabel, statusBadgeClass, latencyText, tagList,
      openCreate, openEdit, closeForm, submitForm, probeNode, switchToNode, backToLocal,
      deleteNode, closeDeleteConfirm, onDeleteConfirm, openOps, closeOps, onNodeChanged,
      startScan, stopScan, adoptScanned, formatTime,
    };
  },
  template: `
    <div class="flex flex-col gap-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="min-w-0">
          <h1 class="page-title">远程节点</h1>
          <p class="text-xs text-fg-muted mt-0.5">纳管多台 LWT 节点，一键切换全局操作目标，或通过局域网扫描快速发现并纳管</p>
        </div>
        <div class="hidden sm:flex items-center gap-1.5">
          <router-link to="/settings?tab=agent" class="btn btn-xs hit-target">本机纳管设置</router-link>
          <button type="button" class="btn btn-xs hit-target" @click="loadNodes()">
            <AppIcon name="refresh" :size="14" /> 刷新
          </button>
          <button type="button" class="btn btn-xs btn-primary hit-target" @click="openCreate()">
            <AppIcon name="plus" :size="14" /> 新增节点
          </button>
        </div>
      </div>

      <div class="md:hidden panel mobile-toolbar" data-testid="nodes-mobile-toolbar">
        <button
          type="button"
          class="btn btn-xs hit-target inline-flex items-center gap-1 whitespace-nowrap flex-1 justify-between"
          :aria-expanded="showMobileTools ? 'true' : 'false'"
          aria-controls="nodes-mobile-tools"
          @click="showMobileTools = !showMobileTools"
        >
          <span>操作与被管节点</span>
          <AppIcon :name="showMobileTools ? 'chevron-up' : 'chevron-down'" :size="14" />
        </button>
      </div>
      <div v-if="showMobileTools" id="nodes-mobile-tools" class="md:hidden panel p-2 flex flex-wrap items-center gap-1.5">
        <button type="button" class="btn btn-xs hit-target" @click="loadNodes()">
          <AppIcon name="refresh" :size="14" /> 刷新
        </button>
        <button type="button" class="btn btn-xs btn-primary hit-target" @click="openCreate()">
          <AppIcon name="plus" :size="14" /> 新增节点
        </button>
      </div>

      <div class="grid gap-2" style="grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr));">
        <div class="panel p-3 flex flex-col gap-1">
          <span class="text-xs text-fg-muted">节点总数</span>
          <span class="text-lg font-semibold text-fg-primary">{{ list.length }}</span>
        </div>
        <div class="panel p-3 flex flex-col gap-1">
          <span class="text-xs text-fg-muted">在线节点</span>
          <span class="text-lg font-semibold text-success">{{ onlineCount }}</span>
        </div>
        <div class="panel p-3 flex flex-col gap-1">
          <span class="text-xs text-fg-muted">代理模式节点</span>
          <span class="text-lg font-semibold text-accent">{{ agentCount }}</span>
        </div>
        <div class="panel p-3 flex flex-col gap-1 min-w-0">
          <span class="text-xs text-fg-muted">当前操作节点</span>
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="text-sm font-semibold truncate" :class="activeNode ? 'text-warning' : 'text-success'">{{ currentLabel }}</span>
            <span v-if="activeNode" class="badge badge-warning shrink-0">远程</span>
            <span v-else class="badge badge-success shrink-0">本机</span>
          </div>
          <button v-if="activeNode" type="button" class="btn btn-xs hit-target self-start mt-0.5" @click="backToLocal()">
            <AppIcon name="back" :size="14" /> 切回本机
          </button>
        </div>
      </div>

      <section class="panel p-3 sm:p-4 flex flex-col gap-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="min-w-0">
            <h2 class="text-sm font-semibold text-fg-primary">局域网自动扫描</h2>
            <p class="text-xs text-fg-muted mt-0.5">UDP 广播 + CIDR 并发探测，发现节点后可一键纳管</p>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              class="btn btn-xs hit-target"
              :aria-expanded="showAdvancedScan ? 'true' : 'false'"
              aria-controls="nodes-scan-advanced"
              @click="showAdvancedScan = !showAdvancedScan"
            >
              <AppIcon name="sliders" :size="14" /> 高级选项
            </button>
            <button type="button" class="btn btn-xs btn-primary hit-target" :disabled="scanning" @click="startScan()">
              <AppIcon name="wifi" :size="14" /> {{ scanning ? '扫描中…' : '一键局域网扫描' }}
            </button>
          </div>
        </div>

        <div v-if="showAdvancedScan" id="nodes-scan-advanced" class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 border-t border-line-subtle/60 pt-2.5">
          <label class="flex flex-col gap-1 text-xs text-fg-secondary">
            <span>手动 CIDR 网段（可选，逗号或换行分隔）</span>
            <input v-model="scanForm.cidrs" type="text" class="input" placeholder="例如：192.168.1.0/24" />
          </label>
          <label class="flex flex-col gap-1 text-xs text-fg-secondary">
            <span>候选端口（逗号分隔）</span>
            <input v-model="scanForm.ports" type="text" class="input" placeholder="5270,5271,5272" />
          </label>
          <label class="flex items-center gap-2 text-xs text-fg-secondary">
            <input v-model="scanForm.includeEasyTier" type="checkbox" />
            <span>合并 EasyTier 节点地址</span>
          </label>
          <label class="flex items-center gap-2 text-xs text-fg-secondary">
            <input v-model="scanForm.includeUdpBroadcast" type="checkbox" />
            <span>启用 UDP 局域网广播发现</span>
          </label>
        </div>

        <div v-if="scanResult && scanResult.bridgeNetworkHint" class="panel border-warning/50 bg-warning/10 p-2.5 text-xs text-warning flex items-start gap-2">
          <AppIcon name="alert" :size="16" class="shrink-0 mt-0.5" />
          <span>当前主控运行在桥接网络下，自动扫描可能覆盖不到局域网设备，建议在高级选项中填写局域网 CIDR（如 10.126.1.0/24）。</span>
        </div>

        <div v-if="scanResult" class="flex flex-col gap-2">
          <div v-if="scanning" class="panel p-3 flex flex-col gap-2" role="status" aria-live="polite">
            <div class="flex flex-wrap items-center justify-between gap-2"><strong class="text-sm text-fg-primary">{{ scanProgress.phase === 'cidr' ? 'CIDR 探测' : 'UDP 广播' }}</strong><span class="text-xs text-fg-muted">{{ scanProgress.completed }} / {{ scanProgress.total }}（{{ scanProgress.total ? Math.round(scanProgress.completed * 100 / scanProgress.total) : 0 }}%） · 已发现 {{ scanResult.nodes.length }} · {{ (scanProgress.elapsedMs / 1000).toFixed(1) }} 秒</span></div>
            <div class="w-full h-2 rounded-full bg-surface-2 overflow-hidden"><div class="h-full bg-action rounded-full transition-[width]" :style="{ width: (scanProgress.total ? Math.min(100, scanProgress.completed * 100 / scanProgress.total) : 3) + '%' }"></div></div>
            <div class="flex items-center justify-between gap-2"><span class="text-xs text-fg-muted">{{ scanProgress.message }}</span><button type="button" class="btn btn-xs text-danger" @click="stopScan()">停止扫描</button></div>
          </div>
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
            <span>发现 {{ scanResult.nodes ? scanResult.nodes.length : 0 }} 个节点</span>
            <span v-if="scanResult.scannedCidrs && scanResult.scannedCidrs.length">扫描网段：{{ scanResult.scannedCidrs.join('、') }}</span>
            <span>探测地址：{{ scanResult.probedEndpointCount ?? 0 }}</span>
            <span>耗时：{{ scanResult.elapsedMs ?? 0 }} ms</span>
            <span v-if="scanResult.message" class="text-fg-secondary">{{ scanResult.message }}</span>
          </div>
          <EmptyState
            v-if="!scanResult.nodes || scanResult.nodes.length === 0"
            icon="search"
            title="未发现候选节点"
            description="请确认主控与目标处于同一局域网，或展开高级选项填写 CIDR 网段后重试。"
          />
          <div v-else class="flex flex-col gap-1.5 max-h-[50vh] overflow-y-auto pr-0.5">
            <div
              v-for="found in scanResult.nodes"
              :key="(found.nodeId || '') + ':' + (found.endpoint || '')"
              class="panel p-2.5 flex flex-col sm:flex-row sm:items-center gap-2 min-w-0"
            >
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="text-sm font-medium text-fg-primary truncate">{{ found.hostname || '未知主机' }}</span>
                  <span class="badge shrink-0" :class="found.mode === 'full' ? 'badge-info' : 'badge-accent'">{{ modeLabel(found.mode) }}</span>
                  <span v-if="found.source === 'udp'" class="badge badge-success shrink-0">UDP</span>
                  <span v-else class="badge badge-action shrink-0">{{ found.source || 'CIDR' }}</span>
                  <span v-if="found.isSelf" class="badge badge-warning shrink-0">本机</span>
                  <span v-if="found.alreadyManaged" class="badge badge-success shrink-0">已纳管</span>
                </div>
                <div v-if="found.mode === 'full' && !found.agentInvokeEnabled" class="mt-1 flex flex-wrap items-center gap-1.5"><span class="badge badge-warning">未开启被纳管</span><span class="text-xs text-warning">请前往该节点「系统设置 → 本机纳管」生成令牌</span></div>
                <div class="text-xs text-fg-muted mt-1 break-all">
                  {{ found.endpoint }} · NodeId: {{ found.nodeId || '-' }} · 版本 {{ found.version || '-' }} · {{ found.osArch || '-' }}
                </div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button
                  v-if="!found.alreadyManaged && !found.isSelf"
                  type="button"
                  class="btn btn-xs btn-primary hit-target"
                  @click="adoptScanned(found)"
                >
                  <AppIcon name="plus" :size="14" /> 一键纳管
                </button>
                <span v-else-if="found.alreadyManaged" class="text-xs text-fg-muted whitespace-nowrap">已纳入管理</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2">
          <h2 class="text-sm font-semibold text-fg-primary">已纳管节点</h2>
          <span class="text-xs text-fg-muted">共 {{ list.length }} 个</span>
        </div>

        <div v-if="loading && list.length === 0" class="panel p-8 min-h-[10rem] flex items-center justify-center text-fg-muted text-sm animate-pulse">
          加载中…
        </div>
        <EmptyState
          v-else-if="list.length === 0"
          icon="server"
          title="暂无纳入管理的节点"
          description="点击「新增节点」手动填写，或使用上方局域网扫描一键发现"
        />
        <template v-else>
          <div class="hidden md:block overflow-x-auto max-h-[60vh] overflow-y-auto modal-list-viewport panel">
            <table class="data-table w-full min-w-[56rem]">
              <thead>
                <tr>
                  <th>名称 / 地址</th>
                  <th>部署模式</th>
                  <th>状态 / 延迟</th>
                  <th>版本 / 架构</th>
                  <th>标签</th>
                  <th class="text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="node in list" :key="node.id" :class="isActiveNode(node) ? 'bg-action/10' : ''">
                  <td class="min-w-0">
                    <div class="flex items-center gap-1.5">
                      <span class="font-medium text-fg-primary break-all">{{ node.name }}</span>
                      <span v-if="isActiveNode(node)" class="badge badge-warning shrink-0">当前</span>
                    </div>
                    <div class="text-xs text-fg-muted break-all mt-0.5">{{ node.endpoint }}</div>
                  </td>
                  <td>
                    <span class="badge" :class="node.mode === 'full' ? 'badge-info' : 'badge-accent'">{{ modeLabel(node.mode) }}</span>
                  </td>
                  <td>
                    <span class="badge" :class="statusBadgeClass(node)">{{ statusLabel(node) }}</span>
                    <span v-if="isMaintenance(node)" class="badge badge-warning ml-1">维护挂起</span>
                    <div class="text-xs text-fg-muted mt-0.5 whitespace-nowrap">{{ latencyText(node) }}</div>
                    <div v-if="node.lastSeenAt" class="text-xs text-fg-muted mt-0.5 whitespace-nowrap">{{ formatTime(node.lastSeenAt) }}</div>
                  </td>
                  <td>
                    <div class="text-xs text-fg-primary whitespace-nowrap">{{ node.lastVersion || '-' }}</div>
                    <div class="text-xs text-fg-muted whitespace-nowrap mt-0.5">{{ node.lastOsArch || '-' }}</div>
                  </td>
                  <td>
                    <div v-if="tagList(node).length" class="flex flex-wrap gap-1">
                      <span v-for="tag in tagList(node)" :key="tag" class="badge">{{ tag }}</span>
                    </div>
                    <span v-else class="text-xs text-fg-muted">-</span>
                  </td>
                  <td>
                    <div class="flex flex-wrap items-center justify-end gap-1">
                      <button
                        type="button"
                        class="btn btn-xs hit-target whitespace-nowrap"
                        :class="isActiveNode(node) ? '' : 'text-action-soft border-action/40'"
                        :disabled="isActiveNode(node)"
                        @click="switchToNode(node)"
                      >{{ isActiveNode(node) ? '当前控制' : '切换控制' }}</button>
                      <button type="button" class="btn btn-xs hit-target whitespace-nowrap" :disabled="!!probingMap[node.id]" @click="probeNode(node)">
                        {{ probingMap[node.id] ? '测试中…' : '测试连通' }}
                      </button>
                      <button type="button" class="btn btn-xs hit-target whitespace-nowrap" @click="openOps(node)">运维</button>
                      <button type="button" class="btn btn-xs hit-target whitespace-nowrap" @click="openEdit(node)">编辑</button>
                      <button type="button" class="btn btn-xs hit-target whitespace-nowrap text-danger" :disabled="isSelfNode(node)" :title="isSelfNode(node) ? '禁止删除当前主控节点自身' : ''" @click="deleteNode(node)">删除</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="md:hidden flex flex-col gap-2 max-h-[60vh] overflow-y-auto" data-testid="nodes-mobile-list">
            <div v-for="node in list" :key="'m-' + node.id" class="panel p-3 flex flex-col gap-2 min-w-0" :class="isActiveNode(node) ? 'border-warning/50' : ''">
              <div class="flex items-start justify-between gap-2 min-w-0">
                <div class="min-w-0">
                  <div class="flex items-center gap-1.5">
                    <span class="text-sm font-medium text-fg-primary break-all">{{ node.name }}</span>
                    <span v-if="isActiveNode(node)" class="badge badge-warning shrink-0">当前</span>
                  </div>
                  <div class="text-xs text-fg-muted break-all mt-0.5">{{ node.endpoint }}</div>
                </div>
                <div class="flex flex-col items-end gap-1 shrink-0">
                  <span class="badge" :class="statusBadgeClass(node)">{{ statusLabel(node) }}</span>
                  <span v-if="isMaintenance(node)" class="badge badge-warning">维护挂起</span>
                </div>
              </div>
              <div class="grid grid-cols-2 gap-2 text-xs text-fg-secondary">
                <div><span class="text-fg-muted">模式：</span>{{ modeLabel(node.mode) }}</div>
                <div><span class="text-fg-muted">延迟：</span>{{ latencyText(node) }}</div>
                <div class="min-w-0"><span class="text-fg-muted">版本：</span>{{ node.lastVersion || '-' }}</div>
                <div class="min-w-0"><span class="text-fg-muted">架构：</span>{{ node.lastOsArch || '-' }}</div>
              </div>
              <div v-if="tagList(node).length" class="flex flex-wrap gap-1">
                <span v-for="tag in tagList(node)" :key="'mt-' + tag" class="badge">{{ tag }}</span>
              </div>
              <div class="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  class="btn btn-xs hit-target whitespace-nowrap"
                  :class="isActiveNode(node) ? '' : 'text-action-soft border-action/40'"
                  :disabled="isActiveNode(node)"
                  @click="switchToNode(node)"
                >{{ isActiveNode(node) ? '当前控制' : '切换控制' }}</button>
                <button type="button" class="btn btn-xs hit-target whitespace-nowrap" :disabled="!!probingMap[node.id]" @click="probeNode(node)">
                  {{ probingMap[node.id] ? '测试中…' : '测试连通' }}
                </button>
                <button type="button" class="btn btn-xs hit-target whitespace-nowrap" @click="openOps(node)">运维</button>
                <button type="button" class="btn btn-xs hit-target whitespace-nowrap" @click="openEdit(node)">编辑</button>
                <button type="button" class="btn btn-xs hit-target whitespace-nowrap text-danger" :disabled="isSelfNode(node)" :title="isSelfNode(node) ? '禁止删除当前主控节点自身' : ''" @click="deleteNode(node)">删除</button>
              </div>
            </div>
          </div>
        </template>
      </section>

      <div
        v-if="showForm"
        class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4"
        role="dialog"
        aria-modal="true"
        :aria-label="editingId ? '编辑远程节点' : '新增远程节点'"
        @click.self="closeForm()"
      >
        <div class="panel w-full max-w-xl max-h-[90dvh] overflow-y-auto p-4">
          <div class="flex items-center justify-between gap-2 mb-3">
            <h2 class="text-base font-semibold text-fg-primary">{{ editingId ? '编辑远程节点' : '新增远程节点' }}</h2>
            <button type="button" class="btn btn-xs hit-target" aria-label="关闭" @click="closeForm()">
              <AppIcon name="close" :size="16" />
            </button>
          </div>
          <form class="grid grid-cols-1 sm:grid-cols-2 gap-3" @submit.prevent="submitForm()">
            <label class="flex flex-col gap-1 text-xs text-fg-secondary">
              <span>名称 <span class="text-danger">*</span></span>
              <input v-model="form.name" type="text" class="input" placeholder="例如：家庭主机 / 机房节点" autocomplete="off" />
            </label>
            <label class="flex flex-col gap-1 text-xs text-fg-secondary">
              <span>Endpoint <span class="text-danger">*</span></span>
              <input v-model="form.endpoint" type="url" class="input" placeholder="http://host:5271" autocomplete="off" />
            </label>
            <label class="flex flex-col gap-1 text-xs text-fg-secondary">
              <span>部署模式</span>
              <select v-model="form.mode" class="input">
                <option value="agent">代理模式 (agent)</option>
                <option value="full">完整模式 (full)</option>
              </select>
            </label>
            <label class="flex flex-col gap-1 text-xs text-fg-secondary">
              <span>节点 Token <span v-if="editingId" class="text-fg-muted">（留空保留原令牌）</span></span>
              <input
                v-model="form.token"
                type="password"
                class="input"
                :placeholder="editingId ? '留空保留原令牌' : '输入节点 AgentToken'"
                autocomplete="new-password"
              />
            </label>
            <label class="flex flex-col gap-1 text-xs text-fg-secondary">
              <span>NodeId（可选）</span>
              <input v-model="form.nodeId" type="text" class="input" placeholder="扫描纳管时自动填充" autocomplete="off" />
            </label>
            <label class="flex flex-col gap-1 text-xs text-fg-secondary">
              <span>标签（逗号分隔）</span>
              <input v-model="form.tags" type="text" class="input" placeholder="内网,生产" autocomplete="off" />
            </label>
            <label class="sm:col-span-2 flex flex-col gap-1 text-xs text-fg-secondary">
              <span>备注</span>
              <textarea v-model="form.remark" class="input" rows="2" placeholder="可选备注"></textarea>
            </label>
            <div class="sm:col-span-2 flex justify-end gap-2">
              <button type="button" class="btn" :disabled="saving" @click="closeForm()">取消</button>
              <button type="submit" class="btn btn-primary" :disabled="saving">
                <AppIcon name="save" :size="14" /> {{ saving ? '保存中…' : '保存' }}
              </button>
            </div>
          </form>
        </div>
      </div>
      <DangerConfirmModal
        :open="showDeleteConfirm"
        action="delete"
        :target="deleteTarget?.name || ''"
        :params="{}"
        title="删除远程节点"
        :prepare-url="deletePrepareUrl"
        @close="closeDeleteConfirm()"
        @confirm="onDeleteConfirm"
      />
      <NodeOpsDrawer
        :open="showOps"
        :node="opsNode"
        @close="closeOps()"
        @changed="onNodeChanged()"
      />
    </div>
  `,
});
