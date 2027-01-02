import { computed, defineComponent, onBeforeUnmount, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginVersionPanel',
  components: { AppIcon },
  props: {
    plugin: { type: Object, default: null },
    visible: { type: Boolean, default: false },
  },
  setup(props) {
    const loading = ref(false);
    const busy = ref(false);
    const errorMsg = ref('');
    const data = ref(null);
    const selectedVersion = ref('latest');
    const installJob = ref(null);
    let pollTimer = null;

    const versioning = computed(() => props.plugin?.manifest?.versioning || null);
    const isEnabled = computed(() => Boolean(versioning.value && versioning.value.enabled));
    const isRunning = computed(() => props.plugin?.state === 2);
    const controlBase = computed(() => {
      if (!props.plugin?.id) return '';
      const prefix = props.plugin?.manifest?.ingress?.controlPlane?.prefix || '/_control';
      return `/plugins/${encodeURIComponent(props.plugin.id)}${prefix.startsWith('/') ? prefix : '/' + prefix}`;
    });

    const activeVersion = computed(() => data.value?.activeVersion || '');
    const latestVersion = computed(() => data.value?.latest || '');
    const installedList = computed(() => Array.isArray(data.value?.installed) ? data.value.installed : []);
    const distTagEntries = computed(() => {
      const tags = data.value?.distTags || {};
      return Object.entries(tags)
        .filter(([k]) => k !== 'latest')
        .map(([tag, ver]) => ({ tag, ver }));
    });
    const allVersions = computed(() => Array.isArray(data.value?.versions) ? data.value.versions : []);
    const canActivate = computed(() => Boolean(
      selectedVersion.value
      && installedList.value.includes(selectedVersion.value)
      && selectedVersion.value !== activeVersion.value
      && !busy.value
    ));
    const isInstalling = computed(() => Boolean(
      installJob.value && (installJob.value.state === 'running' || installJob.value.state === 'queued')
    ));

    function stopPoll() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    async function ctrlGet(path) {
      const res = await http(`${controlBase.value}${path}`, { method: 'GET', suppressErrorToast: true });
      if (!res.ok) throw new Error(res.data?.error || res.message || `HTTP ${res.status}`);
      return res.data || {};
    }

    async function ctrlPost(path, body) {
      const res = await http(`${controlBase.value}${path}`, { method: 'POST', body, suppressErrorToast: true });
      if (!res.ok) throw new Error(res.data?.error || res.message || `HTTP ${res.status}`);
      return res.data || {};
    }

    async function loadVersions(forceRefresh = false) {
      if (!isEnabled.value || !isRunning.value || !controlBase.value) return;
      loading.value = true;
      errorMsg.value = '';
      try {
        const res = await ctrlGet(forceRefresh ? '/versions?refresh=1' : '/versions');
        data.value = res;
        if (forceRefresh) toast.success(`已拉取 ${res.versions?.length || 0} 个版本`);
      } catch (err) {
        errorMsg.value = err?.message || '版本目录查询失败';
        if (forceRefresh) toast.error(errorMsg.value);
      } finally {
        loading.value = false;
      }
    }

    function startPoll() {
      stopPoll();
      pollTimer = setInterval(async () => {
        try {
          const job = await ctrlGet('/install');
          installJob.value = job;
          if (!job || !['running', 'queued'].includes(job.state)) {
            stopPoll();
            if (job?.state === 'succeeded') {
              toast.success(`安装完成：${job.result?.version || ''}`);
              await loadVersions(false);
            } else if (job?.state === 'failed') {
              toast.error(`安装失败：${job.error || ''}`);
            }
          }
        } catch { /* keep polling */ }
      }, 2000);
    }

    async function handleInstall() {
      if (!selectedVersion.value || busy.value || isInstalling.value) return;
      busy.value = true;
      try {
        const res = await ctrlPost('/install', { version: selectedVersion.value });
        installJob.value = { state: 'running', percent: 5, step: 'queued', id: res.jobId };
        toast.success(`已提交安装任务（${res.version || selectedVersion.value}）`);
        startPoll();
      } catch (err) {
        toast.error(err?.message || '提交安装失败');
      } finally {
        busy.value = false;
      }
    }

    async function handleActivate() {
      if (!canActivate.value) return;
      busy.value = true;
      try {
        const res = await ctrlPost('/versions/activate', { version: selectedVersion.value });
        toast.success(`已切换到 ${res.activeVersion}${res.restartTriggered ? '（正在重启）' : ''}`);
        await loadVersions(false);
      } catch (err) {
        toast.error(err?.message || '切换版本失败');
      } finally {
        busy.value = false;
      }
    }

    watch(
      () => [props.visible, props.plugin?.id, props.plugin?.state],
      ([vis]) => {
        if (vis && isEnabled.value && isRunning.value) {
          loadVersions(false);
        } else {
          stopPoll();
        }
      },
      { immediate: true }
    );

    onBeforeUnmount(stopPoll);

    return {
      isEnabled,
      isRunning,
      loading,
      busy,
      errorMsg,
      activeVersion,
      latestVersion,
      installedList,
      distTagEntries,
      allVersions,
      selectedVersion,
      canActivate,
      isInstalling,
      installJob,
      loadVersions,
      handleInstall,
      handleActivate,
    };
  },
  template: `
    <div v-if="isEnabled" class="panel p-3 space-y-2 text-xs">
      <div class="flex items-center justify-between gap-2">
        <span class="font-medium text-fg-primary flex items-center gap-1.5">
          <AppIcon name="box" :size="14" />
          <span>运行时版本管理</span>
        </span>
        <button
          type="button"
          class="btn btn-ghost btn-xs border border-line-subtle text-action-soft disabled:opacity-40"
          :disabled="!isRunning || loading"
          @click="loadVersions(true)"
        >{{ loading ? '拉取中…' : '拉取版本' }}</button>
      </div>

      <div v-if="!isRunning" class="text-fg-muted">插件未运行，启动后可查询并切换运行时版本。</div>
      <template v-else>
        <div class="flex items-center justify-between gap-2">
          <span class="text-fg-secondary">当前版本</span>
          <span class="font-mono text-fg-primary">{{ activeVersion || '未安装' }}</span>
        </div>
        <div class="flex items-center justify-between gap-2">
          <span class="text-fg-secondary">最新版本</span>
          <span class="font-mono" :class="latestVersion && activeVersion && latestVersion !== activeVersion ? 'text-warning' : 'text-success'">
            {{ latestVersion || (errorMsg ? '查询失败' : '—') }}
            <template v-if="latestVersion && activeVersion && latestVersion !== activeVersion">（可升级）</template>
          </span>
        </div>
        <div v-if="errorMsg" class="text-warning break-all">{{ errorMsg }}</div>

        <select v-model="selectedVersion" class="input input-sm w-full font-mono text-xs">
          <option value="latest">latest（自动最新{{ latestVersion ? ' → ' + latestVersion : '' }}）</option>
          <optgroup v-if="distTagEntries.length" label="Dist-Tags 标签">
            <option v-for="item in distTagEntries" :key="'tag-' + item.tag" :value="item.tag">{{ item.tag }} → {{ item.ver }}</option>
          </optgroup>
          <optgroup v-if="installedList.length" label="本地已安装（可直接切换）">
            <option v-for="v in installedList" :key="'inst-' + v" :value="v">{{ v }}{{ v === activeVersion ? ' [当前]' : ' [已安装]' }}</option>
          </optgroup>
          <optgroup v-if="allVersions.length" :label="'全部发布版本 (' + allVersions.length + ')'">
            <option v-for="v in allVersions" :key="'all-' + v" :value="v">{{ v }}{{ v === activeVersion ? ' [当前]' : installedList.includes(v) ? ' [已安装]' : '' }}</option>
          </optgroup>
        </select>

        <div v-if="isInstalling && installJob" class="text-action-soft font-mono">
          安装中：{{ installJob.step || 'running' }}（{{ installJob.percent || 0 }}%）
        </div>

        <div class="flex items-center gap-2">
          <button
            type="button"
            class="btn btn-primary btn-xs flex-1 disabled:opacity-40"
            :disabled="busy || isInstalling"
            @click="handleInstall()"
          >{{ isInstalling ? '安装中…' : '安装 / 升级' }}</button>
          <button
            type="button"
            class="btn btn-secondary btn-xs disabled:opacity-40"
            :disabled="!canActivate || isInstalling"
            @click="handleActivate()"
          >切换版本</button>
        </div>
      </template>
    </div>
  `,
});
