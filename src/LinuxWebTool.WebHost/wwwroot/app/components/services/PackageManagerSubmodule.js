import { computed, defineComponent, onMounted, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import DangerConfirmModal from './DangerConfirmModal.js';

const PACKAGE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,127}$/;
const PAGE_LIMIT = 100;

export default defineComponent({
  name: 'PackageManagerSubmodule',
  components: { AppIcon, DangerConfirmModal },
  props: {
    targetScope: { type: String, default: 'host' },
  },
  setup(props) {
    const effectiveScope = computed(() => (props.targetScope === 'container' ? 'container' : 'host'));
    const loading = ref(false);
    const actionBusy = ref(false);
    const status = ref({ manager: 'none', supported: false, installedCount: 0, upgradableCount: 0, message: '' });
    const list = ref({ items: [], total: 0, offset: 0, limit: PAGE_LIMIT, supported: false, manager: 'none', message: '' });
    const searchQuery = ref('');
    const filter = ref('all');
    const installName = ref('');
    const logs = ref([]);
    const showLogs = ref(false);
    const showDanger = ref(false);
    const dangerAction = ref('');
    const dangerTarget = ref('');
    const dangerTitle = ref('');
    const dangerParams = ref({});
    const pendingAction = ref(null);

    const supported = computed(() => Boolean(status.value?.supported));
    const managerLabel = computed(() => {
      const raw = String(status.value?.manager || list.value?.manager || 'none').toLowerCase();
      return raw === 'none' || !raw ? '未检测到' : raw;
    });
    const items = computed(() => list.value?.items || []);

    function appendLog(label, data, ok) {
      const output = String(data?.output || data?.message || (ok ? '操作完成' : '操作失败'));
      logs.value.unshift({
        id: `${logs.value.length}-${label}`,
        label,
        success: ok,
        output,
      });
    }

    async function loadStatus() {
      try {
        const res = await http(API.services.packagesStatus, { method: 'GET', params: { scope: effectiveScope.value } });
        if (res.ok && res.data) status.value = res.data;
        else if (res.message) toast.error(res.message);
      } catch (err) {
        toast.error('探测包管理器状态异常: ' + err.message);
      }
    }

    async function loadList() {
      loading.value = true;
      try {
        const res = await http(API.services.packagesList({
          query: String(searchQuery.value || '').trim(),
          filter: filter.value,
          limit: PAGE_LIMIT,
          offset: 0,
        }), { method: 'GET', params: { scope: effectiveScope.value } });
        if (res.ok && res.data) list.value = res.data;
        else if (res.message) toast.error(res.message);
      } catch (err) {
        toast.error('加载软件包列表异常: ' + err.message);
      } finally {
        loading.value = false;
      }
    }

    async function loadAll() {
      await Promise.all([loadStatus(), loadList()]);
    }

    async function setFilter(next) {
      filter.value = next === 'upgradable' ? 'upgradable' : 'all';
      await loadList();
    }

    async function applySearch() {
      await loadList();
    }

    async function refreshIndex() {
      if (!supported.value || actionBusy.value) return;
      actionBusy.value = true;
      try {
        const res = await http(API.services.packagesAction, {
          method: 'POST',
          params: { scope: effectiveScope.value },
          body: { action: 'update-index' },
        });
        if (res.ok && res.data?.success) {
          toast.success(res.data.message || '软件源索引已刷新');
          appendLog('update-index', res.data, true);
          await loadAll();
        } else {
          const msg = res.data?.message || res.message || '刷新索引失败';
          toast.error(msg);
          appendLog('update-index', { output: msg }, false);
        }
      } catch (err) {
        toast.error('刷新索引异常: ' + err.message);
      } finally {
        actionBusy.value = false;
      }
    }

    function openDanger(kind, name, title) {
      const payload = { action: kind, packageName: name };
      pendingAction.value = payload;
      dangerAction.value = 'packages.' + kind;
      dangerTarget.value = name;
      dangerTitle.value = title;
      dangerParams.value = payload;
      showDanger.value = true;
    }

    function openInstall() {
      const name = String(installName.value || '').trim();
      if (!PACKAGE_NAME_RE.test(name)) {
        toast.warning('包名不合法：仅允许字母数字与 . + _ -，且不能以特殊字符开头');
        return;
      }
      openDanger('install', name, '确认安装软件包（L2 双重确认）');
    }

    function openUpgrade(pkg) {
      const name = String(typeof pkg === 'string' ? pkg : pkg?.name || '').trim();
      if (!name) return;
      openDanger('upgrade', name, '确认升级软件包（L2 双重确认）');
    }

    function openRemove(pkg) {
      const name = String(typeof pkg === 'string' ? pkg : pkg?.name || '').trim();
      if (!name) return;
      openDanger('remove', name, '确认卸载软件包（L3 强确认）');
    }

    async function onDangerConfirm(confirm) {
      showDanger.value = false;
      const payload = pendingAction.value;
      if (!payload) return;
      actionBusy.value = true;
      try {
        const res = await http(API.services.packagesAction, {
          method: 'POST',
          params: { scope: effectiveScope.value },
          body: {
            ...payload,
            confirmToken: confirm?.confirmToken,
            typedTarget: confirm?.typedTarget ?? null,
          },
        });
        if (res.ok && res.data?.success) {
          toast.success(res.data.message || '软件包操作完成');
          appendLog(`${payload.action} ${payload.packageName || ''}`.trim(), res.data, true);
          if (payload.action === 'install') installName.value = '';
          await loadAll();
        } else {
          const msg = res.data?.message || res.message || '软件包操作失败';
          toast.error(msg);
          appendLog(`${payload.action} ${payload.packageName || ''}`.trim(), { output: msg }, false);
        }
      } catch (err) {
        toast.error('软件包操作异常: ' + err.message);
      } finally {
        actionBusy.value = false;
        pendingAction.value = null;
      }
    }

    onMounted(() => loadAll());
    watch(() => props.targetScope, () => { loadAll(); });

    return {
      loading, actionBusy, status, list, searchQuery, filter, installName, logs, showLogs,
      showDanger, dangerAction, dangerTarget, dangerTitle, dangerParams,
      effectiveScope,
      supported, managerLabel, items,
      loadAll, loadStatus, loadList, setFilter, applySearch, refreshIndex,
      openInstall, openUpgrade, openRemove, onDangerConfirm,
      toggleLogs: () => { showLogs.value = !showLogs.value; },
      closeDanger: () => { showDanger.value = false; },
    };
  },
  template: `
    <div class="flex flex-col gap-3">
      <div class="panel p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2.5 min-w-0">
          <AppIcon class="text-action-soft shrink-0" name="package" :size="16" />
          <div class="min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="font-display font-semibold text-fg-primary text-sm">系统软件管理</span>
              <span class="badge border-line-strong text-fg-muted">包管理器：{{ managerLabel }}</span>
              <span class="badge border-line-strong text-fg-secondary">已安装 {{ status.installedCount || 0 }} · 可升级 {{ status.upgradableCount || 0 }}</span>
            </div>
            <div class="text-xs text-fg-secondary mt-0.5">升级 / 安装需 L2 双重确认，卸载需 L3 强确认（输入精确包名）</div>
          </div>
        </div>
        <button type="button" class="btn btn-xs" :disabled="loading || actionBusy" @click="loadAll()">
          <AppIcon name="refresh" :size="14" /> 刷新
        </button>
      </div>

      <div v-if="!supported" class="panel p-4 flex flex-col gap-1 text-xs text-warning">
        <div class="font-medium">当前宿主机未检测到受支持的包管理器（apt / dnf / apk），系统软件管理为只读降级状态。</div>
        <div class="text-fg-secondary break-words">{{ status.message || list.message || '仅展示探测说明，不提供安装、升级或卸载能力。' }}</div>
      </div>

      <template v-else>
        <div class="panel p-3 flex flex-wrap items-center gap-2">
          <input v-model="searchQuery" type="text" class="input font-mono flex-1 min-w-[10rem]" placeholder="搜索包名" autocomplete="off" spellcheck="false" @keyup.enter="applySearch()" />
          <button type="button" class="btn btn-xs" @click="applySearch()">搜索</button>
          <button type="button" class="btn btn-xs" :class="filter === 'all' ? 'border-action bg-action/15 text-action-soft' : ''" @click="setFilter('all')">全部</button>
          <button type="button" class="btn btn-xs" :class="filter === 'upgradable' ? 'border-action bg-action/15 text-action-soft' : ''" @click="setFilter('upgradable')">可升级</button>
          <button type="button" class="btn btn-xs" :disabled="actionBusy" @click="refreshIndex()">
            <AppIcon name="refresh" :size="12" /> 刷新索引
          </button>
          <input v-model="installName" type="text" class="input font-mono flex-1 min-w-[10rem]" placeholder="安装新包（包名）" autocomplete="off" spellcheck="false" @keyup.enter="openInstall()" />
          <button type="button" class="btn btn-xs btn-primary" :disabled="actionBusy" @click="openInstall()">
            <AppIcon name="check" :size="12" /> 安装
          </button>
        </div>

        <div v-if="loading" class="panel p-6 text-center text-xs text-fg-muted">正在加载软件包列表...</div>
        <div v-else-if="items.length === 0" class="panel p-6 text-center text-xs text-fg-muted">未找到匹配的软件包。</div>
        <template v-else>
          <div class="panel p-3 hidden md:block overflow-x-auto overflow-y-auto max-h-[28rem] list-viewport">
            <table class="w-full text-xs">
              <thead>
                <tr class="text-fg-muted border-b border-line-subtle/50">
                  <th class="text-left py-1.5">包名</th>
                  <th class="text-left py-1.5">已装版本</th>
                  <th class="text-left py-1.5">候选版本</th>
                  <th class="text-left py-1.5">说明</th>
                  <th class="text-right py-1.5">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="pkg in items" :key="pkg.name" class="border-b border-line-subtle/20">
                  <td class="py-1.5 font-mono font-semibold text-fg-primary break-all">{{ pkg.name }}</td>
                  <td class="py-1.5 font-mono text-fg-secondary break-all">{{ pkg.installedVersion || '—' }}</td>
                  <td class="py-1.5 font-mono text-fg-secondary break-all">{{ pkg.candidateVersion || '—' }}</td>
                  <td class="py-1.5 text-fg-secondary break-all">{{ pkg.description || '—' }}</td>
                  <td class="py-1.5 text-right">
                    <div class="flex items-center justify-end gap-1.5">
                      <button v-if="pkg.upgradable" type="button" class="btn btn-xs hover:border-action/40" :disabled="actionBusy" @click="openUpgrade(pkg)">升级</button>
                      <button type="button" class="btn btn-xs hover:border-danger/40 text-danger" :disabled="actionBusy" @click="openRemove(pkg)">卸载</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="md:hidden flex flex-col gap-2 max-h-[28rem] overflow-y-auto list-viewport">
            <div v-for="pkg in items" :key="'m-' + pkg.name" class="panel p-3 flex flex-col gap-1.5">
              <div class="flex items-center justify-between gap-2 flex-wrap">
                <span class="font-mono text-xs font-semibold text-fg-primary break-all">{{ pkg.name }}</span>
                <span v-if="pkg.upgradable" class="badge border-warning/50 text-warning">可升级</span>
              </div>
              <div class="text-xs text-fg-secondary break-all">已装: <span class="font-mono">{{ pkg.installedVersion || '—' }}</span> · 候选: <span class="font-mono">{{ pkg.candidateVersion || '—' }}</span></div>
              <div v-if="pkg.description" class="text-xs text-fg-muted break-all">{{ pkg.description }}</div>
              <div class="flex items-center gap-1.5 flex-wrap pt-1">
                <button v-if="pkg.upgradable" type="button" class="btn btn-xs hover:border-action/40" :disabled="actionBusy" @click="openUpgrade(pkg)">升级</button>
                <button type="button" class="btn btn-xs hover:border-danger/40 text-danger" :disabled="actionBusy" @click="openRemove(pkg)">卸载</button>
              </div>
            </div>
          </div>
        </template>

        <div v-if="logs.length > 0" class="panel p-3 flex flex-col gap-2">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-medium text-fg-secondary">命令输出日志（{{ logs.length }}）</span>
            <button type="button" class="btn btn-xs" @click="toggleLogs()">{{ showLogs ? '收起日志' : '展开日志' }}</button>
          </div>
          <div v-if="showLogs" class="flex flex-col gap-2 max-h-[16rem] overflow-y-auto list-viewport">
            <div v-for="entry in logs" :key="entry.id" class="flex flex-col gap-1">
              <div class="text-xs" :class="entry.success ? 'text-success' : 'text-danger'">{{ entry.label }} · {{ entry.success ? '成功' : '失败' }}</div>
              <pre class="output-block font-mono text-xs text-fg-secondary whitespace-pre-wrap break-words select-text">{{ entry.output }}</pre>
            </div>
          </div>
        </div>
      </template>

      <DangerConfirmModal
        :open="showDanger"
        :scope="effectiveScope"
        :action="dangerAction"
        :target="dangerTarget"
        :params="dangerParams"
        :title="dangerTitle"
        @close="closeDanger()"
        @confirm="onDangerConfirm"
      />
    </div>
  `,
});
