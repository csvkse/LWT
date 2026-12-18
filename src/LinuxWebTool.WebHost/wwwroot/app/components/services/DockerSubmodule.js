import { computed, defineComponent, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import { openSheet } from '../../store/sheet.js';
import DockerPrunePanel from './DockerPrunePanel.js';
import DockerExecModal from './DockerExecModal.js';
import DockerManageModal from './DockerManageModal.js';
import DockerLogsModal from './DockerLogsModal.js';
import DockerScanBar from './DockerScanBar.js';
import AppIcon from '../AppIcon.js';
import { formatBytes, formatContainerState, formatPortsText, formatUniquePorts } from './dockerFormatters.js';

export default defineComponent({
  name: 'DockerSubmodule',
  components: { AppIcon, DockerPrunePanel, DockerExecModal, DockerManageModal, DockerLogsModal, DockerScanBar },
  props: { env: { type: Object, default: () => ({}) } },
  setup() {
    const router = useRouter();
    const activeTab = ref('containers'); // containers | images | prune
    const loading = ref(false);
    const containers = ref([]);
    const searchQuery = ref('');
    const stateFilter = ref('all'); // all | running | stopped
    const expandedPorts = reactive({});
    const images = ref([]);
    const updateReport = ref(null);
    const scanLoading = ref(false);
    const scheduleSaving = ref(false);
    const schedule = ref({ enabled: true, dailyTime: '03:30' });
    const manageInitialTab = ref('resources');

    // 日志与命令弹窗
    const showLogsModal = ref(false);
    const logsContainerId = ref('');
    const logsContent = ref('');
    const logsLoading = ref(false);
    const showExecModal = ref(false);
    const execContainer = ref(null);
    const showManageModal = ref(false);
    const manageContainer = ref(null);

    async function loadContainers() {
      loading.value = true;
      try {
        const res = await http(API.services.dockerContainers(true));
        if (res.ok && res.data) containers.value = res.data;
        else toast.error(res.message || '加载容器列表失败');
      } catch (err) {
        toast.error('请求失败: ' + err.message);
      } finally {
        loading.value = false;
      }
    }

    async function loadImages() {
      loading.value = true;
      try {
        const res = await http(API.services.dockerImages);
        if (res.ok && res.data) images.value = res.data;
        else toast.error(res.message || '加载镜像列表失败');
      } catch (err) {
        toast.error('请求失败: ' + err.message);
      } finally {
        loading.value = false;
      }
    }

    function applyUpdateReport(report) {
      if (!report) return;
      updateReport.value = report;
      if (report.schedule) schedule.value = { enabled: report.schedule.enabled !== false, dailyTime: report.schedule.dailyTime || '03:30' };
    }
    async function loadImageUpdates() {
      try { const res = await http(API.services.dockerImageUpdates); if (res.ok && res.data) applyUpdateReport(res.data); } catch { /* 非阻塞 */ }
    }
    async function scanImageUpdates() {
      if (scanLoading.value) return;
      scanLoading.value = true;
      try {
        const res = await http(API.services.dockerImageUpdateScan, { method: 'POST', body: {} });
        if (res.ok && res.data) {
          applyUpdateReport(res.data);
          if (res.data.error) toast.warning(res.data.error);
          else toast.success(`镜像扫描完成：可升级 ${res.data.updateAvailableCount || 0} 个`);
        } else toast.error(res.message || '触发镜像更新扫描失败');
      } catch (err) { toast.error('镜像扫描异常: ' + err.message); } finally { scanLoading.value = false; }
    }
    async function saveSchedule() {
      if (scheduleSaving.value) return;
      scheduleSaving.value = true;
      try {
        const res = await http(API.services.dockerImageUpdateSchedule, { method: 'PUT', body: { enabled: Boolean(schedule.value.enabled), dailyTime: schedule.value.dailyTime || '03:30' } });
        if (res.ok && res.data) {
          schedule.value = { enabled: res.data.enabled !== false, dailyTime: res.data.dailyTime || '03:30' };
          await loadImageUpdates();
          toast.success('每日镜像扫描计划已保存');
        } else toast.error(res.message || '保存扫描计划失败');
      } catch (err) { toast.error('保存扫描计划异常: ' + err.message); } finally { scheduleSaving.value = false; }
    }
    function hasImageUpdate(containerId) {
      return (updateReport.value?.items || []).some((i) => i.containerId === containerId && i.status === 'UpdateAvailable');
    }
    function formatCheckTime(value) {
      if (!value) return '尚未扫描';
      const d = new Date(value);
      return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
    }

    function onPruned() {
      loadContainers();
      loadImages();
    }

    function refreshCurrentTab() {
      if (activeTab.value === 'containers') loadContainers();
      else if (activeTab.value === 'images') loadImages();
    }

    async function executeContainerAction(containerId, actionCode, actionDesc) {
      try {
        const res = await http(API.services.dockerAction, {
          method: 'POST',
          body: { containerId, action: actionCode, removeVolumes: false, force: actionCode === 7 },
        });
        if (res.ok && res.data?.success) {
          toast.success(`容器 ${actionDesc} 成功`);
          await loadContainers();
        } else {
          toast.error(res.data?.message || res.message || `${actionDesc} 失败`);
        }
      } catch (err) {
        toast.error(`操作异常: ${err.message}`);
      }
    }

    async function viewLogs(containerId) {
      logsContainerId.value = containerId;
      logsContent.value = '正在拉取容器日志...';
      logsLoading.value = true;
      showLogsModal.value = true;
      try {
        const res = await http(API.services.dockerLogs(containerId, 200));
        logsContent.value = (res.ok && res.data?.logs) ? (res.data.logs || '暂无日志输出') : ('拉取日志失败: ' + (res.message || '未知异常'));
      } catch (err) {
        logsContent.value = '拉取日志异常: ' + err.message;
      } finally {
        logsLoading.value = false;
      }
    }

    function openContainerTerminal(c) {
      const name = c.names?.[0]?.replace(/^\//, '') || c.id.slice(0, 12);
      router.push({ path: '/terminal', query: { target: 'docker:' + c.id, name, open: Date.now().toString(36) } });
    }

    function openContainerFiles(c) {
      const name = c.names?.[0]?.replace(/^\//, '') || c.id.slice(0, 12);
      router.push({ path: '/files', query: { target: 'docker:' + c.id, name, path: '/' } });
    }

    function openContainerExec(c) {
      execContainer.value = c;
      showExecModal.value = true;
    }

    function openContainerManage(c) {
      manageInitialTab.value = 'resources'; manageContainer.value = c; showManageModal.value = true;
    }
    function openContainerUpgrade(c) {
      manageInitialTab.value = 'upgrade'; manageContainer.value = c; showManageModal.value = true;
    }

    function onContainerUpdated() {
      loadContainers();
    }

    const filteredContainers = computed(() => {
      const q = searchQuery.value.trim().toLowerCase();
      return containers.value.filter((c) => {
        const running = c.state === 'running';
        if (stateFilter.value === 'running' && !running) return false;
        if (stateFilter.value === 'stopped' && running) return false;
        if (!q) return true;
        return [c.names?.join(' '), c.image, c.id, c.status].some((v) => String(v || '').toLowerCase().includes(q));
      });
    });

    function togglePorts(id) { expandedPorts[id] = !expandedPorts[id]; }

    function openContainerMore(c) {
      const title = c.names?.[0]?.replace(/^\//, '') || c.id.slice(0, 12);
      const running = c.state === 'running';
      const actions = [
        { label: '浏览文件', icon: 'folder', onSelect: () => openContainerFiles(c) },
        { label: '配置 / 升级镜像', icon: 'settings', onSelect: () => openContainerManage(c) },
        ...(running ? [{ label: '快速执行命令', icon: 'zap', onSelect: () => openContainerExec(c) }] : []),
        { label: '重启容器', icon: 'refresh', onSelect: () => executeContainerAction(c.id, 3, '重启') },
        { label: '删除容器', icon: 'trash', danger: true, onSelect: () => executeContainerAction(c.id, 7, '删除') },
      ];
      openSheet({ title: `容器操作 · ${title}`, message: c.image || '', actions });
    }

    onMounted(() => { loadContainers(); loadImageUpdates(); });

    return {
      activeTab, loading, containers, filteredContainers, searchQuery, stateFilter, expandedPorts, togglePorts, images, updateReport, scanLoading, scheduleSaving, schedule, manageInitialTab,
      showLogsModal, logsContainerId, logsContent, logsLoading, showExecModal, execContainer, showManageModal, manageContainer,
      loadContainers, loadImages, loadImageUpdates, scanImageUpdates, saveSchedule, hasImageUpdate, formatCheckTime, onPruned, refreshCurrentTab,
      executeContainerAction, viewLogs, closeLogs: () => { showLogsModal.value = false; }, openContainerTerminal, openContainerFiles, openContainerExec,
      openContainerManage, openContainerUpgrade, openContainerMore, onContainerUpdated, formatBytes, formatContainerState, formatPorts: formatPortsText, formatUniquePorts,
    };
  },
  template: `
    <div class="flex flex-col gap-3">
      <!-- 二级 Tab: 容器管理 vs 本地镜像 vs 存储与空间清理 -->
      <div class="flex items-center justify-between gap-2 border-b border-line-subtle/50 pb-2 min-w-0">
        <div class="flex items-center gap-1.5 sm:gap-2 overflow-x-auto no-scrollbar min-w-0 pb-0.5">
          <button type="button" class="nav-link py-1 px-2.5 sm:px-3 text-xs whitespace-nowrap shrink-0" :class="activeTab === 'containers' ? '!border-action-hover text-action-soft bg-surface-1 font-medium' : '!border-transparent text-fg-secondary hover:text-fg-primary'" @click="activeTab = 'containers'; loadContainers()"><AppIcon name="box" :size="14" /> 容器列表 ({{ containers.length }})</button>
          <button type="button" class="nav-link py-1 px-2.5 sm:px-3 text-xs whitespace-nowrap shrink-0" :class="activeTab === 'images' ? '!border-action-hover text-action-soft bg-surface-1 font-medium' : '!border-transparent text-fg-secondary hover:text-fg-primary'" @click="activeTab = 'images'; loadImages()"><AppIcon name="package" :size="14" /> 本地镜像 ({{ images.length }})</button>
          <button type="button" class="nav-link py-1 px-2.5 sm:px-3 text-xs whitespace-nowrap shrink-0" :class="activeTab === 'prune' ? '!border-action-hover text-action-soft bg-surface-1 font-medium' : '!border-transparent text-fg-secondary hover:text-fg-primary'" @click="activeTab = 'prune'"><AppIcon name="trash" :size="14" /> 存储与清理</button>
        </div>
        <button v-if="activeTab !== 'prune'" type="button" class="btn btn-xs hover:border-action/40 shrink-0 whitespace-nowrap" :disabled="loading" @click="refreshCurrentTab()"><AppIcon name="refresh" :size="14" /> 刷新数据</button>
      </div>

      <!-- 镜像更新扫描状态条 -->
      <DockerScanBar
        :report="updateReport"
        :scanning="scanLoading"
        :saving="scheduleSaving"
        :schedule="schedule"
        @scan="scanImageUpdates()"
        @save="saveSchedule()"
      />

      <!-- 1. 容器列表视图 -->
      <div v-if="activeTab === 'containers'" class="flex flex-col gap-2">
        <div class="panel toolbar-row" data-testid="docker-containers-filter">
          <input v-model="searchQuery" type="search" class="input min-w-0" placeholder="搜索容器名称 / 镜像…" aria-label="搜索容器" />
          <div class="flex items-center gap-1 shrink-0">
            <button v-for="opt in [{k:'all',l:'全部'},{k:'running',l:'运行'},{k:'stopped',l:'停止'}]" :key="opt.k" type="button" class="btn btn-xs hit-target whitespace-nowrap" :class="stateFilter === opt.k ? 'btn-primary' : ''" @click="stateFilter = opt.k">{{ opt.l }}</button>
          </div>
        </div>
        <div v-if="loading" class="panel p-8 text-center text-fg-muted text-xs">正在加载 Docker 容器状态...</div>
        <div v-else-if="filteredContainers.length === 0" class="panel p-8 text-center text-fg-muted text-xs">{{ searchQuery || stateFilter !== 'all' ? '无匹配的 Docker 容器。' : '暂未发现任何 Docker 容器。可检查 Docker Daemon 或启动新容器。' }}</div>
        <template v-else>
        <div class="hidden md:block panel overflow-x-auto list-viewport">
          <table class="data-table min-w-[46rem]">
            <thead>
              <tr>
                <th>容器名称</th>
                <th>镜像</th>
                <th>状态</th>
                <th>端口映射</th>
                <th class="text-right">容器操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in filteredContainers" :key="c.id">
                <td class="font-mono text-xs font-semibold text-fg-primary">
                  <div class="flex items-center gap-2">
                    <span class="w-2 h-2 rounded-full shrink-0" :class="c.state === 'running' ? 'bg-success animate-pulse' : 'bg-surface-3'"></span>
                    <span class="truncate max-w-[13rem]" :title="c.names?.join(', ') || c.id">{{ c.names?.[0] || c.id.slice(0, 12) }}</span>
                  </div>
                </td>
                <td class="text-xs text-fg-secondary truncate max-w-[11rem]" :title="c.image">
                  <span>{{ c.image }}</span>
                  <button v-if="hasImageUpdate(c.id)" type="button" class="badge text-xs ml-1 border-warning/50 text-warning bg-warning/10" @click="openContainerUpgrade(c)" title="镜像有可用更新，点击打开镜像升级">有更新</button>
                </td>
                <td>
                  <span class="badge text-xs whitespace-nowrap" :class="c.state === 'running' ? 'border-success/50 text-success bg-success/10' : 'border-line-strong text-fg-muted'">
                    {{ c.status || formatContainerState(c.state) }}
                  </span>
                </td>
                <td class="text-xs font-mono text-action-soft truncate max-w-[11rem]" :title="formatPorts(c.ports)">{{ formatPorts(c.ports) }}</td>
                <td class="text-right whitespace-nowrap">
                  <div class="inline-flex items-center gap-1">
                    <button v-if="c.state === 'running'" type="button" class="btn btn-xs border-action/40 text-action-soft hover:bg-action/20" @click="openContainerTerminal(c)" title="打开容器交互式 PTY 终端"><AppIcon name="terminal" :size="14" /> 终端</button>
                    <button v-else type="button" class="btn btn-xs hover:border-action/40" @click="openContainerFiles(c)" title="浏览容器文件系统"><AppIcon name="folder" :size="14" /> 文件</button>
                    <button type="button" class="btn btn-xs" @click="viewLogs(c.id)" title="查看容器日志">日志</button>
                    <button v-if="c.state !== 'running'" type="button" class="btn btn-xs border-success/40 text-success hover:bg-success/20" @click="executeContainerAction(c.id, 1, '启动')">启动</button>
                    <button v-else type="button" class="btn btn-xs border-danger/40 text-danger hover:bg-danger/20" @click="executeContainerAction(c.id, 2, '停止')">停止</button>
                    <button type="button" class="btn btn-xs" @click="openContainerMore(c)" title="文件、配置/升级、命令、重启、删除">更多 <AppIcon name="chevron-down" :size="12" /></button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="md:hidden flex flex-col gap-2 list-viewport" data-testid="docker-containers-mobile-list">
          <div v-for="c in filteredContainers" :key="'m-' + c.id" class="panel p-3 flex flex-col gap-2 min-w-0">
            <div class="flex items-start justify-between gap-2 min-w-0">
              <div class="flex items-center gap-2 min-w-0">
                <span class="w-2 h-2 rounded-full shrink-0" :class="c.state === 'running' ? 'bg-success animate-pulse' : 'bg-surface-3'"></span>
                <span class="font-mono text-xs font-semibold text-fg-primary truncate" :title="c.names?.join(', ') || c.id">{{ c.names?.[0] || c.id.slice(0, 12) }}</span>
              </div>
              <span class="badge text-xs shrink-0" :class="c.state === 'running' ? 'border-success/50 text-success bg-success/10' : 'border-line-strong text-fg-muted'">
                {{ formatContainerState(c.state) }}
              </span>
            </div>
            <div class="flex flex-col gap-1 text-xs min-w-0">
              <div class="flex gap-1.5 min-w-0"><span class="text-fg-muted shrink-0">镜像</span><span class="font-mono text-fg-secondary truncate min-w-0" :title="c.image">{{ c.image }}</span></div>
              <button v-if="hasImageUpdate(c.id)" type="button" class="badge text-xs self-start border-warning/50 text-warning bg-warning/10" @click="openContainerUpgrade(c)">有更新 · 点击升级镜像</button>
              <div v-if="formatUniquePorts(c.ports).length > 0" class="flex items-start gap-1.5 min-w-0">
                <span class="text-fg-muted shrink-0">端口</span>
                <div class="flex flex-wrap items-center gap-1 min-w-0">
                  <span v-for="pt in (expandedPorts[c.id] ? formatUniquePorts(c.ports) : formatUniquePorts(c.ports).slice(0, 2))" :key="pt" class="font-mono text-action-soft">{{ pt }}</span>
                  <button v-if="formatUniquePorts(c.ports).length > 2" type="button" class="text-fg-muted underline whitespace-nowrap" @click="togglePorts(c.id)">
                    {{ expandedPorts[c.id] ? '收起' : '+' + (formatUniquePorts(c.ports).length - 2) + ' 个端口' }}
                  </button>
                </div>
              </div>
              <div v-if="c.status" class="text-fg-muted break-words">{{ c.status }}</div>
            </div>
            <div class="flex items-stretch gap-1.5">
              <button v-if="c.state === 'running'" type="button" class="btn btn-xs hit-target flex-1 min-w-0 border-action/40 text-action-soft" @click="openContainerTerminal(c)"><AppIcon name="terminal" :size="14" /> 终端</button>
              <button v-else type="button" class="btn btn-xs hit-target flex-1 min-w-0" @click="openContainerFiles(c)"><AppIcon name="folder" :size="14" /> 文件</button>
              <button type="button" class="btn btn-xs hit-target flex-1 min-w-0" @click="viewLogs(c.id)">日志</button>
              <button v-if="c.state !== 'running'" type="button" class="btn btn-xs hit-target flex-1 min-w-0 border-success/40 text-success" @click="executeContainerAction(c.id, 1, '启动')">启动</button>
              <button v-else type="button" class="btn btn-xs hit-target flex-1 min-w-0 border-danger/40 text-danger" @click="executeContainerAction(c.id, 2, '停止')">停止</button>
              <button type="button" class="btn btn-xs hit-target shrink-0" @click="openContainerMore(c)">更多</button>
            </div>
          </div>
        </div>
        </template>
      </div>

      <!-- 2. 本地镜像视图 -->
      <div v-else-if="activeTab === 'images'">
        <div v-if="loading" class="panel p-8 text-center text-fg-muted text-xs">正在加载 Docker 镜像...</div>
        <div v-else-if="images.length === 0" class="panel p-8 text-center text-fg-muted text-xs">未检索到本地 Docker 镜像。</div>
        <template v-else>
        <div class="hidden md:block panel overflow-x-auto list-viewport">
          <table class="data-table min-w-[40rem]">
            <thead>
              <tr>
                <th>镜像标签 (RepoTags)</th>
                <th>镜像 ID</th>
                <th>大小</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="img in images" :key="img.id">
                <td class="font-mono text-xs font-medium text-action-soft">{{ img.repoTags?.join(', ') || '<none>' }}</td>
                <td class="font-mono text-xs text-fg-secondary">{{ img.id.replace('sha256:', '').slice(0, 12) }}</td>
                <td class="text-xs text-fg-secondary">{{ formatBytes(img.size) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="md:hidden flex flex-col gap-2 list-viewport" data-testid="docker-images-mobile-list">
          <div v-for="img in images" :key="'m-' + img.id" class="panel p-3 flex flex-col gap-1.5 min-w-0">
            <div class="font-mono text-xs font-medium text-action-soft break-all">{{ img.repoTags?.join(', ') || '<none>' }}</div>
            <div class="flex items-center justify-between gap-2 text-xs text-fg-secondary">
              <span class="font-mono truncate min-w-0" :title="img.id">{{ img.id.replace('sha256:', '').slice(0, 12) }}</span>
              <span class="font-mono shrink-0">{{ formatBytes(img.size) }}</span>
            </div>
          </div>
        </div>
        </template>
      </div>

      <!-- 3. 存储与空间清理视图 -->
      <div v-else-if="activeTab === 'prune'">
        <DockerPrunePanel :format-bytes="formatBytes" @pruned="onPruned" />
      </div>

      <!-- 4. 容器日志弹窗 -->
      <DockerLogsModal :open="showLogsModal" :container-id="logsContainerId" :content="logsContent" :loading="logsLoading" @close="closeLogs()" @refresh="viewLogs(logsContainerId)" />

      <!-- 5. 快速命令执行弹窗 -->
      <DockerExecModal
        :visible="showExecModal"
        :container="execContainer"
        @close="showExecModal = false"
      />

      <DockerManageModal
        :open="showManageModal"
        :container="manageContainer"
        :initial-tab="manageInitialTab"
        @close="showManageModal = false"
        @updated="onContainerUpdated"
      />
    </div>
  `,
});
