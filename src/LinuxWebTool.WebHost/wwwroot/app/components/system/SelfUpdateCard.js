import { computed, defineComponent, onActivated, onDeactivated, onMounted, onUnmounted, ref } from 'vue';
import { httpGet, httpPost } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

export const POLICY_OPTIONS = [
  { value: 'WhenIdle', label: '空闲时自动应用（WhenIdle）' },
  { value: 'Manual', label: '仅手动确认（Manual）' },
  { value: 'Immediate', label: '立即应用（Immediate）' },
];

const STATE_LABELS = { Idle: '空闲', idle: '空闲', active: '已激活', Active: '已激活', Checking: '检查中', Staging: '暂存中', Failed: '暂存失败', AppliedHot: '已热更生效', ReadyForActivation: '待激活', WaitingIdle: '等待空闲', WaitingManual: '等待手动确认', Switching: '切换中', VerifyingHealth: '健康校验中', RolledBack: '已自动回滚', rolled_back: '已自动回滚', rollback_failed: '回滚异常' };
const WORKLOAD_LABELS = { Pty: 'PTY 终端会话', PtySession: 'PTY 终端会话', Transcode: '媒体转码任务', Backup: '备份同步任务', BackupSync: '备份同步任务', Schedule: '定时调度作业', ScheduledJob: '定时调度作业', Request: '进行中请求', ActiveRequest: '进行中请求' };
const LAYER_LABELS = { L1: 'L1 前端', L2: 'L2 插件', L3: 'L3 后端（需重启）', 'L1+L2': 'L1/L2 热点热更' };

export function formatSelfUpdateState(state) { return state ? (STATE_LABELS[state] || String(state)) : '未知'; }
export function formatPolicy(policy) { const f = POLICY_OPTIONS.find((p) => p.value === policy); return f ? f.label : (policy || '未设置'); }
export function formatLayer(layer) { return layer ? (LAYER_LABELS[layer] || String(layer)) : '未知层级'; }
export function formatWorkloadCategory(category) { return category ? (WORKLOAD_LABELS[category] || String(category)) : '其他任务'; }

export function describeWorkloads(snapshot) {
  if (!snapshot) return '未获取到活跃任务快照';
  if (snapshot.isIdle) return '当前无阻塞任务，可安全重启应用更新';
  const total = Number(snapshot.totalActive || 0) || (snapshot.items || []).reduce((sum, it) => sum + (Number(it.count) || 0), 0);
  return `当前有 ${total} 项活跃任务阻塞自动重启`;
}

export function formatPendingPlan(pending) {
  if (!pending) return '';
  const label = pending.version ? `v${String(pending.version).replace(/^v/i, '')}` : String(pending.slotId || '候选槽位');
  return `${label} · ${formatLayer(pending.layer)} · ${formatPolicy(pending.policy)}`;
}

export function formatBytesSize(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatClock(value) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString('zh-CN', { hour12: false });
}

export default defineComponent({
  name: 'SelfUpdateCard',
  components: { AppIcon },
  setup() {
    const status = ref(null);
    const slots = ref([]);
    const loading = ref(true);
    const busy = ref('');
    const lastMessage = ref('');
    const release = ref(null);
    const proxyPrefix = ref('');
    const policy = ref('WhenIdle');
    const idleGraceSeconds = ref(60);
    const detachPlugins = ref(false);
    const includePrerelease = ref(false);
    const localPath = ref('');
    const restoreDatabase = ref(false);
    const sourceTab = ref('release');
    const showAdvanced = ref(false);
    const dismissedRollbackKey = ref('');
    const showRollbackDetail = ref(false);
    let loadInFlight = false;
    let refreshTimer = null;
    let active = false;

    const pending = computed(() => status.value?.pending || null);
    const workloadItems = computed(() => status.value?.workloads?.items || []);
    const workloadSummary = computed(() => describeWorkloads(status.value?.workloads));
    const canRollback = computed(() => Boolean(status.value?.canRollback || status.value?.previousSlotId));
    const policySummary = computed(() => {
      const pLabel = formatPolicy(policy.value).replace(/（.*?）/g, '');
      const parts = [pLabel];
      if (policy.value === 'WhenIdle') parts.push(`${idleGraceSeconds.value}s`);
      parts.push(`插件保活:${detachPlugins.value ? '开' : '关'}`);
      if (proxyPrefix.value.trim()) parts.push('已配代理');
      return parts.join(' · ');
    });
    const rollbackNoticeKey = computed(() => `${status.value?.state || ''}|${status.value?.lastRollbackReason || ''}`);
    const isHistoricalRollback = computed(() => {
      const s = String(status.value?.state || '').toLowerCase();
      return s === 'active' || s === 'idle' || s === 'appliedhot';
    });
    const showRollbackNotice = computed(() => Boolean(status.value?.lastRollbackReason) && dismissedRollbackKey.value !== rollbackNoticeKey.value);
    function dismissRollbackNotice() {
      dismissedRollbackKey.value = rollbackNoticeKey.value;
    }

    async function load(options = {}) {
      if (loadInFlight) return;
      loadInFlight = true;
      if (!options.silent) loading.value = true;
      try {
        const [statusRes, slotsRes] = await Promise.all([
          httpGet(API.selfUpdate.status, { suppressErrorToast: Boolean(options.silent) }),
          httpGet(API.selfUpdate.slots, { suppressErrorToast: true }),
        ]);
        if (statusRes.ok && statusRes.data) status.value = statusRes.data;
        if (slotsRes.ok && Array.isArray(slotsRes.data)) slots.value = slotsRes.data;
      } finally {
        loadInFlight = false;
        loading.value = false;
      }
    }

    async function refreshWorkloads() {
      const res = await httpGet(API.selfUpdate.workloads);
      if (res.ok && res.data) status.value = { ...(status.value || {}), workloads: res.data };
    }

    async function runAction(key, fn) {
      if (busy.value) return;
      busy.value = key;
      try { await fn(); } finally { busy.value = ''; }
    }

    function reportOutcome(data, fallback) {
      const message = data?.message || fallback || '';
      if (data?.success === false) toast.warning(message || '操作未成功');
      else if (message) toast.success(message);
      lastMessage.value = message;
    }

    async function checkRelease() {
      return runAction('check', async () => {
        const res = await httpPost(API.selfUpdate.checkRelease, {
          proxyPrefix: proxyPrefix.value.trim() || undefined,
          includePrerelease: includePrerelease.value,
        });
        if (!res.ok) return;
        release.value = res.data;
        if (res.data?.success === false) toast.warning(res.data.message || '检查 Release 失败');
        else lastMessage.value = res.data?.message || '';
      });
    }

    async function stageRelease() {
      const target = release.value;
      if (!target || (!target.matchedAssetUrl && !target.tag)) {
        toast.error('请先检查 GitHub Release 并获取可用版本');
        return;
      }
      return runAction('stageRelease', async () => {
        const res = await httpPost(API.selfUpdate.stageRelease, {
          tag: target.tag || undefined,
          assetUrl: target.matchedAssetUrl || undefined,
          expectedSha256: target.expectedSha256 || undefined,
          proxyPrefix: proxyPrefix.value.trim() || undefined,
          policy: policy.value,
          idleGraceSeconds: Number(idleGraceSeconds.value) || 60,
          autoApplyHotLayers: true,
        });
        if (!res.ok) return;
        reportOutcome(res.data, '已下载并暂存更新');
        await load({ silent: true });
      });
    }

    async function stageLocal() {
      const sourcePath = localPath.value.trim();
      if (!sourcePath) { toast.error('请输入本地构建目录路径'); return; }
      return runAction('stageLocal', async () => {
        const res = await httpPost(API.selfUpdate.stageLocal, {
          sourcePath,
          policy: policy.value,
          idleGraceSeconds: Number(idleGraceSeconds.value) || 60,
          autoApplyHotLayers: true,
        });
        if (!res.ok) return;
        reportOutcome(res.data, '本地目录已暂存');
        await load({ silent: true });
      });
    }

    async function activatePending(force = false, overridePolicy = null) {
      return runAction(force ? 'activateForce' : 'activate', async () => {
        const res = await httpPost(API.selfUpdate.activate, {
          slotId: pending.value?.slotId || status.value?.currentSlotId || undefined,
          force: Boolean(force),
          policy: overridePolicy || (force ? 'Immediate' : policy.value),
          idleGraceSeconds: Number(idleGraceSeconds.value) || 60,
          detachPlugins: detachPlugins.value,
        });
        if (!res.ok) return;
        reportOutcome(res.data, force ? '已触发强制应用' : '已提交激活请求');
        await load({ silent: true });
      });
    }

    async function cancelPending() {
      return runAction('cancel', async () => {
        const res = await httpPost(API.selfUpdate.cancelPending, { cleanStaging: false });
        if (!res.ok) return;
        reportOutcome(res.data, '已取消待激活计划');
        await load({ silent: true });
      });
    }

    async function rollbackSlot(targetSlotId) {
      return runAction('rollback', async () => {
        const res = await httpPost(API.selfUpdate.rollback, {
          targetSlotId: targetSlotId || undefined,
          restoreDatabase: Boolean(restoreDatabase.value),
          force: false,
        });
        if (!res.ok) return;
        reportOutcome(res.data, '已触发回滚');
        await load({ silent: true });
      });
    }

    function startPolling() {
      if (refreshTimer) window.clearInterval(refreshTimer);
      refreshTimer = window.setInterval(() => {
        if (active && document.visibilityState !== 'hidden') load({ silent: true });
      }, 10000);
    }

    function stopPolling() {
      if (refreshTimer) { window.clearInterval(refreshTimer); refreshTimer = null; }
    }

    onMounted(async () => { active = true; await load(); startPolling(); });
    onActivated(() => { if (active) return; active = true; load({ silent: true }); startPolling(); });
    onDeactivated(() => { active = false; stopPolling(); });
    onUnmounted(() => { active = false; stopPolling(); });

    return {
      status, slots, loading, busy, lastMessage, release, proxyPrefix, policy, idleGraceSeconds,
      detachPlugins, includePrerelease, localPath, restoreDatabase, sourceTab, showAdvanced,
      pending, workloadItems, workloadSummary, canRollback, policySummary, showRollbackNotice,
      isHistoricalRollback, showRollbackDetail, dismissRollbackNotice, POLICY_OPTIONS, load,
      refreshWorkloads, checkRelease,
      stageRelease, stageLocal, activatePending, cancelPending, rollbackSlot,
      formatSelfUpdateState, formatPolicy, formatLayer, formatWorkloadCategory,
      formatPendingPlan, formatBytesSize, formatClock,
    };
  },
  template: `
    <div class="flex flex-col gap-3" data-testid="self-update-card">
      <!-- 1. 顶部状态总览条 -->
      <div class="panel p-3 sm:p-4 flex flex-col gap-3">
        <div class="flex items-center gap-2 flex-wrap">
          <h3 class="text-sm text-fg-primary font-medium flex items-center gap-1.5"><AppIcon name="rocket" :size="16" /> 系统维护与自更新</h3>
          <span v-if="status" class="badge border-line-control/40 text-fg-secondary">{{ formatSelfUpdateState(status.state) }}</span>
          <span v-if="status" class="badge" :class="status.workloads?.isIdle ? 'border-success/50 text-success' : 'border-warning/50 text-warning'">{{ status.workloads?.isIdle ? '可安全重启' : (status.workloads?.totalActive || 0) + ' 项活跃任务' }}</span>
          <button type="button" class="btn btn-xs ml-auto inline-flex items-center gap-1" :disabled="loading || busy !== ''" @click="load()"><AppIcon name="refresh" :size="14" />{{ loading ? '刷新中…' : '刷新状态' }}</button>
        </div>
        <p v-if="!status && loading" class="text-fg-muted text-xs py-2 animate-pulse">加载自更新运行环境…</p>
        <template v-if="status">
          <div class="grid grid-cols-2 lg:grid-cols-4 gap-2 text-xs">
            <div class="rounded-lg border border-line-subtle/50 bg-surface-1/50 px-3 py-2"><div class="text-fg-muted">当前版本</div><div class="text-fg-primary font-mono font-medium truncate mt-0.5" :title="status.currentVersion">{{ status.currentVersion || '未知' }}</div></div>
            <div class="rounded-lg border border-line-subtle/50 bg-surface-1/50 px-3 py-2"><div class="text-fg-muted">运行环境</div><div class="text-fg-primary font-mono truncate mt-0.5">{{ status.arch || '—' }} / {{ status.libc || '—' }} · {{ status.runtimeMode || '—' }}</div></div>
            <div class="rounded-lg border border-line-subtle/50 bg-surface-1/50 px-3 py-2"><div class="text-fg-muted">Launcher 守护</div><div class="font-medium truncate mt-0.5" :class="status.launcherActive ? 'text-success' : 'text-fg-secondary'">{{ status.launcherActive ? '已启用（免换镜像）' : '未启用（仅热更）' }}</div></div>
            <div class="rounded-lg border border-line-subtle/50 bg-surface-1/50 px-3 py-2"><div class="text-fg-muted">基础构建</div><div class="text-fg-secondary font-mono truncate mt-0.5" :title="status.imageBuildId">{{ status.imageBuildId || '—' }}</div></div>
          </div>
          <div v-if="pending" class="rounded-lg border border-warning/40 bg-warning/10 p-3 flex flex-col gap-2" data-testid="self-update-pending">
            <div class="flex items-center gap-2 flex-wrap text-xs"><span class="badge border-warning/50 text-warning">待生效更新</span><span class="text-fg-primary font-medium">{{ formatPendingPlan(pending) }}</span><span class="text-fg-muted font-mono truncate" :title="pending.slotId">{{ pending.slotId }}</span></div>
            <div class="text-xs text-fg-secondary">空闲宽限期 {{ pending.idleGraceSeconds }} 秒 · 插件保活 {{ pending.detachPlugins ? '开' : '关' }} · 创建于 {{ formatClock(pending.createdAtUtc) }}</div>
            <div class="flex flex-wrap items-center gap-1.5">
              <button type="button" class="btn btn-xs btn-primary" :disabled="busy !== ''" @click="activatePending(false, 'Immediate')"><AppIcon name="zap" :size="14" /> 立即应用</button>
              <button type="button" class="btn btn-xs" :disabled="busy !== ''" @click="activatePending(true, 'Immediate')"><AppIcon name="alert" :size="14" /> 强制应用</button>
              <button v-if="pending.policy !== 'WhenIdle'" type="button" class="btn btn-xs" :disabled="busy !== ''" @click="activatePending(false, 'WhenIdle')"><AppIcon name="clock" :size="14" /> 改为空闲时自动应用</button>
              <button type="button" class="btn btn-xs" :disabled="busy !== ''" @click="cancelPending()"><AppIcon name="close" :size="14" /> 取消计划</button>
            </div>
          </div>
          <div v-if="showRollbackNotice" class="rounded-lg border px-3 py-2 flex items-start gap-2 text-xs" :class="isHistoricalRollback ? 'border-line-control/50 bg-surface-1/60 text-fg-secondary' : 'border-warning/40 bg-warning/10 text-warning'">
            <AppIcon name="alert" :size="14" class="shrink-0 mt-0.5" :class="isHistoricalRollback ? 'text-warning' : ''" />
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="font-medium" :class="isHistoricalRollback ? 'text-fg-primary' : 'text-warning'">{{ isHistoricalRollback ? '历史回滚记录（当前已恢复正常）' : '上次升级触发了自动回滚' }}</span>
                <button type="button" class="text-fg-muted hover:text-fg-primary underline underline-offset-2" @click="showRollbackDetail = !showRollbackDetail">{{ showRollbackDetail ? '收起详情' : '查看原因' }}</button>
              </div>
              <p v-if="showRollbackDetail" class="mt-1 font-mono text-fg-muted break-all">{{ status.lastRollbackReason }}</p>
            </div>
            <button type="button" class="text-fg-muted hover:text-fg-primary p-0.5 shrink-0" title="忽略此提示" aria-label="忽略历史回滚提示" @click="dismissRollbackNotice()"><AppIcon name="close" :size="14" /></button>
          </div>
          <div v-if="status.lastError" class="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 flex items-start gap-2 text-xs text-danger"><AppIcon name="alert" :size="14" class="shrink-0 mt-0.5" /><span class="break-all">最近错误：{{ status.lastError }}</span></div>
        </template>
      </div>
      <!-- 2. 主工作区：左 2/3 获取与暂存更新 + 右 1/3 运行槽位与活跃任务 -->
      <div v-if="status" class="grid grid-cols-1 lg:grid-cols-3 gap-3 items-start">
        <div class="lg:col-span-2 panel p-3 sm:p-4 flex flex-col gap-3">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <h4 class="text-sm text-fg-primary font-medium">获取与暂存更新</h4>
            <div class="flex items-center gap-1 rounded-lg bg-surface-1/70 p-0.5 border border-line-subtle/50" role="tablist" aria-label="更新来源切换">
              <button type="button" role="tab" :aria-selected="sourceTab === 'release' ? 'true' : 'false'" class="btn btn-xs" :class="sourceTab === 'release' ? 'btn-primary' : 'border-transparent bg-transparent'" @click="sourceTab = 'release'">GitHub Release</button>
              <button type="button" role="tab" :aria-selected="sourceTab === 'local' ? 'true' : 'false'" class="btn btn-xs" :class="sourceTab === 'local' ? 'btn-primary' : 'border-transparent bg-transparent'" @click="sourceTab = 'local'">本地构建目录</button>
            </div>
          </div>
          <div v-if="sourceTab === 'release'" class="flex flex-col gap-2.5 text-xs">
            <div class="flex flex-wrap items-center gap-2">
              <button type="button" class="btn btn-xs btn-primary inline-flex items-center gap-1" :disabled="busy !== ''" @click="checkRelease()"><AppIcon name="globe" :size="14" />{{ busy === 'check' ? '检查中…' : '检查 GitHub Release' }}</button>
              <button type="button" class="btn btn-xs inline-flex items-center gap-1" :class="release && (release.matchedAssetUrl || release.tag) ? 'btn-primary' : ''" :disabled="busy !== '' || !release || (!release.matchedAssetUrl && !release.tag)" @click="stageRelease()"><AppIcon name="download" :size="14" />{{ busy === 'stageRelease' ? '下载暂存中…' : '下载并暂存' }}</button>
            </div>
            <div v-if="release" class="rounded-lg border border-line-subtle/60 bg-surface-1/50 p-2.5 flex flex-col gap-1 text-fg-secondary">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="font-mono text-action-soft font-medium">{{ release.tag || '—' }}</span>
                <span v-if="release.updateAvailable" class="badge border-success/50 text-success">有新版本</span>
                <span v-else-if="release.success" class="badge border-line-control/40 text-fg-muted">已是最新</span>
                <span v-if="release.isPrerelease" class="badge border-warning/50 text-warning">预发布</span>
              </div>
              <p v-if="release.message" class="text-fg-muted">{{ release.message }}</p>
              <p v-if="release.matchedAssetName" class="text-fg-primary truncate" :title="release.matchedAssetName">匹配资产：<span class="font-mono">{{ release.matchedAssetName }}</span>（{{ formatBytesSize(release.matchedSizeBytes) }}）</p>
            </div>
            <p v-else class="text-fg-muted">从 GitHub Releases 自动匹配当前 <span class="font-mono text-fg-secondary">{{ status.arch }}/{{ status.libc }}</span> 升级包（免拉取 Docker 镜像）。</p>
          </div>
          <div v-else class="flex flex-col gap-2.5 text-xs">
            <div class="flex flex-col sm:flex-row gap-2">
              <input v-model="localPath" type="text" class="input flex-1" placeholder="/app/build/publish 或 /tmp/lwt-hotbundle/..." aria-label="本地构建目录路径" />
              <button type="button" class="btn btn-xs btn-primary shrink-0 inline-flex items-center gap-1" :disabled="busy !== ''" @click="stageLocal()"><AppIcon name="folderOpen" :size="14" />{{ busy === 'stageLocal' ? '校验暂存中…' : '校验并暂存本地更新' }}</button>
            </div>
            <p class="text-fg-muted">自动按 manifest 或产物结构判定 L1 前端（0 停机）/ L2 插件 / L3 后端层级。</p>
          </div>
          <div class="border-t border-line-subtle/50 pt-2.5 text-xs">
            <button type="button" class="w-full flex items-center justify-between gap-2 text-left text-fg-secondary hover:text-fg-primary" @click="showAdvanced = !showAdvanced">
              <span class="font-medium">激活策略与高级选项</span>
              <span class="text-fg-muted truncate ml-auto">{{ policySummary }}</span>
              <span class="text-action-soft shrink-0">{{ showAdvanced ? '收起' : '展开' }}</span>
            </button>
            <div v-if="showAdvanced" class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 mt-2.5 pt-2.5 border-t border-line-subtle/40">
              <label class="flex flex-col gap-1 text-fg-muted">激活策略<select v-model="policy" class="input" aria-label="激活策略"><option v-for="opt in POLICY_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option></select></label>
              <label class="flex flex-col gap-1 text-fg-muted">空闲等待秒数<input v-model.number="idleGraceSeconds" type="number" min="0" max="86400" class="input" aria-label="空闲等待秒数" /></label>
              <label class="flex flex-col gap-1 text-fg-muted sm:col-span-2">镜像代理前缀（可选）<input v-model="proxyPrefix" type="text" class="input" placeholder="https://mirror.example.com/" aria-label="镜像代理前缀" /></label>
              <label class="flex items-center gap-1.5 text-fg-secondary"><input type="checkbox" v-model="detachPlugins" class="accent-action" /> 升级时保活常驻插件（Phase 2 接管）</label>
              <label class="flex items-center gap-1.5 text-fg-secondary"><input type="checkbox" v-model="includePrerelease" class="accent-action" /> 检查时包含预发布版本</label>
            </div>
          </div>
          <p v-if="lastMessage" class="text-xs text-action-soft break-all">{{ lastMessage }}</p>
        </div>
        <div class="panel p-3 sm:p-4 flex flex-col gap-3 text-xs">
          <div class="flex items-center justify-between gap-2">
            <h4 class="text-sm text-fg-primary font-medium">活跃任务检测</h4>
            <button type="button" class="btn btn-xs inline-flex items-center gap-1" @click="refreshWorkloads()"><AppIcon name="refresh" :size="14" /> 刷新</button>
          </div>
          <div class="text-fg-secondary">{{ workloadSummary }}</div>
          <div v-if="workloadItems.length" class="flex flex-col gap-1 max-h-40 overflow-y-auto pr-1">
            <div v-for="item in workloadItems" :key="item.category" class="flex items-center justify-between gap-2 border border-line-subtle/40 rounded px-2 py-1.5"><span class="text-fg-primary truncate">{{ formatWorkloadCategory(item.category) }}</span><span class="badge border-warning/40 text-warning shrink-0">{{ item.count }}</span></div>
          </div>
          <p v-else class="text-fg-muted">当前无活跃任务明细</p>
          <div class="border-t border-line-subtle/50 pt-2.5 flex flex-col gap-1">
            <div class="text-fg-muted">当前运行槽位</div>
            <div class="font-mono text-fg-primary truncate" :title="status.currentSlotId || status.runningSlotId || '镜像原生'">{{ status.currentSlotId || status.runningSlotId || '镜像原生' }}</div>
            <div v-if="status.previousSlotId" class="text-fg-muted truncate" :title="status.previousSlotId">上一稳定：<span class="font-mono text-fg-secondary">{{ status.previousSlotId }}</span></div>
            <div v-if="status.hotFrontendSlotId" class="text-fg-muted truncate">前端热更：<span class="font-mono text-accent-soft">{{ status.hotFrontendSlotId }}</span></div>
          </div>
        </div>
      </div>
      <!-- 3. 底部独立区块：历史槽位与一键回滚 -->
      <div v-if="status" class="panel p-3 sm:p-4 flex flex-col gap-2.5">
        <div class="flex items-center gap-2 flex-wrap text-xs">
          <h4 class="text-sm text-fg-primary font-medium">历史槽位与一键回滚</h4>
          <label class="flex items-center gap-1.5 text-fg-secondary ml-auto"><input type="checkbox" v-model="restoreDatabase" class="accent-action" /> 同时恢复升级前数据库快照</label>
          <button type="button" class="btn btn-xs inline-flex items-center gap-1" :disabled="busy !== '' || !canRollback" @click="rollbackSlot(status.previousSlotId)"><AppIcon name="rotateCcw" :size="14" />{{ busy === 'rollback' ? '回滚中…' : '一键回滚' }}</button>
        </div>
        <p v-if="!canRollback" class="text-xs text-fg-muted">当前没有可回滚的上一稳定槽位</p>
        <div v-if="slots.length" class="flex flex-col gap-1.5 max-h-56 overflow-y-auto pr-1">
          <div v-for="slot in slots" :key="slot.slotId" class="flex items-center gap-2 flex-wrap text-xs border border-line-subtle/40 rounded-lg px-2.5 py-2">
            <span class="font-mono text-fg-primary truncate" :title="slot.slotId">{{ slot.slotId }}</span>
            <span v-if="slot.version" class="text-fg-secondary">v{{ String(slot.version).replace(/^v/i, '') }}</span>
            <span v-if="slot.layer" class="badge border-line-control/40 text-fg-secondary">{{ formatLayer(slot.layer) }}</span>
            <span v-if="slot.isCurrent" class="badge border-success/50 text-success">当前</span>
            <span v-if="slot.isPrevious" class="badge border-action/50 text-action-soft">上一稳定</span>
            <span v-if="slot.isHotFrontend" class="badge border-accent/50 text-accent-soft">前端热更</span>
            <span v-if="slot.hasDbBackup" class="badge border-warning/50 text-warning">含 DB 快照</span>
            <span class="text-fg-muted hidden sm:inline">{{ formatClock(slot.createdAtUtc) }}</span>
            <button v-if="!slot.isCurrent" type="button" class="btn btn-xs ml-auto" :disabled="busy !== ''" @click="rollbackSlot(slot.slotId)">回滚到此槽位</button>
          </div>
        </div>
        <p v-else class="text-xs text-fg-muted">暂无历史槽位记录</p>
      </div>
    </div>
  `,
});
