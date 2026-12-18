import { computed, defineComponent, onMounted, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import DangerConfirmModal from './DangerConfirmModal.js';

const SYSCTL_PRESETS = [
  {
    name: '高并发网络',
    values: {
      'net.core.somaxconn': '4096',
      'net.ipv4.tcp_max_syn_backlog': '4096',
      'net.ipv4.ip_forward': '1',
    },
  },
  {
    name: '容器兼容',
    values: {
      'vm.max_map_count': '262144',
      'fs.inotify.max_user_watches': '524288',
    },
  },
  {
    name: '低延迟长连接',
    values: {
      'net.ipv4.tcp_fin_timeout': '15',
      'net.ipv4.tcp_tw_reuse': '1',
      'net.ipv4.tcp_keepalive_time': '600',
    },
  },
  {
    name: '安全加固',
    values: {
      'net.ipv4.tcp_syncookies': '1',
      'net.ipv4.conf.all.rp_filter': '1',
      'net.ipv4.conf.default.rp_filter': '1',
    },
  },
];

export default defineComponent({
  name: 'HostKernelSubmodule',
  components: { AppIcon, DangerConfirmModal },
  props: {
    targetScope: { type: String, default: 'host' },
  },
  emits: ['host-updated'],
  setup(props, { emit }) {
    const effectiveScope = computed(() => (props.targetScope === 'container' ? 'container' : 'host'));
    const isContainer = computed(() => effectiveScope.value === 'container');
    const loading = ref(false);
    const savingHost = ref(false);
    const savingTz = ref(false);
    const info = ref({});
    const sysctl = ref({ entries: [], allowedKeys: [], isSupported: false });
    const hostnameInput = ref('');
    const timezoneInput = ref('');
    const edits = ref({});
    const showDanger = ref(false);
    const pendingValues = ref({});

    const sysctlEntries = computed(() => sysctl.value?.entries || []);
    const pendingCount = computed(() => sysctlEntries.value.filter((e) => {
      const next = String(edits.value[e.key] ?? '').trim();
      return next.length > 0 && next !== String(e.value || '').trim();
    }).length);

    async function loadHost() {
      loading.value = true;
      try {
        const [hostRes, sysctlRes] = await Promise.all([
          http(API.services.hostInfo, { params: { scope: effectiveScope.value } }),
          http(API.services.hostSysctl, { method: 'GET', params: { scope: effectiveScope.value } }),
        ]);
        if (hostRes.ok && hostRes.data) {
          info.value = hostRes.data;
          hostnameInput.value = hostRes.data.staticHostname || hostRes.data.hostname || '';
          timezoneInput.value = hostRes.data.timezone || '';
        } else if (hostRes.message) toast.error(hostRes.message);
        if (sysctlRes.ok && sysctlRes.data) {
          sysctl.value = sysctlRes.data;
          const next = {};
          for (const e of sysctlRes.data.entries || []) next[e.key] = e.value || '';
          edits.value = next;
        } else if (sysctlRes.message) toast.error(sysctlRes.message);
      } catch (err) {
        toast.error('加载主机信息失败: ' + err.message);
      } finally { loading.value = false; }
    }

    async function saveHostname() {
      const value = String(hostnameInput.value || '').trim();
      if (!value) { toast.warning('请输入主机名'); return; }
      savingHost.value = true;
      try {
        const res = await http(API.services.hostHostname, { method: 'PUT', params: { scope: effectiveScope.value }, body: { hostname: value } });
        if (res.ok && res.data?.success) { toast.success(res.data.message || '主机名已更新'); await loadHost(); emit('host-updated'); }
        else toast.error(res.data?.message || res.message || '修改主机名失败');
      } catch (err) { toast.error('修改主机名异常: ' + err.message); } finally { savingHost.value = false; }
    }

    async function saveTimezone() {
      const value = String(timezoneInput.value || '').trim();
      if (!value) { toast.warning('请输入 IANA 时区名'); return; }
      savingTz.value = true;
      try {
        const res = await http(API.services.hostTimezone, { method: 'PUT', params: { scope: effectiveScope.value }, body: { timezone: value } });
        if (res.ok && res.data?.success) { toast.success(res.data.message || '时区已更新'); await loadHost(); }
        else toast.error(res.data?.message || res.message || '修改时区失败');
      } catch (err) { toast.error('修改时区异常: ' + err.message); } finally { savingTz.value = false; }
    }

    function applyPreset(preset) {
      const next = { ...edits.value };
      for (const [key, value] of Object.entries(preset.values || {})) {
        if (sysctlEntries.value.some((e) => e.key === key)) next[key] = value;
      }
      edits.value = next;
      toast.info(`已填入模板「${preset.name}」参数，请核对后受控提交`);
    }

    function openSysctlConfirm() {
      if (isContainer.value) { toast.warning('当前为容器视图，sysctl 内核参数仅宿主机可修改'); return; }
      const values = {};
      for (const e of sysctlEntries.value) {
        if (!e.editable) continue;
        const next = String(edits.value[e.key] ?? '').trim();
        if (next.length > 0 && next !== String(e.value || '').trim()) values[e.key] = next;
      }
      if (Object.keys(values).length === 0) { toast.warning('没有需要提交的修改项'); return; }
      pendingValues.value = values;
      showDanger.value = true;
    }

    async function onDangerConfirm(confirm) {
      showDanger.value = false;
      try {
        const res = await http(API.services.hostSysctl, {
          method: 'PUT',
          params: { scope: effectiveScope.value },
          body: { values: pendingValues.value, confirmToken: confirm.confirmToken, typedTarget: confirm.typedTarget },
        });
        if (res.ok && res.data?.success) { toast.success(res.data.message || '内核参数已写入并持久化'); await loadHost(); }
        else toast.error(res.data?.message || res.message || '写入内核参数失败');
      } catch (err) { toast.error('写入内核参数异常: ' + err.message); }
    }

    onMounted(() => loadHost());
    watch(() => props.targetScope, () => { loadHost(); });

    return {
      SYSCTL_PRESETS, presets: SYSCTL_PRESETS, loading, savingHost, savingTz, info, sysctl, sysctlEntries,
      hostnameInput, timezoneInput, edits, showDanger, pendingValues, pendingCount,
      effectiveScope, isContainer,
      loadHost, saveHostname, saveTimezone, applyPreset, openSysctlConfirm, onDangerConfirm,
      closeDanger: () => { showDanger.value = false; },
    };
  },
  template: `
    <div class="flex flex-col gap-3">
      <div v-if="loading" class="panel p-6 text-center text-xs text-fg-muted">正在读取主机与内核信息...</div>
      <template v-else>
        <div class="panel p-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 text-xs">
          <div class="flex flex-col gap-0.5 min-w-0"><span class="text-fg-muted">主机名</span><span class="font-mono text-fg-primary break-all">{{ info.hostname || '-' }}</span></div>
          <div class="flex flex-col gap-0.5 min-w-0"><span class="text-fg-muted">操作系统</span><span class="text-fg-primary break-all">{{ info.operatingSystem || '-' }}</span></div>
          <div class="flex flex-col gap-0.5 min-w-0"><span class="text-fg-muted">内核版本</span><span class="font-mono text-fg-primary break-all">{{ info.kernelVersion || '-' }}</span></div>
          <div class="flex flex-col gap-0.5 min-w-0"><span class="text-fg-muted">架构</span><span class="font-mono text-fg-primary break-all">{{ info.architecture || '-' }}</span></div>
          <div class="flex flex-col gap-0.5 min-w-0"><span class="text-fg-muted">时区</span><span class="font-mono text-fg-primary break-all">{{ info.timezone || '-' }}</span></div>
          <div class="flex flex-col gap-0.5 min-w-0"><span class="text-fg-muted">NTP 校时</span><span class="text-fg-primary">{{ info.ntpEnabled ? (info.ntpSynchronized ? '已启用 · 已同步' : '已启用 · 未同步') : '未启用' }}</span></div>
        </div>

        <div v-if="info.isSupported === false" class="panel p-3 border-warning/50 bg-warning/10 text-warning text-xs">当前宿主环境不支持主机配置写入（仅支持 Linux 宿主穿透环境）。</div>

        <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div class="panel p-3 flex flex-col gap-2">
            <div class="text-xs font-medium text-fg-secondary">{{ isContainer ? '容器主机名修改（RFC 1123）' : '主机名修改（RFC 1123）' }}</div>
            <input v-model="hostnameInput" type="text" class="input font-mono w-full" placeholder="例如 lwt-node-01" :disabled="info.isSupported === false" />
            <div v-if="isContainer" class="text-xs text-fg-muted">仅当前容器运行期内生效，容器重建后恢复启动配置。</div>
            <div class="flex justify-end">
              <button type="button" class="btn btn-primary" :disabled="savingHost || info.isSupported === false" @click="saveHostname()">
                <AppIcon name="save" :size="14" /> {{ savingHost ? '保存中...' : '更新主机名' }}
              </button>
            </div>
          </div>
          <div class="panel p-3 flex flex-col gap-2">
            <div class="text-xs font-medium text-fg-secondary">时区设置（IANA 时区名）</div>
            <input v-model="timezoneInput" type="text" class="input font-mono w-full" placeholder="例如 Asia/Shanghai" :disabled="info.isSupported === false" />
            <div class="flex justify-end">
              <button type="button" class="btn btn-primary" :disabled="savingTz || info.isSupported === false" @click="saveTimezone()">
                <AppIcon name="clock" :size="14" /> {{ savingTz ? '保存中...' : '更新时区' }}
              </button>
            </div>
          </div>
        </div>

        <div v-if="!isContainer" class="panel p-3 flex flex-col gap-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="text-xs font-medium text-fg-secondary">常用 sysctl 参数模板与受控修改 <span class="text-fg-muted">（待提交 {{ pendingCount }} 项）</span></div>
            <button type="button" class="btn btn-primary" :disabled="info.isSupported === false || pendingCount === 0" @click="openSysctlConfirm()">
              <AppIcon name="shield" :size="14" /> 提交内核参数
            </button>
          </div>
          <div class="flex flex-wrap gap-1.5">
            <button v-for="preset in presets" :key="preset.name" type="button" class="btn" @click="applyPreset(preset)">{{ preset.name }}</button>
          </div>
          <div v-if="sysctl.isSupported === false" class="panel p-2.5 border-warning/50 text-warning text-xs">当前环境不支持读取 /proc/sys 内核参数。</div>
          <div v-else class="flex flex-col gap-1.5 max-h-[24rem] overflow-y-auto list-viewport">
            <div v-for="entry in sysctlEntries" :key="entry.key" class="flex flex-col sm:flex-row sm:items-center gap-1.5 border-b border-line-subtle/40 pb-1.5">
              <div class="flex-1 min-w-0">
                <div class="font-mono text-xs text-fg-primary break-all">{{ entry.key }}</div>
                <div class="text-xs text-fg-muted break-words">{{ entry.description }}</div>
              </div>
              <div class="flex items-center gap-2">
                <span class="text-xs text-fg-muted shrink-0">当前 {{ entry.value || '-' }}</span>
                <input v-model="edits[entry.key]" type="text" class="input font-mono w-32" :disabled="!entry.editable || isContainer" :aria-label="entry.key + ' 新值'" />
              </div>
            </div>
          </div>
        </div>
      </template>

      <DangerConfirmModal
        :open="showDanger"
        :scope="effectiveScope"
        action="host.sysctl"
        target="sysctl"
        :params="{ values: pendingValues }"
        title="确认写入内核参数"
        @close="closeDanger()"
        @confirm="onDangerConfirm"
      />
    </div>
  `,
});
