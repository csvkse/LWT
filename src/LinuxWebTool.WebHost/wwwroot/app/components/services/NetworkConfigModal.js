import { computed, defineComponent } from 'vue';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'NetworkConfigModal',
  components: { AppIcon },
  props: {
    open: { type: Boolean, default: false },
    iface: { type: Object, default: null },
    form: { type: Object, required: true },
  },
  emits: ['close', 'submit'],
  setup(props, { emit }) {
    const isStatic = computed(() => props.form?.action === 'static');
    const isLoopback = computed(() => Boolean(props.iface?.isLoopback));

    function close() {
      emit('close');
    }

    function submit() {
      if (isLoopback.value) return;
      const action = String(props.form?.action || 'static');
      const rawDns = String(props.form?.dnsServers || '');
      const dnsServers = rawDns
        .split(/[\s,，;；]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      emit('submit', {
        interface: String(props.iface?.name || '').trim(),
        action,
        ipv4Address: action === 'static' ? String(props.form?.ipv4Address || '').trim() : '',
        gateway: action === 'static' ? String(props.form?.gateway || '').trim() : '',
        dnsServers: action === 'static' ? dnsServers : [],
      });
    }

    return { isStatic, isLoopback, submit, close };
  },
  template: `
    <div v-if="open" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="配置网卡" @click.self="close()">
      <div class="panel max-w-lg w-full max-h-[90vh] flex flex-col border-danger/50 shadow-2xl">
        <div class="p-3.5 border-b border-line-subtle/50 flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <AppIcon class="text-action-soft shrink-0" name="network" :size="16" />
            <span class="font-display font-semibold text-fg-primary text-sm truncate">配置网卡 · <span class="font-mono">{{ iface?.name }}</span></span>
          </div>
          <button type="button" class="btn btn-xs shrink-0" @click="close()"><AppIcon name="close" :size="14" /> 取消</button>
        </div>

        <div class="p-4 flex-1 overflow-y-auto flex flex-col gap-3">
          <div class="panel p-3 bg-surface-sunken border-line-subtle/60 text-xs text-fg-secondary flex flex-col gap-1">
            <div>当前状态: <span class="font-mono text-fg-primary">{{ iface?.state || 'unknown' }}</span> · 当前 MTU: <span class="font-mono text-fg-primary">{{ iface?.mtu || '—' }}</span></div>
            <div>MAC: <span class="font-mono text-fg-primary">{{ iface?.macAddress || '无' }}</span></div>
            <div>默认网关: <span class="font-mono text-fg-primary">{{ iface?.defaultGateway || '无' }}</span></div>
          </div>

          <div v-if="isLoopback" class="panel p-3 border-warning/40 text-xs text-warning">
            回环接口（lo）不支持修改网络配置。
          </div>

          <div class="flex flex-col gap-1.5">
            <label class="text-xs text-fg-secondary">配置方式</label>
            <select v-model="form.action" class="input w-full" :disabled="isLoopback">
              <option value="static">静态 IP（static）</option>
              <option value="dhcp">自动获取（DHCP）</option>
              <option value="disable">禁用网卡（disable）</option>
              <option value="enable">启用网卡（enable）</option>
            </select>
          </div>

          <template v-if="isStatic">
            <div class="flex flex-col gap-1.5">
              <label class="text-xs text-fg-secondary">静态 IPv4 CIDR（如 203.0.113.20/24）</label>
              <input v-model="form.ipv4Address" type="text" class="input font-mono w-full" placeholder="IPv4/前缀长度" autocomplete="off" spellcheck="false" :disabled="isLoopback" />
            </div>
            <div class="flex flex-col gap-1.5">
              <label class="text-xs text-fg-secondary">默认网关</label>
              <input v-model="form.gateway" type="text" class="input font-mono w-full" placeholder="IPv4 网关地址" autocomplete="off" spellcheck="false" :disabled="isLoopback" />
            </div>
            <div class="flex flex-col gap-1.5">
              <label class="text-xs text-fg-secondary">DNS 服务器（逗号或空格分隔）</label>
              <input v-model="form.dnsServers" type="text" class="input font-mono w-full" placeholder="DNS1, DNS2" autocomplete="off" spellcheck="false" :disabled="isLoopback" />
            </div>
          </template>

          <div class="panel p-3 border-warning/40 text-xs text-warning break-words">
            下发后将启动 60 秒失联自愈看门狗：请确认浏览器仍可通过新配置访问主机，并在倒计时内点击「确认保留配置」，否则自动回滚旧配置。
          </div>
        </div>

        <div class="p-3 border-t border-line-subtle/50 flex items-center justify-end gap-2">
          <button type="button" class="btn btn-xs" @click="close()">取消</button>
          <button type="button" class="btn btn-xs btn-danger" :disabled="isLoopback" @click="submit()">
            <AppIcon name="check" :size="14" /> 下一步（极高危确认）
          </button>
        </div>
      </div>
    </div>
  `,
});
