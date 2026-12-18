import { computed, defineComponent, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import DangerConfirmModal from './DangerConfirmModal.js';

const MB = 1024 * 1024;
const TABS = [
  { key: 'resources', label: '硬件限额（热更新）' },
  { key: 'params', label: '动态参数（安全重建）' },
  { key: 'upgrade', label: '镜像升级' },
];

function parseOptionalNumber(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : NaN;
}
function toMb(bytes) {
  if (bytes > 0) return String(Math.round(bytes / MB));
  return bytes === 0 ? '0' : '';
}
function toCores(nanoCpus) {
  if (!nanoCpus || nanoCpus <= 0) return '';
  return String(Number((nanoCpus / 1e9).toFixed(2)));
}

export default defineComponent({
  name: 'DockerManageModal',
  components: { AppIcon, DangerConfirmModal },
  props: {
    open: { type: Boolean, default: false },
    container: { type: Object, default: null },
    initialTab: { type: String, default: 'resources' },
  },
  emits: ['close', 'updated'],
  setup(props, { emit }) {
    const activeTab = ref('resources');
    const loading = ref(false);
    const error = ref('');
    const detail = ref(null);
    const executing = ref(false);
    const savingResources = ref(false);
    const feedback = ref(null);
    const resources = ref({ cpuCores: '', memoryMb: '', swapMb: '', pidsLimit: '', restartPolicy: 'no', maxRetry: 0 });
    const envs = ref([]);
    const ports = ref([]);
    const binds = ref([]);
    const networkMode = ref('');
    const image = ref('');
    const privileged = ref(false);
    const showDanger = ref(false);
    const dangerAction = ref('');
    const dangerTitle = ref('');
    const dangerParams = ref({});
    const pendingPayload = ref(null);
    const isSelf = computed(() => detail.value?.isSelfContainer === true);
    const containerId = computed(() => detail.value?.id || props.container?.id || '');

    function hydrate(data) {
      resources.value = {
        cpuCores: toCores(data.nanoCpus),
        memoryMb: toMb(data.memoryBytes),
        swapMb: data.memorySwapBytes === -1 ? '-1' : toMb(data.memorySwapBytes),
        pidsLimit: data.pidsLimit ?? '',
        restartPolicy: data.restartPolicy?.name || 'no',
        maxRetry: data.restartPolicy?.maximumRetryCount || 0,
      };
      envs.value = (data.env || []).map((e) => ({
        name: e.name || '', value: e.isSensitive ? '' : (e.value || ''), isSensitive: !!e.isSensitive, reveal: false,
      }));
      ports.value = (data.portBindings || []).map((p) => ({
        containerPort: p.containerPort, protocol: p.protocol || 'tcp', hostPort: p.hostPort || '', hostIp: p.hostIp || '',
      }));
      binds.value = (data.binds || []).slice();
      networkMode.value = data.networkMode || '';
      image.value = data.image || '';
      privileged.value = !!data.privileged;
    }

    async function loadInspect() {
      activeTab.value = TABS.some((t) => t.key === props.initialTab) ? props.initialTab : 'resources';
      loading.value = false;
      error.value = '';
      detail.value = null;
      feedback.value = null;
      executing.value = false;
      showDanger.value = false;
      const id = props.container?.id;
      if (!id) { error.value = '缺少容器标识'; return; }
      loading.value = true;
      try {
        const res = await http(API.services.dockerInspect(id), { suppressErrorToast: true });
        if (res.ok && res.data) { detail.value = res.data; hydrate(res.data); }
        else error.value = res.message || '读取容器配置失败';
      } catch (err) {
        error.value = '读取容器配置异常: ' + err.message;
      } finally { loading.value = false; }
    }

    function addEnv() { envs.value.push({ name: '', value: '', isSensitive: false, reveal: false }); }
    function removeEnv(index) { envs.value.splice(index, 1); }
    function addPort() { ports.value.push({ containerPort: '', protocol: 'tcp', hostPort: '', hostIp: '' }); }
    function removePort(index) { ports.value.splice(index, 1); }
    function addBind() { binds.value.push(''); }
    function removeBind(index) { binds.value.splice(index, 1); }

    async function saveResources() {
      if (!containerId.value || savingResources.value) return;
      const r = resources.value;
      const cpu = parseOptionalNumber(r.cpuCores);
      const mem = parseOptionalNumber(r.memoryMb);
      const swap = parseOptionalNumber(r.swapMb);
      const pids = parseOptionalNumber(r.pidsLimit);
      if ([cpu, mem, swap, pids].some((n) => Number.isNaN(n))) { toast.error('请输入有效的数字参数'); return; }
      const body = {
        containerId: containerId.value,
        restartPolicy: { name: r.restartPolicy || 'no', maximumRetryCount: Math.max(0, Number(r.maxRetry) || 0) },
      };
      if (cpu !== null) body.nanoCpus = Math.round(cpu * 1e9);
      if (mem !== null) body.memoryBytes = Math.round(mem * MB);
      if (swap !== null) body.memorySwapBytes = swap === -1 ? -1 : Math.round(swap * MB);
      if (pids !== null) body.pidsLimit = Math.round(pids);
      savingResources.value = true;
      feedback.value = null;
      try {
        const res = await http(API.services.dockerResources(containerId.value), { method: 'POST', body, suppressErrorToast: true });
        if (res.ok && res.data?.success !== false) {
          const msg = res.data?.message || '硬件限额已在线热更新（未重启）';
          feedback.value = { type: 'success', text: msg };
          toast.success(msg);
        } else toast.error(res.data?.message || res.message || '更新硬件限额失败');
      } catch (err) {
        toast.error('更新硬件限额异常: ' + err.message);
      } finally { savingResources.value = false; }
    }

    function buildRecreatePayload() {
      const d = detail.value || {};
      return {
        image: image.value.trim() || d.image || '',
        env: envs.value.filter((e) => e.name.trim()).map((e) => ({ name: e.name.trim(), value: e.value || '', isSensitive: !!e.isSensitive })),
        portBindings: ports.value.filter((p) => Number(p.containerPort) > 0).map((p) => ({
          containerPort: Number(p.containerPort), protocol: String(p.protocol || 'tcp').trim().toLowerCase(),
          hostPort: String(p.hostPort || '').trim(), hostIp: String(p.hostIp || '').trim(),
        })),
        binds: binds.value.map((b) => String(b || '').trim()).filter(Boolean),
        networkMode: networkMode.value.trim(),
        restartPolicy: { name: resources.value.restartPolicy || 'no', maximumRetryCount: Math.max(0, Number(resources.value.maxRetry) || 0) },
        privileged: !!privileged.value,
        devices: (d.devices || []).map((x) => ({
          pathOnHost: x.pathOnHost || '', pathInContainer: x.pathInContainer ?? '', cgroupPermissions: x.cgroupPermissions || 'rwm',
        })),
        keepBackup: true,
        stopTimeoutSeconds: 10,
      };
    }

    function openRecreateConfirm() {
      if (isSelf.value || !detail.value) return;
      const payload = buildRecreatePayload();
      pendingPayload.value = payload;
      dangerParams.value = payload;
      dangerAction.value = 'docker.recreate';
      dangerTitle.value = '确认重建容器';
      showDanger.value = true;
    }

    function openUpgradeConfirm() {
      if (isSelf.value || !detail.value) return;
      const payload = { image: image.value.trim() || detail.value.image, keepBackup: true };
      pendingPayload.value = payload;
      dangerParams.value = payload;
      dangerAction.value = 'docker.upgrade';
      dangerTitle.value = '确认升级容器镜像';
      showDanger.value = true;
    }

    async function onDangerConfirm(confirm) {
      showDanger.value = false;
      if (!detail.value || executing.value) return;
      if (dangerAction.value === 'docker.recreate') await doRecreate(confirm);
      else if (dangerAction.value === 'docker.upgrade') await doUpgrade(confirm);
    }

    async function doRecreate(confirm) {
      const id = detail.value.id;
      const body = { ...pendingPayload.value, containerId: id, confirmToken: confirm.confirmToken, typedTarget: confirm.typedTarget };
      executing.value = true;
      feedback.value = null;
      try {
        const res = await http(API.services.dockerRecreate(id), { method: 'POST', body, suppressErrorToast: true });
        if (res.ok && res.data?.success) {
          toast.success(res.data.message || '容器已安全重建');
          emit('updated');
          emit('close');
        } else {
          const msg = res.data?.message || res.message || '容器重建失败';
          feedback.value = { type: 'danger', text: msg };
          toast.error(msg);
        }
      } catch (err) {
        toast.error('容器重建异常: ' + err.message);
      } finally { executing.value = false; }
    }

    async function doUpgrade(confirm) {
      const id = detail.value.id;
      const body = { ...pendingPayload.value, containerId: id, confirmToken: confirm.confirmToken, typedTarget: confirm.typedTarget };
      executing.value = true;
      feedback.value = null;
      try {
        const res = await http(API.services.dockerUpgrade(id), { method: 'POST', body, suppressErrorToast: true });
        const data = res.data;
        if (res.ok && data?.success) {
          if (data.upgraded) {
            feedback.value = { type: 'success', text: '升级成功' + (data.message ? '：' + data.message : '') };
            toast.success('镜像升级成功');
            emit('updated');
          } else {
            feedback.value = { type: 'info', text: '已是最新镜像，容器未重启' };
            toast.success('已是最新镜像，容器未重启');
          }
        } else {
          const prefix = data?.rolledBack ? '升级失败，已自动回滚旧容器' : '升级失败';
          const msg = data?.message || res.message || prefix;
          feedback.value = { type: 'danger', text: prefix + '：' + msg };
          toast.error(msg);
        }
      } catch (err) {
        toast.error('镜像升级异常: ' + err.message);
      } finally { executing.value = false; }
    }

    function close() {
      if (executing.value) return;
      emit('close');
    }

    watch(() => props.open, (isOpen) => { if (isOpen) loadInspect(); }, { immediate: true });

    return {
      TABS, activeTab, loading, error, detail, executing, savingResources, feedback,
      resources, envs, ports, binds, networkMode, image, privileged,
      showDanger, dangerAction, dangerTitle, dangerParams, isSelf,
      addEnv, removeEnv, addPort, removePort, addBind, removeBind,
      saveResources, openRecreateConfirm, openUpgradeConfirm, onDangerConfirm, close,
    };
  },
  template: `
    <div v-if="open" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="Docker 容器增强管理" @click.self="close()">
      <div class="panel max-w-3xl w-full max-h-[90vh] flex flex-col border-action/40 shadow-2xl">
        <div class="p-3.5 border-b border-line-subtle/50 flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <AppIcon class="text-action-soft" name="settings" :size="16" />
            <span class="font-display font-semibold text-fg-primary text-sm truncate">容器增强管理 ({{ detail?.name || container?.names?.[0]?.replace(/^\\//, '') || container?.id?.slice(0, 12) }})</span>
          </div>
          <button type="button" class="btn btn-xs shrink-0" :disabled="executing" @click="close()"><AppIcon name="close" :size="14" /> 关闭</button>
        </div>
        <div class="px-3.5 pt-2 border-b border-line-subtle/50 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
          <button v-for="t in TABS" :key="t.key" type="button" class="nav-link py-1 px-2.5 text-xs whitespace-nowrap" :class="activeTab === t.key ? '!border-action-hover text-action-soft bg-surface-1 font-medium' : '!border-transparent text-fg-secondary hover:text-fg-primary'" @click="activeTab = t.key">{{ t.label }}</button>
        </div>
        <div class="p-4 flex-1 overflow-y-auto flex flex-col gap-3 modal-list-viewport">
          <div v-if="loading" class="text-xs text-action text-center py-8 animate-pulse">正在读取容器配置...</div>
          <div v-else-if="error" class="panel p-3 border-danger/50 text-danger text-xs break-words">{{ error }}</div>
          <template v-else-if="detail">
            <div v-if="feedback" class="panel p-2.5 text-xs break-words" :class="feedback.type === 'danger' ? 'border-danger/50 text-danger bg-danger/10' : (feedback.type === 'success' ? 'border-success/50 text-success bg-success/10' : 'border-info/50 text-info bg-info/10')">{{ feedback.text }}</div>

            <div v-if="activeTab === 'resources'" class="flex flex-col gap-3">
              <div class="text-xs text-fg-muted">以下限额通过 Docker 在线热更新，不会重启容器。留空表示保持当前值。</div>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <label class="flex flex-col gap-1 text-xs text-fg-secondary"><span>CPU 核数限制</span><input v-model="resources.cpuCores" type="text" class="input font-mono w-full" placeholder="例如 1.5，留空保持" /></label>
                <label class="flex flex-col gap-1 text-xs text-fg-secondary"><span>内存上限 (MB)</span><input v-model="resources.memoryMb" type="text" class="input font-mono w-full" placeholder="例如 1024，留空保持" /></label>
                <label class="flex flex-col gap-1 text-xs text-fg-secondary"><span>Swap 上限 (MB)</span><input v-model="resources.swapMb" type="text" class="input font-mono w-full" placeholder="例如 2048 或 -1（不限）" /></label>
                <label class="flex flex-col gap-1 text-xs text-fg-secondary"><span>PIDs 上限</span><input v-model="resources.pidsLimit" type="text" class="input font-mono w-full" placeholder="例如 256 或 -1（不限）" /></label>
                <label class="flex flex-col gap-1 text-xs text-fg-secondary"><span>重启策略</span><select v-model="resources.restartPolicy" class="input w-full"><option value="no">no</option><option value="on-failure">on-failure</option><option value="always">always</option><option value="unless-stopped">unless-stopped</option></select></label>
                <label v-if="resources.restartPolicy === 'on-failure'" class="flex flex-col gap-1 text-xs text-fg-secondary"><span>最大重试次数</span><input v-model="resources.maxRetry" type="text" class="input font-mono w-full" placeholder="0 表示不限" /></label>
              </div>
              <div class="flex justify-end">
                <button type="button" class="btn btn-xs btn-primary" :disabled="savingResources || executing" @click="saveResources()"><AppIcon name="cpu" :size="14" /> {{ savingResources ? '更新中...' : '热更新限额' }}</button>
              </div>
            </div>

            <div v-else-if="activeTab === 'params'" class="flex flex-col gap-3">
              <div v-if="isSelf" class="panel p-3 border-warning/50 bg-warning/10 text-warning text-xs break-words">当前为 LWT 自身容器，禁止安全重建。请使用 deploy-remote.ps1 外部发布管线。</div>
              <div class="panel p-2.5 border-warning/50 text-warning text-xs break-words">重建会停止旧容器并创建新容器，保留备份容器并在失败时自动回滚恢复旧容器。</div>
              <div class="flex flex-col gap-1.5">
                <div class="text-xs text-fg-secondary font-medium">镜像</div>
                <input v-model="image" type="text" class="input font-mono w-full" :disabled="isSelf || executing" placeholder="镜像名称" />
              </div>
              <div class="flex flex-col gap-1.5">
                <div class="flex items-center justify-between">
                  <span class="text-xs text-fg-secondary font-medium">环境变量（敏感项默认掩码，未修改保留原值）</span>
                  <button type="button" class="btn btn-xs" :disabled="isSelf || executing" @click="addEnv()"><AppIcon name="plus" :size="14" /> 新增</button>
                </div>
                <div class="flex flex-col gap-1.5 max-h-56 overflow-y-auto modal-list-viewport">
                  <div v-if="envs.length === 0" class="text-xs text-fg-muted py-2 text-center">暂无环境变量</div>
                  <div v-for="(e, idx) in envs" :key="'env-' + idx" class="flex flex-col sm:flex-row gap-1.5 items-stretch">
                    <input v-model="e.name" type="text" class="input font-mono flex-1 min-w-0" :disabled="isSelf || executing" placeholder="名称" />
                    <div class="flex items-center gap-1 flex-1 min-w-0">
                      <input v-model="e.value" :type="e.isSensitive && !e.reveal ? 'password' : 'text'" class="input font-mono flex-1 min-w-0" :disabled="isSelf || executing" :placeholder="e.isSensitive ? '已掩码，留空保留原值' : '值'" autocomplete="off" />
                      <button v-if="e.isSensitive" type="button" class="btn btn-xs" :disabled="isSelf || executing" @click="e.reveal = !e.reveal" :title="e.reveal ? '隐藏' : '显示'"><AppIcon :name="e.reveal ? 'eyeOff' : 'eye'" :size="14" /></button>
                      <span v-if="e.isSensitive" class="badge text-xs border-warning/50 text-warning">敏感</span>
                    </div>
                    <button type="button" class="btn btn-xs btn-danger" :disabled="isSelf || executing" @click="removeEnv(idx)" title="删除"><AppIcon name="trash" :size="14" /></button>
                  </div>
                </div>
              </div>
              <div class="flex flex-col gap-1.5">
                <div class="flex items-center justify-between">
                  <span class="text-xs text-fg-secondary font-medium">端口映射</span>
                  <button type="button" class="btn btn-xs" :disabled="isSelf || executing" @click="addPort()"><AppIcon name="plus" :size="14" /> 新增</button>
                </div>
                <div class="flex flex-col gap-1.5 max-h-56 overflow-y-auto modal-list-viewport">
                  <div v-if="ports.length === 0" class="text-xs text-fg-muted py-2 text-center">暂无端口映射</div>
                  <div v-for="(p, idx) in ports" :key="'port-' + idx" class="flex flex-col sm:flex-row gap-1.5 items-stretch">
                    <input v-model="p.containerPort" type="text" class="input font-mono flex-1 min-w-0" :disabled="isSelf || executing" placeholder="容器端口" />
                    <select v-model="p.protocol" class="input w-full sm:w-24" :disabled="isSelf || executing"><option value="tcp">tcp</option><option value="udp">udp</option><option value="sctp">sctp</option></select>
                    <input v-model="p.hostPort" type="text" class="input font-mono flex-1 min-w-0" :disabled="isSelf || executing" placeholder="宿主端口" />
                    <input v-model="p.hostIp" type="text" class="input font-mono flex-1 min-w-0" :disabled="isSelf || executing" placeholder="宿主 IP（可空）" />
                    <button type="button" class="btn btn-xs btn-danger" :disabled="isSelf || executing" @click="removePort(idx)" title="删除"><AppIcon name="trash" :size="14" /></button>
                  </div>
                </div>
              </div>
              <div class="flex flex-col gap-1.5">
                <div class="flex items-center justify-between">
                  <span class="text-xs text-fg-secondary font-medium">卷挂载 (Binds)</span>
                  <button type="button" class="btn btn-xs" :disabled="isSelf || executing" @click="addBind()"><AppIcon name="plus" :size="14" /> 新增</button>
                </div>
                <div class="flex flex-col gap-1.5 max-h-56 overflow-y-auto modal-list-viewport">
                  <div v-if="binds.length === 0" class="text-xs text-fg-muted py-2 text-center">暂无卷挂载</div>
                  <div v-for="(b, idx) in binds" :key="'bind-' + idx" class="flex gap-1.5 items-stretch">
                    <input v-model="binds[idx]" type="text" class="input font-mono flex-1 min-w-0" :disabled="isSelf || executing" placeholder="/host/path:/container/path" />
                    <button type="button" class="btn btn-xs btn-danger" :disabled="isSelf || executing" @click="removeBind(idx)" title="删除"><AppIcon name="trash" :size="14" /></button>
                  </div>
                </div>
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <label class="flex flex-col gap-1 text-xs text-fg-secondary"><span>网络模式</span><input v-model="networkMode" type="text" class="input font-mono w-full" :disabled="isSelf || executing" placeholder="bridge / host / container:..." /></label>
                <label class="flex items-center gap-2 text-xs text-fg-primary sm:mt-5"><input v-model="privileged" type="checkbox" :disabled="isSelf || executing" /><span>特权模式 (Privileged)</span></label>
              </div>
              <div class="flex justify-end">
                <button type="button" class="btn btn-xs btn-danger" :disabled="isSelf || executing" @click="openRecreateConfirm()"><AppIcon name="shield" :size="14" /> {{ executing ? '重建中...' : '预览并重建' }}</button>
              </div>
            </div>

            <div v-else-if="activeTab === 'upgrade'" class="flex flex-col gap-3">
              <div v-if="isSelf" class="panel p-3 border-warning/50 bg-warning/10 text-warning text-xs break-words">当前为 LWT 自身容器，禁止镜像升级。请使用 deploy-remote.ps1 外部发布管线。</div>
              <div class="panel p-3 bg-surface-sunken border-line-subtle/60 flex flex-col gap-1.5 text-xs">
                <div class="flex gap-1.5 min-w-0"><span class="text-fg-muted shrink-0">当前镜像</span><span class="font-mono text-fg-primary break-all min-w-0">{{ detail.image || '-' }}</span></div>
                <div class="flex gap-1.5 min-w-0"><span class="text-fg-muted shrink-0">ImageId</span><span class="font-mono text-fg-secondary break-all min-w-0">{{ detail.imageId || '-' }}</span></div>
              </div>
              <div class="panel p-2.5 border-warning/50 text-warning text-xs break-words">将拉取当前镜像最新版本；若镜像已是最新则不会重启容器；若需要重建，失败将自动回滚旧容器。</div>
              <div class="flex justify-end">
                <button type="button" class="btn btn-xs btn-danger" :disabled="isSelf || executing" @click="openUpgradeConfirm()"><AppIcon name="rocket" :size="14" /> {{ executing ? '升级中...' : '拉取最新并升级' }}</button>
              </div>
            </div>
          </template>
        </div>
      </div>
      <DangerConfirmModal :open="showDanger" :action="dangerAction" :target="detail?.id || ''" :params="dangerParams" :title="dangerTitle" @close="showDanger = false" @confirm="onDangerConfirm" />
    </div>
  `,
});
