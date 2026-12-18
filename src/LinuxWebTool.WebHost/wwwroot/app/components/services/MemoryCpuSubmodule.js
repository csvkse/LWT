import { computed, defineComponent, onMounted, reactive, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import { formatBytes } from '../../utils/format.js';
import AppIcon from '../AppIcon.js';
import DangerConfirmModal from './DangerConfirmModal.js';

const SWAP_ACTIONS = [
  { value: 'create', label: '创建并启用' },
  { value: 'resize', label: '扩缩容' },
  { value: 'enable', label: '启用' },
  { value: 'disable', label: '停用' },
];

export default defineComponent({
  name: 'MemoryCpuSubmodule',
  components: { AppIcon, DangerConfirmModal },
  props: {
    targetScope: { type: String, default: 'host' },
  },
  setup(props) {
    const effectiveScope = computed(() => (props.targetScope === 'container' ? 'container' : 'host'));
    const isContainer = computed(() => effectiveScope.value === 'container');
    const loading = ref(false);
    const savingSwappiness = ref(false);
    const savingGovernor = ref(false);
    const memory = ref({ swaps: [], swapfiles: [], isSupported: false });
    const governor = ref({ supported: false, availableGovernors: [], policies: [], message: '' });
    const swappinessInput = ref(60);
    const governorInput = ref('');
    const swapForm = reactive({ action: 'create', path: '/swapfile', sizeMb: 512 });
    const showDanger = ref(false);
    const dangerAction = ref('');
    const dangerTitle = ref('');
    const dangerParams = ref({});
    const pendingSwap = ref(null);

    const memUsedRatio = computed(() => {
      const total = memory.value?.memTotalBytes || 0;
      const avail = memory.value?.memAvailableBytes || 0;
      return total > 0 ? Math.min(100, Math.max(0, ((total - avail) / total) * 100)) : 0;
    });
    const swapUsedRatio = computed(() => {
      const total = memory.value?.swapTotalBytes || 0;
      const used = memory.value?.swapUsedBytes || 0;
      return total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : 0;
    });

    async function loadMemory() {
      loading.value = true;
      try {
        const [memRes, govRes] = await Promise.all([
          http(API.services.memoryState, { params: { scope: effectiveScope.value } }),
          http(API.services.cpuGovernor, { method: 'GET', params: { scope: effectiveScope.value } }),
        ]);
        if (memRes.ok && memRes.data) {
          memory.value = memRes.data;
          swappinessInput.value = Number(memRes.data.swappiness ?? 60);
        } else if (memRes.message) toast.error(memRes.message);
        if (govRes.ok && govRes.data) {
          governor.value = govRes.data;
          governorInput.value = govRes.data.governor || (govRes.data.availableGovernors || [])[0] || '';
        } else if (govRes.message) toast.error(govRes.message);
      } catch (err) {
        toast.error('加载内存与 CPU 状态失败: ' + err.message);
      } finally { loading.value = false; }
    }

    async function saveSwappiness() {
      if (isContainer.value) { toast.warning('当前为容器视图，调整 swappiness 仅宿主机支持'); return; }
      const value = Number(swappinessInput.value);
      if (!Number.isInteger(value) || value < 0 || value > 100) { toast.error('swappiness 必须为 0 ~ 100 的整数'); return; }
      savingSwappiness.value = true;
      try {
        const res = await http(API.services.memorySwappiness, { method: 'PUT', params: { scope: effectiveScope.value }, body: { swappiness: value } });
        if (res.ok && res.data?.success) { toast.success(res.data.message || 'swappiness 已更新'); await loadMemory(); }
        else toast.error(res.data?.message || res.message || '设置 swappiness 失败');
      } catch (err) { toast.error('设置 swappiness 异常: ' + err.message); } finally { savingSwappiness.value = false; }
    }

    function openSwapConfirm() {
      if (isContainer.value) { toast.warning('当前为容器视图，Swapfile 管理仅宿主机支持'); return; }
      const path = String(swapForm.path || '').trim() || '/swapfile';
      const action = String(swapForm.action || 'create');
      const sizeMb = Number(swapForm.sizeMb);
      if (!path.startsWith('/') || path.includes('..')) { toast.error('Swapfile 路径必须为合法绝对路径'); return; }
      if ((action === 'create' || action === 'resize') && (!Number.isFinite(sizeMb) || sizeMb < 64 || sizeMb > 1048576)) {
        toast.error('Swapfile 大小必须在 64 ~ 1048576 MB 之间'); return;
      }
      const payload = { action, path, sizeMb: Number.isFinite(sizeMb) ? sizeMb : 0 };
      pendingSwap.value = payload;
      dangerAction.value = 'memory.swapfile';
      dangerTitle.value = '确认管理 Swapfile（极高危）';
      dangerParams.value = payload;
      showDanger.value = true;
    }

    function openDropCacheConfirm(level) {
      if (isContainer.value) { toast.warning('当前为容器视图，释放页缓存仅宿主机支持'); return; }
      dangerAction.value = 'memory.drop_caches';
      dangerTitle.value = '确认释放页缓存';
      dangerParams.value = { level: Number(level) };
      showDanger.value = true;
    }

    async function onDangerConfirm(confirm) {
      showDanger.value = false;
      try {
        if (dangerAction.value === 'memory.swapfile' && pendingSwap.value) {
          const res = await http(API.services.memorySwapfile, {
            method: 'POST',
            params: { scope: effectiveScope.value },
            body: { ...pendingSwap.value, confirmToken: confirm.confirmToken, typedTarget: confirm.typedTarget },
          });
          if (res.ok && res.data?.success) { toast.success(res.data.message || 'Swapfile 操作完成'); await loadMemory(); }
          else toast.error(res.data?.message || res.message || 'Swapfile 操作失败');
        } else if (dangerAction.value === 'memory.drop_caches') {
          const res = await http(API.services.memoryDropCaches, {
            method: 'POST',
            params: { scope: effectiveScope.value },
            body: { level: Number(dangerParams.value.level || 1), confirmToken: confirm.confirmToken, typedTarget: confirm.typedTarget },
          });
          if (res.ok && res.data?.success) { toast.success(res.data.message || '缓存已释放'); await loadMemory(); }
          else toast.error(res.data?.message || res.message || '释放缓存失败');
        }
      } catch (err) { toast.error('内存操作异常: ' + err.message); }
    }

    async function saveGovernor() {
      if (isContainer.value) { toast.warning('当前为容器视图，CPU 调频策略写入仅宿主机支持'); return; }
      if (!governor.value.supported) return;
      const value = String(governorInput.value || '').trim();
      if (!value) { toast.warning('请选择 CPU 调频策略'); return; }
      savingGovernor.value = true;
      try {
        const res = await http(API.services.cpuGovernor, { method: 'PUT', params: { scope: effectiveScope.value }, body: { governor: value } });
        if (res.ok && res.data?.success) { toast.success(res.data.message || 'CPU 调频策略已更新'); await loadMemory(); }
        else toast.error(res.data?.message || res.message || '设置 CPU 调频策略失败');
      } catch (err) { toast.error('设置 CPU 调频策略异常: ' + err.message); } finally { savingGovernor.value = false; }
    }

    onMounted(() => loadMemory());
    watch(() => props.targetScope, () => { loadMemory(); });

    return {
      SWAP_ACTIONS, loading, savingSwappiness, savingGovernor, memory, governor, swappinessInput, governorInput,
      swapForm, showDanger, dangerAction, dangerTitle, dangerParams, pendingSwap,
      effectiveScope, isContainer,
      memUsedRatio, swapUsedRatio,
      loadMemory, saveSwappiness, openSwapConfirm, openDropCacheConfirm, onDangerConfirm, saveGovernor,
      formatBytes,
      closeDanger: () => { showDanger.value = false; },
    };
  },
  template: `
    <div class="flex flex-col gap-3">
      <div v-if="loading" class="panel p-6 text-center text-xs text-fg-muted">正在读取内存与 CPU 调频状态...</div>
      <template v-else>
        <!-- 内存与 Swap 概览 -->
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div class="panel p-3 flex flex-col gap-2">
            <div class="flex items-center gap-2 text-xs font-medium text-fg-secondary"><AppIcon name="memory" :size="16" /> 物理内存</div>
            <div class="flex justify-between gap-2 text-xs text-fg-secondary">
              <span>已用 {{ formatBytes(Math.max(0, (memory.memTotalBytes || 0) - (memory.memAvailableBytes || 0))) }} / 总计 {{ formatBytes(memory.memTotalBytes || 0) }}</span>
              <span class="font-mono text-action-soft">{{ memUsedRatio.toFixed(1) }}%</span>
            </div>
            <div class="h-2 rounded bg-surface-3 overflow-hidden"><div class="h-full bg-action rounded" :style="{ width: memUsedRatio + '%' }"></div></div>
            <div class="text-xs text-fg-muted">可用 {{ formatBytes(memory.memAvailableBytes || 0) }} · 空闲 {{ formatBytes(memory.memFreeBytes || 0) }}</div>
          </div>
          <div class="panel p-3 flex flex-col gap-2">
            <div class="flex items-center gap-2 text-xs font-medium text-fg-secondary"><AppIcon name="disk" :size="16" /> Swap 交换空间</div>
            <div class="flex justify-between gap-2 text-xs text-fg-secondary">
              <span>已用 {{ formatBytes(memory.swapUsedBytes || 0) }} / 总计 {{ formatBytes(memory.swapTotalBytes || 0) }}</span>
              <span class="font-mono text-action-soft">{{ swapUsedRatio.toFixed(1) }}%</span>
            </div>
            <div class="h-2 rounded bg-surface-3 overflow-hidden"><div class="h-full bg-accent rounded" :style="{ width: swapUsedRatio + '%' }"></div></div>
            <div class="text-xs text-fg-muted">SwapCached {{ formatBytes(memory.swapCachedBytes || 0) }} · Swapfiles {{ (memory.swapfiles || []).join(', ') || '无' }}</div>
          </div>
        </div>

        <!-- Swap 设备列表 -->
        <div class="panel p-3 flex flex-col gap-2">
          <div class="text-xs font-medium text-fg-secondary"> Swap 设备 ({{ (memory.swaps || []).length }})</div>
          <div v-if="!memory.swaps || memory.swaps.length === 0" class="text-xs text-fg-muted py-2">当前未启用任何 Swap 设备。</div>
          <div v-else class="flex flex-col gap-1 max-h-40 overflow-y-auto modal-list-viewport">
            <div v-for="sw in memory.swaps" :key="sw.filename" class="flex flex-col sm:flex-row sm:items-center gap-1 text-xs border-b border-line-subtle/40 pb-1">
              <span class="font-mono text-fg-primary flex-1 min-w-0 break-all">{{ sw.filename }}</span>
              <span class="font-mono text-fg-secondary shrink-0">{{ sw.type }} · {{ formatBytes(sw.usedBytes) }}/{{ formatBytes(sw.sizeBytes) }} · 优先级 {{ sw.priority }}</span>
            </div>
          </div>
        </div>

        <!-- Swapfile 管理与 swappiness / drop_caches（容器不支持，仅宿主机展示） -->
        <div v-if="!isContainer" class="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div class="panel p-3 flex flex-col gap-2">
            <div class="text-xs font-medium text-fg-secondary">Swapfile 创建 / 扩缩 / 启停（L3 强确认）</div>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <label class="flex flex-col gap-1 text-xs text-fg-secondary">
                <span>动作</span>
                <select v-model="swapForm.action" class="input w-full" :disabled="isContainer">
                  <option v-for="a in SWAP_ACTIONS" :key="a.value" :value="a.value">{{ a.label }}</option>
                </select>
              </label>
              <label class="flex flex-col gap-1 text-xs text-fg-secondary">
                <span>路径</span>
                <input v-model="swapForm.path" type="text" class="input font-mono w-full" placeholder="/swapfile" :disabled="isContainer" />
              </label>
              <label class="flex flex-col gap-1 text-xs text-fg-secondary">
                <span>大小 (MB)</span>
                <input v-model="swapForm.sizeMb" type="number" min="64" class="input font-mono w-full" :disabled="isContainer || swapForm.action === 'enable' || swapForm.action === 'disable'" />
              </label>
            </div>
            <div class="flex justify-end">
              <button type="button" class="btn btn-danger" :disabled="isContainer" title="当前容器视图仅宿主机支持 Swapfile 管理" @click="openSwapConfirm()"><AppIcon name="shield" :size="14" /> 预览并执行 Swapfile 操作</button>
            </div>
            <div v-if="isContainer" class="text-xs text-warning break-words">当前处于容器视图：Swapfile 管理仅宿主机支持，已禁用写入。</div>
            <div class="text-xs text-fg-muted">停用/扩容前将校验 MemAvailable &gt; SwapUsed × 1.2，防止 OOM。</div>
          </div>

          <div class="panel p-3 flex flex-col gap-2.5">
            <div class="text-xs font-medium text-fg-secondary">swappiness 与页缓存释放</div>
            <div class="flex items-end gap-2">
              <label class="flex flex-col gap-1 text-xs text-fg-secondary flex-1 min-w-0">
                <span>vm.swappiness (0 ~ 100)</span>
                <input v-model="swappinessInput" type="number" min="0" max="100" class="input font-mono w-full" :disabled="isContainer" />
              </label>
              <button type="button" class="btn btn-primary" :disabled="savingSwappiness || isContainer" @click="saveSwappiness()">{{ savingSwappiness ? '保存中...' : '保存' }}</button>
            </div>
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-xs text-fg-muted">释放缓存：</span>
              <button type="button" class="btn" :disabled="isContainer" @click="openDropCacheConfirm(1)">级别 1 页缓存</button>
              <button type="button" class="btn" :disabled="isContainer" @click="openDropCacheConfirm(2)">级别 2 dentries/inodes</button>
              <button type="button" class="btn" :disabled="isContainer" @click="openDropCacheConfirm(3)">级别 3 全部</button>
            </div>
            <div v-if="isContainer" class="text-xs text-warning break-words">当前处于容器视图：swappiness 与页缓存释放仅宿主机支持，已禁用写入。</div>
          </div>
        </div>

        <!-- CPU 调频策略（容器不支持，仅宿主机展示） -->
        <div v-if="!isContainer" class="panel p-3 flex flex-col gap-2">
          <div class="flex items-center gap-2 text-xs font-medium text-fg-secondary"><AppIcon name="cpu" :size="16" /> CPU 调频策略 (cpufreq)</div>
          <div v-if="isContainer" class="text-xs text-warning break-words">当前处于容器视图：CPU 调频策略写入仅宿主机支持，已禁用写入。</div>
          <div v-if="governor.supported === false" class="panel p-2.5 border-line-strong/60 bg-surface-sunken text-xs text-fg-secondary">
            {{ governor.message || '未检测到 cpufreq 调频节点，当前环境不支持 CPU 调频（只读）。' }}
          </div>
          <template v-else>
            <div class="flex flex-wrap items-end gap-2">
              <label class="flex flex-col gap-1 text-xs text-fg-secondary flex-1 min-w-0 sm:max-w-xs">
                <span>目标 governor（当前 {{ governor.governor || '-' }}）</span>
                <select v-model="governorInput" class="input w-full" :disabled="isContainer">
                  <option v-for="g in governor.availableGovernors" :key="g" :value="g">{{ g }}</option>
                </select>
              </label>
              <button type="button" class="btn btn-primary" :disabled="savingGovernor || isContainer" @click="saveGovernor()">{{ savingGovernor ? '应用中...' : '应用调频策略' }}</button>
            </div>
            <div v-if="governor.policies && governor.policies.length > 0" class="flex flex-col gap-1 max-h-40 overflow-y-auto modal-list-viewport">
              <div v-for="p in governor.policies" :key="p.cpu" class="flex justify-between gap-2 text-xs border-b border-line-subtle/40 pb-1">
                <span class="font-mono text-fg-primary">{{ p.cpu }} · {{ p.governor }}</span>
                <span class="font-mono text-fg-secondary">{{ p.curFreqKhz ? (p.curFreqKhz / 1000).toFixed(0) + ' MHz' : '-' }}</span>
              </div>
            </div>
          </template>
        </div>
      </template>

      <DangerConfirmModal
        :open="showDanger"
        :scope="effectiveScope"
        :action="dangerAction"
        :target="dangerAction === 'memory.drop_caches' ? 'drop_caches' : (pendingSwap?.path || '/swapfile')"
        :params="dangerParams"
        :title="dangerTitle"
        @close="closeDanger()"
        @confirm="onDangerConfirm"
      />
    </div>
  `,
});
