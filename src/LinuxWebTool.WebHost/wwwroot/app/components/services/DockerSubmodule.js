import { defineComponent, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import DockerPrunePanel from './DockerPrunePanel.js';
import DockerExecModal from './DockerExecModal.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'DockerSubmodule',
  components: { AppIcon, DockerPrunePanel, DockerExecModal },
  props: { env: { type: Object, default: () => ({}) } },
  setup() {
    const router = useRouter();
    const activeTab = ref('containers'); // containers | images | prune
    const loading = ref(false);
    const containers = ref([]);
    const images = ref([]);

    // 日志与命令弹窗
    const showLogsModal = ref(false);
    const logsContainerId = ref('');
    const logsContent = ref('');
    const logsLoading = ref(false);
    const showExecModal = ref(false);
    const execContainer = ref(null);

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

    function formatBytes(bytes) {
      if (!bytes || bytes === 0) return '0 B';
      const k = 1024, sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return (bytes / Math.pow(k, i)).toFixed(1) + ' ' + sizes[i];
    }

    function formatPorts(ports) {
      if (!ports || ports.length === 0) return '-';
      return ports.map(p => (p.publicPort ? `${p.publicPort}->${p.privatePort}/${p.type || 'tcp'}` : `${p.privatePort}/${p.type || 'tcp'}`)).join(', ');
    }

    onMounted(() => loadContainers());

    return {
      activeTab, loading, containers, images,
      showLogsModal, logsContainerId, logsContent, logsLoading,
      showExecModal, execContainer,
      loadContainers, loadImages, onPruned, refreshCurrentTab,
      executeContainerAction, viewLogs, closeLogs: () => { showLogsModal.value = false; },
      openContainerTerminal, openContainerFiles, openContainerExec,
      formatBytes, formatPorts,
    };
  },
  template: `
    <div class="flex flex-col gap-3">
      <!-- 二级 Tab: 容器管理 vs 本地镜像 vs 存储与空间清理 -->
      <div class="flex items-center justify-between border-b border-line-subtle/50 pb-2">
        <div class="flex items-center gap-2">
          <button
            type="button"
            class="nav-link py-1 px-3 text-xs"
            :class="activeTab === 'containers' ? '!border-action-hover text-action-soft bg-surface-1 font-medium' : '!border-transparent text-fg-secondary hover:text-fg-primary'"
            @click="activeTab = 'containers'; loadContainers()"
          ><AppIcon name="box" :size="14" /> 容器列表 ({{ containers.length }})</button>
          <button
            type="button"
            class="nav-link py-1 px-3 text-xs"
            :class="activeTab === 'images' ? '!border-action-hover text-action-soft bg-surface-1 font-medium' : '!border-transparent text-fg-secondary hover:text-fg-primary'"
            @click="activeTab = 'images'; loadImages()"
          ><AppIcon name="package" :size="14" /> 本地镜像 ({{ images.length }})</button>
          <button
            type="button"
            class="nav-link py-1 px-3 text-xs"
            :class="activeTab === 'prune' ? '!border-action-hover text-action-soft bg-surface-1 font-medium' : '!border-transparent text-fg-secondary hover:text-fg-primary'"
            @click="activeTab = 'prune'"
          ><AppIcon name="trash" :size="14" /> 存储与清理</button>
        </div>
        <button
          v-if="activeTab !== 'prune'"
          type="button"
          class="btn btn-xs hover:border-action/40"
          :disabled="loading"
          @click="refreshCurrentTab()"
        ><AppIcon name="refresh" :size="14" /> 刷新数据</button>
      </div>

      <!-- 1. 容器列表视图 -->
      <div v-if="activeTab === 'containers'">
        <div v-if="loading" class="panel p-8 text-center text-fg-muted text-xs">正在加载 Docker 容器状态...</div>
        <div v-else-if="containers.length === 0" class="panel p-8 text-center text-fg-muted text-xs">暂未发现任何 Docker 容器。可检查 Docker Daemon 或启动新容器。</div>
        <div v-else class="panel overflow-x-auto list-viewport">
          <table class="data-table min-w-[56rem]">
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
              <tr v-for="c in containers" :key="c.id">
                <td class="font-mono text-xs font-semibold text-fg-primary">
                  <div class="flex items-center gap-2">
                    <span class="w-2 h-2 rounded-full shrink-0" :class="c.state === 'running' ? 'bg-success animate-pulse' : 'bg-surface-3'"></span>
                    <span class="truncate max-w-[14rem]" :title="c.names?.join(', ') || c.id">{{ c.names?.[0] || c.id.slice(0, 12) }}</span>
                  </div>
                </td>
                <td class="text-xs text-fg-secondary truncate max-w-[12rem]" :title="c.image">{{ c.image }}</td>
                <td>
                  <span class="badge text-xs" :class="c.state === 'running' ? 'border-success/50 text-success bg-success/10' : 'border-line-strong text-fg-muted'">
                    {{ c.status || c.state }}
                  </span>
                </td>
                <td class="text-xs font-mono text-action-soft truncate max-w-[12rem]" :title="formatPorts(c.ports)">{{ formatPorts(c.ports) }}</td>
                <td class="text-right whitespace-nowrap">
                  <div class="inline-flex items-center gap-1">
                    <button v-if="c.state === 'running'" type="button" class="btn btn-xs border-action/40 text-action-soft hover:bg-action/20" @click="openContainerTerminal(c)" title="打开容器交互式 PTY 终端"><AppIcon name="terminal" :size="14" /> 终端</button>
                    <button type="button" class="btn btn-xs hover:border-action/40" @click="openContainerFiles(c)" title="浏览与管理容器根文件系统"><AppIcon name="folder" :size="14" /> 文件</button>
                    <button v-if="c.state === 'running'" type="button" class="btn btn-xs hover:border-action/40 text-warning" @click="openContainerExec(c)" title="快速执行单次命令"><AppIcon name="zap" :size="14" /> 命令</button>
                    <button v-if="c.state !== 'running'" type="button" class="btn btn-xs border-success/40 text-success hover:bg-success/20" @click="executeContainerAction(c.id, 1, '启动')">启动</button>
                    <button v-else type="button" class="btn btn-xs border-danger/40 text-danger hover:bg-danger/20" @click="executeContainerAction(c.id, 2, '停止')">停止</button>
                    <button type="button" class="btn btn-xs hover:border-action/40" @click="executeContainerAction(c.id, 3, '重启')">重启</button>
                    <button type="button" class="btn btn-xs" @click="viewLogs(c.id)" title="查看容器日志">日志</button>
                    <button type="button" class="btn btn-xs btn-danger" @click="executeContainerAction(c.id, 7, '删除')">删除</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 2. 本地镜像视图 -->
      <div v-else-if="activeTab === 'images'">
        <div v-if="loading" class="panel p-8 text-center text-fg-muted text-xs">正在加载 Docker 镜像...</div>
        <div v-else-if="images.length === 0" class="panel p-8 text-center text-fg-muted text-xs">未检索到本地 Docker 镜像。</div>
        <div v-else class="panel overflow-x-auto list-viewport">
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
      </div>

      <!-- 3. 存储与空间清理视图 -->
      <div v-else-if="activeTab === 'prune'">
        <DockerPrunePanel :format-bytes="formatBytes" @pruned="onPruned" />
      </div>

      <!-- 4. 容器日志弹窗 -->
      <div v-if="showLogsModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="容器实时日志" @click.self="closeLogs()">
        <div class="panel max-w-4xl w-full max-h-[85vh] flex flex-col border-action/40 shadow-2xl">
          <div class="p-3.5 border-b border-line-subtle/50 flex items-center justify-between">
            <span class="font-display font-semibold text-fg-primary text-sm">容器实时日志 ({{ logsContainerId.slice(0, 12) }})</span>
            <button type="button" class="btn btn-xs" @click="closeLogs()"><AppIcon name="close" :size="14" /> 关闭</button>
          </div>
          <div class="p-4 flex-1 overflow-auto bg-surface-sunken">
            <pre class="font-mono text-xs text-fg-secondary whitespace-pre-wrap leading-relaxed select-text">{{ logsContent }}</pre>
          </div>
          <div class="p-3 border-t border-line-subtle/50 flex justify-end gap-2">
            <button type="button" class="btn btn-xs" :disabled="logsLoading" @click="viewLogs(logsContainerId)"><AppIcon name="refresh" :size="14" /> 重新拉取</button>
            <button type="button" class="btn btn-xs btn-primary" @click="closeLogs()">完成</button>
          </div>
        </div>
      </div>

      <!-- 5. 快速命令执行弹窗 -->
      <DockerExecModal
        :visible="showExecModal"
        :container="execContainer"
        @close="showExecModal = false"
      />
    </div>
  `,
});
