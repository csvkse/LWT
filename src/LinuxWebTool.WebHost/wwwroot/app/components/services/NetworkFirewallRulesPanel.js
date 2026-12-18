import { defineComponent, reactive } from 'vue';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'NetworkFirewallRulesPanel',
  components: { AppIcon },
  props: {
    firewall: { type: Object, default: () => ({ isInstalled: false, isActive: false, backendType: 'none', rules: [] }) },
  },
  emits: ['add', 'remove'],
  setup(props, { emit }) {
    const ruleForm = reactive({ port: 8080, protocol: 'tcp' });
    function add() {
      const port = Number(ruleForm.port);
      if (!Number.isFinite(port) || port <= 0 || port > 65535) return;
      emit('add', { port, protocol: ruleForm.protocol, action: 'allow' });
    }
    function remove(rule) {
      emit('remove', { port: rule.port, protocol: rule.protocol });
    }
    return { ruleForm, add, remove };
  },
  template: `
    <div class="panel p-4 flex flex-col gap-3">
      <div class="font-display font-medium text-fg-primary text-xs border-b border-line-subtle/50 pb-2 flex items-center justify-between">
        <span>防火墙端口放行规则 (UFW / Firewalld)</span>
        <span class="text-xs text-fg-secondary font-mono">{{ firewall.rules?.length || 0 }} 条放行规则</span>
      </div>
      <div class="flex items-center gap-2">
        <input v-model.number="ruleForm.port" type="number" min="1" max="65535" placeholder="端口号" class="input w-28" />
        <select v-model="ruleForm.protocol" class="input w-24">
          <option value="tcp">TCP</option>
          <option value="udp">UDP</option>
        </select>
        <button type="button" class="btn btn-xs btn-primary shrink-0" @click="add()">
          <AppIcon name="plus" :size="14" /> 放行端口
        </button>
      </div>
      <div class="space-y-1.5 overflow-y-auto max-h-[18rem]">
        <div
          v-for="r in firewall.rules"
          :key="r.ruleId"
          class="bg-surface-sunken rounded p-2 text-xs font-mono border border-line-subtle/30 flex items-center justify-between"
        >
          <div class="flex items-center gap-2">
            <span class="badge border-success/40 text-success text-xs">放行</span>
            <span class="text-fg-primary font-semibold">{{ r.port }}/{{ r.protocol }}</span>
            <span class="text-xs text-fg-muted truncate max-w-[10rem]">来源: {{ r.fromAddress || 'Anywhere' }}</span>
          </div>
          <button
            type="button"
            class="text-danger hover:text-danger text-xs px-1.5 py-0.5 rounded border border-danger/30 hover:bg-danger/10"
            @click="remove(r)"
          >
            移除
          </button>
        </div>
        <div v-if="!firewall.rules || firewall.rules.length === 0" class="text-fg-muted text-xs text-center py-6">
          {{ firewall.isInstalled ? '暂无端口放行规则。' : '当前系统未检测到 UFW/Firewalld 防火墙工具。' }}
        </div>
      </div>
    </div>
  `,
});
