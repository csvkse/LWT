import { computed, defineComponent, onActivated, onDeactivated, onMounted, onUnmounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { openConfirm } from '../store/modal.js';
import { toast } from '../store/toast.js';
import { formatTime } from '../utils/format.js';
import AppIcon from '../components/AppIcon.js';
import EmptyState from '../components/EmptyState.js';
import MountOptionsEditor, { defaultOptionsForBackend } from '../components/MountOptionsEditor.js';

const STATUS_META = {
  0: { label: '未挂载', class: '', dot: 'bg-fg-muted' },
  1: { label: '已挂载', class: 'badge-success', dot: 'bg-success' },
  2: { label: '异常占用', class: 'badge-danger', dot: 'bg-danger' },
  3: { label: '不支持', class: 'badge-warning', dot: 'bg-warning' },
};

const HEALTH_META = {
  Unknown: { label: '未检测', class: '', dot: 'bg-fg-muted' },
  Healthy: { label: '可访问', class: 'badge-success', dot: 'bg-success' },
  NotMounted: { label: '未挂载', class: '', dot: 'bg-fg-muted' },
  ServerUnreachable: { label: '服务器不可达', class: 'badge-warning', dot: 'bg-warning' },
  Stale: { label: '挂载失效', class: 'badge-danger', dot: 'bg-danger' },
  Recovering: { label: '恢复中', class: 'badge-action', dot: 'bg-action' },
  RecoveryFailed: { label: '恢复失败', class: 'badge-danger', dot: 'bg-danger' },
  Unsupported: { label: '不支持', class: 'badge-warning', dot: 'bg-warning' },
};

const HEALTH_ENUM = [
  'Unknown', 'Healthy', 'NotMounted', 'ServerUnreachable',
  'Stale', 'Recovering', 'RecoveryFailed', 'Unsupported',
];
const PHASES = ['空闲', '排队中', '探测中', '挂载中', '验证中', '卸载中', '等待重试', '等待处理'];
const MODES = ['已禁用', '仅监测', '自动维护', '手动暂停'];
const FAILURE_NAMES = ['None', 'Unreachable', 'AuthenticationFailed', 'Conflict', 'Busy', 'Timeout', 'Unsupported', 'Failed', 'Cancelled', 'PermissionDenied'];
const FAILURE_LABELS = { Unreachable: '远端不可达', AuthenticationFailed: '认证或权限失败', Conflict: '挂载身份冲突', Busy: '资源占用', Timeout: '操作超时', Unsupported: '依赖不可用', Failed: '操作失败', Cancelled: '任务取消', PermissionDenied: '目录权限或探测配置异常' };

const emptyForm = () => ({
  kind: 'smb', name: '', server: '', url: '', localPath: '', username: '', password: '', domain: '', options: 'vers=3.0,uid=1001,gid=1001',
  host: '', port: 22, remotePath: '', keyFile: '', privateKeyContent: '', authType: 'password', hostKey: '', endpoint: '', bucket: '', region: '', accessKeyId: '', secretAccessKey: '',
  autoMountOnStartup: false, autoRecover: false, enabled: true, description: '',
});

export default defineComponent({
  name: 'SmbMountsView',
  components: { AppIcon, EmptyState, MountOptionsEditor },
  setup() {
    const router = useRouter();
    const items = ref([]);
    const searchQuery = ref('');
    const protocolFilter = ref('all');
    const mobileFiltersOpen = ref(false);
    const loading = ref(true);
    const actingId = ref(null);
    const unsupported = ref(false);
    const webDavUnsupported = ref(false);
    const rcloneUnsupported = ref(false);
    const loadError = ref('');
    let disposed = false;
    let suspended = false;
    const pendingTasks = new Map();

    const showEditor = ref(false);
    const editingId = ref(null);
    const saving = ref(false);
    const form = reactive(emptyForm());
    const probingHostKey = ref(false);
    const probedFingerprint = ref('');
    const testingConn = ref(false);

    function buildPayload() {
      const autoMountOnStartup = !!form.autoMountOnStartup;
      const autoRecover = !!form.autoRecover;
      const shared = {
        name: form.name,
        localPath: form.localPath,
        username: form.username || null,
        password: form.password || null,
        autoMountOnStartup,
        autoRecover,
        autoMount: autoMountOnStartup || autoRecover,
        options: form.options || null,
        enabled: form.enabled,
        description: form.description || null,
      };
      if (form.kind === 'smb') {
        return { ...shared, server: form.server, domain: form.domain || null };
      }
      if (form.kind === 'webdav') {
        return { ...shared, url: form.url };
      }
      return {
        ...shared,
        kind: form.kind,
        host: form.host || null,
        port: Number(form.port) || 22,
        remotePath: form.remotePath || null,
        keyFile: form.authType === 'keyFile' ? (form.keyFile || null) : null,
        privateKeyContent: form.authType === 'privateKey' ? (form.privateKeyContent || null) : null,
        hostKey: form.hostKey || null,
        endpoint: form.endpoint || null,
        bucket: form.bucket || null,
        region: form.region || null,
        accessKeyId: form.accessKeyId || null,
        secretAccessKey: form.secretAccessKey || null,
      };
    }

    async function probeHostKey() {
      if (!form.host?.trim()) return toast.error('请输入 SFTP / SSH 主机地址');
      const port = Number(form.port) || 22;
      probingHostKey.value = true;
      try {
        const result = await http(API.rcloneMounts.probeHostKey, {
          method: 'POST',
          body: { host: form.host.trim(), port },
        });
        if (result.ok && result.data?.success && result.data.hostKey) {
          form.hostKey = result.data.hostKey;
          probedFingerprint.value = result.data.fingerprintSha256 || '';
          toast.success(`成功探测到主机公钥（指纹：${result.data.fingerprintSha256}）`);
        } else {
          toast.error(result.data?.errorMessage || result.message || '探测主机公钥失败');
        }
      } catch (err) {
        toast.error(err?.message || '探测请求失败');
      } finally {
        probingHostKey.value = false;
      }
    }

    async function testConnection() {
      if (!form.host?.trim()) return toast.error('请输入 SFTP / SSH 主机地址');
      if (!form.username?.trim()) return toast.error('请输入用户名');
      if (!form.hostKey?.trim()) return toast.error('请填写或探测主机公钥');
      testingConn.value = true;
      try {
        const payload = buildPayload();
        const result = await http(API.rcloneMounts.testConnection, {
          method: 'POST',
          body: payload,
        });
        if (result.ok && result.data?.success) {
          toast.success(result.data.message || '连接测试成功！');
        } else {
          toast.error(result.data?.message || result.message || '连接测试失败');
        }
      } catch (err) {
        toast.error(err?.message || '连接测试请求异常');
      } finally {
        testingConn.value = false;
      }
    }

    let loadInFlight = false;

    async function load() {
      if (loadInFlight || disposed || suspended) return;
      loadInFlight = true;
      loading.value = true;
      loadError.value = '';
      try {
        const [supportResult, listResult, webDavSupport, webDavList, rcloneSupport, rcloneList] = await Promise.all([
          http(API.smbMounts.support),
          http(API.smbMounts.list, { method: 'GET' }),
          http(API.webDavMounts.support),
          http(API.webDavMounts.list, { method: 'GET' }),
          http(API.rcloneMounts.support),
          http(API.rcloneMounts.list, { method: 'GET' }),
        ]);
        if (supportResult.ok && supportResult.data && typeof supportResult.data.supported === 'boolean') {
          unsupported.value = !supportResult.data.supported;
        } else if (!supportResult.ok) {
          loadError.value = supportResult.message || '挂载能力检测失败';
        }
        webDavUnsupported.value = !webDavSupport.ok || !webDavSupport.data?.supported;
        rcloneUnsupported.value = !rcloneSupport.ok || !rcloneSupport.data?.supported;
        if (listResult.ok && Array.isArray(listResult.data) && webDavList.ok && Array.isArray(webDavList.data)
            && rcloneList.ok && Array.isArray(rcloneList.data)) {
          items.value = [
            ...listResult.data.map((item) => ({ ...item, kind: 'smb' })),
            ...webDavList.data.map((item) => ({ ...item, kind: 'webdav' })),
            ...rcloneList.data,
          ];
        } else if (!listResult.ok || !webDavList.ok || !rcloneList.ok) {
          loadError.value = loadError.value || listResult.message || webDavList.message || rcloneList.message || '挂载列表加载失败';
        } else {
          loadError.value = '挂载列表响应格式异常';
        }
      } catch (error) {
        loadError.value = error?.message || '挂载页初始化失败';
      } finally {
        loadInFlight = false;
        loading.value = false;
      }
    }

    function statusMeta(status) {
      return STATUS_META[status] || STATUS_META[0];
    }

    function healthStateName(health) {
      return typeof health?.state === 'number' ? HEALTH_ENUM[health.state] : health?.state;
    }

    function healthMeta(health) {
      return HEALTH_META[healthStateName(health)] || HEALTH_META.Unknown;
    }

    function isStaleMount(mount) {
      return healthStateName(mount?.health) === 'Stale';
    }

    function policyMeta(mount) {
      const legacy = !!mount?.autoMount;
      const startup = mount?.autoMountOnStartup ?? mount?.health?.autoMountOnStartup ?? legacy;
      const recover = mount?.autoRecover ?? mount?.health?.autoRecover ?? legacy;
      if (startup && recover) return { key: 'auto', label: '自动维护', class: 'badge-success' };
      if (startup) return { key: 'startup', label: '仅启动挂载', class: 'badge-action' };
      if (recover) return { key: 'recover', label: '仅故障恢复', class: 'badge-warning' };
      return { key: 'monitor', label: '仅监测', class: '' };
    }

    function onKindChange(event) {
      form.kind = event.target.value;
      form.options = form.kind === 'smb' ? 'vers=3.0,uid=1001,gid=1001' : defaultOptionsForBackend(form.kind);
    }

    function formatShortTime(value) {
      if (!value) return '';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return '';
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    }

    function isReadOnlyMount(mount) {
      return mount?.kind === 'smb'
        && String(mount.options || '').split(',').some((option) => option.trim().toLowerCase() === 'ro');
    }

    function remoteAddress(mount) {
      if (mount.kind === 'smb') return mount.server || '';
      if (mount.kind === 'webdav') return mount.url || '';
      if (mount.kind === 'sftp') return `${mount.host || ''}${mount.remotePath ? ':' + mount.remotePath : ''}`;
      return `${mount.bucket || ''}${mount.remotePath ? '/' + mount.remotePath : ''}`;
    }

    function closeEditor() {
      if (!saving.value) showEditor.value = false;
    }
    function onEditorKeydown(event) {
      if (event.key === 'Escape' && showEditor.value) closeEditor();
    }
    function openCreate() {
      editingId.value = null;
      probedFingerprint.value = '';
      Object.assign(form, emptyForm());
      showEditor.value = true;
    }
    function phaseText(health) {
      return typeof health?.executionPhase === 'number' ? PHASES[health.executionPhase]
        : ({ Idle: '空闲', Queued: '排队中', Probing: '探测中', Mounting: '挂载中', Verifying: '验证中', Unmounting: '卸载中', WaitingRetry: '等待重试', WaitingAction: '等待处理' }[health?.executionPhase] || '');
    }
    function modeText(health) {
      return typeof health?.managementMode === 'number' ? MODES[health.managementMode]
        : ({ Disabled: '已禁用', MonitorOnly: '仅监测', Automatic: '自动维护', ManualPaused: '手动暂停' }[health?.managementMode] || '');
    }
    function failureText(health) {
      const name = typeof health?.failureKind === 'number' ? FAILURE_NAMES[health.failureKind] : health?.failureKind;
      return FAILURE_LABELS[name] || '';
    }
    function trackTask(result, mount) {
      if (!result.ok) return;
      if (result.data?.taskId) {
        pendingTasks.set(result.data.taskId, mount.name);
        toast.info('操作已排队，可查看挂载状态与执行进度');
        pollTasks();
      } else toast.success(result.data?.message || '操作完成');
    }
    let pollingTasks = false;
    async function pollTasks() {
      if (disposed || suspended || pollingTasks) return;
      pollingTasks = true;
      try {
        if (pendingTasks.size) await load();
        for (const [taskId, name] of pendingTasks) {
          const result = await http(API.mountTasks.item(taskId), { method: 'GET' });
          if (!result.ok) { pendingTasks.delete(taskId); continue; }
          if (result.data?.completed) {
            pendingTasks.delete(taskId);
            const message = `${name}：${result.data.message || '操作完成'}`;
            if (result.data.success) toast.success(message);
            else toast.error(message);
            await load();
          }
        }
      } finally { pollingTasks = false; }
    }

    function openEdit(mount) {
      editingId.value = mount.id;
      probedFingerprint.value = '';
      const authType = mount.hasPrivateKey ? 'privateKey' : (mount.keyFile ? 'keyFile' : 'password');
      const legacyAutoMount = !!mount.autoMount;
      const autoMountOnStartup = mount.autoMountOnStartup ?? mount.health?.autoMountOnStartup ?? legacyAutoMount;
      const autoRecover = mount.autoRecover ?? mount.health?.autoRecover ?? legacyAutoMount;
      Object.assign(form, {
        name: mount.name,
        kind: mount.kind,
        server: mount.server || '',
        url: mount.url || '',
        localPath: mount.localPath,
        username: mount.username || '',
        password: '',
        domain: mount.domain || '',
        options: mount.options ?? (mount.kind === 'smb' ? 'vers=3.0,uid=1001,gid=1001' : ''),
        host: mount.host || '',
        port: mount.port || 22,
        remotePath: mount.remotePath || '',
        keyFile: mount.keyFile || '',
        privateKeyContent: '',
        authType,
        hostKey: mount.hostKey || '',
        endpoint: mount.endpoint || '',
        bucket: mount.bucket || '',
        region: mount.region || '',
        accessKeyId: mount.accessKeyId || '',
        secretAccessKey: '',
        autoMountOnStartup,
        autoRecover,
        enabled: mount.enabled,
        description: mount.description || '',
      });
      showEditor.value = true;
    }

    async function save() {
      if (!form.name.trim()) return toast.error('请输入名称');
      if (form.kind === 'smb' && !form.server.trim()) return toast.error('请输入服务器共享地址');
      if (form.kind === 'webdav' && !form.url.trim()) return toast.error('请输入 WebDAV 地址');
      if (form.kind === 'sftp' && (!form.host.trim() || !form.hostKey.trim())) return toast.error('请输入 SFTP 主机和主机公钥');
      if (form.kind === 's3' && (!form.bucket.trim() || !form.accessKeyId.trim())) return toast.error('请输入 S3 存储桶和访问密钥');
      if (!form.localPath.trim()) return toast.error('请输入本地挂载点');
      saving.value = true;
      try {
        const payload = buildPayload();
        const endpoint = form.kind === 'smb' ? API.smbMounts
          : form.kind === 'webdav' ? API.webDavMounts : API.rcloneMounts;
        const result = editingId.value
          ? await http(endpoint.item(editingId.value), { method: 'PUT', body: payload })
          : await http(endpoint.list, { method: 'POST', body: payload });
        if (result.ok) {
          toast.success(editingId.value ? '配置已保存' : '配置已创建');
          showEditor.value = false;
          await load();
        }
      } finally {
        saving.value = false;
      }
    }

    function remove(mount) {
      openConfirm({
        title: '删除挂载配置',
        message: `确定删除「${mount.name}」（${mount.server || mount.url || mount.host || mount.bucket} → ${mount.localPath}）？挂载中会先自动卸载。${mount.kind !== 'smb' ? '请先确认待上传文件已同步；删除配置不会清除缓存。' : ''}`,
        confirmText: '删除',
        danger: true,
        onConfirm: async () => {
          const endpoint = mount.kind === 'smb' ? API.smbMounts : mount.kind === 'webdav' ? API.webDavMounts : API.rcloneMounts;
          const result = await http(endpoint.item(mount.id), { method: 'DELETE' });
          if (result.ok) {
            trackTask(result, mount);
            await load();
          }
        },
      });
    }

    async function mountNow(mount) {
      actingId.value = mount.id;
      try {
        const endpoint = mount.kind === 'smb' ? API.smbMounts : mount.kind === 'webdav' ? API.webDavMounts : API.rcloneMounts;
        const result = await http(endpoint.mount(mount.id), { method: 'POST' });
        trackTask(result, mount);
        await load();
      } finally {
        actingId.value = null;
      }
    }

    async function waitTaskDone(taskId, timeoutMs = 60000) {
      const startedAt = Date.now();
      while (!disposed && !suspended && Date.now() - startedAt < timeoutMs) {
        const result = await http(API.mountTasks.item(taskId), { method: 'GET' });
        if (!result.ok) return null;
        if (result.data?.completed) return result.data;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return null;
    }

    // 挂载失效（Stale）一键重挂：如仍有存量挂载先懒卸载，完成后自动重新挂载，无需用户手动两步操作
    async function remount(mount) {
      actingId.value = mount.id;
      try {
        const endpoint = mount.kind === 'smb' ? API.smbMounts : mount.kind === 'webdav' ? API.webDavMounts : API.rcloneMounts;
        if (mount.status === 1) {
          const unmountResult = await http(endpoint.unmount(mount.id), {
            method: 'POST',
            ...(mount.kind === 'smb' || mount.kind === 'webdav' ? { body: { lazy: mount.kind === 'smb' } } : {}),
          });
          if (!unmountResult.ok) {
            toast.error(unmountResult.message || '卸载失败，无法重挂');
            return;
          }
          if (unmountResult.data?.taskId) {
            const done = await waitTaskDone(unmountResult.data.taskId);
            if (!done?.success) {
              toast.error(done?.message || '卸载失败，无法重挂');
              await load();
              return;
            }
          }
        }
        const mountResult = await http(endpoint.mount(mount.id), { method: 'POST' });
        if (!mountResult.ok) toast.error(mountResult.message || '重挂请求失败');
        trackTask(mountResult, mount);
        await load();
      } finally {
        actingId.value = null;
      }
    }

    // 挂载成功后跳转到文件管理器，定位到该挂载点
    function browse(mount) {
      router.push({ path: '/files', query: { path: mount.localPath } });
    }

    function unmount(mount) {
      openConfirm({
        title: '卸载挂载',
        message: `确定卸载「${mount.name}」？${mount.kind !== 'smb' ? '将尝试正常卸载，请先确认待上传文件已同步。' : '占用中的文件访问会中断，可用懒卸载等待释放。'}`,
        confirmText: '卸载',
        danger: true,
        onConfirm: async () => {
          const endpoint = mount.kind === 'smb' ? API.smbMounts : mount.kind === 'webdav' ? API.webDavMounts : API.rcloneMounts;
          const result = await http(endpoint.unmount(mount.id), {
            method: 'POST',
            ...(mount.kind === 'smb' || mount.kind === 'webdav' ? { body: { lazy: mount.kind === 'smb' } } : {}),
          });
          trackTask(result, mount);
          await load();
        },
      });
    }

    // 挂载状态会随外部变化，仅页面激活期间每 10 秒刷新、每 2 秒轮询任务
    let timer = null;
    let taskTimer = null;
    let mountedOnce = false;

    function stopPolling() {
      if (timer) { clearInterval(timer); timer = null; }
      if (taskTimer) { clearInterval(taskTimer); taskTimer = null; }
    }

    function startPolling() {
      stopPolling();
      if (disposed || suspended) return;
      timer = setInterval(load, 10000);
      taskTimer = setInterval(pollTasks, 2000);
    }

    onMounted(() => {
      mountedOnce = true;
      load();
      startPolling();
      window.addEventListener('keydown', onEditorKeydown);
    });

    // KeepAlive 失活时暂停轮询与任务等待循环，重新激活时恢复并刷新列表
    onDeactivated(() => {
      suspended = true;
      stopPolling();
      window.removeEventListener('keydown', onEditorKeydown);
    });

    onActivated(() => {
      if (!mountedOnce || !suspended) return;
      suspended = false;
      window.addEventListener('keydown', onEditorKeydown);
      startPolling();
      load();
      pollTasks();
    });

    onUnmounted(() => {
      disposed = true;
      stopPolling();
      window.removeEventListener('keydown', onEditorKeydown);
    });

    function normalizeRemoteKey(val) {
      return String(val || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    }

    function showSecondaryRemote(mount) {
      const addr = remoteAddress(mount) || mount.server || mount.url || '';
      if (!addr) return false;
      return normalizeRemoteKey(addr) !== normalizeRemoteKey(mount.name);
    }

    const filteredItems = computed(() => {
      const q = searchQuery.value.trim().toLowerCase();
      const proto = protocolFilter.value;
      return items.value.filter((m) => {
        if (proto !== 'all' && String(m.kind || '').toLowerCase() !== proto) return false;
        if (!q) return true;
        return [
          m.name, m.localPath, m.kind, remoteAddress(m), m.server, m.url,
        ].some((v) => String(v || '').toLowerCase().includes(q));
      });
    });

    return {
      items, filteredItems, searchQuery, protocolFilter, mobileFiltersOpen, loading, actingId, unsupported, webDavUnsupported, rcloneUnsupported, loadError, showEditor, editingId, saving, form,
      probingHostKey, probedFingerprint, testingConn, probeHostKey, testConnection,
      load, openCreate, openEdit, closeEditor, save, remove, mountNow, remount, browse, unmount, onKindChange, statusMeta, healthMeta,
      isStaleMount, policyMeta, phaseText, modeText, failureText, formatTime,
      formatShortTime, isReadOnlyMount, remoteAddress, showSecondaryRemote,
    };
  },
  template: `
    <div class="flex flex-col gap-3 md:gap-4">
      <div class="hidden md:flex items-center gap-2">
        <h2 class="text-sm text-fg-secondary min-w-0 truncate">磁盘挂载管理 <span class="text-fg-muted">（SMB / WebDAV / SFTP / S3 · 需 Linux 挂载权限）</span></h2>
        <input v-model="searchQuery" type="search" class="input ml-auto w-56" placeholder="搜索挂载名称 / 路径…" aria-label="搜索挂载项" />
        <button type="button" class="btn btn-xs shrink-0" :disabled="loading" @click="load()"><AppIcon name="refresh" :size="14" /> 刷新</button>
        <button type="button" class="btn btn-primary shrink-0" @click="openCreate()"><AppIcon name="plus" :size="14" /> 新建挂载</button>
      </div>

      <!-- 移动端单行统一工具栏 -->
      <div class="panel mobile-toolbar md:hidden" data-testid="mounts-mobile-toolbar">
        <input v-model="searchQuery" type="search" class="input min-w-0" placeholder="搜索挂载项…" aria-label="搜索挂载项" />
        <button type="button" class="btn btn-xs hit-target whitespace-nowrap shrink-0" :aria-expanded="String(mobileFiltersOpen)" aria-controls="mounts-mobile-filters" @click="mobileFiltersOpen = !mobileFiltersOpen">
          <AppIcon name="sliders" :size="14" /> 筛选
        </button>
        <button type="button" class="btn btn-xs hit-target mobile-icon-btn shrink-0" aria-label="刷新挂载列表" title="刷新" :disabled="loading" @click="load()"><AppIcon name="refresh" :size="14" /></button>
        <button type="button" class="btn btn-xs btn-primary hit-target whitespace-nowrap shrink-0" @click="openCreate()"><AppIcon name="plus" :size="14" /> 新建</button>
      </div>
      <div v-if="mobileFiltersOpen" id="mounts-mobile-filters" class="md:hidden panel p-2.5 flex flex-wrap items-center gap-1.5">
        <button v-for="opt in [{k:'all',l:'全部'},{k:'smb',l:'SMB'},{k:'webdav',l:'WebDAV'},{k:'sftp',l:'SFTP'},{k:'s3',l:'S3'}]" :key="opt.k" type="button" class="btn btn-xs hit-target" :class="protocolFilter === opt.k ? 'btn-primary' : ''" @click="protocolFilter = opt.k">{{ opt.l }}</button>
      </div>

      <div v-if="unsupported" class="panel !border-warning/40 bg-warning/5 text-warning text-xs leading-relaxed px-4 py-3">
        当前系统不支持 SMB 挂载。桌面 Windows 部署仅可维护配置；Docker 部署请以
        <code class="font-mono text-warning">--privileged --user root</code> 运行。
      </div>
      <div v-if="webDavUnsupported" class="panel !border-warning/40 bg-warning/5 text-warning text-xs leading-relaxed px-4 py-3">
        当前系统不支持 WebDAV 挂载：需要 Linux、rclone、/dev/fuse 和挂载权限。配置仍可保存。
      </div>
      <div v-if="rcloneUnsupported" class="panel !border-warning/40 bg-warning/5 text-warning text-xs leading-relaxed px-4 py-3">
        当前系统不支持 SFTP/S3 挂载：需要 Linux、rclone、/dev/fuse 和挂载权限。配置仍可保存。
      </div>
      <div v-if="loadError" class="panel !border-danger/40 bg-danger/5 text-danger text-xs px-4 py-3 flex items-center gap-3">
        <span>{{ loadError }}</span>
        <button class="btn btn-xs ml-auto" @click="load()">重试</button>
      </div>

      <div class="hidden md:block panel overflow-x-auto list-viewport">
        <table class="data-table min-w-[46rem]">
          <thead>
            <tr><th>状态</th><th>挂载项</th><th>本地挂载点</th><th>账户与选项</th><th class="text-right">操作</th></tr>
          </thead>
          <tbody>
            <tr v-if="loading && !items.length"><td colspan="5" class="text-fg-muted py-8 text-center animate-pulse">加载中…</td></tr>
            <tr v-else-if="!filteredItems.length"><td colspan="5" class="text-fg-muted py-8 text-center">{{ searchQuery ? '无匹配的挂载配置' : '暂无挂载配置，点右上角「新建挂载」' }}</td></tr>
            <tr v-for="mount in filteredItems" :key="mount.kind + mount.id">
              <td>
                <div class="flex items-center gap-1.5 whitespace-nowrap">
                  <span class="badge" :class="statusMeta(mount.status).class">
                    <span class="inline-block w-1.5 h-1.5 rounded-full mr-1.5 align-middle" :class="statusMeta(mount.status).dot"></span>{{ statusMeta(mount.status).label }}
                  </span>
                  <span class="badge" :class="healthMeta(mount.health).class">
                    <span class="inline-block w-1.5 h-1.5 rounded-full mr-1.5 align-middle" :class="healthMeta(mount.health).dot"></span>{{ healthMeta(mount.health).label }}
                  </span>
                  <span v-if="(mount.health?.mountStackCount || 1) > 1"
                        class="badge text-warning border-warning/40 bg-warning/10"
                        :title="'内核检测到该路径存在 ' + mount.health.mountStackCount + ' 层重复挂载，点击「卸载」可一次性清理全部叠挂层'">
                    叠挂 ×{{ mount.health.mountStackCount }}
                  </span>
                </div>
                <div class="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-fg-secondary">
                  <span class="badge" :class="policyMeta(mount).class">{{ policyMeta(mount).label }}</span>
                  <span v-if="modeText(mount.health) || phaseText(mount.health)">{{ modeText(mount.health) }}{{ modeText(mount.health) && phaseText(mount.health) ? ' · ' : '' }}{{ phaseText(mount.health) }}</span>
                  <span v-if="mount.health?.lastCheckedAt" class="text-fg-muted" :title="formatTime(mount.health.lastCheckedAt)">检测 {{ formatShortTime(mount.health.lastCheckedAt) }}</span>
                </div>
                <div v-if="mount.health?.lastError" class="mt-1 max-w-[12rem] truncate text-danger text-xs" :title="mount.health.lastError">
                  {{ mount.health.lastError }}
                </div>
                <div v-if="failureText(mount.health)" class="text-danger text-xs">{{ failureText(mount.health) }}</div>
                <div v-if="mount.health?.nextAttemptAt" class="whitespace-nowrap text-warning text-xs" :title="formatTime(mount.health.nextAttemptAt)">下次尝试 {{ formatShortTime(mount.health.nextAttemptAt) }}</div>
              </td>
              <td>
                <div class="flex items-center gap-1.5 whitespace-nowrap">
                  <span class="max-w-[16rem] truncate text-fg-primary" :title="mount.name">{{ mount.name }}</span>
                  <span class="badge">{{ mount.kind.toUpperCase() }}</span>
                  <span v-if="isReadOnlyMount(mount)" class="badge text-warning border-warning/40 bg-warning/10">RO 只读</span>
                </div>
                <div v-if="showSecondaryRemote(mount)" class="mt-0.5 max-w-[16rem] truncate font-mono text-xs text-action-soft" :title="remoteAddress(mount)">
                  {{ remoteAddress(mount) }}
                </div>
              </td>
              <td class="font-mono text-xs text-fg-secondary">{{ mount.localPath }}</td>
              <td>
                <div class="whitespace-nowrap text-fg-muted text-xs">
                  {{ mount.username || mount.accessKeyId || '访客' }}
                  <span v-if="mount.hasPassword || mount.hasSecretAccessKey || mount.hasPrivateKey" class="text-fg-muted"> · <span class="text-success">密钥已存</span></span>
                </div>
                <div v-if="mount.options" class="mt-0.5 max-w-[14rem] truncate text-fg-muted text-xs" :title="mount.options">{{ mount.options }}</div>
              </td>
              <td class="text-right">
                <div class="inline-flex items-center justify-end gap-1 whitespace-nowrap">
                  <template v-if="mount.status !== 3">
                  <button v-if="isStaleMount(mount)" class="btn btn-xs text-warning border-warning/40 hover:bg-warning/10" :disabled="actingId === mount.id" @click="remount(mount)">
                    <AppIcon name="refresh" :size="14" />{{ actingId === mount.id ? '重挂中…' : ' 重挂' }}
                  </button>
                  <button v-if="mount.status !== 1" class="btn btn-xs btn-primary" :disabled="actingId === mount.id" @click="mountNow(mount)">
                    <AppIcon name="plug" :size="16" />{{ actingId === mount.id ? '挂载中…' : ' 挂载' }}
                  </button>
                  <template v-else>
                    <button class="btn btn-xs btn-primary" @click="browse(mount)"><AppIcon name="folderOpen" :size="14" /> 浏览</button>
                      <button class="btn btn-xs text-warning border-warning/40 hover:bg-warning/10" @click="unmount(mount)"> 卸载</button>
                    </template>
                  </template>
                  <button class="btn btn-xs" @click="openEdit(mount)">编辑</button>
                  <button class="btn btn-xs btn-danger" @click="remove(mount)">删除</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 移动端挂载卡片：无横向滚动 -->
      <div class="md:hidden flex flex-col gap-2 list-viewport" data-testid="mounts-mobile-list">
        <div v-if="loading && !items.length" class="panel p-6 min-h-[8rem] flex items-center justify-center text-center text-fg-muted text-xs animate-pulse" data-testid="mounts-loading">加载中…</div>
        <div v-else-if="!filteredItems.length" class="panel w-full">
          <EmptyState
            icon="hardDrive"
            :title="searchQuery ? '无匹配的挂载配置' : '暂无挂载配置'"
            :description="searchQuery ? '尝试更换关键词或清空搜索条件' : '点击上方「新建」添加 SMB / WebDAV / SFTP / S3 远程磁盘'"
            :action-label="searchQuery ? '' : '新建挂载'"
            @action="openCreate()"
          />
        </div>
        <div v-for="mount in filteredItems" :key="mount.kind + mount.id" class="panel p-3 flex flex-col gap-2 min-w-0">
          <div class="flex items-start justify-between gap-2 min-w-0">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="font-medium text-fg-primary truncate">{{ mount.name }}</span>
                <span class="badge shrink-0">{{ mount.kind.toUpperCase() }}</span>
                <span v-if="isReadOnlyMount(mount)" class="badge shrink-0 text-warning border-warning/40 bg-warning/10">RO</span>
              </div>
              <div class="mt-0.5 font-mono text-xs text-fg-muted break-all">{{ mount.localPath }}</div>
            </div>
            <span class="badge shrink-0" :class="statusMeta(mount.status).class">{{ statusMeta(mount.status).label }}</span>
          </div>
          <div class="flex flex-wrap items-center gap-1.5 text-xs">
            <span class="badge" :class="healthMeta(mount.health).class">{{ healthMeta(mount.health).label }}</span>
            <span class="badge" :class="policyMeta(mount).class">{{ policyMeta(mount).label }}</span>
            <span v-if="showSecondaryRemote(mount)" class="text-fg-muted truncate">{{ remoteAddress(mount) || mount.server || mount.url }}</span>
          </div>
          <div class="flex items-stretch gap-1.5">
            <template v-if="mount.status !== 3">
              <button v-if="isStaleMount(mount)" class="btn btn-xs hit-target flex-1 min-w-0 text-warning border-warning/40" :disabled="actingId === mount.id" @click="remount(mount)">重挂</button>
              <button v-if="mount.status !== 1" class="btn btn-xs hit-target flex-1 min-w-0 btn-primary" :disabled="actingId === mount.id" @click="mountNow(mount)">挂载</button>
              <template v-else>
                <button class="btn btn-xs hit-target flex-1 min-w-0 btn-primary" @click="browse(mount)">浏览</button>
                <button class="btn btn-xs hit-target flex-1 min-w-0 text-warning border-warning/40" @click="unmount(mount)">卸载</button>
              </template>
            </template>
            <button class="btn btn-xs hit-target flex-1 min-w-0" @click="openEdit(mount)">编辑</button>
            <button class="btn btn-xs hit-target flex-1 min-w-0 btn-danger" @click="remove(mount)">删除</button>
          </div>
        </div>
      </div>

      <div v-if="showEditor" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="磁盘挂载编辑器" @click.self="closeEditor()">
        <div class="panel w-full max-w-2xl max-h-[86vh] flex flex-col overflow-hidden">
          <div class="flex items-center justify-between gap-3 border-b border-line-subtle px-5 py-3.5 shrink-0">
            <div class="flex items-center gap-2 min-w-0">
              <h3 class="font-display text-base text-action-soft whitespace-nowrap">{{ editingId ? '编辑挂载' : '新建挂载' }}</h3>
              <span class="badge badge-action">{{ form.kind.toUpperCase() }}</span>
              <span v-if="editingId && form.name" class="min-w-0 truncate text-xs text-fg-muted">{{ form.name }}</span>
            </div>
            <button type="button" class="btn btn-xs btn-ghost" aria-label="关闭" @click="closeEditor()">
              <AppIcon name="close" :size="16" />
            </button>
          </div>

          <div class="flex-1 min-h-0 overflow-y-auto px-5 py-4 flex flex-col gap-3">
            <section class="rounded-lg border border-line-subtle bg-surface-2/40 p-3">
              <div class="mb-2 flex items-center gap-1.5 text-xs font-medium text-fg-secondary">
                <AppIcon name="server" :size="14" /> 基础连接信息
              </div>
              <div class="flex flex-col gap-2.5">
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label class="block">
                    <span class="mb-1 block text-xs text-fg-muted">协议 *</span>
                    <select class="input" :value="form.kind" :disabled="!!editingId" @change="onKindChange($event)">
                      <option value="smb">SMB (网络共享)</option><option value="webdav">WebDAV</option>
                      <option value="sftp">SFTP (SSH 远端主机)</option><option value="s3">S3 (对象存储)</option>
                    </select>
                  </label>
                  <label class="block">
                    <span class="mb-1 block text-xs text-fg-muted">名称 *</span>
                    <input class="input" v-model="form.name" placeholder="例如：NAS 影视盘" />
                  </label>
                </div>
                <div v-if="form.kind === 'smb' || form.kind === 'webdav'" class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label class="block">
                    <span class="mb-1 block text-xs text-fg-muted">{{ form.kind === 'smb' ? '共享地址' : 'WebDAV 地址' }} *</span>
                    <input v-if="form.kind === 'smb'" class="input font-mono" v-model="form.server" placeholder="//192.168.1.10/media" />
                    <input v-else class="input font-mono" v-model="form.url" placeholder="https://example.com/dav/ 或 http://192.168.1.10:5244/dav/" />
                  </label>
                  <label class="block">
                    <span class="mb-1 block text-xs text-fg-muted">本地挂载点 *</span>
                    <input class="input font-mono" v-model="form.localPath" placeholder="/mnt/media" />
                  </label>
                </div>
                <div v-else class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label class="block">
                    <span class="mb-1 block text-xs text-fg-muted">本地挂载点 *</span>
                    <input class="input font-mono" v-model="form.localPath" placeholder="/mnt/remote" />
                  </label>
                  <label class="block">
                    <span class="mb-1 block text-xs text-fg-muted">{{ form.kind === 'sftp' ? '远端目录' : '桶内前缀' }}</span>
                    <input class="input font-mono" v-model="form.remotePath" :placeholder="form.kind === 'sftp' ? '/data' : 'optional/prefix'" />
                  </label>
                </div>
                <div v-if="form.kind === 'sftp'" class="flex flex-col gap-2.5">
                  <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <label class="block sm:col-span-2">
                      <span class="mb-1 block text-xs text-fg-muted">SFTP / SSH 主机 *</span>
                      <input class="input font-mono" v-model="form.host" placeholder="例如：192.168.1.50 或 sftp.example.com" />
                    </label>
                    <label class="block">
                      <span class="mb-1 block text-xs text-fg-muted">端口 *</span>
                      <div class="flex gap-2">
                        <input class="input font-mono w-24" type="number" min="1" max="65535" v-model.number="form.port" />
                        <button type="button" class="btn btn-xs self-center whitespace-nowrap" :disabled="probingHostKey" @click="probeHostKey()">
                          <AppIcon name="search" :size="14" /><span>{{ probingHostKey ? '探测中…' : '探测公钥' }}</span>
                        </button>
                      </div>
                    </label>
                  </div>
                  <label class="block">
                    <div class="mb-1 flex items-center justify-between gap-2">
                      <span class="text-xs text-fg-muted">SSH 主机公钥 *（算法 + Base64 公钥）</span>
                      <span v-if="probedFingerprint" class="truncate font-mono text-xs text-action-soft">指纹: {{ probedFingerprint }}</span>
                    </div>
                    <input class="input font-mono" v-model="form.hostKey" placeholder="ssh-ed25519 AAAAC3... 或点击上方「探测公钥」自动抓取" />
                  </label>
                  <div class="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-fg-secondary">
                    <span>认证模式：</span>
                    <label class="inline-flex items-center gap-1 cursor-pointer">
                      <input type="radio" value="password" v-model="form.authType" class="accent-action" /> 密码认证
                    </label>
                    <label class="inline-flex items-center gap-1 cursor-pointer">
                      <input type="radio" value="privateKey" v-model="form.authType" class="accent-action" /> 粘贴私钥
                    </label>
                    <label class="inline-flex items-center gap-1 cursor-pointer">
                      <input type="radio" value="keyFile" v-model="form.authType" class="accent-action" /> 容器私钥路径
                    </label>
                  </div>
                  <div v-if="form.authType === 'privateKey'" class="block">
                    <span class="mb-1 block text-xs text-fg-muted">SSH 私钥内容（OpenSSH / PEM 格式，自动以 600 权限隔离落地）</span>
                    <textarea class="input font-mono h-24 resize-y" v-model="form.privateKeyContent" :placeholder="editingId ? '留空=保持既有私钥不变' : '-----BEGIN OPENSSH PRIVATE KEY----- ... -----END OPENSSH PRIVATE KEY-----'"></textarea>
                  </div>
                  <div v-if="form.authType === 'keyFile'" class="block">
                    <span class="mb-1 block text-xs text-fg-muted">容器内私钥文件绝对路径</span>
                    <input class="input font-mono" v-model="form.keyFile" placeholder="/app/data/ssh/id_ed25519" />
                  </div>
                </div>
                <div v-if="form.kind === 's3'" class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label class="block"><span class="mb-1 block text-xs text-fg-muted">存储桶 *</span><input class="input font-mono" v-model="form.bucket" placeholder="my-bucket" /></label>
                  <label class="block"><span class="mb-1 block text-xs text-fg-muted">区域（AWS 必填）</span><input class="input font-mono" v-model="form.region" placeholder="us-east-1" /></label>
                  <label class="block sm:col-span-2"><span class="mb-1 block text-xs text-fg-muted">自定义 HTTPS 端点（兼容 S3 时填写）</span><input class="input font-mono" v-model="form.endpoint" placeholder="https://s3.example.com" /></label>
                  <label class="block"><span class="mb-1 block text-xs text-fg-muted">Access Key ID *</span><input class="input font-mono" v-model="form.accessKeyId" autocomplete="off" /></label>
                  <label class="block"><span class="mb-1 block text-xs text-fg-muted">Secret Access Key *</span><input class="input" type="password" v-model="form.secretAccessKey" :placeholder="editingId ? '留空=保持不变' : ''" autocomplete="new-password" /></label>
                </div>
                <div v-if="form.kind === 'smb' || form.kind === 'webdav' || form.kind === 'sftp'" class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <label class="block">
                    <span class="mb-1 block text-xs text-fg-muted">用户名{{ form.kind === 'sftp' ? ' *' : '' }}</span>
                    <input class="input" v-model="form.username" :placeholder="form.kind === 'sftp' ? 'SFTP 用户名' : '留空=访客'" />
                  </label>
                  <label v-if="form.kind !== 'sftp' || form.authType === 'password'" class="block">
                    <span class="mb-1 block text-xs text-fg-muted">密码</span>
                    <input class="input" type="password" v-model="form.password" :placeholder="editingId ? '留空=保持不变' : ''" autocomplete="new-password" />
                  </label>
                  <label v-if="form.kind === 'smb'" class="block">
                    <span class="mb-1 block text-xs text-fg-muted">域</span>
                    <input class="input" v-model="form.domain" placeholder="可选" />
                  </label>
                </div>
              </div>
            </section>

            <section class="rounded-lg border border-line-subtle bg-surface-2/40 p-3">
              <div class="mb-2 flex items-center gap-1.5 text-xs font-medium text-fg-secondary">
                <AppIcon name="shield" :size="14" /> 挂载与恢复策略
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <label class="flex items-start gap-2 rounded-md border p-2.5 cursor-pointer transition-colors" :class="form.enabled ? 'border-action/50 bg-action/10' : 'border-line-subtle bg-surface-2 hover:border-line-default'">
                  <input type="checkbox" v-model="form.enabled" class="accent-action mt-0.5" />
                  <span class="min-w-0">
                    <span class="block text-xs font-medium text-fg-primary">启用配置</span>
                    <span class="mt-0.5 block text-xs text-fg-muted leading-snug">关闭后停用自动策略与手动挂载</span>
                  </span>
                </label>
                <label class="flex items-start gap-2 rounded-md border p-2.5 cursor-pointer transition-colors" :class="form.autoMountOnStartup ? 'border-action/50 bg-action/10' : 'border-line-subtle bg-surface-2 hover:border-line-default'" title="容器/服务启动时若未挂载则自动挂载">
                  <input type="checkbox" v-model="form.autoMountOnStartup" class="accent-action mt-0.5" />
                  <span class="min-w-0">
                    <span class="block text-xs font-medium text-fg-primary">启动自动挂载</span>
                    <span class="mt-0.5 block text-xs text-fg-muted leading-snug">服务启动时若未挂载则自动挂载</span>
                  </span>
                </label>
                <label class="flex items-start gap-2 rounded-md border p-2.5 cursor-pointer transition-colors" :class="form.autoRecover ? 'border-action/50 bg-action/10' : 'border-line-subtle bg-surface-2 hover:border-line-default'" title="已挂载会话失效且远端可达时自动懒卸载并重挂">
                  <input type="checkbox" v-model="form.autoRecover" class="accent-action mt-0.5" />
                  <span class="min-w-0">
                    <span class="block text-xs font-medium text-fg-primary">运行期故障自动恢复</span>
                    <span class="mt-0.5 block text-xs text-fg-muted leading-snug">挂载失效且远端可达时自动重挂</span>
                  </span>
                </label>
              </div>
            </section>

            <MountOptionsEditor v-model="form.options" :backend="form.kind" />
            <p v-if="form.kind === 'smb'" class="text-xs text-fg-muted leading-relaxed">
              常见：<code class="font-mono">vers=3.0</code> 强制 SMB3；容器内建议
              <code class="font-mono">uid=1001,gid=1001</code> 使文件对应用户可读写；<code class="font-mono">ro</code> 只读。
              密码自动写入 data/mount-creds 凭据文件（600 权限）。
            </p>
            <p v-else-if="form.kind === 'webdav'" class="text-xs text-fg-muted leading-relaxed">
              WebDAV 使用 rclone FUSE 挂载与写缓存；支持 HTTP（内网）与 HTTPS（公网推荐 HTTPS 和应用密码）。缓存中的待上传文件在卸载后仍会保留。
            </p>
            <p v-else-if="form.kind === 'sftp'" class="text-xs text-fg-muted leading-relaxed">
              SFTP 挂载通过 SSH 安全传输；可点击「探测公钥」自动验证远端服务器身份，支持密码或 OpenSSH 私钥认证。
            </p>
            <p v-else class="text-xs text-fg-muted leading-relaxed">
              S3 挂载使用 rclone FUSE 写缓存。自定义兼容服务仅接受 HTTPS 端点；卸载前请确认待上传文件已同步。
            </p>

            <section class="rounded-lg border border-line-subtle bg-surface-2/40 p-3">
              <label class="block">
                <span class="mb-1 block text-xs text-fg-muted">备注</span>
                <input class="input" v-model="form.description" placeholder="可选" />
              </label>
            </section>
          </div>

          <div class="flex items-center justify-between gap-2 border-t border-line-subtle bg-surface-1 px-5 py-3 shrink-0">
            <button v-if="form.kind === 'sftp'" type="button" class="btn btn-xs btn-ghost" :disabled="testingConn || saving" @click="testConnection()">
              <AppIcon name="zap" :size="16" />{{ testingConn ? '测试中…' : ' 测试连通性' }}
            </button>
            <span v-else class="text-xs text-fg-muted">带 * 为必填项</span>
            <div class="flex items-center gap-2">
              <button type="button" class="btn" :disabled="saving" @click="closeEditor()">取消</button>
              <button type="button" class="btn btn-primary" :disabled="saving" @click="save()">{{ saving ? '保存中…' : '保存' }}</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  `,
});
