import { computed, defineComponent, onMounted, onUnmounted, reactive, ref } from 'vue';
import { http, httpUpload } from '../api/client.js';
import { API } from '../config.js';
import { toast } from '../store/toast.js';
import { formatBytes } from '../utils/format.js';
import AppIcon from '../components/AppIcon.js';

export default defineComponent({
  name: 'EasyTierView',
  components: { AppIcon },
  setup() {
    const nodes = ref([]);
    const loading = ref(false);
    const saving = ref(false);
    const engineStatus = ref(null);
    const activeNodeDetail = ref(null);
    const showMobileStats = ref(false);
    let refreshTimer = null;

    // 模态框：新建 / 编辑节点
    const showNodeModal = ref(false);
    const isEditNode = ref(false);
    const editNodeId = ref(null);
    const activeTab = ref('wizard'); // 'wizard' | 'toml'
    const wizardTab = ref('basic'); // 'basic' | 'routing' | 'advanced'

    const activeBasePort = ref(11010);
    const activeWgPort = ref(11011);
    const portIncrementInfo = ref('');

    function extractPortsFromString(str) {
      if (!str || typeof str !== 'string') return [];
      const found = [];
      const regex = /:(\d{2,5})\b/g;
      let match;
      while ((match = regex.exec(str)) !== null) {
        const p = parseInt(match[1], 10);
        if (p >= 1 && p <= 65535) {
          found.push(p);
        }
      }
      for (const line of str.split('\n')) {
        const trimmed = line.trim();
        if (/^\d{2,5}$/.test(trimmed)) {
          const p = parseInt(trimmed, 10);
          if (p >= 1 && p <= 65535) {
            found.push(p);
          }
        }
      }
      return found;
    }

    function buildListenersText(basePort, wgPort, type = 'all_dual_stack') {
      if (type === 'all_dual_stack') {
        return [
          `tcp://0.0.0.0:${basePort}`,
          `udp://0.0.0.0:${basePort}`,
          `wg://0.0.0.0:${wgPort}`,
          `tcp://[::]:${basePort}`,
          `udp://[::]:${basePort}`,
          `wg://[::]:${wgPort}`,
        ].join('\n');
      }
      if (type === 'all_ipv4') {
        return [
          `tcp://0.0.0.0:${basePort}`,
          `udp://0.0.0.0:${basePort}`,
          `wg://0.0.0.0:${wgPort}`,
        ].join('\n');
      }
      if (type === 'udp_dual_stack') {
        return [
          `udp://0.0.0.0:${basePort}`,
          `udp://[::]:${basePort}`,
        ].join('\n');
      }
      if (type === 'tcp_udp_dual') {
        return [
          `tcp://0.0.0.0:${basePort}`,
          `udp://0.0.0.0:${basePort}`,
          `tcp://[::]:${basePort}`,
          `udp://[::]:${basePort}`,
        ].join('\n');
      }
      return '';
    }

    function computeNextNodePorts() {
      let maxPort = 0;
      for (const node of nodes.value || []) {
        if (Array.isArray(node.listeners)) {
          for (const lis of node.listeners) {
            const ports = extractPortsFromString(lis);
            for (const p of ports) {
              if (p > maxPort) maxPort = p;
            }
          }
        }
        if (node.rawTomlOverride) {
          const ports = extractPortsFromString(node.rawTomlOverride);
          for (const p of ports) {
            if (p > maxPort) maxPort = p;
          }
        }
      }

      if (maxPort <= 0) {
        return { basePort: 11010, wgPort: 11011, isIncremented: false, maxFoundPort: null };
      }

      let nextBase = maxPort + 1;
      if (nextBase > 65534) {
        nextBase = 11010;
      }
      const nextWg = nextBase + 1;
      return { basePort: nextBase, wgPort: nextWg, isIncremented: true, maxFoundPort: maxPort };
    }

    function getNodePortSummary(node) {
      if (!node) return '';
      const ports = [];
      if (Array.isArray(node.listeners)) {
        for (const l of node.listeners) {
          ports.push(...extractPortsFromString(l));
        }
      }
      const unique = [...new Set(ports)].sort((a, b) => a - b);
      if (unique.length === 0) return '';
      return unique.join(', ');
    }

    const DEFAULT_LISTENERS = buildListenersText(11010, 11011, 'all_dual_stack');

    const nodeForm = reactive({
      instanceName: '',
      networkName: 'default',
      networkSecret: '',
      virtualIpv4: '',
      enableDhcp: true,
      listenersText: DEFAULT_LISTENERS,
      peersText: '',
      proxyNetworksText: '',
      routesText: '',
      rawTomlOverride: '',
      autoStart: true,
      routingMode: 'auto',
      hostname: '',
      virtualIpv6: '',
      mappedListenersText: '',
      proxyNetworkRules: [],
      advancedConfig: {
        devName: '',
        mtu: null,
        enableIpv6: null,
        latencyFirst: null,
        bindDevice: null,
        p2pMode: '',
        defaultProtocol: '',
        enableUpnp: null,
        enableTcpHolePunching: null,
        enableUdpHolePunching: null,
        enableSymHolePunching: null,
      },
    });

    function addProxyRule() {
      if (!Array.isArray(nodeForm.proxyNetworkRules)) {
        nodeForm.proxyNetworkRules = [];
      }
      nodeForm.proxyNetworkRules.push({ cidr: '', mappedCidr: '' });
    }

    function removeProxyRule(index) {
      if (Array.isArray(nodeForm.proxyNetworkRules)) {
        nodeForm.proxyNetworkRules.splice(index, 1);
      }
    }

    // 抽屉：运行时配置热打补丁（零丢包）
    const showPatchDrawer = ref(false);
    const patchNode = ref(null);
    const patchForm = reactive({
      peersText: '',
      proxyNetworksText: '',
      routesText: '',
    });

    // 模态框：内核管理与程序热升级
    const showEngineModal = ref(false);
    const engineTab = ref('github'); // 'github' | 'local'
    const checkingRelease = ref(false);
    const releaseInfo = ref(null);
    const githubProxy = ref('https://ghproxy.net/');
    const installingGitHub = ref(false);
    const installResult = ref(null);

    const upgrading = ref(false);
    const upgradeFile = ref(null);
    const upgradeResult = ref(null);

    // 统计总览
    const summary = computed(() => {
      let activeCount = 0;
      let totalPeers = 0;
      let directPeers = 0;
      let totalRx = 0;
      let totalTx = 0;

      for (const n of nodes.value) {
        if (n.isRunning) activeCount++;
        totalPeers += n.peerCount || 0;
        directPeers += n.directPeerCount || 0;
        totalRx += n.totalRxBytes || 0;
        totalTx += n.totalTxBytes || 0;
      }

      return {
        totalNodes: nodes.value.length,
        activeCount,
        totalPeers,
        directPeers,
        relayPeers: Math.max(0, totalPeers - directPeers),
        totalRx,
        totalTx,
      };
    });

    async function loadEngineStatus() {
      const res = await http(API.easytier.engineStatus, { method: 'GET', timeoutMs: 10_000 });
      if (res.ok && res.data) {
        engineStatus.value = res.data;
      }
    }

    async function loadNodes() {
      loading.value = true;
      try {
        const res = await http(API.easytier.nodes, { method: 'GET', timeoutMs: 10_000 });
        if (res.ok && Array.isArray(res.data)) {
          nodes.value = res.data;
        }
      } finally {
        loading.value = false;
      }
    }

    let refreshing = false;
    async function refreshAll() {
      if (refreshing) return;
      refreshing = true;
      try {
        await Promise.all([loadNodes(), loadEngineStatus()]);
      } finally {
        refreshing = false;
      }
    }

    const probingPort = ref(false);

    async function probeAvailablePorts(preferredStartPort = null) {
      probingPort.value = true;
      try {
        const start = preferredStartPort || activeBasePort.value || 11010;
        const res = await http(API.easytier.availablePort, {
          method: 'GET',
          params: { startPort: start },
        });
        if (res.ok && res.data) {
          const { basePort, wgPort, skippedOccupiedPorts, suggestedListeners } = res.data;
          activeBasePort.value = basePort;
          activeWgPort.value = wgPort;
          if (Array.isArray(suggestedListeners) && suggestedListeners.length > 0) {
            nodeForm.listenersText = suggestedListeners.join('\n');
          } else {
            nodeForm.listenersText = buildListenersText(basePort, wgPort, 'all_dual_stack');
          }

          if (Array.isArray(skippedOccupiedPorts) && skippedOccupiedPorts.length > 0) {
            portIncrementInfo.value = `已自动规避被占用端口 (${skippedOccupiedPorts.join(', ')})，分配可用端口: ${basePort}/${wgPort}`;
            toast.info(`系统已自动规避被占用端口 (${skippedOccupiedPorts.join(', ')})，分配新端口: ${basePort}/${wgPort}`);
          } else {
            portIncrementInfo.value = `端口探测通过 (可用端口: ${basePort}/${wgPort})`;
          }
        }
      } catch (err) {
        console.warn('探测可用端口失败，沿用本地递增计算端口:', err);
      } finally {
        probingPort.value = false;
      }
    }

    async function openCreateNode() {
      isEditNode.value = false;
      editNodeId.value = null;
      activeTab.value = 'wizard';
      wizardTab.value = 'basic';

      const { basePort, wgPort, isIncremented, maxFoundPort } = computeNextNodePorts();
      activeBasePort.value = basePort;
      activeWgPort.value = wgPort;
      portIncrementInfo.value = isIncremented
        ? `基于现有最大端口 (${maxFoundPort}) 自动递增: ${basePort}/${wgPort} (正在探测系统占用...)`
        : '默认初始分配端口: 11010/11011 (正在探测系统占用...)';

      Object.assign(nodeForm, {
        instanceName: 'node_' + Math.floor(Math.random() * 1000),
        networkName: 'default',
        networkSecret: '',
        virtualIpv4: '',
        enableDhcp: true,
        listenersText: buildListenersText(basePort, wgPort, 'all_dual_stack'),
        peersText: 'tcp://public.easytier.top:11010',
        proxyNetworksText: '',
        routesText: '',
        rawTomlOverride: '',
        autoStart: true,
        routingMode: 'auto',
        hostname: '',
        virtualIpv6: '',
        mappedListenersText: '',
        proxyNetworkRules: [],
        advancedConfig: {
          devName: '',
          mtu: null,
          enableIpv6: null,
          latencyFirst: null,
          bindDevice: null,
          p2pMode: '',
          defaultProtocol: '',
          enableUpnp: null,
          enableTcpHolePunching: null,
          enableUdpHolePunching: null,
          enableSymHolePunching: null,
        },
      });
      showNodeModal.value = true;

      await probeAvailablePorts(basePort);
    }

    function applyListenerPreset(type) {
      if (type === 'none') {
        nodeForm.listenersText = '';
        toast.info('已切换为【纯客户端模式】（不监听本地端口）');
        return;
      }

      const existingPorts = extractPortsFromString(nodeForm.listenersText);
      let basePort = activeBasePort.value || 11010;
      let wgPort = activeWgPort.value || (basePort + 1);
      if (existingPorts.length > 0) {
        basePort = existingPorts[0];
        wgPort = existingPorts.length > 1 ? existingPorts[1] : (basePort + 1);
      }

      nodeForm.listenersText = buildListenersText(basePort, wgPort, type);
      if (type === 'all_dual_stack') {
        toast.info(`已应用【全协议双栈】预设 (TCP/UDP: ${basePort}, WG: ${wgPort})`);
      } else if (type === 'all_ipv4') {
        toast.info(`已应用【仅 IPv4 (TCP+UDP+WG)】预设 (端口: ${basePort}/${wgPort})`);
      } else if (type === 'udp_dual_stack') {
        toast.info(`已应用【双栈 UDP 纯打洞直连】预设 (端口: ${basePort})`);
      } else if (type === 'tcp_udp_dual') {
        toast.info(`已应用【双栈 TCP + UDP (无WG)】预设 (端口: ${basePort})`);
      }
    }

    function applyPeerPreset(type) {
      if (type === 'public_tcp') {
        nodeForm.peersText = 'tcp://public.easytier.top:11010';
        toast.info('已填入【官方公共 TCP 中继】');
      } else if (type === 'public_udp') {
        nodeForm.peersText = 'udp://public.easytier.top:11010';
        toast.info('已填入【官方公共 UDP 中继】');
      } else if (type === 'worker_wss') {
        nodeForm.peersText = 'wss://your-domain.workers.dev/';
        toast.info('已填入【Cloudflare Worker WSS 中继】示例');
      }
    }

    async function openEditNode(node) {
      isEditNode.value = true;
      editNodeId.value = node.id;
      activeTab.value = 'wizard';
      wizardTab.value = 'basic';
      portIncrementInfo.value = '';

      const res = await http(API.easytier.nodeItem(node.id), { method: 'GET' });
      if (res.ok && res.data) {
        const detail = res.data;
        const cfg = detail.config;
        const existingPorts = extractPortsFromString((cfg.listeners || []).join('\n'));
        if (existingPorts.length > 0) {
          activeBasePort.value = existingPorts[0];
          activeWgPort.value = existingPorts.length > 1 ? existingPorts[1] : (existingPorts[0] + 1);
        } else {
          activeBasePort.value = 11010;
          activeWgPort.value = 11011;
        }

        let rules = [];
        if (Array.isArray(cfg.proxyNetworkRules) && cfg.proxyNetworkRules.length > 0) {
          rules = cfg.proxyNetworkRules.map(r => ({ cidr: r.cidr || '', mappedCidr: r.mappedCidr || '' }));
        } else if (Array.isArray(cfg.proxyNetworks) && cfg.proxyNetworks.length > 0) {
          rules = cfg.proxyNetworks.map(cidr => ({ cidr: cidr || '', mappedCidr: '' }));
        }

        const adv = cfg.advancedConfig || {};

        Object.assign(nodeForm, {
          instanceName: cfg.instanceName || '',
          networkName: cfg.networkName || '',
          networkSecret: cfg.networkSecret || '',
          virtualIpv4: cfg.virtualIpv4 || '',
          enableDhcp: cfg.enableDhcp,
          listenersText: (cfg.listeners || []).join('\n'),
          peersText: (cfg.peers || []).join('\n'),
          proxyNetworksText: (cfg.proxyNetworks || []).join('\n'),
          routesText: (cfg.routes || []).join('\n'),
          rawTomlOverride: cfg.rawTomlOverride || '',
          autoStart: cfg.autoStart,
          routingMode: cfg.routingMode || 'auto',
          hostname: cfg.hostname || '',
          virtualIpv6: cfg.virtualIpv6 || '',
          mappedListenersText: (cfg.mappedListeners || []).join('\n'),
          proxyNetworkRules: rules,
          advancedConfig: {
            devName: adv.devName || '',
            mtu: adv.mtu ?? null,
            enableIpv6: adv.enableIpv6 ?? null,
            latencyFirst: adv.latencyFirst ?? null,
            bindDevice: adv.bindDevice ?? null,
            p2pMode: adv.p2pMode || '',
            defaultProtocol: adv.defaultProtocol || '',
            enableUpnp: adv.enableUpnp ?? null,
            enableTcpHolePunching: adv.enableTcpHolePunching ?? null,
            enableUdpHolePunching: adv.enableUdpHolePunching ?? null,
            enableSymHolePunching: adv.enableSymHolePunching ?? null,
          },
        });
      }
      showNodeModal.value = true;
    }

    async function saveNode() {
      if (!nodeForm.instanceName.trim()) return toast.error('请输入实例名称');
      if (!nodeForm.networkName.trim()) return toast.error('请输入虚拟网络名称');

      const rules = (nodeForm.proxyNetworkRules || [])
        .filter(r => r.cidr && r.cidr.trim())
        .map(r => ({
          cidr: r.cidr.trim(),
          mappedCidr: r.mappedCidr && r.mappedCidr.trim() ? r.mappedCidr.trim() : null,
        }));

      saving.value = true;
      const adv = nodeForm.advancedConfig || {};
      const payload = {
        instanceName: nodeForm.instanceName.trim(),
        networkName: nodeForm.networkName.trim(),
        networkSecret: nodeForm.networkSecret.trim() || null,
        virtualIpv4: nodeForm.virtualIpv4.trim() || null,
        enableDhcp: nodeForm.enableDhcp && !nodeForm.virtualIpv4.trim(),
        listeners: splitLines(nodeForm.listenersText),
        peers: splitLines(nodeForm.peersText),
        proxyNetworks: rules.length > 0 ? rules.map(r => r.cidr) : splitLines(nodeForm.proxyNetworksText),
        routes: nodeForm.routingMode === 'manual' ? splitLines(nodeForm.routesText) : [],
        rawTomlOverride: nodeForm.rawTomlOverride.trim() || null,
        autoStart: nodeForm.autoStart,
        routingMode: nodeForm.routingMode || 'auto',
        hostname: nodeForm.hostname ? nodeForm.hostname.trim() || null : null,
        virtualIpv6: nodeForm.virtualIpv6 ? nodeForm.virtualIpv6.trim() || null : null,
        mappedListeners: splitLines(nodeForm.mappedListenersText),
        proxyNetworkRules: rules,
        advancedConfig: {
          devName: adv.devName ? adv.devName.trim() || null : null,
          mtu: adv.mtu ? Number(adv.mtu) : null,
          enableIpv6: adv.enableIpv6 === null || adv.enableIpv6 === '' ? null : Boolean(adv.enableIpv6),
          latencyFirst: adv.latencyFirst === null || adv.latencyFirst === '' ? null : Boolean(adv.latencyFirst),
          bindDevice: adv.bindDevice === null || adv.bindDevice === '' ? null : Boolean(adv.bindDevice),
          p2pMode: adv.p2pMode ? adv.p2pMode.trim() || null : null,
          defaultProtocol: adv.defaultProtocol ? adv.defaultProtocol.trim() || null : null,
          enableUpnp: adv.enableUpnp === null || adv.enableUpnp === '' ? null : Boolean(adv.enableUpnp),
          enableTcpHolePunching: adv.enableTcpHolePunching === null || adv.enableTcpHolePunching === '' ? null : Boolean(adv.enableTcpHolePunching),
          enableUdpHolePunching: adv.enableUdpHolePunching === null || adv.enableUdpHolePunching === '' ? null : Boolean(adv.enableUdpHolePunching),
          enableSymHolePunching: adv.enableSymHolePunching === null || adv.enableSymHolePunching === '' ? null : Boolean(adv.enableSymHolePunching),
        },
      };

      const res = isEditNode.value
        ? await http(API.easytier.nodeItem(editNodeId.value), { method: 'PUT', body: payload })
        : await http(API.easytier.nodes, { method: 'POST', body: payload });

      saving.value = false;
      if (res.ok) {
        toast.success(isEditNode.value ? '节点配置已更新' : 'EasyTier 节点已创建');
        showNodeModal.value = false;
        refreshAll();
      } else {
        toast.error(res.data?.message || '保存失败');
      }
    }

    async function deleteNode(node) {
      if (!confirm(`确定要永久删除节点 "${node.instanceName}" (${node.networkName}) 吗？`)) return;
      const res = await http(API.easytier.nodeItem(node.id), { method: 'DELETE' });
      if (res.ok) {
        toast.success('节点已删除');
        refreshAll();
      } else {
        toast.error(res.data?.message || '删除失败');
      }
    }

    async function startNode(node) {
      const res = await http(API.easytier.nodeStart(node.id), { method: 'POST' });
      if (res.ok) {
        toast.success(`节点 "${node.instanceName}" 启动成功`);
        refreshAll();
      } else {
        toast.error(res.data?.message || '启动失败');
      }
    }

    async function stopNode(node) {
      const res = await http(API.easytier.nodeStop(node.id), { method: 'POST' });
      if (res.ok) {
        toast.info(`节点 "${node.instanceName}" 已停止`);
        refreshAll();
      } else {
        toast.error(res.data?.message || '停止失败');
      }
    }

    async function viewNodeTopology(node) {
      if (activeNodeDetail.value && activeNodeDetail.value.config.id === node.id) {
        activeNodeDetail.value = null;
        return;
      }
      const res = await http(API.easytier.nodeItem(node.id), { method: 'GET' });
      if (res.ok && res.data) {
        activeNodeDetail.value = res.data;
      } else {
        toast.error(res.data?.message || '获取拓扑失败');
      }
    }

    // 打开运行时热打补丁
    async function openHotPatch(node) {
      patchNode.value = node;
      const res = await http(API.easytier.nodeItem(node.id), { method: 'GET' });
      if (res.ok && res.data) {
        const cfg = res.data.config;
        patchForm.peersText = (cfg.peers || []).join('\n');
        patchForm.proxyNetworksText = (cfg.proxyNetworks || []).join('\n');
        patchForm.routesText = (cfg.routes || []).join('\n');
      }
      showPatchDrawer.value = true;
    }

    async function submitHotPatch() {
      if (!patchNode.value) return;
      saving.value = true;
      const payload = {
        connectorsToAdd: splitLines(patchForm.peersText),
        connectorsToRemove: null,
        proxyNetworks: splitLines(patchForm.proxyNetworksText),
        routes: splitLines(patchForm.routesText),
        hostname: patchNode.value.instanceName,
        disableRelayData: null,
        preferPeerRelay: null,
      };

      const res = await http(API.easytier.patchConfig(patchNode.value.id), { method: 'POST', body: payload });
      saving.value = false;
      if (res.ok) {
        toast.success('原地热补丁生效！网络零中断，连接已更新');
        showPatchDrawer.value = false;
        refreshAll();
      } else {
        toast.error(res.data?.message || '热补丁应用失败');
      }
    }

    // 内核文件上传与平滑升级
    function handleFileChange(event) {
      const file = event?.target?.files?.[0];
      if (file) upgradeFile.value = file;
    }

    async function submitEngineUpgrade() {
      if (!upgradeFile.value) return toast.error('请选择要上传的原生动态库文件 (easytier_ffi.dll / .so)');
      upgrading.value = true;
      upgradeResult.value = null;

      const res = await httpUpload(API.easytier.engineUpgrade, { file: upgradeFile.value });
      upgrading.value = false;
      if (res.ok) {
        upgradeResult.value = res.data;
        toast.success('EasyTier 内核平滑升级完成！');
        refreshAll();
      } else {
        toast.error(res.data?.message || '内核升级失败');
      }
    }

    async function checkGitHubRelease() {
      checkingRelease.value = true;
      releaseInfo.value = null;
      installResult.value = null;
      const res = await http(API.easytier.githubRelease, {
        method: 'GET',
        params: { proxyPrefix: githubProxy.value },
      });
      checkingRelease.value = false;
      if (res.ok && res.data) {
        releaseInfo.value = res.data;
        if (res.data.hasUpdate) {
          toast.info(`检测到 EasyTier 官方新版本: ${res.data.tagName}`);
        } else {
          toast.success(`当前已是最新版本 (${res.data.tagName})`);
        }
      } else {
        toast.error(res.data?.message || '检查 GitHub 发布失败');
      }
    }

    async function installFromGitHub() {
      if (!confirm(`确定要从 GitHub 下载并安装 EasyTier ${releaseInfo.value?.tagName || '最新版'} 内核吗？\n升级过程中将排空旧实例并在安装后自动恢复。`)) return;

      installingGitHub.value = true;
      installResult.value = null;
      const payload = {
        tagName: releaseInfo.value?.tagName || null,
        proxyPrefix: githubProxy.value || null,
      };

      const res = await http(API.easytier.installGitHub, { method: 'POST', body: payload });
      installingGitHub.value = false;
      if (res.ok && res.data) {
        installResult.value = res.data;
        toast.success('EasyTier 内核自动安装与热更新完成！');
        refreshAll();
      } else {
        toast.error(res.data?.message || '从 GitHub 下载安装失败');
      }
    }

    function splitLines(text) {
      if (!text) return [];
      return text.split('\n').map((s) => s.trim()).filter(Boolean);
    }

    onMounted(() => {
      refreshAll();
      refreshTimer = setInterval(refreshAll, 6000);
    });

    onUnmounted(() => {
      if (refreshTimer) clearInterval(refreshTimer);
    });

    return {
      nodes,
      loading,
      saving,
      engineStatus,
      activeNodeDetail,
      showNodeModal,
      isEditNode,
      activeTab,
      wizardTab,
      nodeForm,
      addProxyRule,
      removeProxyRule,
      showPatchDrawer,
      patchNode,
      patchForm,
      showEngineModal,
      engineTab,
      checkingRelease,
      releaseInfo,
      githubProxy,
      installingGitHub,
      installResult,
      checkGitHubRelease,
      installFromGitHub,
      upgrading,
      upgradeFile,
      upgradeResult,
      summary,
      showMobileStats,
      refreshAll,
      openCreateNode,
      openEditNode,
      saveNode,
      deleteNode,
      startNode,
      stopNode,
      viewNodeTopology,
      openHotPatch,
      submitHotPatch,
      applyListenerPreset,
      applyPeerPreset,
      handleFileChange,
      submitEngineUpgrade,
      formatBytes,
      portIncrementInfo,
      getNodePortSummary,
      activeBasePort,
      activeWgPort,
      probingPort,
      probeAvailablePorts,
    };
  },
  template: `
    <div class="flex flex-col gap-5">
      <!-- 移动端紧凑单行工具栏 -->
      <div class="md:hidden panel mobile-toolbar" data-testid="easytier-mobile-toolbar">
        <button type="button" class="flex-1 min-w-0 flex items-center gap-1.5 text-left" :aria-expanded="showMobileStats ? 'true' : 'false'" aria-controls="easytier-mobile-stats" @click="showMobileStats = !showMobileStats">
          <AppIcon name="activity" :size="14" class="shrink-0 text-action-soft" />
          <span class="text-xs text-fg-secondary truncate">节点 {{ summary.activeCount }}/{{ summary.totalNodes }} · 直连 {{ summary.directPeers }}</span>
          <AppIcon :name="showMobileStats ? 'chevron-up' : 'chevron-down'" :size="14" class="shrink-0 text-fg-muted" />
        </button>
        <button type="button" class="btn btn-xs hit-target shrink-0" aria-label="刷新状态" @click="refreshAll()"><AppIcon name="refresh" :size="14" /></button>
        <button type="button" class="btn btn-xs btn-primary hit-target shrink-0 whitespace-nowrap" @click="openCreateNode()"><AppIcon name="plus" :size="14" /> 新建</button>
      </div>
      <div v-if="showMobileStats" id="easytier-mobile-stats" class="md:hidden grid grid-cols-2 gap-2">
        <div class="panel p-3"><div class="text-xs text-fg-secondary">活跃节点 / 总数</div><div class="text-lg font-bold text-fg-primary">{{ summary.activeCount }} / {{ summary.totalNodes }}</div></div>
        <div class="panel p-3"><div class="text-xs text-fg-secondary">P2P 直连对端</div><div class="text-lg font-bold text-action">{{ summary.directPeers }}</div></div>
        <div class="panel p-3"><div class="text-xs text-fg-secondary">中继节点</div><div class="text-lg font-bold text-warning">{{ summary.relayPeers }}</div></div>
        <div class="panel p-3"><div class="text-xs text-fg-secondary">总对端连接</div><div class="text-lg font-bold text-info">{{ summary.totalPeers }}</div></div>
      </div>
      <!-- 顶部标题与操作栏（桌面端） -->
      <div class="hidden md:flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div>
          <h1 class="text-xl font-semibold text-fg-primary flex items-center gap-2">
            EasyTier 虚拟组网管理
            <span class="badge border-success/40 text-success bg-success/10">P2P Mesh Overlay</span>
          </h1>
          <p class="text-xs text-fg-secondary mt-1">
            基于 Rust 原生核心驱动的点对点去中心化虚拟局域网。支持全互联拓扑、NAT 打洞直连、运行时配置零丢包热打补丁与内核无感热升级。
          </p>
        </div>
        <div class="flex items-center gap-2 flex-wrap">
          <button class="btn btn-xs" @click="refreshAll()">
            <span>刷新状态</span>
          </button>
          <button class="btn btn-xs" @click="showEngineModal = true">
            <span><AppIcon name="settings" :size="14" /> 内核管理</span>
          </button>
          <button class="btn btn-xs btn-primary" @click="openCreateNode()">
            <span>+ 新建网络节点</span>
          </button>
        </div>
      </div>

      <!-- 核心指标大盘（桌面端） -->
      <div class="hidden md:grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <div class="panel p-3 flex flex-col justify-between">
          <div class="text-xs font-medium text-fg-secondary">活跃节点 / 总数</div>
          <div class="text-lg font-bold text-fg-primary mt-1">
            <span class="text-success">{{ summary.activeCount }}</span> / {{ summary.totalNodes }}
          </div>
          <div class="text-xs text-fg-muted mt-0.5">本地运行实例</div>
        </div>

        <div class="panel p-3 flex flex-col justify-between">
          <div class="text-xs font-medium text-fg-secondary">P2P 直连对端</div>
          <div class="text-lg font-bold text-action mt-1">
            {{ summary.directPeers }} <span class="text-xs font-normal text-fg-secondary">个</span>
          </div>
          <div class="text-xs text-fg-muted mt-0.5">STUN NAT 成功穿透</div>
        </div>

        <div class="panel p-3 flex flex-col justify-between">
          <div class="text-xs font-medium text-fg-secondary">中继节点 (Relay)</div>
          <div class="text-lg font-bold text-warning mt-1">
            {{ summary.relayPeers }} <span class="text-xs font-normal text-fg-secondary">个</span>
          </div>
          <div class="text-xs text-fg-muted mt-0.5">多跳路径保活转发</div>
        </div>

        <div class="panel p-3 flex flex-col justify-between">
          <div class="text-xs font-medium text-fg-secondary">总对端连接 (Peers)</div>
          <div class="text-lg font-bold text-info mt-1">
            {{ summary.totalPeers }} <span class="text-xs font-normal text-fg-secondary">节点</span>
          </div>
          <div class="text-xs text-fg-muted mt-0.5">Full-Mesh 拓扑规模</div>
        </div>

        <div class="panel p-3 flex flex-col justify-between">
          <div class="text-xs font-medium text-fg-secondary">下行总流量 (RX)</div>
          <div class="text-lg font-bold text-fg-primary mt-1">
            {{ formatBytes(summary.totalRx) }}
          </div>
          <div class="text-xs text-fg-muted mt-0.5">虚拟网络入站字节</div>
        </div>

        <div class="panel p-3 flex flex-col justify-between">
          <div class="text-xs font-medium text-fg-secondary">内核就绪状态</div>
          <div class="text-sm font-semibold mt-1 flex items-center gap-1.5" :class="engineStatus?.isInstalled ? 'text-success' : 'text-danger'">
            <span class="inline-block w-2 h-2 rounded-full" :class="engineStatus?.isInstalled ? 'bg-success animate-pulse' : 'bg-danger'"></span>
            {{ engineStatus?.isInstalled ? (engineStatus?.version || '就绪') : '未安装' }}
          </div>
          <div class="text-xs text-fg-muted mt-0.5 truncate" :title="engineStatus?.nativeLibraryPath">
            {{ engineStatus?.mode || 'Native FFI' }}
          </div>
        </div>
      </div>

      <!-- 系统运行权限提醒状态条（默认折叠，展开查看诊断详情） -->
      <details v-if="engineStatus && !engineStatus.hasAdminPrivilege" class="panel px-3 py-1.5 text-xs text-warning border-warning/50 bg-warning/10">
        <summary class="cursor-pointer flex items-center gap-2 min-w-0">
          <AppIcon class="shrink-0" name="alert" :size="14" />
          <span class="font-medium truncate">系统运行权限不足</span>
          <span class="ml-auto shrink-0 inline-flex items-center gap-1 text-fg-muted">
            <span>详情</span>
            <AppIcon name="chevron-down" :size="14" />
          </span>
        </summary>
        <div class="pt-2 mt-1.5 border-t border-warning/30 text-warning leading-relaxed break-all">{{ engineStatus.privilegeWarning }}</div>
      </details>

      <!-- 节点列表 -->
      <div v-if="nodes.length === 0" class="panel p-12 text-center text-fg-secondary">
        <div class="flex justify-center mb-3"><AppIcon class="text-fg-muted" name="globe" :size="40" /></div>
        <div class="text-base font-medium text-fg-primary">暂无 EasyTier 虚拟网络节点</div>
        <div class="text-xs text-fg-secondary mt-1 max-w-md mx-auto">
          点击「新建」填入网络名称与密码，即可一键加入或创建专属去中心化 P2P 虚拟局域网。
        </div>
        <button class="btn btn-primary btn-xs mt-4" @click="openCreateNode()">
          立即创建首个节点
        </button>
      </div>

      <div v-else class="grid grid-cols-1 gap-4 list-viewport p-1">
        <div v-for="node in nodes" :key="node.id" class="panel p-4 transition-colors hover:border-line-strong">
          <div class="flex flex-col md:flex-row md:items-center justify-between gap-3 pb-3 border-b border-line-strong/60">
            <div class="flex items-center gap-3">
              <span class="relative flex h-3 w-3">
                <span v-if="node.isRunning" class="animate-ping absolute inline-flex h-full w-full rounded-full bg-success opacity-75"></span>
                <span class="relative inline-flex rounded-full h-3 w-3" :class="node.isRunning ? 'bg-success' : 'bg-surface-3'"></span>
              </span>
              <div>
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="text-base font-bold text-fg-primary">{{ node.instanceName }}</span>
                  <span v-if="node.hostname" class="text-xs text-info bg-info/10 px-1.5 py-0.5 rounded border border-info/40 font-mono" :title="'节点主机名: ' + node.hostname">
                    {{ node.hostname }}
                  </span>
                  <span class="badge border-line-strong text-fg-secondary bg-surface-2/80 text-xs">
                    网段: {{ node.networkName }}
                  </span>
                  <span v-if="node.routingMode === 'virtual_only'" class="badge border-accent/40 text-accent-soft bg-accent-surface30 text-xs" title="仅虚拟节点互通 (routes = [])，已阻断外部子网">
                    仅虚拟互通
                  </span>
                  <span v-else-if="node.routingMode === 'manual'" class="badge border-action/40 text-action-soft bg-action/15 text-xs" title="指定远端静态路由">
                    指定路由
                  </span>
                  <span v-if="node.deviceName" class="text-xs font-mono text-action-soft bg-action/15 px-1.5 py-0.5 rounded border border-action/40">
                    网卡: {{ node.deviceName }}
                  </span>
                </div>
                <div class="flex items-center gap-4 text-xs text-fg-secondary mt-1 flex-wrap">
                  <span>虚拟 IP: 
                    <strong v-if="node.virtualIpv4" class="text-success font-mono">{{ node.virtualIpv4 }}</strong>
                    <span v-else class="text-warning font-mono" :title="node.lastError || '正在等待对端连接与 DHCP 协商分配'">
                      {{ node.lastError ? '待就绪 (见下方提示)' : 'DHCP 分配中...' }}
                    </span>
                    <span v-if="node.virtualIpv6" class="ml-1 text-fg-secondary font-mono text-xs" :title="'虚拟 IPv6: ' + node.virtualIpv6">
                      ({{ node.virtualIpv6 }})
                    </span>
                  </span>
                  <span>对端: <strong class="text-action">{{ node.peerCount }}</strong> 节点 (直连: {{ node.directPeerCount }})</span>
                  <span>流量: ↓{{ formatBytes(node.totalRxBytes) }} / ↑{{ formatBytes(node.totalTxBytes) }}</span>
                  <span v-if="getNodePortSummary(node)">
                    监听端口: <span class="font-mono text-action-soft font-semibold">{{ getNodePortSummary(node) }}</span>
                  </span>
                </div>
                <div v-if="node.lastError" class="mt-2 text-xs text-danger bg-danger/10 border border-danger/40 rounded px-2 py-1 flex items-center gap-1.5">
                  <span class="text-danger font-bold flex items-center gap-1"><AppIcon name="alert" :size="14" /> 提示:</span>
                  <span>{{ node.lastError }}</span>
                </div>
              </div>
            </div>

            <!-- 操作按钮组 -->
            <div class="flex items-center gap-1.5 flex-wrap">
              <button
                v-if="!node.isRunning"
                class="btn btn-xs btn-primary"
                @click="startNode(node)">
                启动节点
              </button>
              <button
                v-else
                class="btn btn-xs btn-danger"
                @click="stopNode(node)">
                停止节点
              </button>

              <button
                v-if="node.isRunning"
                class="btn btn-xs"
                title="零断网在线添加对端或路由"
                @click="openHotPatch(node)">
                <AppIcon name="zap" :size="14" /> 快捷热配
              </button>

              <button
                class="btn btn-xs"
                @click="viewNodeTopology(node)">
                {{ activeNodeDetail && activeNodeDetail.config.id === node.id ? '收起详情' : '拓扑明细' }}
              </button>

              <button
                class="btn btn-xs"
                @click="openEditNode(node)">
                编辑
              </button>

              <button
                class="btn btn-xs btn-danger"
                @click="deleteNode(node)">
                删除
              </button>
            </div>
          </div>

          <!-- 展开的拓扑详情抽屉/面板 -->
          <div v-if="activeNodeDetail && activeNodeDetail.config.id === node.id" class="mt-4 pt-3 border-t border-line-strong/60 flex flex-col gap-3">
            <div class="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs bg-surface-1/60 p-3 rounded border border-line-subtle">
              <div>
                <span class="text-fg-secondary">物理监听:</span>
                <span class="text-fg-primary font-mono ml-1">{{ (activeNodeDetail.activeListeners || []).join(', ') || '纯客户端出站' }}</span>
              </div>
              <div>
                <span class="text-fg-secondary">STUN NAT 诊断:</span>
                <span class="text-success font-mono ml-1">{{ activeNodeDetail.stunNatType || '探测中...' }}</span>
              </div>
              <div>
                <span class="text-fg-secondary">路由模式:</span>
                <span class="text-action-soft font-mono ml-1">
                  {{ activeNodeDetail.config.routingMode === 'virtual_only' ? '仅虚拟互通' : (activeNodeDetail.config.routingMode === 'manual' ? '指定路由' : '自动学习') }}
                </span>
              </div>
              <div>
                <span class="text-fg-secondary">子网代理:</span>
                <span class="text-info font-mono ml-1">
                  {{ (activeNodeDetail.config.proxyNetworkRules || []).length || (activeNodeDetail.config.proxyNetworks || []).length }} 条
                </span>
              </div>
            </div>

            <!-- 对端 Peer 表格 -->
            <div>
              <div class="text-xs font-semibold text-fg-secondary mb-2 flex items-center justify-between">
                <span>在线对端拓扑 ({{ (activeNodeDetail.peers || []).length }} 个 Peer)</span>
                <span class="text-xs text-fg-secondary font-normal">动态根据 RTT 择优调度路径</span>
              </div>

              <div v-if="!activeNodeDetail.peers || activeNodeDetail.peers.length === 0" class="text-xs text-fg-muted py-4 text-center">
                暂无发现的对端节点，请检查对端 Peer 地址配置是否连通
              </div>

              <div v-else class="hidden md:block overflow-x-auto list-viewport">
                <table class="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr class="text-fg-secondary border-b border-line-subtle bg-surface-1/40">
                      <th class="p-2">节点 ID / 主机名</th>
                      <th class="p-2">虚拟 IP</th>
                      <th class="p-2">链路类型</th>
                      <th class="p-2">传输协议</th>
                      <th class="p-2">NAT 类型</th>
                      <th class="p-2">往返时延 (RTT)</th>
                      <th class="p-2">累计流量</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="p in activeNodeDetail.peers" :key="p.peerId" class="border-b border-line-subtle/50 hover:bg-surface-2/30">
                      <td class="p-2 font-mono text-fg-primary">
                        <div class="font-medium text-fg-primary">{{ p.hostname || '节点' }}</div>
                        <div class="text-xs text-fg-muted font-mono">ID: {{ p.peerId }}</div>
                      </td>
                      <td class="p-2 font-mono">
                        <span v-if="p.virtualIpv4" class="text-success font-bold bg-success/10 px-2 py-0.5 rounded border border-success/40 inline-block">
                          {{ p.virtualIpv4 }}
                        </span>
                        <span v-else class="text-fg-muted text-xs italic">
                          -
                        </span>
                      </td>
                      <td class="p-2">
                        <span class="badge" :class="p.connectionType.includes('Direct') ? 'border-action/40 text-action-soft bg-action/15' : (p.connectionType.includes('Local') ? 'border-success/40 text-success bg-success/10' : 'border-warning/40 text-warning bg-warning/10')">
                          {{ p.connectionType }}
                        </span>
                      </td>
                      <td class="p-2 text-fg-secondary font-mono">{{ p.protocol }}</td>
                      <td class="p-2 text-fg-secondary font-mono text-xs">{{ p.natType || p.tunnelAddress || '-' }}</td>
                      <td class="p-2 font-mono" :class="p.connectionType.includes('Local') ? 'text-fg-secondary' : (p.latencyMs < 50 ? 'text-success' : (p.latencyMs < 150 ? 'text-warning' : 'text-danger'))">
                        {{ p.connectionType.includes('Local') ? '< 1 ms (本机)' : (p.latencyMs > 0 ? p.latencyMs + ' ms' : '< 1 ms') }}
                      </td>
                      <td class="p-2 text-fg-secondary font-mono text-xs">↓{{ formatBytes(p.rxBytes) }} / ↑{{ formatBytes(p.txBytes) }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div v-if="activeNodeDetail.peers && activeNodeDetail.peers.length" class="md:hidden flex flex-col gap-2 list-viewport" data-testid="easytier-peers-mobile">
                <div v-for="p in activeNodeDetail.peers" :key="p.peerId" class="panel p-2.5 flex flex-col gap-1 min-w-0">
                  <div class="flex items-center justify-between gap-2 min-w-0">
                    <span class="font-mono text-xs text-fg-primary truncate">{{ p.hostname || '节点' }}</span>
                    <span class="badge shrink-0" :class="p.connectionType.includes('Direct') ? 'border-action/40 text-action-soft bg-action/15' : 'border-warning/40 text-warning bg-warning/10'">{{ p.connectionType }}</span>
                  </div>
                  <div class="font-mono text-xs text-fg-muted break-all">{{ p.virtualIpv4 || '-' }} · {{ p.protocol }} · {{ p.connectionType.includes('Local') ? '<1ms' : p.latencyMs + 'ms' }}</div>
                  <div class="font-mono text-xs text-fg-muted">↓{{ formatBytes(p.rxBytes) }} / ↑{{ formatBytes(p.txBytes) }}</div>
                </div>
              </div>

              <!-- 虚拟网段路由表明细 (如果存在) -->
              <div v-if="activeNodeDetail.routes && activeNodeDetail.routes.length > 0" class="mt-3">
                <div class="text-xs font-semibold text-fg-secondary mb-1.5 flex items-center gap-1.5">
                  <span>虚拟网段路由表 ({{ activeNodeDetail.routes.length }} 条)</span>
                </div>
                <div class="hidden md:block overflow-x-auto list-viewport">
                  <table class="w-full text-left text-xs border-collapse bg-surface-1/30 rounded border border-line-subtle/60">
                    <thead>
                      <tr class="text-fg-muted border-b border-line-subtle bg-surface-1/60">
                        <th class="p-1.5">目标网段 / IP</th>
                        <th class="p-1.5">下一跳</th>
                        <th class="p-1.5">跃点数 (Cost)</th>
                        <th class="p-1.5">路径延时</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="(r, idx) in activeNodeDetail.routes" :key="idx" class="border-b border-line-subtle/40 hover:bg-surface-2/20">
                        <td class="p-1.5 font-mono text-success font-semibold">{{ r.destinationCidr }}</td>
                        <td class="p-1.5 font-mono text-fg-secondary">{{ r.nextHopPeerId }}</td>
                        <td class="p-1.5 font-mono text-fg-secondary">{{ r.cost }}</td>
                        <td class="p-1.5 font-mono text-action">{{ r.pathLatencyMs !== '-' ? r.pathLatencyMs + ' ms' : '-' }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <div class="md:hidden flex flex-col gap-1.5" data-testid="easytier-routes-mobile">
                  <div v-for="(r, idx) in activeNodeDetail.routes" :key="'m' + idx" class="panel p-2 flex flex-col gap-0.5 min-w-0">
                    <span class="font-mono text-xs text-success break-all">{{ r.destinationCidr }}</span>
                    <span class="font-mono text-xs text-fg-muted break-all">下一跳 {{ r.nextHopPeerId }} · Cost {{ r.cost }} · {{ r.pathLatencyMs !== '-' ? r.pathLatencyMs + ' ms' : '-' }}</span>
                  </div>
                </div>
              </div>
            </div>

            <!-- 生成的 TOML 预览 -->
            <details class="text-xs text-fg-secondary">
              <summary class="cursor-pointer hover:text-fg-primary">查看生成的 EasyTier TOML 配置</summary>
              <pre class="output-block mt-2 font-mono text-xs text-success">{{ activeNodeDetail.generatedToml }}</pre>
            </details>
          </div>
        </div>
      </div>

      <!-- 模态框：创建 / 编辑节点 -->
      <div v-if="showNodeModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="EasyTier 组网配置">
        <div class="panel w-full max-w-2xl p-5 flex flex-col gap-4 max-h-[90vh] overflow-y-auto">
          <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
            <h3 class="font-semibold text-fg-primary text-base">
              {{ isEditNode ? '编辑 EasyTier 节点配置' : '新建 EasyTier 网络节点' }}
            </h3>
            <button class="text-fg-secondary hover:text-fg-primary" @click="showNodeModal = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <!-- 模式切换 Tab -->
          <div class="flex items-center gap-2 border-b border-line-subtle pb-2">
            <button
              class="px-3 py-1.5 rounded text-xs font-medium transition-colors"
              :class="activeTab === 'wizard' ? 'bg-action/15 text-action-soft border border-action/30' : 'text-fg-secondary hover:text-fg-primary hover:bg-surface-2/40'"
              @click="activeTab = 'wizard'">
              可视化表单向导
            </button>
            <button
              class="px-3 py-1.5 rounded text-xs font-medium transition-colors"
              :class="activeTab === 'toml' ? 'bg-action/15 text-action-soft border border-action/30' : 'text-fg-secondary hover:text-fg-primary hover:bg-surface-2/40'"
              @click="activeTab = 'toml'">
              原生 TOML 高级代码模式
            </button>
          </div>

          <div class="flex flex-col gap-3 text-xs">
            <!-- 向导模式 -->
            <div v-if="activeTab === 'wizard'" class="flex flex-col gap-3">
              <!-- 向导子分类 Tab 切换 -->
              <div class="flex items-center gap-1.5 p-1 bg-surface-1/60 rounded-lg border border-line-subtle">
                <button
                  type="button"
                  class="flex-1 py-1 px-2.5 rounded text-xs font-medium transition-colors text-center flex items-center justify-center gap-1.5"
                  :class="wizardTab === 'basic' ? 'bg-action/15 text-action-soft border border-action/50 shadow-sm' : 'text-fg-secondary hover:text-fg-primary'"
                  @click="wizardTab = 'basic'">
                  <span><AppIcon name="globe" :size="14" /></span>
                  <span>1. 基础组网</span>
                </button>
                <button
                  type="button"
                  class="flex-1 py-1 px-2.5 rounded text-xs font-medium transition-colors text-center flex items-center justify-center gap-1.5"
                  :class="wizardTab === 'routing' ? 'bg-action/15 text-action-soft border border-action/50 shadow-sm' : 'text-fg-secondary hover:text-fg-primary'"
                  @click="wizardTab = 'routing'">
                  <span><AppIcon name="shuffle" :size="14" /></span>
                  <span>2. 路由与子网代理</span>
                  <span v-if="nodeForm.routingMode === 'virtual_only'" class="w-1.5 h-1.5 rounded-full bg-accent"></span>
                </button>
                <button
                  type="button"
                  class="flex-1 py-1 px-2.5 rounded text-xs font-medium transition-colors text-center flex items-center justify-center gap-1.5"
                  :class="wizardTab === 'advanced' ? 'bg-action/15 text-action-soft border border-action/50 shadow-sm' : 'text-fg-secondary hover:text-fg-primary'"
                  @click="wizardTab = 'advanced'">
                  <span><AppIcon name="zap" :size="14" /></span>
                  <span>3. 进阶连接与性能</span>
                </button>
              </div>

              <!-- 子标签 1：基础组网 -->
              <div v-show="wizardTab === 'basic'" class="flex flex-col gap-3">
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label class="block text-fg-secondary mb-1">节点实例名称 (Instance Name) <span class="text-danger">*</span></label>
                    <input
                      v-model="nodeForm.instanceName"
                      class="input font-mono"
                      placeholder="如 node_nas, home_gateway"
                      :disabled="isEditNode" />
                  </div>
                  <div>
                    <label class="block text-fg-secondary mb-1">节点显示名称 (Hostname)</label>
                    <input
                      v-model="nodeForm.hostname"
                      class="input font-mono"
                      placeholder="如 office-pc (对端拓扑友好识别)" />
                  </div>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label class="block text-fg-secondary mb-1">虚拟网络名称 (Network Name) <span class="text-danger">*</span></label>
                    <input
                      v-model="nodeForm.networkName"
                      class="input font-mono"
                      placeholder="如 my_vnet, default" />
                  </div>
                  <div>
                    <label class="block text-fg-secondary mb-1">网络通信密钥 (Network Secret)</label>
                    <input
                      v-model="nodeForm.networkSecret"
                      type="password"
                      class="input font-mono"
                      placeholder="可选，异地节点间端对端加密密码" />
                  </div>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label class="block text-fg-secondary mb-1">虚拟 IPv4 地址 (可选静态指定)</label>
                    <input
                      v-model="nodeForm.virtualIpv4"
                      class="input font-mono"
                      placeholder="如 10.126.127.1/24 (填写后使用静态 IP)" />
                    <p class="mt-1 text-xs text-fg-muted">填写地址后禁用 DHCP；留空并启用 DHCP 才会自动分配。原始 TOML 覆盖配置优先。</p>
                  </div>
                  <div>
                    <label class="block text-fg-secondary mb-1">虚拟 IPv6 地址 (可选静态双栈)</label>
                    <input
                      v-model="nodeForm.virtualIpv6"
                      class="input font-mono"
                      placeholder="如 fd00:1::1/64 (留空禁用虚拟 IPv6)" />
                    <p class="mt-1 text-xs text-fg-muted">提供虚拟局域网纯双栈支持，需指定 CIDR 掩码前缀。</p>
                  </div>
                </div>

                <div class="border-t border-line-subtle/80 pt-2 flex flex-col sm:flex-row items-start sm:items-center gap-4 text-xs">
                  <label class="flex items-center gap-2 p-2 rounded bg-surface-1/60 border border-line-subtle cursor-pointer flex-1 w-full">
                    <input type="checkbox" v-model="nodeForm.enableDhcp" :disabled="!!nodeForm.virtualIpv4.trim()" class="accent-action" />
                    <span class="text-fg-primary">{{ nodeForm.virtualIpv4.trim() ? '已指定静态 IP，DHCP 不生效' : '启用 DHCP 自动分配虚拟 IP' }}</span>
                  </label>
                  <label class="flex items-center gap-2 p-2 rounded bg-surface-1/60 border border-line-subtle cursor-pointer flex-1 w-full">
                    <input type="checkbox" v-model="nodeForm.autoStart" class="accent-success" />
                    <span class="text-fg-primary">服务启动时自动拉起本节点</span>
                  </label>
                </div>

                <div v-if="engineStatus && !engineStatus.hasAdminPrivilege" class="p-2 rounded bg-warning/10 border border-warning/40 text-xs text-warning flex items-start gap-1.5">
                  <AppIcon name="alert" :size="16" />
                  <span>提示：当前服务以普通用户权限运行，系统在创建本地 TUN 虚拟网卡时可能会失败。若遇到网卡创建失败，建议以管理员身份重新启动 WebHost 服务。</span>
                </div>

                <div>
                  <div class="flex items-center justify-between mb-1">
                    <label class="text-fg-secondary">对端节点地址列表 (Peers / 每行一个)</label>
                    <div class="flex items-center gap-1 flex-wrap">
                      <span class="text-xs text-fg-muted">快速填入:</span>
                      <button type="button" class="btn btn-xs bg-surface-2 text-fg-secondary hover:bg-surface-3"
                        @click="applyPeerPreset('public_tcp')">
                        官方 TCP
                      </button>
                      <button type="button" class="btn btn-xs bg-surface-2 text-fg-secondary hover:bg-surface-3"
                        @click="applyPeerPreset('public_udp')">
                        官方 UDP
                      </button>
                      <button type="button" class="btn btn-xs bg-info/10 text-info border border-info/40 hover:bg-info/10"
                        @click="applyPeerPreset('worker_wss')">
                        Worker WSS
                      </button>
                    </div>
                  </div>
                  <textarea
                    v-model="nodeForm.peersText"
                    rows="2"
                    class="input font-mono"
                    placeholder="tcp://public.easytier.top:11010&#10;udp://public.easytier.top:11010&#10;wss://your-domain.workers.dev/"></textarea>
                  <span class="text-xs text-fg-muted mt-0.5 block">连接到公共根节点、自建节点或 Cloudflare Worker 即可全网自动发现并建立 P2P 穿透</span>
                </div>

                <div>
                  <div class="flex items-center justify-between mb-1">
                    <div class="flex items-center gap-2 flex-wrap">
                      <label class="text-fg-secondary">本地监听端口 (Listeners / 全协议双栈)</label>
                      <span v-if="portIncrementInfo" class="badge text-xs bg-success/10 text-success border-success/50 inline-flex items-center gap-1">
                        <AppIcon name="zap" :size="12" /> {{ portIncrementInfo }}
                      </span>
                    </div>
                    <div class="flex items-center gap-1 flex-wrap">
                      <button type="button" class="btn btn-xs bg-warning/10 text-warning border border-warning/50 hover:bg-warning/10 flex items-center gap-1"
                        :disabled="probingPort"
                        title="向宿主机探测系统空闲端口，自动避开已被占用的端口"
                        @click="probeAvailablePorts(activeBasePort)">
                        <span v-if="probingPort" class="animate-spin text-xs"><AppIcon name="clock" :size="16" /></span>
                        <AppIcon v-else name="search" :size="14" />
                        <span>{{ probingPort ? '探测中...' : '探测可用端口' }}</span>
                      </button>
                      <span class="text-xs text-fg-muted">预设:</span>
                      <button type="button" class="btn btn-xs bg-success/10 text-success border border-success/50 hover:bg-success/10"
                        @click="applyListenerPreset('all_dual_stack')">
                        <AppIcon name="star" :size="14" /> 全协议双栈
                      </button>
                      <button type="button" class="btn btn-xs bg-info/10 text-info border border-info/40 hover:bg-info/10"
                        @click="applyListenerPreset('all_ipv4')">
                        仅 IPv4
                      </button>
                      <button type="button" class="btn btn-xs bg-surface-2 text-fg-secondary hover:bg-surface-3"
                        @click="applyListenerPreset('udp_dual_stack')">
                        UDP 双栈
                      </button>
                      <button type="button" class="btn btn-xs bg-surface-2 text-fg-secondary hover:bg-surface-3"
                        @click="applyListenerPreset('tcp_udp_dual')">
                        TCP+UDP
                      </button>
                      <button type="button" class="btn btn-xs bg-surface-2 text-fg-secondary hover:bg-surface-3"
                        @click="applyListenerPreset('none')">
                        纯客户端(清空)
                      </button>
                    </div>
                  </div>
                  <textarea
                    v-model="nodeForm.listenersText"
                    rows="3"
                    class="input font-mono"
                    placeholder="tcp://0.0.0.0:11010&#10;udp://0.0.0.0:11010&#10;wg://0.0.0.0:11011&#10;tcp://[::]:11010&#10;udp://[::]:11010&#10;wg://[::]:11011"></textarea>
                  <span class="text-xs text-fg-muted mt-0.5 block flex items-center gap-1">
                    <AppIcon class="shrink-0" name="bulb" :size="12" /> 默认开启 <code>tcp</code>、<code>udp</code> 和 <code>wg</code> 的 IPv4 与 IPv6 ([::]) 全量监听。
                  </span>
                </div>
              </div>

              <!-- 子标签 2：路由与子网代理 -->
              <div v-show="wizardTab === 'routing'" class="flex flex-col gap-4">
                <!-- 路由模式选择卡片 -->
                <div>
                  <label class="block text-fg-secondary font-semibold mb-2">
                    路由广播与转发模式 (Routing Mode)
                  </label>
                  <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <div
                      class="p-2.5 rounded-lg border cursor-pointer transition-colors flex flex-col justify-between"
                      :class="nodeForm.routingMode === 'auto' ? 'bg-action/15 border-action text-fg-primary shadow' : 'bg-surface-1/50 border-line-subtle text-fg-secondary hover:border-line-strong'"
                      @click="nodeForm.routingMode = 'auto'">
                      <div>
                        <div class="flex items-center justify-between mb-1">
                          <span class="font-bold text-xs inline-flex items-center gap-1" :class="nodeForm.routingMode === 'auto' ? 'text-action-soft' : 'text-fg-primary'"><AppIcon name="globe" :size="12" /> 自动学习全网</span>
                          <input type="radio" value="auto" v-model="nodeForm.routingMode" class="accent-action" />
                        </div>
                        <p class="text-xs leading-relaxed text-fg-secondary">
                          缺省 routes 配置。自动向所有节点学习并接管其广播的代理子网路由。
                        </p>
                      </div>
                      <span class="text-xs text-fg-muted mt-2 block font-mono">内核缺省行为</span>
                    </div>

                    <div
                      class="p-2.5 rounded-lg border cursor-pointer transition-colors flex flex-col justify-between"
                      :class="nodeForm.routingMode === 'virtual_only' ? 'bg-accent-surface40 border-accent text-fg-primary shadow' : 'bg-surface-1/50 border-line-subtle text-fg-secondary hover:border-line-strong'"
                      @click="nodeForm.routingMode = 'virtual_only'">
                      <div>
                        <div class="flex items-center justify-between mb-1">
                          <span class="font-bold text-xs inline-flex items-center gap-1" :class="nodeForm.routingMode === 'virtual_only' ? 'text-accent-soft' : 'text-fg-primary'"><AppIcon name="shield" :size="14" /> 仅虚拟节点互通</span>
                          <input type="radio" value="virtual_only" v-model="nodeForm.routingMode" class="accent-accent" />
                        </div>
                        <p class="text-xs leading-relaxed text-fg-secondary">
                          显式生成 routes = []。阻断学习任何远端子网，彻底消除局域网网段重叠冲突！
                        </p>
                      </div>
                      <span class="text-xs text-accent mt-2 block font-mono">routes = []</span>
                    </div>

                    <div
                      class="p-2.5 rounded-lg border cursor-pointer transition-colors flex flex-col justify-between"
                      :class="nodeForm.routingMode === 'manual' ? 'bg-action/15 border-action text-fg-primary shadow' : 'bg-surface-1/50 border-line-subtle text-fg-secondary hover:border-line-strong'"
                      @click="nodeForm.routingMode = 'manual'">
                      <div>
                        <div class="flex items-center justify-between mb-1">
                          <span class="font-bold text-xs inline-flex items-center gap-1" :class="nodeForm.routingMode === 'manual' ? 'text-action-soft' : 'text-fg-primary'"><AppIcon name="compass" :size="14" /> 指定远端路由</span>
                          <input type="radio" value="manual" v-model="nodeForm.routingMode" class="accent-action" />
                        </div>
                        <p class="text-xs leading-relaxed text-fg-secondary">
                          显式指定远端路由列表。仅由 EasyTier 转发下方手动声明的特定目标子网。
                        </p>
                      </div>
                      <span class="text-xs text-action mt-2 block font-mono">routes = [...]</span>
                    </div>
                  </div>
                </div>

                <!-- 手动路由列表 (仅在 manual 模式下呈现) -->
                <div v-if="nodeForm.routingMode === 'manual'" class="p-3 rounded-lg bg-surface-1/60 border border-line-subtle flex flex-col gap-2">
                  <label class="block text-fg-secondary font-medium">指定承载的远端静态路由列表 (每行一个 CIDR)</label>
                  <textarea
                    v-model="nodeForm.routesText"
                    rows="3"
                    class="input font-mono"
                    placeholder="如 10.0.0.0/8&#10;192.168.100.0/24"></textarea>
                  <span class="text-xs text-fg-muted">仅有此处列出的子网流量才会走虚拟网卡转发，其他远端子网将被忽略。</span>
                </div>

                <!-- 子网代理与网段映射 -->
                <div class="p-3 rounded-lg bg-surface-1/60 border border-line-subtle flex flex-col gap-2.5">
                  <div class="flex items-center justify-between">
                    <div>
                      <div class="text-xs font-semibold text-fg-primary flex items-center gap-1.5">
                        <span>局域网代理与网段映射</span>
                        <span class="badge border-action/40 text-action-soft bg-action/15 text-xs">Subnet Proxy</span>
                      </div>
                      <div class="text-xs text-fg-secondary mt-0.5">
                        将本地局域网暴露给对端；若出现重叠 LAN，可配置映射网段（两端掩码长度须一致，如 /24 对 /24）。
                      </div>
                    </div>
                    <button type="button" class="btn btn-xs bg-surface-2 text-action-soft border border-line-strong hover:bg-surface-3" @click="addProxyRule()">
                      + 新增子网规则
                    </button>
                  </div>

                  <div v-if="!nodeForm.proxyNetworkRules || nodeForm.proxyNetworkRules.length === 0" class="text-xs text-fg-muted py-3 text-center border border-dashed border-line-subtle rounded">
                    未配置子网代理。如需让其他虚拟节点直接访问本机的物理局域网设备，请点击上方“+ 新增子网规则”。
                  </div>

                  <div v-else class="hidden md:block overflow-x-auto list-viewport">
                    <table class="w-full text-left text-xs border-collapse">
                      <thead>
                        <tr class="text-fg-secondary border-b border-line-subtle bg-surface-0/50">
                          <th class="p-2">本地真实子网 CIDR (必填)</th>
                          <th class="p-2">映射虚拟网段 Mapped CIDR (可选)</th>
                          <th class="p-2 text-right">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="(rule, idx) in nodeForm.proxyNetworkRules" :key="idx" class="border-b border-line-subtle/40">
                          <td class="p-1.5">
                            <input
                              v-model="rule.cidr"
                              class="input font-mono"
                              placeholder="如 192.168.1.0/24" />
                          </td>
                          <td class="p-1.5">
                            <input
                              v-model="rule.mappedCidr"
                              class="input font-mono"
                              placeholder="如 10.200.1.0/24 (留空直通)" />
                          </td>
                          <td class="p-1.5 text-right">
                            <button
                              type="button"
                              class="btn btn-xs text-danger hover:bg-danger/10 border border-danger/40"
                              @click="removeProxyRule(idx)">
                              删除
                            </button>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <div v-if="nodeForm.proxyNetworkRules && nodeForm.proxyNetworkRules.length" class="md:hidden flex flex-col gap-2 list-viewport" data-testid="easytier-proxy-rules-mobile">
                    <div v-for="(rule, idx) in nodeForm.proxyNetworkRules" :key="'m' + idx" class="panel p-2.5 flex flex-col gap-1.5 min-w-0">
                      <label class="block text-xs text-fg-muted">本地真实子网 CIDR
                        <input v-model="rule.cidr" class="input font-mono mt-1 w-full" placeholder="如 192.168.1.0/24" />
                      </label>
                      <label class="block text-xs text-fg-muted">映射虚拟网段 Mapped CIDR
                        <input v-model="rule.mappedCidr" class="input font-mono mt-1 w-full" placeholder="留空直通" />
                      </label>
                      <button type="button" class="btn btn-xs btn-danger hit-target self-start" @click="removeProxyRule(idx)">删除</button>
                    </div>
                  </div>
                </div>
              </div>

              <!-- 子标签 3：进阶连接与性能 -->
              <div v-show="wizardTab === 'advanced'" class="flex flex-col gap-3">
                <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label class="block text-fg-secondary mb-1">TUN 网卡名称 (dev_name)</label>
                    <input
                      v-model="nodeForm.advancedConfig.devName"
                      class="input font-mono"
                      placeholder="留空默认 (如 easytier-tun0)" />
                    <span class="text-xs text-fg-muted mt-0.5 block">自定义创建的系统虚拟接口名称</span>
                  </div>
                  <div>
                    <label class="block text-fg-secondary mb-1">MTU 大小 (mtu)</label>
                    <input
                      v-model.number="nodeForm.advancedConfig.mtu"
                      type="number"
                      min="576"
                      max="65535"
                      class="input font-mono"
                      placeholder="留空默认 (1400/1420)" />
                    <span class="text-xs text-fg-muted mt-0.5 block">有效范围: 576 ~ 65535</span>
                  </div>
                  <div>
                    <label class="block text-fg-secondary mb-1">绑定物理出口 (bind_device)</label>
                    <select v-model="nodeForm.advancedConfig.bindDevice" class="input font-mono">
                      <option :value="null">继承内核默认 (不绑定)</option>
                      <option :value="true">强制绑定 (bind_device = true)</option>
                      <option :value="false">禁用绑定 (bind_device = false)</option>
                    </select>
                    <span class="text-xs text-fg-muted mt-0.5 block">防止出口套接字形成路由环路</span>
                  </div>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label class="block text-fg-secondary mb-1">默认连接协议 (default_protocol)</label>
                    <select v-model="nodeForm.advancedConfig.defaultProtocol" class="input font-mono">
                      <option value="">继承内核默认 (auto)</option>
                      <option value="tcp">TCP</option>
                      <option value="udp">UDP (推荐直连)</option>
                      <option value="wg">WireGuard (wg)</option>
                      <option value="ws">WebSocket (ws)</option>
                      <option value="wss">Secure WebSocket (wss)</option>
                    </select>
                    <span class="text-xs text-fg-muted mt-0.5 block">对端未指明协议前缀时使用的默认协议</span>
                  </div>
                  <div>
                    <label class="block text-fg-secondary mb-1">P2P 穿透模式 (p2p_mode)</label>
                    <select v-model="nodeForm.advancedConfig.p2pMode" class="input font-mono">
                      <option value="">继承内核默认 (自动探测并中继)</option>
                      <option value="p2p_only">p2p_only (仅允许直连，禁止中继)</option>
                      <option value="disable_p2p">disable_p2p (禁用直连，仅走中继)</option>
                      <option value="lazy_p2p">lazy_p2p (延迟 P2P，有流量才直连)</option>
                      <option value="need_p2p">need_p2p (强制要求 P2P 直连)</option>
                    </select>
                    <span class="text-xs text-fg-muted mt-0.5 block">调度模式互斥，避免冲突标志</span>
                  </div>
                </div>

                <div>
                  <label class="block text-fg-secondary mb-1">对外声明监听地址 (Mapped Listeners / 每行一个)</label>
                  <textarea
                    v-model="nodeForm.mappedListenersText"
                    rows="2"
                    class="input font-mono"
                    placeholder="tcp://203.0.113.1:11010&#10;udp://203.0.113.1:11010"></textarea>
                  <span class="text-xs text-fg-muted mt-0.5 block">在 NAT/端口映射后向对端声明自身可直接访问的公网地址</span>
                </div>

                <div class="p-3 rounded-lg bg-surface-1/50 border border-line-subtle flex flex-col gap-2.5">
                  <div class="text-xs font-semibold text-fg-secondary">网络协议与 NAT 打洞微调 (Flags)</div>
                  <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    <div>
                      <label class="block text-xs text-fg-secondary mb-1">IPv6 底层连接能力</label>
                      <select v-model="nodeForm.advancedConfig.enableIpv6" class="input font-mono">
                        <option :value="null">继承内核 (启用)</option>
                        <option :value="true">强制启用</option>
                        <option :value="false">禁用 IPv6</option>
                      </select>
                    </div>
                    <div>
                      <label class="block text-xs text-fg-secondary mb-1">延迟优先调度</label>
                      <select v-model="nodeForm.advancedConfig.latencyFirst" class="input font-mono">
                        <option :value="null">继承内核 (关闭)</option>
                        <option :value="true">开启延迟优先</option>
                        <option :value="false">关闭延迟优先</option>
                      </select>
                    </div>
                    <div>
                      <label class="block text-xs text-fg-secondary mb-1">UPnP 自动端口映射</label>
                      <select v-model="nodeForm.advancedConfig.enableUpnp" class="input font-mono">
                        <option :value="null">继承内核 (开启)</option>
                        <option :value="true">开启 UPnP</option>
                        <option :value="false">禁用 UPnP</option>
                      </select>
                    </div>
                    <div>
                      <label class="block text-xs text-fg-secondary mb-1">TCP 打洞</label>
                      <select v-model="nodeForm.advancedConfig.enableTcpHolePunching" class="input font-mono">
                        <option :value="null">继承内核 (开启)</option>
                        <option :value="true">开启</option>
                        <option :value="false">禁用 TCP 打洞</option>
                      </select>
                    </div>
                    <div>
                      <label class="block text-xs text-fg-secondary mb-1">UDP 打洞</label>
                      <select v-model="nodeForm.advancedConfig.enableUdpHolePunching" class="input font-mono">
                        <option :value="null">继承内核 (开启)</option>
                        <option :value="true">开启</option>
                        <option :value="false">禁用 UDP 打洞</option>
                      </select>
                    </div>
                    <div>
                      <label class="block text-xs text-fg-secondary mb-1">对称 NAT 打洞</label>
                      <select v-model="nodeForm.advancedConfig.enableSymHolePunching" class="input font-mono">
                        <option :value="null">继承内核 (开启)</option>
                        <option :value="true">开启</option>
                        <option :value="false">禁用对称打洞</option>
                      </select>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- 原生 TOML 模式 -->
            <div v-else class="flex flex-col gap-2">
              <label class="block text-fg-secondary mb-1">原生 EasyTier TOML 配置 (覆盖上方向导)</label>
              <textarea
                v-model="nodeForm.rawTomlOverride"
                rows="12"
                class="input font-mono text-success !bg-surface-0/90"
                placeholder="# 若填写将直接使用此 TOML 内容启动实例&#10;inst_name = &quot;my_node&quot;&#10;network_name = &quot;default&quot;&#10;listeners = [&quot;tcp://0.0.0.0:11010&quot;]"></textarea>
            </div>
          </div>

          <div class="flex items-center justify-end gap-2 border-t border-line-strong/60 pt-3">
            <button class="btn" @click="showNodeModal = false">取消</button>
            <button class="btn btn-primary" :disabled="saving" @click="saveNode()">
              {{ saving ? '保存中...' : '确认保存' }}
            </button>
          </div>
        </div>
      </div>

      <!-- 抽屉：运行时配置热打补丁 -->
      <div v-if="showPatchDrawer" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="EasyTier 组网配置">
        <div class="panel w-full max-w-lg p-5 flex flex-col gap-4 max-h-[90vh] overflow-y-auto">
          <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
            <div class="flex items-center gap-2">
              <span class="text-action font-bold text-sm flex items-center gap-1.5"><AppIcon name="zap" :size="16" /> 运行时配置原地热补丁</span>
              <span class="badge border-action/30 text-action-soft bg-action/15 text-xs">免断网</span>
            </div>
            <button class="text-fg-secondary hover:text-fg-primary" @click="showPatchDrawer = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <div class="flex flex-col gap-3 text-xs">
            <div class="bg-action/15 border border-action/40 p-2.5 rounded text-action-soft text-xs leading-relaxed">
              <AppIcon class="inline-block align-[-2px] mr-1" name="bulb" :size="14" /><strong>零断网原理</strong>：此操作直接调用 EasyTier <code>PatchConfig</code> RPC 总线注入补丁。无需注销虚拟网卡设备，长连接不断开，瞬间完成对端连接与代理规则同步！
            </div>

            <div>
              <label class="block text-fg-secondary mb-1">动态对端节点 (Connectors / 每行一个)</label>
              <textarea
                v-model="patchForm.peersText"
                rows="3"
                class="input font-mono"
                placeholder="tcp://192.168.10.5:11010"></textarea>
            </div>

            <div>
              <label class="block text-fg-secondary mb-1">动态子网代理网段 (Proxy Networks)</label>
              <textarea
                v-model="patchForm.proxyNetworksText"
                rows="2"
                class="input font-mono"
                placeholder="192.168.2.0/24"></textarea>
            </div>

            <div>
              <label class="block text-fg-secondary mb-1">动态路由 (Routes)</label>
              <textarea
                v-model="patchForm.routesText"
                rows="2"
                class="input font-mono"
                placeholder="172.16.0.0/16"></textarea>
            </div>
          </div>

          <div class="flex items-center justify-end gap-2 border-t border-line-strong/60 pt-3">
            <button class="btn" @click="showPatchDrawer = false">取消</button>
            <button class="btn btn-primary" :disabled="saving" @click="submitHotPatch()">
              {{ saving ? '应用中...' : '立即热生效' }}
            </button>
          </div>
        </div>
      </div>

      <!-- 模态框：内核管理与平滑热升级 -->
      <div v-if="showEngineModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="EasyTier 内核引擎管理与自动更新">
        <div class="panel w-full max-w-xl p-5 flex flex-col gap-4 max-h-[90vh] overflow-y-auto">
          <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
            <h3 class="font-semibold text-fg-primary text-base flex items-center gap-2">
              <AppIcon name="settings" :size="16" /> EasyTier 内核引擎管理与自动更新
            </h3>
            <button class="text-fg-secondary hover:text-fg-primary" @click="showEngineModal = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <!-- 当前宿主内核状态卡片 -->
          <div class="bg-surface-1/80 p-3 rounded border border-line-subtle flex flex-col gap-2 text-xs">
            <div class="flex justify-between items-center">
              <span class="text-fg-secondary">当前版本:</span>
              <span class="text-success font-bold font-mono">{{ engineStatus?.version || '未安装' }}</span>
            </div>
            <div class="flex justify-between items-center">
              <span class="text-fg-secondary">调用模式:</span>
              <span class="text-fg-primary font-mono">{{ engineStatus?.mode || '未就绪' }}</span>
            </div>
            <div class="flex justify-between items-center">
              <span class="text-fg-secondary">宿主进程 PID:</span>
              <span class="text-fg-primary font-mono">{{ engineStatus?.processId }}</span>
            </div>
            <div class="flex justify-between items-center">
              <span class="text-fg-secondary">核心程序路径:</span>
              <span class="text-fg-secondary font-mono truncate max-w-[300px]" :title="engineStatus?.nativeLibraryPath">{{ engineStatus?.nativeLibraryPath }}</span>
            </div>
            <div class="flex justify-between items-center">
              <span class="text-fg-secondary">持久化存储根目录:</span>
              <span class="text-success font-mono truncate max-w-[300px]" :title="engineStatus?.storageDirectory">{{ engineStatus?.storageDirectory }}</span>
            </div>
          </div>

          <!-- 模式切换 Tab -->
          <div class="flex items-center gap-2 border-b border-line-subtle pb-2">
            <button
              class="px-3 py-1.5 rounded text-xs font-medium transition-colors"
              :class="engineTab === 'github' ? 'bg-action/15 text-action-soft border border-action/30' : 'text-fg-secondary hover:text-fg-primary hover:bg-surface-2/40'"
              @click="engineTab = 'github'">
              <AppIcon name="zap" :size="14" /> GitHub 官方云端拉取更新
            </button>
            <button
              class="px-3 py-1.5 rounded text-xs font-medium transition-colors"
              :class="engineTab === 'local' ? 'bg-action/15 text-action-soft border border-action/30' : 'text-fg-secondary hover:text-fg-primary hover:bg-surface-2/40'"
              @click="engineTab = 'local'">
              <AppIcon name="package" :size="14" /> 本地文件上传升级
            </button>
          </div>

          <!-- Tab 1: GitHub 官方云端拉取 -->
          <div v-if="engineTab === 'github'" class="flex flex-col gap-3 text-xs">
            <div class="text-fg-secondary leading-relaxed text-xs">
              <AppIcon class="inline-block align-[-2px] mr-1" name="rocket" :size="14" /><strong>一键云端自动更新</strong>：直接连接 EasyTier 官方 GitHub Releases 仓库，自动匹配当前操作系统与 CPU 架构下载发布包并完成解压与热重载。
            </div>

            <!-- 加速镜像选择 -->
            <div>
              <label class="block text-fg-secondary mb-1">GitHub 网络加速节点</label>
              <select v-model="githubProxy" class="input font-mono">
                <option value="https://ghproxy.net/">ghproxy.net 代理加速 (国内推荐)</option>
                <option value="https://ghfast.top/">ghfast.top 代理加速 (国内备用)</option>
                <option value="">GitHub 官方直连 (海外/无需代理)</option>
              </select>
            </div>

            <!-- 检查与操作栏 -->
            <div class="flex items-center gap-2">
              <button
                class="btn btn-xs btn-primary flex-1"
                :disabled="checkingRelease || installingGitHub"
                @click="checkGitHubRelease()">
                {{ checkingRelease ? '正在连接 GitHub 检测...' : '检查 GitHub 官方版本' }}
              </button>
            </div>

            <!-- 检测结果展示卡片 -->
            <div v-if="releaseInfo" class="bg-surface-1/90 border border-line-subtle rounded p-3 flex flex-col gap-2.5">
              <div class="flex items-center justify-between">
                <div class="flex items-center gap-2">
                  <span class="font-bold text-fg-primary font-mono text-sm">{{ releaseInfo.tagName }}</span>
                  <span v-if="releaseInfo.hasUpdate" class="badge border-warning/40 text-warning bg-warning/10 text-xs">
                    可更新
                  </span>
                  <span v-else class="badge border-success/40 text-success bg-success/10 text-xs">
                    当前最新
                  </span>
                </div>
                <span class="text-fg-muted text-xs">{{ new Date(releaseInfo.publishedAt).toLocaleDateString() }}</span>
              </div>

              <div class="text-xs text-fg-secondary flex flex-col gap-1 bg-surface-0/60 p-2 rounded font-mono">
                <div>匹配架构包: <strong class="text-action-soft">{{ releaseInfo.matchingAssetFileName }}</strong></div>
                <div>压缩包大小: <strong class="text-fg-primary">{{ formatBytes(releaseInfo.matchingAssetSize) }}</strong></div>
              </div>

              <div class="pt-1">
                <button
                  class="btn btn-primary btn-xs w-full"
                  :disabled="installingGitHub"
                  @click="installFromGitHub()">
                  <span v-if="installingGitHub" class="animate-pulse"><AppIcon name="clock" :size="14" /> 正在从 GitHub 下载并解压安装内核...</span>
                  <span v-else><AppIcon name="download" :size="14" /> 一键拉取并自动热升级内核</span>
                </button>
              </div>
            </div>

            <div v-if="installResult" class="p-3 bg-success/10 border border-success/40 rounded text-success text-xs">
              <AppIcon class="inline-block align-[-2px] mr-1" name="checkCircle" :size="14" />{{ installResult.message }} (恢复节点: {{ installResult.restoredNodeCount }} 个)
            </div>
          </div>

          <!-- Tab 2: 本地文件上传升级 -->
          <div v-else class="flex flex-col gap-3 text-xs">
            <div class="text-fg-secondary leading-relaxed text-xs">
              <AppIcon class="inline-block align-[-2px] mr-1" name="folder" :size="14" /><strong>本地手动升级</strong>：支持从 GitHub 下载的官方 <code>.zip</code> 压缩包，或者编译产物 <code>easytier-core.exe</code>、<code>easytier_ffi.dll</code>、<code>libeasytier_ffi.so</code> 上传。
              宿主 Supervisor 将自动执行解压覆盖与实例热恢复。
            </div>

            <div class="border border-dashed border-line-strong rounded p-4 text-center hover:border-action/60 transition-colors bg-surface-0/40">
              <input type="file" @change="handleFileChange($event)" accept=".zip,.dll,.so,.exe" class="text-xs text-fg-secondary" />
            </div>

            <div v-if="upgradeResult" class="p-3 bg-success/10 border border-success/40 rounded text-success text-xs">
              <AppIcon class="inline-block align-[-2px] mr-1" name="checkCircle" :size="14" />{{ upgradeResult.message }} (恢复节点: {{ upgradeResult.restoredNodeCount }} 个)
            </div>

            <div class="flex items-center justify-end gap-2 pt-2">
              <button
                class="btn btn-primary btn-xs"
                :disabled="upgrading || !upgradeFile"
                @click="submitEngineUpgrade()">
                {{ upgrading ? '升级进行中...' : '执行平滑热升级' }}
              </button>
            </div>
          </div>

          <div class="flex items-center justify-end gap-2 border-t border-line-strong/60 pt-3">
            <button class="btn" @click="showEngineModal = false">关闭窗口</button>
          </div>
        </div>
      </div>
    </div>
  `,
});


