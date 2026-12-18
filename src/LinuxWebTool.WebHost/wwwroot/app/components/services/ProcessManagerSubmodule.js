import { computed, defineComponent, onMounted, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import { formatBytes, usageColor } from '../../utils/format.js';
import { PROCESS_SORTS, sortProcessesBy } from '../ProcessSampleExplorer.js';
import AppIcon from '../AppIcon.js';
import DangerConfirmModal from './DangerConfirmModal.js';

export default defineComponent({
  name: 'ProcessManagerSubmodule',
  components: { AppIcon, DangerConfirmModal },
  props: {
    targetScope: { type: String, default: 'host' },
  },
  setup(props) {
    const effectiveScope = computed(() => (props.targetScope === 'container' ? 'container' : 'host'));
    const loading = ref(false);
    const processes = ref([]);
    const keyword = ref('');
    const sort = ref('cpu');
    const selectedPid = ref(null);
    const detail = ref(null);
    const detailLoading = ref(false);
    const niceInput = ref(0);
    const showDanger = ref(false);
    const dangerAction = ref('');
    const dangerTitle = ref('');
    const dangerParams = ref({});
    const pendingSignal = ref('SIGTERM');
    const pendingNice = ref(0);

    const filteredProcesses = computed(() => {
      const kw = String(keyword.value || '').trim().toLowerCase();
      let list = [...processes.value];
      if (kw) list = list.filter((p) => String(p.name || '').toLowerCase().includes(kw) || String(p.pid).includes(kw));
      return sortProcessesBy(list, sort.value);
    });
    const currentPid = computed(() => detail.value?.pid || selectedPid.value);
    const actionsDisabled = computed(() => !detail.value || detail.value.protected === true || detail.value.isKernelThread === true);

    async function loadProcesses() {
      loading.value = true;
      try {
        const res = await http(API.systemStatus.current, { params: { scope: effectiveScope.value } });
        if (res.ok && res.data) {
          const seen = new Map();
          for (const p of [...(res.data.topCpuProcesses || []), ...(res.data.topMemProcesses || [])]) {
            if (!seen.has(p.pid)) seen.set(p.pid, p);
          }
          processes.value = [...seen.values()];
        } else if (res.message) toast.error(res.message);
      } catch (err) {
        toast.error('加载进程列表失败: ' + err.message);
      } finally { loading.value = false; }
    }

    async function openProcess(p) {
      selectedPid.value = p.pid;
      detail.value = null;
      detailLoading.value = true;
      niceInput.value = 0;
      try {
        const res = await http(API.services.processDetail(p.pid), { params: { scope: effectiveScope.value }, suppressErrorToast: true });
        if (res.ok && res.data) detail.value = res.data;
        else toast.error(res.message || '读取进程详情失败');
      } catch (err) {
        toast.error('读取进程详情异常: ' + err.message);
      } finally { detailLoading.value = false; }
    }

    function closeDetail() {
      selectedPid.value = null;
      detail.value = null;
      detailLoading.value = false;
    }

    function openSignalConfirm(signal) {
      if (!detail.value || actionsDisabled.value) return;
      pendingSignal.value = signal;
      dangerAction.value = 'process.signal';
      dangerTitle.value = signal === 'SIGKILL' ? '确认强制终止进程 (SIGKILL)' : `确认发送信号 ${signal}`;
      dangerParams.value = { signal };
      showDanger.value = true;
    }

    function openReniceConfirm() {
      if (!detail.value || actionsDisabled.value) return;
      const nice = Number(niceInput.value);
      if (!Number.isInteger(nice) || nice < -20 || nice > 19) { toast.error('nice 值必须为 -20 ~ 19 的整数'); return; }
      pendingNice.value = nice;
      dangerAction.value = 'process.renice';
      dangerTitle.value = '确认调整进程优先级 (renice)';
      dangerParams.value = { nice };
      showDanger.value = true;
    }

    async function onDangerConfirm(confirm) {
      showDanger.value = false;
      const pid = currentPid.value;
      if (!pid) return;
      try {
        if (dangerAction.value === 'process.signal') {
          const res = await http(API.services.processSignal(pid), {
            method: 'POST',
            params: { scope: effectiveScope.value },
            body: { signal: pendingSignal.value, confirmToken: confirm.confirmToken, typedTarget: confirm.typedTarget },
          });
          if (res.ok && res.data?.success) {
            toast.success(res.data.message || `已向进程 ${pid} 发送 ${pendingSignal.value}`);
            closeDetail();
            await loadProcesses();
          } else toast.error(res.data?.message || res.message || '发送进程信号失败');
        } else if (dangerAction.value === 'process.renice') {
          const res = await http(API.services.processRenice(pid), { method: 'POST', params: { scope: effectiveScope.value }, body: { nice: pendingNice.value } });
          if (res.ok && res.data?.success) {
            toast.success(res.data.message || `进程 ${pid} 优先级已调整`);
            if (detail.value) detail.value = { ...detail.value };
          } else toast.error(res.data?.message || res.message || '调整进程优先级失败');
        }
      } catch (err) {
        toast.error('进程操作异常: ' + err.message);
      }
    }

    function formatPercent(value) {
      return Number(value || 0).toFixed(1) + '%';
    }

    onMounted(() => loadProcesses());
    watch(() => props.targetScope, () => {
      closeDetail();
      loadProcesses();
    });

    return {
      PROCESS_SORTS, loading, processes, keyword, sort, selectedPid, detail, detailLoading,
      niceInput, showDanger, dangerAction, dangerTitle, dangerParams, pendingSignal, pendingNice,
      effectiveScope,
      filteredProcesses, currentPid, actionsDisabled,
      loadProcesses, openProcess, closeDetail, openSignalConfirm, openReniceConfirm, onDangerConfirm,
      formatBytes, usageColor, formatPercent,
      closeDanger: () => { showDanger.value = false; },
    };
  },
  template: `
    <div class="flex flex-col gap-3">
      <div class="panel p-3 flex flex-col gap-2.5">
        <div class="flex flex-col sm:flex-row sm:items-center gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <AppIcon name="activity" :size="16" />
            <span class="text-sm font-medium text-fg-secondary">实时进程</span>
            <span class="text-xs text-fg-muted">({{ filteredProcesses.length }})</span>
          </div>
          <input v-model="keyword" type="search" class="input w-full sm:w-56" placeholder="搜索进程名或 PID…" aria-label="搜索进程" />
          <button type="button" class="btn sm:ml-auto" :disabled="loading" @click="loadProcesses()"><AppIcon name="refresh" :size="14" /> 刷新列表</button>
        </div>
        <div class="flex flex-wrap gap-1.5">
          <button v-for="s in PROCESS_SORTS" :key="s.value" type="button" class="btn" :class="sort === s.value ? 'btn-primary' : ''" @click="sort = s.value">{{ s.label }}</button>
        </div>
        <div v-if="loading" class="text-xs text-fg-muted py-6 text-center">正在读取进程列表...</div>
        <div v-else-if="filteredProcesses.length === 0" class="text-xs text-fg-muted py-6 text-center">暂无匹配进程</div>
        <div v-else class="flex flex-col gap-1 max-h-[26rem] overflow-y-auto list-viewport">
          <div v-for="p in filteredProcesses" :key="p.pid" class="flex items-center gap-2 rounded px-2 py-1.5 border-b border-line-subtle/40 hover:bg-surface-2/60 cursor-pointer" @click="openProcess(p)">
            <span class="flex-1 min-w-0 truncate text-xs text-fg-primary" :title="p.name">{{ p.name }} <span class="text-fg-muted font-mono">({{ p.pid }})</span></span>
            <span class="font-mono text-xs shrink-0" :class="usageColor(p.cpuPercent).text">{{ formatPercent(p.cpuPercent) }}</span>
            <span class="font-mono text-xs text-action-soft shrink-0 hidden sm:inline">{{ formatBytes(p.memBytes) }}</span>
            <span class="text-xs text-fg-muted shrink-0">详情</span>
          </div>
        </div>
      </div>

      <div v-if="selectedPid !== null" class="fixed inset-0 z-modal flex justify-end bg-scrim-strong backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="进程详情与管控" @click.self="closeDetail()">
        <div class="panel w-full max-w-lg h-full max-h-[90vh] flex flex-col border-action/40 shadow-2xl">
          <div class="p-3.5 border-b border-line-subtle/50 flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 min-w-0">
              <AppIcon class="text-action-soft" name="activity" :size="16" />
              <span class="font-display font-semibold text-fg-primary text-sm truncate">进程 {{ detail?.name || '#' + selectedPid }} ({{ selectedPid }})</span>
            </div>
            <button type="button" class="btn" @click="closeDetail()"><AppIcon name="close" :size="14" /> 关闭</button>
          </div>
          <div class="p-3.5 flex-1 overflow-y-auto modal-list-viewport flex flex-col gap-3">
            <div v-if="detailLoading" class="text-xs text-action text-center py-8">正在读取 /proc 详情...</div>
            <template v-else-if="detail">
              <div v-if="detail.protected || detail.isKernelThread" class="panel p-2.5 border-warning/50 bg-warning/10 text-warning text-xs break-words">
                受保护进程：{{ detail.protectionReason || '内核线程或系统关键进程禁止操作' }}
              </div>
              <div class="panel p-2.5 grid grid-cols-1 gap-1 text-xs">
                <div class="flex gap-2 min-w-0"><span class="text-fg-muted w-20 shrink-0">用户</span><span class="font-mono text-fg-primary break-all min-w-0">{{ detail.user || '-' }}</span></div>
                <div class="flex gap-2 min-w-0"><span class="text-fg-muted w-20 shrink-0">状态</span><span class="font-mono text-fg-primary break-all min-w-0">{{ detail.state || '-' }}</span></div>
                <div class="flex gap-2 min-w-0"><span class="text-fg-muted w-20 shrink-0">父进程</span><span class="font-mono text-fg-primary break-all min-w-0">{{ detail.parentPid }}</span></div>
                <div class="flex gap-2 min-w-0"><span class="text-fg-muted w-20 shrink-0">内存</span><span class="font-mono text-action-soft break-all min-w-0">RSS {{ formatBytes(detail.rssBytes) }} / VM {{ formatBytes(detail.vmSizeBytes) }}</span></div>
                <div class="flex gap-2 min-w-0"><span class="text-fg-muted w-20 shrink-0">Cmdline</span><span class="font-mono text-fg-secondary break-all min-w-0">{{ detail.commandLine || '-' }}</span></div>
                <div class="flex gap-2 min-w-0"><span class="text-fg-muted w-20 shrink-0">CWD</span><span class="font-mono text-fg-secondary break-all min-w-0">{{ detail.cwd || '-' }}</span></div>
                <div class="flex gap-2 min-w-0"><span class="text-fg-muted w-20 shrink-0">Exe</span><span class="font-mono text-fg-secondary break-all min-w-0">{{ detail.exe || '-' }}</span></div>
              </div>
              <div class="panel p-2.5 flex flex-col gap-1.5">
                <div class="text-xs font-medium text-fg-secondary">打开文件 (FD {{ detail.openFiles?.length || 0 }})</div>
                <div v-if="!detail.openFiles || detail.openFiles.length === 0" class="text-xs text-fg-muted">未读取到打开文件</div>
                <div v-else class="flex flex-col gap-1 max-h-40 overflow-y-auto modal-list-viewport">
                  <div v-for="f in detail.openFiles" :key="f.fd" class="flex gap-2 text-xs min-w-0">
                    <span class="font-mono text-fg-muted w-10 shrink-0">{{ f.fd }}</span>
                    <span class="font-mono text-fg-secondary break-all min-w-0">{{ f.target || f.type || '-' }}</span>
                  </div>
                </div>
              </div>
              <div class="panel p-2.5 flex flex-col gap-2">
                <div class="text-xs font-medium text-fg-secondary">发送信号（高危，需二次确认）</div>
                <div class="flex flex-wrap gap-1.5">
                  <button type="button" class="btn" :disabled="actionsDisabled" @click="openSignalConfirm('SIGTERM')">SIGTERM</button>
                  <button type="button" class="btn" :disabled="actionsDisabled" @click="openSignalConfirm('SIGHUP')">SIGHUP</button>
                  <button type="button" class="btn btn-danger" :disabled="actionsDisabled" @click="openSignalConfirm('SIGKILL')">SIGKILL</button>
                </div>
                <div class="flex items-end gap-2">
                  <label class="flex flex-col gap-1 text-xs text-fg-secondary flex-1 min-w-0">
                    <span>调整 nice 值 (-20 ~ 19)</span>
                    <input v-model="niceInput" type="number" min="-20" max="19" class="input font-mono w-full" :disabled="actionsDisabled" />
                  </label>
                  <button type="button" class="btn" :disabled="actionsDisabled" @click="openReniceConfirm()">应用 renice</button>
                </div>
              </div>
            </template>
            <div v-else class="panel p-3 border-danger/50 text-danger text-xs">进程已退出或无法读取详情。</div>
          </div>
        </div>
      </div>

      <DangerConfirmModal
        :open="showDanger"
        :scope="effectiveScope"
        :action="dangerAction"
        :target="String(currentPid || '')"
        :params="dangerParams"
        :title="dangerTitle"
        @close="closeDanger()"
        @confirm="onDangerConfirm"
      />
    </div>
  `,
});
