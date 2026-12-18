import { computed, defineComponent } from 'vue';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'NetworkInterfacesPanel',
  components: { AppIcon },
  props: {
    topology: { type: Object, default: () => ({ interfaces: [], defaultGateways: [], protocolStack: 'unknown', isSupported: false, message: '' }) },
    readonly: { type: Boolean, default: false },
  },
  emits: ['configure'],
  setup(props, { emit }) {
    const interfaces = computed(() => props.topology?.interfaces || []);
    return { interfaces, configure: (iface) => emit('configure', iface) };
  },
  template: `
    <div class="panel p-4 flex flex-col gap-3 lg:col-span-2">
      <div class="font-display font-medium text-fg-primary text-xs border-b border-line-subtle/50 pb-2 flex items-center justify-between gap-2 flex-wrap">
        <span>实时网卡拓扑 (ip -j) · {{ topology.protocolStack || 'unknown' }}</span>
        <span class="text-xs text-fg-secondary">默认网关: {{ (topology.defaultGateways || []).join(', ') || '无' }}</span>
      </div>
      <div v-if="topology.isSupported === false" class="text-xs text-warning break-words">
        {{ topology.message || '当前环境不支持 ip -j 网卡拓扑读取' }}
      </div>
      <div v-else class="grid grid-cols-1 md:grid-cols-2 gap-2 overflow-y-auto max-h-[24rem]">
        <div v-for="iface in interfaces" :key="'topo-' + iface.name" class="bg-surface-sunken rounded p-2.5 border border-line-subtle/30 flex flex-col gap-1.5">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-1.5 font-mono text-xs font-semibold text-fg-primary">
              <span class="w-2 h-2 rounded-full shrink-0" :class="iface.isUp ? 'bg-success' : 'bg-surface-3'"></span>
              <span>{{ iface.name }}</span>
              <span class="badge text-xs" :class="iface.isUp ? 'border-success/40 text-success' : 'border-line-strong text-fg-muted'">{{ iface.state || (iface.isUp ? 'UP' : 'DOWN') }}</span>
              <span v-if="iface.isLoopback" class="badge text-xs border-line-strong text-fg-muted">回环</span>
              <span v-if="iface.isProbeInterface" class="badge text-xs border-warning/40 text-warning">探测口</span>
            </div>
            <button v-if="!readonly && !iface.isLoopback" type="button" class="btn btn-xs hover:border-action/40" @click="configure(iface)">
              <AppIcon name="settings" :size="12" /> 配置网卡
            </button>
          </div>
          <div class="text-xs font-mono text-action-soft space-y-0.5">
            <div v-for="ip in iface.ipv4Addresses" :key="'v4-' + ip">IPv4: {{ ip }}</div>
            <div v-if="!iface.ipv4Addresses || iface.ipv4Addresses.length === 0" class="text-fg-muted">未分配 IPv4 地址</div>
            <div v-for="ip6 in iface.ipv6Addresses" :key="'v6-' + ip6">IPv6: {{ ip6 }}</div>
          </div>
          <div class="flex items-center justify-between gap-2 flex-wrap text-xs text-fg-secondary">
            <span>网关: <span class="font-mono text-fg-secondary">{{ iface.defaultGateway || '无' }}</span></span>
            <span class="font-mono">MTU {{ iface.mtu || '—' }}</span>
            <span class="font-mono break-all">MAC {{ iface.macAddress || '无' }}</span>
          </div>
        </div>
        <div v-if="interfaces.length === 0" class="text-fg-muted text-xs text-center py-6 md:col-span-2">未检测到网络接口。</div>
      </div>
    </div>
  `,
});
