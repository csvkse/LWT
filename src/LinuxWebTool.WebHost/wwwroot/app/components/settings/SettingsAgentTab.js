import { defineComponent, onMounted, ref } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { openConfirm } from '../../store/modal.js';
import { toast } from '../../store/toast.js';
import { copyText } from '../../utils/format.js';

export default defineComponent({
  name: 'SettingsAgentTab',
  setup() {
    const config = ref(null); const token = ref(''); const busy = ref(false);
    async function load() { const result = await http(API.nodes.selfAgentConfig); if (result.ok) config.value = result.data; }
    async function generate() {
      busy.value = true;
      try { const result = await http(API.nodes.selfTokenRotate, { method: 'POST', body: {} }); if (result.ok) { token.value = result.data.token || ''; await load(); } }
      finally { busy.value = false; }
    }
    function rotate() { openConfirm({ title: '轮换本机代理令牌', message: '旧令牌将立即失效，依赖旧令牌的主控连接需同步更新。', confirmText: '轮换令牌', danger: true, onConfirm: generate }); }
    function revoke() { openConfirm({ title: '撤销本机代理令牌', message: '撤销后将关闭本机被纳管入口。', confirmText: '撤销令牌', danger: true, onConfirm: async () => { const result = await http(API.nodes.selfToken, { method: 'DELETE' }); if (result.ok) { token.value = ''; config.value = result.data; } } }); }
    async function copyToken() { if (await copyText(token.value)) toast.success('令牌已复制'); }
    function modeLabel(mode) { return String(mode || '').toLowerCase() === 'full' ? '完整模式' : '代理模式'; }
    async function executeMode(mode) {
      busy.value = true;
      try {
        const result = await http(API.nodes.selfMode, { method: 'POST', body: { mode } });
        if (result.ok) {
          config.value = result.data;
          toast.success(`本机部署模式已切换为${modeLabel(mode)}`);
        }
      } finally { busy.value = false; }
    }
    function switchMode(mode) {
      if (!config.value || busy.value || config.value.isModeLockedByEnv || config.value.mode === mode) return;
      if (mode === 'agent' && !config.value.agentInvokeEnabled) {
        toast.error('请先生成并启用代理令牌，再切换到代理模式');
        return;
      }
      const toAgent = mode === 'agent';
      openConfirm({
        title: toAgent ? '切换本机为代理模式' : '切换本机为完整模式',
        message: toAgent
          ? '高危操作：切换为代理模式后，当前 Web 控制台将立即关闭，仅保留纳管入口与回环健康检查。请确认已保存令牌并了解恢复方式。'
          : '切换为完整模式后，本机将恢复完整 Web 控制台与业务 API 访问。',
        confirmText: toAgent ? '确认切换为代理模式' : '确认切换为完整模式',
        danger: toAgent,
        onConfirm: () => executeMode(mode),
      });
    }
    onMounted(load);
    return { config, token, busy, generate, rotate, revoke, copyToken, modeLabel, switchMode };
  },
  template: `
    <section class="panel p-4 flex flex-col gap-3 min-w-0">
      <div><h2 class="text-base font-semibold">本机纳管与发现</h2><p class="text-xs text-fg-muted mt-1">查看本机身份并管理远程主控访问令牌。</p></div>
      <div v-if="!config" class="text-sm text-fg-muted">正在读取本机配置…</div>
      <dl v-else class="grid gap-2 sm:grid-cols-2 text-sm">
        <div><dt class="text-xs text-fg-muted">NodeId</dt><dd class="font-mono break-all">{{ config.nodeId }}</dd></div>
        <div><dt class="text-xs text-fg-muted">主机</dt><dd>{{ config.hostname }}</dd></div>
        <div><dt class="text-xs text-fg-muted">部署模式</dt><dd><span class="badge" :class="config.mode === 'full' ? 'badge-info' : 'badge-accent'">{{ modeLabel(config.mode) }}</span></dd></div>
        <div><dt class="text-xs text-fg-muted">环境变量锁定</dt><dd :class="config.isModeLockedByEnv ? 'text-warning' : ''">{{ config.isModeLockedByEnv ? '已锁定（LWT_DEPLOY_MODE）' : '未锁定' }}</dd></div>
        <div><dt class="text-xs text-fg-muted">维护状态</dt><dd :class="config.maintenancePaused ? 'text-warning' : 'text-success'">{{ config.maintenancePaused ? '维护挂起中' : '正常运行' }}</dd></div>
        <div><dt class="text-xs text-fg-muted">局域网发现</dt><dd>{{ config.discoveryEnabled ? '已开启' : '已关闭' }} · UDP {{ config.discoveryPort }}</dd></div>
        <div><dt class="text-xs text-fg-muted">主控白名单</dt><dd>{{ (config.allowedCidrs || []).join('、') || '未限制' }}</dd></div>
        <div><dt class="text-xs text-fg-muted">被纳管状态</dt><dd>{{ config.agentInvokeEnabled ? '已开启' : '未开启' }}</dd></div>
      </dl>
      <div v-if="config" class="border-t border-line-subtle/60 pt-3 flex flex-col gap-2">
        <h3 class="text-sm font-medium">运行模式切换</h3>
        <p v-if="config.isModeLockedByEnv" class="text-xs text-warning">部署模式由环境变量 LWT_DEPLOY_MODE 锁定，无法在线切换。</p>
        <p v-if="!config.agentInvokeEnabled" class="text-xs text-warning">尚未开启代理令牌，请先生成代理令牌后再切换到代理模式。</p>
        <div class="flex flex-wrap gap-2">
          <button class="btn btn-sm" :disabled="busy || config.isModeLockedByEnv || config.mode === 'full'" @click="switchMode('full')">完整模式</button>
          <button class="btn btn-sm" :disabled="busy || config.isModeLockedByEnv || config.mode === 'agent' || !config.agentInvokeEnabled" @click="switchMode('agent')">代理模式</button>
        </div>
        <p class="text-xs text-fg-muted">切换到代理模式后当前 Web 控制台将立即关闭，仅保留纳管入口。</p>
      </div>
      <p v-if="config?.isTokenLockedByEnv" class="text-xs text-warning">令牌由 LWT_AGENT_TOKEN 环境变量管理，不能在此处修改。</p>
      <div class="flex flex-wrap gap-2">
        <button class="btn btn-primary" :disabled="busy || config?.isTokenLockedByEnv" @click="generate()">生成 / 开启代理令牌</button>
        <button class="btn" :disabled="busy || !config?.agentInvokeEnabled || config?.isTokenLockedByEnv" @click="rotate()">轮换令牌</button>
        <button class="btn text-danger" :disabled="busy || !config?.agentInvokeEnabled || config?.isTokenLockedByEnv" @click="revoke()">撤销令牌</button>
      </div>
      <div v-if="token" class="panel border-success/40 bg-success/5 p-3 flex flex-col gap-2" role="status"><strong class="text-success">令牌仅展示一次</strong><code class="break-all select-all">{{ token }}</code><p class="text-xs text-fg-muted">请立即复制并妥善保存；关闭或刷新页面后将不再显示。</p><button class="btn btn-sm self-start" @click="copyToken()">复制令牌</button></div>
    </section>
  `,
});
