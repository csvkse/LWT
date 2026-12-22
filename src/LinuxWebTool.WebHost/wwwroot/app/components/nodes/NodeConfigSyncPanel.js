import { computed, defineComponent, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import DangerConfirmModal from '../services/DangerConfirmModal.js';

export default defineComponent({
  name: 'NodeConfigSyncPanel',
  components: { AppIcon, DangerConfirmModal },
  props: {
    node: { type: Object, required: true },
  },
  setup(props) {
    const direction = ref('push');
    const mode = ref('merge');
    const catalog = ref(null);
    const selectedScopes = ref(['mounts', 'plugins-config', 'agents', 'ops']);
    const selectedPluginIds = ref([]);
    const includeSecrets = ref(true);
    const includeNetworkIdentity = ref(false);
    const includeAdmin = ref(false);
    const includeRuntime = ref(false);
    const includeRootAgents = ref(false);
    const restartAffectedPlugins = ref(true);
    const conflictMap = ref({});

    const loadingCatalog = ref(false);
    const previewing = ref(false);
    const applying = ref(false);
    const preview = ref(null);
    const snapshots = ref([]);
    const resultMsg = ref(null);

    const showDanger = ref(false);
    const dangerAction = ref('');
    const dangerTitle = ref('');
    const dangerParams = ref({});
    const pendingRollbackSnapshot = ref('');

    const nodeId = computed(() => props.node?.id || '');
    const prepareUrl = computed(() => (nodeId.value ? API.nodes.opsPrepare(nodeId.value) : ''));
    const lightweightPlugins = computed(() => (catalog.value?.pluginVolumes || []).filter((v) => !v.isHeavyRuntime));
    const heavyPlugins = computed(() => (catalog.value?.pluginVolumes || []).filter((v) => v.isHeavyRuntime));

    const conflictItems = computed(() => {
      if (!preview.value?.domains) return [];
      const list = [];
      for (const d of preview.value.domains) {
        for (const item of d.items || []) {
          if (item.action === 'conflict' || item.resolution) list.push(item);
        }
      }
      return list;
    });

    function buildConflictDecisions() {
      return Object.entries(conflictMap.value)
        .filter(([, res]) => res === 'source' || res === 'target')
        .map(([itemKey, resolution]) => ({ itemKey, resolution }));
    }

    function formatBytes(bytes) {
      if (!bytes) return '0 B';
      if (bytes < 1024) return `${bytes} B`;
      return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(2)} MB`;
    }

    async function loadCatalogAndSnapshots() {
      if (!nodeId.value) return;
      loadingCatalog.value = true;
      try {
        const catUrl = direction.value === 'push'
          ? API.nodes.configSyncLocalCatalog
          : API.nodes.configSyncRemoteCatalog(nodeId.value);
        const [catRes, snapRes] = await Promise.all([
          http(catUrl, { method: 'GET', suppressErrorToast: true }),
          http(API.nodes.configSyncSnapshots(nodeId.value, direction.value), { method: 'GET', suppressErrorToast: true }),
        ]);
        if (!catRes.ok) throw new Error(catRes.message || '读取配置同步目录失败');
        catalog.value = catRes.data || null;
        snapshots.value = snapRes.ok && Array.isArray(snapRes.data) ? snapRes.data : [];
      } catch (err) {
        toast.error('读取配置同步目录失败: ' + err.message);
      } finally {
        loadingCatalog.value = false;
      }
    }

    function toggleScope(scopeId) {
      const set = new Set(selectedScopes.value);
      if (set.has(scopeId)) set.delete(scopeId);
      else set.add(scopeId);
      selectedScopes.value = Array.from(set);
      preview.value = null;
    }

    function togglePlugin(pluginId) {
      const set = new Set(selectedPluginIds.value);
      if (set.has(pluginId)) set.delete(pluginId);
      else set.add(pluginId);
      selectedPluginIds.value = Array.from(set);
      preview.value = null;
    }

    async function runPreview() {
      if (!nodeId.value) return;
      previewing.value = true;
      resultMsg.value = null;
      try {
        const res = await http(API.nodes.configSyncPreview(nodeId.value), {
          method: 'POST',
          body: {
            direction: direction.value, mode: mode.value, scopes: selectedScopes.value,
            pluginIds: selectedPluginIds.value.length > 0 ? selectedPluginIds.value : null,
            includeSecrets: includeSecrets.value, includeNetworkIdentity: includeNetworkIdentity.value,
            includeAdmin: includeAdmin.value, conflictDecisions: buildConflictDecisions(),
          },
        });
        if (!res.ok) throw new Error(res.message || '预检失败');
        preview.value = res.data;
      } catch (err) {
        toast.error('预检失败: ' + err.message);
        resultMsg.value = { type: 'error', text: '预检失败: ' + err.message };
      } finally {
        previewing.value = false;
      }
    }

    async function setConflictResolution(itemKey, resolution) {
      conflictMap.value = { ...conflictMap.value, [itemKey]: resolution };
      await runPreview();
    }

    function openApplyConfirm() {
      if (!preview.value?.planDigest) {
        toast.error('请先执行 Dry-Run 预览');
        return;
      }
      const modeAction = `config-sync-${mode.value}`;
      const dirLabel = direction.value === 'push' ? '推送到远端' : '从远端拉取到本地';
      const modeLabel = mode.value === 'replace-full' ? '全量替换' : mode.value === 'replace-scope' ? '部分替换' : '增量合并';
      dangerAction.value = modeAction;
      dangerTitle.value = `${dirLabel}（${modeLabel}）`;
      dangerParams.value = { mode: mode.value };
      pendingRollbackSnapshot.value = '';
      showDanger.value = true;
    }

    function openRuntimeStreamConfirm() {
      dangerAction.value = 'config-sync-runtime';
      dangerTitle.value = direction.value === 'push' ? '流式推送大体积运行时与 Agent 目录' : '流式拉取大体积运行时与 Agent 目录';
      dangerParams.value = {};
      pendingRollbackSnapshot.value = '';
      showDanger.value = true;
    }

    function openRollbackConfirm(snapId) {
      dangerAction.value = 'config-sync-rollback';
      dangerTitle.value = `回滚配置快照 ${snapId}`;
      dangerParams.value = { snapshotId: snapId };
      pendingRollbackSnapshot.value = snapId;
      showDanger.value = true;
    }

    async function onDangerConfirm(payload) {
      showDanger.value = false;
      const confirmToken = payload?.confirmToken;
      if (!confirmToken || !nodeId.value) return;

      applying.value = true;
      resultMsg.value = null;
      try {
        if (dangerAction.value === 'config-sync-rollback') {
          const res = await http(API.nodes.configSyncRollback(nodeId.value), {
            method: 'POST',
            body: {
              snapshotId: pendingRollbackSnapshot.value,
              direction: direction.value,
              confirmToken,
              restartAffectedPlugins: restartAffectedPlugins.value,
            },
          });
          if (!res.ok) throw new Error(res.message || '执行失败');
          resultMsg.value = { type: 'success', text: res.data?.message || '回滚完成' };
          toast.success(resultMsg.value.text);
          preview.value = null;
        } else if (dangerAction.value === 'config-sync-runtime') {
          const res = await http(API.nodes.configSyncRuntimeStream(nodeId.value), {
            method: 'POST',
            body: {
              direction: direction.value,
              includeRuntime: includeRuntime.value,
              includeRootAgents: includeRootAgents.value,
              runtimePluginIds: selectedPluginIds.value.length > 0 ? selectedPluginIds.value : null,
              confirmToken,
            },
          });
          if (!res.ok) throw new Error(res.message || '执行失败');
          resultMsg.value = { type: 'success', text: res.data?.message || '流式同步完成' };
          toast.success(resultMsg.value.text);
        } else {
          const res = await http(API.nodes.configSyncApply(nodeId.value), {
            method: 'POST',
            body: {
              direction: direction.value,
              mode: mode.value,
              scopes: selectedScopes.value,
              pluginIds: selectedPluginIds.value.length > 0 ? selectedPluginIds.value : null,
              includeSecrets: includeSecrets.value,
              includeNetworkIdentity: includeNetworkIdentity.value,
              includeAdmin: includeAdmin.value,
              includeRuntime: includeRuntime.value,
              includeRootAgents: includeRootAgents.value,
              restartAffectedPlugins: restartAffectedPlugins.value,
              expectedPlanDigest: preview.value?.planDigest || '',
              confirmToken,
              conflictDecisions: buildConflictDecisions(),
            },
          });
          if (!res.ok) throw new Error(res.message || '执行失败');
          resultMsg.value = { type: 'success', text: res.data?.message || '配置同步完成' };
          toast.success(resultMsg.value.text);
          preview.value = null;
        }
        await loadCatalogAndSnapshots();
      } catch (err) {
        resultMsg.value = { type: 'error', text: '执行失败: ' + err.message };
        toast.error(resultMsg.value.text);
      } finally {
        applying.value = false;
      }
    }

    watch(() => [nodeId.value, direction.value], () => {
      preview.value = null;
      conflictMap.value = {};
      loadCatalogAndSnapshots();
    }, { immediate: true });

    watch(mode, () => {
      preview.value = null;
    });

    return {
      direction, mode, catalog, selectedScopes, selectedPluginIds,
      includeSecrets, includeNetworkIdentity, includeAdmin, includeRuntime, includeRootAgents, restartAffectedPlugins,
      loadingCatalog, previewing, applying, preview, snapshots, resultMsg,
      lightweightPlugins, heavyPlugins, conflictItems,
      showDanger, dangerAction, dangerTitle, dangerParams, prepareUrl,
      formatBytes, toggleScope, togglePlugin, runPreview, setConflictResolution,
      openApplyConfirm, openRuntimeStreamConfirm, openRollbackConfirm, onDangerConfirm,
      loadCatalogAndSnapshots,
    };
  },
  template: `
    <section class="panel p-3 flex flex-col gap-3">
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <h3 class="text-sm font-semibold text-fg-primary flex items-center gap-1.5">
          <AppIcon name="refresh" :size="14" /> 配置推送 / 拉取（预览合并或替换）
        </h3>
        <button type="button" class="btn btn-xs" :disabled="loadingCatalog || previewing || applying" @click="loadCatalogAndSnapshots()">刷新目录</button>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
        <div class="flex flex-col gap-1">
          <span class="text-fg-muted">同步方向</span>
          <div class="flex gap-1.5">
            <button type="button" class="btn btn-xs flex-1" :class="direction === 'push' ? 'btn-primary' : ''" @click="direction = 'push'">推送至远端</button>
            <button type="button" class="btn btn-xs flex-1" :class="direction === 'pull' ? 'btn-primary' : ''" @click="direction = 'pull'">拉取到本机</button>
          </div>
        </div>
        <div class="flex flex-col gap-1">
          <span class="text-fg-muted">同步策略</span>
          <select v-model="mode" class="input">
            <option value="merge">增量合并（保留目标独有项）</option>
            <option value="replace-scope">部分替换（仅替换勾选域）</option>
            <option value="replace-full">全量替换（L3 高危确认）</option>
          </select>
        </div>
      </div>

      <div class="flex flex-col gap-1.5 text-xs">
        <span class="text-fg-muted">同步领域</span>
        <div class="flex flex-wrap gap-1.5">
          <button
            v-for="d in (catalog?.domains || []).filter(x => x.id !== 'network-identity' && x.id !== 'admin')"
            :key="d.id"
            type="button"
            class="btn btn-xs"
            :class="selectedScopes.includes(d.id) ? 'btn-primary' : ''"
            @click="toggleScope(d.id)"
          >{{ d.label }}</button>
        </div>
      </div>

      <div v-if="lightweightPlugins.length > 0" class="flex flex-col gap-1.5 text-xs">
        <span class="text-fg-muted">按插件筛选配置卷（留空=同步全部轻量卷，已选 {{ selectedPluginIds.length }} 个）</span>
        <div class="max-h-28 overflow-y-auto flex flex-wrap gap-1 panel p-2">
          <button
            v-for="p in lightweightPlugins"
            :key="p.pluginId"
            type="button"
            class="btn btn-xs"
            :class="selectedPluginIds.includes(p.pluginId) ? 'btn-primary' : ''"
            @click="togglePlugin(p.pluginId)"
          >{{ p.pluginId }} <span class="text-fg-muted">({{ formatBytes(p.sizeBytes) }})</span></button>
        </div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-xs text-fg-secondary">
        <label class="flex items-center gap-1.5"><input v-model="includeSecrets" type="checkbox" />包含凭据（目标端重加密）</label>
        <label class="flex items-center gap-1.5"><input v-model="restartAffectedPlugins" type="checkbox" />热重启受影响插件</label>
        <label class="flex items-center gap-1.5"><input v-model="includeNetworkIdentity" type="checkbox" />含网络隧道身份（EasyTier/FRP）</label>
        <label class="flex items-center gap-1.5"><input v-model="includeAdmin" type="checkbox" />含管理员账号（admin.json）</label>
        <label class="flex items-center gap-1.5"><input v-model="includeRuntime" type="checkbox" />P3 流式同步运行时（{{ heavyPlugins.map(x => x.pluginId).join('/') || 'cloudcli/paseo/dsh' }}）</label>
        <label class="flex items-center gap-1.5"><input v-model="includeRootAgents" type="checkbox" />P3 流式同步 /root Agent 目录</label>
      </div>

      <div class="flex flex-wrap gap-1.5">
        <button type="button" class="btn btn-xs btn-primary" :disabled="previewing || applying" @click="runPreview()">
          <AppIcon name="eye" :size="14" /> {{ previewing ? '正在预检…' : 'Dry-Run 预览' }}
        </button>
        <button type="button" class="btn btn-xs" :class="mode === 'replace-full' ? 'text-danger' : ''" :disabled="!preview || applying" @click="openApplyConfirm()">
          <AppIcon name="check" :size="14" /> {{ applying ? '执行中…' : '确认并执行同步' }}
        </button>
        <button v-if="includeRuntime || includeRootAgents" type="button" class="btn btn-xs" :disabled="applying" @click="openRuntimeStreamConfirm()">
          仅流式同步大包
        </button>
      </div>

      <div v-if="resultMsg" class="panel p-2.5 text-xs break-words" :class="resultMsg.type === 'success' ? 'border-success/50 bg-success/10 text-success' : 'border-danger/50 bg-danger/10 text-danger'">
        {{ resultMsg.text }}
      </div>

      <div v-if="preview" class="panel p-2.5 flex flex-col gap-2 text-xs">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="badge badge-success">新增 {{ preview.totalAdds }}</span>
          <span class="badge badge-info">更新 {{ preview.totalUpdates }}</span>
          <span class="badge badge-danger">删除 {{ preview.totalDeletes }}</span>
          <span class="badge badge-warning">冲突 {{ preview.totalConflicts }}</span>
          <span class="badge">未变 {{ preview.totalUnchanged }}</span>
          <span class="text-fg-muted font-mono ml-auto">{{ (preview.planDigest || '').slice(0, 10) }}</span>
        </div>
        <div v-if="(preview.warnings || []).length" class="max-h-24 overflow-y-auto flex flex-col gap-0.5">
          <div v-for="w in (preview.warnings || [])" :key="w" class="text-warning">{{ w }}</div>
        </div>
        <div v-if="preview.affectedPlugins?.length" class="max-h-20 overflow-y-auto text-fg-muted">受影响插件：{{ preview.affectedPlugins.join(', ') }}</div>

        <div class="max-h-40 overflow-y-auto flex flex-col gap-1">
          <div v-for="d in preview.domains" :key="d.domain" class="flex items-center justify-between border-b border-line-subtle/40 pb-1">
            <span class="text-fg-primary">{{ d.label }}</span>
            <span class="text-fg-muted">+{{ d.adds }} ~{{ d.updates }} -{{ d.deletes }} !{{ d.conflicts }} · {{ formatBytes(d.fileBytes) }}</span>
          </div>
        </div>

        <div v-if="conflictItems.length > 0" class="flex flex-col gap-1.5 border-t border-line-subtle/60 pt-2">
          <span class="text-warning font-semibold">冲突裁决（{{ conflictItems.length }} · 点击切换并刷新摘要）</span>
          <div class="max-h-72 overflow-y-auto pr-1 flex flex-col gap-1.5">
            <div v-for="item in conflictItems" :key="item.itemKey" class="flex flex-wrap items-center justify-between gap-1.5 panel p-1.5">
              <div class="min-w-0">
                <div class="font-mono text-fg-primary break-all">{{ item.displayName }}</div>
                <div class="text-fg-muted">{{ item.kind }}<span v-if="item.secretChanged"> · 凭据变更（已脱敏）</span><span v-if="item.changedFields?.length"> · {{ item.changedFields.join(', ') }}</span></div>
              </div>
              <div class="flex gap-1 shrink-0">
                <button type="button" class="btn btn-xs" :class="item.resolution !== 'target' ? 'btn-primary' : ''" @click="setConflictResolution(item.itemKey, 'source')">以源覆盖</button>
                <button type="button" class="btn btn-xs" :class="item.resolution === 'target' ? 'btn-primary' : ''" @click="setConflictResolution(item.itemKey, 'target')">保留目标</button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-if="snapshots.length > 0" class="border-t border-line-subtle/60 pt-2 flex flex-col gap-1.5 text-xs">
        <span class="text-fg-muted">自动回滚快照（{{ direction === 'push' ? '远端' : '本机' }} · {{ snapshots.length }}）</span>
        <div class="max-h-32 overflow-y-auto flex flex-col gap-1">
          <div v-for="s in snapshots" :key="s.snapshotId" class="panel p-1.5 flex flex-wrap items-center justify-between gap-1.5">
            <div class="min-w-0">
              <span class="font-mono">{{ s.snapshotId }}</span>
              <span class="text-fg-muted"> · {{ s.mode }} · {{ formatBytes(s.sizeBytes) }}</span>
            </div>
            <button type="button" class="btn btn-xs text-danger shrink-0" :disabled="applying" @click="openRollbackConfirm(s.snapshotId)">回滚</button>
          </div>
        </div>
      </div>

      <DangerConfirmModal
        :open="showDanger"
        :action="dangerAction"
        :target="node?.name || ''"
        :params="dangerParams"
        :title="dangerTitle"
        :prepare-url="prepareUrl"
        @close="showDanger = false"
        @confirm="onDangerConfirm"
      />
    </section>
  `,
});
