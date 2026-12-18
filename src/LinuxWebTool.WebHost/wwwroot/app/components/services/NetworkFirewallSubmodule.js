import { computed, defineComponent, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import DangerConfirmModal from './DangerConfirmModal.js';
import NetworkConfigModal from './NetworkConfigModal.js';
import NetworkPendingBanner from './NetworkPendingBanner.js';
import NetworkInterfacesPanel from './NetworkInterfacesPanel.js';
import NetworkFirewallRulesPanel from './NetworkFirewallRulesPanel.js';

export default defineComponent({
  name: 'NetworkFirewallSubmodule',
  components: { AppIcon, DangerConfirmModal, NetworkConfigModal, NetworkPendingBanner, NetworkInterfacesPanel, NetworkFirewallRulesPanel },
  props: {
    targetScope: { type: String, default: 'host' },
  },
  setup(props) {
    const effectiveScope = computed(() => (props.targetScope === 'container' ? 'container' : 'host'));
    const isContainer = computed(() => effectiveScope.value === 'container');
    const loading = ref(false);
    const nics = ref([]);
    const dns = ref({ nameservers: [], searchDomains: [], sourceDescription: '' });
    const firewall = ref({ isInstalled: false, isActive: false, backendType: 'none', rules: [] });
    const topology = ref({ interfaces: [], defaultGateways: [], protocolStack: 'unknown', isSupported: false, message: '' });
    const pending = ref(null);
    const remaining = ref(0);
    let pendingTimer = null;
    const showConfigModal = ref(false);
    const configIface = ref(null);
    const configForm = reactive({ action: 'static', ipv4Address: '', gateway: '', dnsServers: '' });
    const showDanger = ref(false);
    const dangerTarget = ref('');
    const dangerTitle = ref('');
    const dangerParams = ref({});
    const pendingApply = ref(null);

    function stopPendingTimer() {
      if (pendingTimer !== null) {
        clearInterval(pendingTimer);
        pendingTimer = null;
      }
    }

    function applyPending(data) {
      stopPendingTimer();
      if (!data || !data.hasPending) {
        pending.value = null;
        remaining.value = 0;
        return;
      }
      pending.value = data;
      remaining.value = Math.max(0, Number(data.remainingSeconds || 0));
      if (remaining.value > 0) {
        pendingTimer = setInterval(tickPending, 1000);
      }
    }

    function tickPending() {
      if (!pending.value) {
        stopPendingTimer();
        return;
      }
      if (remaining.value > 0) remaining.value -= 1;
      if (remaining.value <= 0) {
        stopPendingTimer();
        refreshPending();
      }
    }

    async function refreshPending() {
      try {
        const res = await http(API.services.networkPending, { method: 'GET', suppressErrorToast: true });
        if (res.ok && res.data) applyPending(res.data);
      } catch {
        // 看门狗到期后由后端状态机给出最终结果，轮询失败不阻塞界面
      }
    }

    async function confirmPending() {
      if (!pending.value) return;
      const transactionId = pending.value.transactionId || '';
      try {
        const res = await http(API.services.networkConfirmCommit, {
          method: 'POST',
          body: { transactionId },
        });
        if (res.ok && res.data?.success) {
          toast.success(res.data.message || '新网络配置已确认保留');
          applyPending({ hasPending: false });
          await loadData();
        } else {
          toast.error(res.data?.message || res.message || '确认保留网络配置失败');
        }
      } catch (err) {
        toast.error('确认网络配置异常: ' + err.message);
      }
    }

    async function revertPending() {
      if (!pending.value) return;
      const transactionId = pending.value.transactionId || '';
      try {
        const res = await http(API.services.networkRevertNow, {
          method: 'POST',
          body: { transactionId },
        });
        if (res.ok && res.data?.success) {
          toast.success(res.data.message || '已立即回滚网络配置');
          applyPending({ hasPending: false });
          await loadData();
        } else {
          toast.error(res.data?.message || res.message || '立即回滚网络配置失败');
        }
      } catch (err) {
        toast.error('回滚网络配置异常: ' + err.message);
      }
    }

    function openInterfaceConfig(iface) {
      if (!iface || iface.isLoopback) {
        toast.warning('回环接口不支持修改网络配置');
        return;
      }
      configIface.value = iface;
      configForm.action = 'static';
      configForm.ipv4Address = (iface.ipv4Addresses && iface.ipv4Addresses[0]) || '';
      configForm.gateway = iface.defaultGateway || '';
      configForm.dnsServers = (dns.value.nameservers || []).join(', ');
      showConfigModal.value = true;
    }

    function closeConfigModal() {
      showConfigModal.value = false;
    }

    function submitInterfaceConfig(payload) {
      const ifaceName = String(payload?.interface || '').trim();
      if (!ifaceName) {
        toast.warning('缺少目标网卡名称');
        return;
      }
      const action = String(payload.action || 'static');
      const ipv4Address = String(payload.ipv4Address || '').trim();
      const gateway = String(payload.gateway || '').trim();
      const dnsServers = Array.isArray(payload.dnsServers) ? payload.dnsServers : [];
      if (action === 'static') {
        if (!/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(ipv4Address)) {
          toast.warning('静态 IP 必须为 IPv4 CIDR 格式（如 x.x.x.x/24）');
          return;
        }
        if (gateway && !/^\d{1,3}(\.\d{1,3}){3}$/.test(gateway)) {
          toast.warning('默认网关必须为合法 IPv4 地址');
          return;
        }
      }
      const body = {
        interface: ifaceName,
        action,
        ipv4Address: action === 'static' ? ipv4Address : '',
        gateway: action === 'static' ? gateway : '',
        dnsServers: action === 'static' ? dnsServers : [],
      };
      pendingApply.value = body;
      dangerTarget.value = ifaceName;
      dangerTitle.value = '确认修改网卡配置（极高危）';
      dangerParams.value = body;
      showConfigModal.value = false;
      showDanger.value = true;
    }

    async function onDangerConfirm(confirm) {
      showDanger.value = false;
      const payload = pendingApply.value;
      if (!payload) return;
      try {
        const res = await http(API.services.networkApply, {
          method: 'POST',
          body: { ...payload, confirmToken: confirm.confirmToken, typedTarget: confirm.typedTarget },
        });
        if (res.ok && res.data?.success) {
          toast.success(res.data.message || '网络配置已下发，请确认保留');
          applyPending({
            hasPending: true,
            transactionId: res.data.transactionId || '',
            interface: res.data.interface || payload.interface,
            action: res.data.action || payload.action,
            status: 'Pending',
            revertAtUtc: res.data.revertAtUtc || null,
            remainingSeconds: Number(res.data.rollbackSeconds || 60),
          });
          const topoRes = await http(API.services.networkInterfaces, { method: 'GET', suppressErrorToast: true });
          if (topoRes.ok && topoRes.data) topology.value = topoRes.data;
        } else {
          toast.error(res.data?.message || res.message || '下发网络配置失败');
        }
      } catch (err) {
        toast.error('下发网络配置异常: ' + err.message);
      } finally {
        pendingApply.value = null;
      }
    }

    async function loadData() {
      loading.value = true;
      try {
        if (isContainer.value) {
          const topoRes = await http(API.services.networkInterfaces, { method: 'GET', params: { scope: 'container' }, suppressErrorToast: true });
          if (topoRes.ok && topoRes.data) topology.value = topoRes.data;
          nics.value = [];
          firewall.value = { isInstalled: false, isActive: false, backendType: 'none', rules: [] };
          applyPending({ hasPending: false });
          return;
        }
        const [netRes, dnsRes, fwRes, topoRes, pendingRes] = await Promise.all([
          http(API.services.networkConfig),
          http(API.services.dnsConfig),
          http(API.services.firewallConfig),
          http(API.services.networkInterfaces, { method: 'GET', params: { scope: 'host' }, suppressErrorToast: true }),
          http(API.services.networkPending, { method: 'GET', suppressErrorToast: true }),
        ]);
        if (netRes.ok && netRes.data) nics.value = netRes.data;
        if (dnsRes.ok && dnsRes.data) dns.value = dnsRes.data;
        if (fwRes.ok && fwRes.data) firewall.value = fwRes.data;
        if (topoRes.ok && topoRes.data) topology.value = topoRes.data;
        if (pendingRes.ok && pendingRes.data) applyPending(pendingRes.data);
      } catch (err) {
        toast.error('拉取网络与安全数据失败: ' + err.message);
      } finally {
        loading.value = false;
      }
    }

    async function addFirewallRule(rule) {
      const port = Number(rule?.port);
      const protocol = String(rule?.protocol || 'tcp');
      if (!Number.isFinite(port) || port <= 0 || port > 65535) {
        toast.warning('请输入有效的端口号 (1 ~ 65535)');
        return;
      }
      try {
        const res = await http(API.services.firewallRule, {
          method: 'POST',
          body: {
            port,
            protocol,
            action: 'allow',
          },
        });
        if (res.ok && res.data?.success) {
          toast.success(`端口 ${port}/${protocol} 已成功放行`);
          await loadData();
        } else {
          toast.error(res.data?.message || res.message || '放行端口失败');
        }
      } catch (err) {
        toast.error('操作失败: ' + err.message);
      }
    }

    async function deleteFirewallRule(payload, proto) {
      const port = typeof payload === 'object' ? payload?.port : payload;
      const protocol = typeof payload === 'object' ? payload?.protocol : proto;
      try {
        const res = await http(API.services.firewallRule, {
          method: 'POST',
          body: {
            port: Number(port),
            protocol,
            action: 'delete',
          },
        });
        if (res.ok && res.data?.success) {
          toast.success(`规则已成功移除`);
          await loadData();
        } else {
          toast.error(res.data?.message || res.message || '移除规则失败');
        }
      } catch (err) {
        toast.error('操作失败: ' + err.message);
      }
    }

    onMounted(() => { loadData(); });
    onUnmounted(() => { stopPendingTimer(); });
    watch(() => props.targetScope, () => { loadData(); });

    return {
      effectiveScope, isContainer, loading, nics, dns, firewall, topology, pending, remaining,
      showConfigModal, configIface, configForm, showDanger, dangerTarget, dangerTitle, dangerParams,
      loadData, addFirewallRule, deleteFirewallRule, tickPending, stopPendingTimer,
      confirmPending, revertPending, openInterfaceConfig, closeConfigModal, submitInterfaceConfig,
      onDangerConfirm, closeDanger: () => { showDanger.value = false; },
    };
  },
  template: `
    <div class="flex flex-col gap-3">
      <NetworkPendingBanner
        v-if="!isContainer"
        :pending="pending"
        :remaining="remaining"
        @confirm="confirmPending()"
        @revert="revertPending()"
      />

      <!-- 顶部状态栏 -->
      <div class="panel p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2.5">
          <AppIcon class="text-xl" name="globe" :size="16" />
          <div>
            <div class="flex items-center gap-2">
              <span class="font-display font-semibold text-fg-primary text-sm">{{ isContainer ? '容器网络拓扑（只读）' : '系统网络拓扑与安全防火墙' }}</span>
              <span v-if="!isContainer" class="badge" :class="firewall.isActive ? 'border-success/40 text-success' : 'border-line-strong text-fg-muted'">
                防火墙: {{ firewall.backendType }} ({{ firewall.isActive ? '活跃' : '关闭' }})
              </span>
            </div>
            <div class="text-xs text-fg-secondary mt-0.5">
              检测到 {{ isContainer ? (topology.interfaces?.length || 0) : nics.length }} 个网络接口<template v-if="!isContainer"> · DNS 来源: {{ dns.sourceDescription || '系统解析器' }}</template>
            </div>
          </div>
        </div>
        <button type="button" class="btn btn-xs hover:border-action/40" :disabled="loading" @click="loadData()">
          <AppIcon name="refresh" :size="14" /> 刷新网络状态
        </button>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <NetworkInterfacesPanel :topology="topology" :readonly="isContainer" @configure="openInterfaceConfig" />

        <!-- 网卡与 DNS 列表 -->
        <div v-if="!isContainer" class="panel p-4 flex flex-col gap-3">          <div class="font-display font-medium text-fg-primary text-xs border-b border-line-subtle/50 pb-2 flex items-center justify-between">
            <span>物理与虚拟网卡拓扑</span>
            <span class="text-xs text-fg-secondary">DNS: {{ dns.nameservers?.join(', ') || '127.0.0.53' }}</span>
          </div>

          <div class="space-y-2 overflow-y-auto max-h-[22rem]">
            <div
              v-for="nic in nics"
              :key="nic.name"
              class="bg-surface-sunken rounded p-2.5 border border-line-subtle/30 flex flex-col gap-1.5"
            >
              <div class="flex items-center justify-between">
                <div class="flex items-center gap-1.5 font-mono text-xs font-semibold text-fg-primary">
                  <span class="w-2 h-2 rounded-full shrink-0" :class="nic.isUp ? 'bg-success' : 'bg-surface-3'"></span>
                  <span>{{ nic.name }}</span>
                  <span v-if="nic.isLoopback" class="badge text-xs border-line-strong text-fg-muted">回环</span>
                </div>
                <span class="text-xs font-mono text-fg-muted">MAC: {{ nic.macAddress || '无' }}</span>
              </div>
              <div class="text-xs font-mono text-action-soft space-y-0.5">
                <div v-for="ip in nic.ipv4Addresses" :key="ip">
                  IPv4: {{ ip }}
                </div>
                <div v-if="nic.ipv4Addresses?.length === 0" class="text-fg-muted text-xs">
                  未分配 IPv4 地址
                </div>
              </div>
              <div v-if="nic.gateway" class="text-xs text-fg-secondary">
                默认网关: <span class="font-mono text-fg-secondary">{{ nic.gateway }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 防火墙端口放行与规则 -->
        <NetworkFirewallRulesPanel v-if="!isContainer" :firewall="firewall" @add="addFirewallRule" @remove="deleteFirewallRule" />
      </div>

      <NetworkConfigModal
        :open="showConfigModal"
        :iface="configIface"
        :form="configForm"
        @close="closeConfigModal()"
        @submit="submitInterfaceConfig($event)"
      />

      <DangerConfirmModal
        :open="showDanger"
        action="network.apply"
        :target="dangerTarget"
        :params="dangerParams"
        :title="dangerTitle"
        @close="closeDanger()"
        @confirm="onDangerConfirm"
      />
    </div>
  `,
});
