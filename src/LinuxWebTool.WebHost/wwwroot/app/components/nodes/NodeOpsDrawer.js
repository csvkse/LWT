import { computed, defineComponent, onUnmounted, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import DangerConfirmModal from '../services/DangerConfirmModal.js';
import NodeConfigSyncPanel from './NodeConfigSyncPanel.js';

export default defineComponent({
  name: 'NodeOpsDrawer',
  components: { AppIcon, DangerConfirmModal, NodeConfigSyncPanel },
  props: {
    open: { type: Boolean, default: false },
    show: { type: Boolean, default: false },
    node: { type: Object, default: null },
  },
  emits: ['close', 'changed'],
  setup(props, { emit }) {
    const summary = ref(null);
    const loading = ref(false);
    const busy = ref(false);
    const error = ref('');
    const feedback = ref(null);
    const showDanger = ref(false);
    const dangerAction = ref('');
    const dangerTitle = ref('');
    const dangerParams = ref({});
    const detachPlugins = ref(true);
    const autoActivate = ref(true);
    const idleSwitch = ref(true);
    const restoreDb = ref(false);
    const tag = ref('');
    const probingOnline = ref(false);
    const restartNotice = ref('');
    let probeTimer = null;
    let probeAttempts = 0;

    const visible = computed(() => Boolean(props.open || props.show));
    const currentMode = computed(() => String(summary.value?.mode || '').toLowerCase());
    const maintenancePaused = computed(() => summary.value?.maintenancePaused === true);
    const launcherActive = computed(() => summary.value?.launcherActive === true);
    const updatePolicy = computed(() => (idleSwitch.value ? 'WhenIdle' : 'Immediate'));
    const dangerPrepareUrl = computed(() => (props.node?.id ? API.nodes.opsPrepare(props.node.id) : ''));
    const slots = computed(() => (Array.isArray(summary.value?.slots) ? summary.value.slots : []));

    function modeLabel(mode) {
      return String(mode || '').toLowerCase() === 'full' ? '完整模式' : '代理模式';
    }

    function stopProbe() {
      if (probeTimer) {
        clearTimeout(probeTimer);
        probeTimer = null;
      }
      probingOnline.value = false;
    }

    async function loadSummary() {
      if (!props.node?.id) {
        summary.value = null;
        return;
      }
      loading.value = true;
      error.value = '';
      try {
        const res = await http(API.nodes.opsSummary(props.node.id), { method: 'GET', suppressErrorToast: true });
        if (res.ok && res.data) {
          summary.value = res.data;
        } else {
          summary.value = null;
          error.value = res.message || '加载远端节点运维摘要失败';
        }
      } catch (err) {
        summary.value = null;
        error.value = '加载远端节点运维摘要异常: ' + err.message;
      } finally {
        loading.value = false;
      }
    }

    function close() {
      stopProbe();
      emit('close');
    }

    function openDanger(action, params, title) {
      if (busy.value) return;
      dangerAction.value = action;
      dangerParams.value = params || {};
      dangerTitle.value = title;
      showDanger.value = true;
    }

    function switchMode(mode) {
      const next = String(mode || '').toLowerCase();
      if (!summary.value || busy.value || summary.value.isModeLockedByEnv || currentMode.value === next) return;
      if (next === 'agent' && !summary.value.agentInvokeEnabled) {
        toast.error('请先在远端节点生成并启用代理令牌，再切换到代理模式');
        return;
      }
      openDanger('switch-mode', { mode: next }, next === 'agent' ? '切换为代理模式' : '切换为完整模式');
    }

    function toggleMaintenance() {
      if (!summary.value || busy.value) return;
      const paused = !maintenancePaused.value;
      openDanger('maintenance', { paused }, paused ? '挂起节点维护' : '恢复节点运行');
    }

    function restartNode() {
      openDanger('restart', { detachPlugins: detachPlugins.value }, '平滑重启节点');
    }

    function rotateToken() {
      openDanger('rotate-token', {}, '无损轮换节点密钥');
    }

    function kernelParams() {
      return {
        autoActivate: launcherActive.value && autoActivate.value,
        updatePolicy: updatePolicy.value,
        detachPlugins: detachPlugins.value,
      };
    }

    function pushKernel() {
      openDanger('push-kernel', kernelParams(), '推送本机内核到此节点');
    }

    function pullKernel() {
      openDanger('pull-kernel', kernelParams(), '拉取此节点内核到本机');
    }

    function upgradeRelease() {
      openDanger('upgrade-release', {
        tag: tag.value.trim() || null,
        policy: updatePolicy.value,
        idleGraceSeconds: 30,
        autoApplyHotLayers: true,
        autoActivate: launcherActive.value && autoActivate.value,
        detachPlugins: detachPlugins.value,
      }, '云端 Release 升级');
    }

    function rollbackNode() {
      if (!summary.value || !launcherActive.value || !summary.value.canRollback) return;
      openDanger('rollback', { restoreDatabase: restoreDb.value }, restoreDb.value ? '槽位回滚（含数据库快照）' : '槽位回滚');
    }

    async function probeNode() {
      if (!probingOnline.value || !props.node?.id) return;
      probeAttempts += 1;
      let online = false;
      try {
        const res = await http(API.nodes.probe(props.node.id), { method: 'POST', suppressErrorToast: true });
        online = Boolean(res.ok && String(res.data?.lastStatus || '').toLowerCase() === 'online');
      } catch { online = false; }
      if (!probingOnline.value) return;
      if (online) {
        probingOnline.value = false;
        restartNotice.value = '节点已重新在线';
        toast.success('节点已重新在线');
        await loadSummary();
        emit('changed');
        return;
      }
      if (probeAttempts >= 15) {
        probingOnline.value = false;
        restartNotice.value = '节点暂未恢复在线，请稍后手动探测';
        toast.warning('节点暂未恢复在线');
        return;
      }
      probeTimer = setTimeout(probeNode, 2000);
      if (probeTimer && typeof probeTimer.unref === 'function') probeTimer.unref();
    }

    function startRestartProbe() {
      stopProbe();
      probingOnline.value = true;
      probeAttempts = 0;
      restartNotice.value = '节点重启中，正在轮询探活…';
      probeNode();
    }

    async function executeAction(action, payload) {
      const id = props.node?.id;
      if (!id) return;
      busy.value = true;
      feedback.value = null;
      try {
        const common = { suppressErrorToast: true, body: { confirmToken: payload.confirmToken || null, typedTarget: payload.typedTarget || null } };
        let res;
        if (action === 'switch-mode') {
          res = await http(API.nodes.opsSwitchMode(id), { method: 'POST', ...common, body: { ...common.body, mode: payload.mode } });
        } else if (action === 'rotate-token') {
          res = await http(API.nodes.opsRotateToken(id), { method: 'POST', ...common });
        } else if (action === 'maintenance') {
          res = await http(API.nodes.opsMaintenance(id), { method: 'POST', ...common, body: { ...common.body, paused: payload.paused === true } });
        } else if (action === 'restart') {
          res = await http(API.nodes.opsRestart(id), { method: 'POST', ...common, body: { ...common.body, detachPlugins: payload.detachPlugins === true } });
        } else if (action === 'push-kernel' || action === 'pull-kernel') {
          const url = action === 'push-kernel' ? API.nodes.opsPushKernel(id) : API.nodes.opsPullKernel(id);
          res = await http(url, {
            ...common,
            body: {
              ...common.body,
              autoActivate: payload.autoActivate === true,
              updatePolicy: payload.updatePolicy || 'WhenIdle',
              detachPlugins: payload.detachPlugins === true,
            },
          });
        } else if (action === 'upgrade-release') {
          res = await http(API.nodes.opsUpgradeRelease(id), {
            method: 'POST',
            ...common,
            body: {
              ...common.body,
              tag: payload.tag || null,
              policy: payload.policy || 'WhenIdle',
              idleGraceSeconds: payload.idleGraceSeconds ?? 30,
              autoApplyHotLayers: payload.autoApplyHotLayers !== false,
              autoActivate: payload.autoActivate === true,
              detachPlugins: payload.detachPlugins === true,
            },
          });
        } else if (action === 'rollback') {
          res = await http(API.nodes.opsRollback(id), {
            method: 'POST',
            ...common,
            body: {
              ...common.body,
              targetSlotId: summary.value?.previousSlotId || null,
              restoreDatabase: payload.restoreDatabase === true,
              force: false,
            },
          });
        } else {
          return;
        }
        const data = res.data || {};
        const ok = Boolean(res.ok && data.success !== false);
        const message = data.message || res.message || (ok ? '节点运维操作已完成' : '节点运维操作失败');
        feedback.value = { type: ok ? 'success' : 'error', text: message };
        if (!ok) {
          toast.error(message);
          return;
        }
        toast.success(message);
        emit('changed');
        if (action === 'restart') {
          startRestartProbe();
        } else if (action === 'switch-mode' || action === 'maintenance' || action === 'rotate-token') {
          await loadSummary();
        }
      } catch (err) {
        feedback.value = { type: 'error', text: '节点运维请求异常: ' + err.message };
        toast.error(feedback.value.text);
      } finally {
        busy.value = false;
      }
    }

    async function onDangerConfirm(payload) {
      const action = dangerAction.value;
      const params = { ...dangerParams.value, ...(payload || {}) };
      showDanger.value = false;
      await executeAction(action, params);
    }

    watch(
      () => [visible.value, props.node?.id],
      ([isOpen, id]) => {
        if (isOpen && id) {
          feedback.value = null;
          error.value = '';
          restoreDb.value = false;
          loadSummary();
        } else if (!isOpen) {
          stopProbe();
          showDanger.value = false;
        }
      },
      { immediate: true },
    );

    onUnmounted(stopProbe);

    return {
      summary, loading, busy, error, feedback, showDanger, dangerAction, dangerTitle, dangerParams,
      detachPlugins, autoActivate, idleSwitch, restoreDb, tag, probingOnline, restartNotice,
      visible, currentMode, maintenancePaused, launcherActive, updatePolicy, dangerPrepareUrl, slots,
      modeLabel, loadSummary, close, switchMode, toggleMaintenance, restartNode, rotateToken,
      pushKernel, pullKernel, upgradeRelease, rollbackNode, onDangerConfirm,
    };
  },
  template: `
    <div v-if="visible" class="fixed inset-0 z-modal flex justify-end bg-scrim backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="远程节点运维" @click.self="close()">
      <aside class="panel w-full max-w-xl h-full rounded-none border-l border-line-subtle overflow-y-auto p-4 flex flex-col gap-4">
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle/60 pb-3">
          <div class="min-w-0">
            <h2 class="text-base font-semibold text-fg-primary flex items-center gap-1.5"><AppIcon name="ops" :size="16" /> 节点运维</h2>
            <p class="text-xs text-fg-muted break-all mt-0.5">{{ node?.name || '远程节点' }} · {{ node?.endpoint || '-' }}</p>
          </div>
          <button type="button" class="btn btn-xs shrink-0" @click="close()"><AppIcon name="close" :size="14" /> 关闭</button>
        </div>

        <div v-if="loading" class="text-xs text-action py-4 text-center animate-pulse">正在读取远端节点运行态…</div>
        <div v-else-if="error" class="panel border-danger/50 text-danger text-xs p-3 flex flex-col gap-2">
          <span class="break-words">{{ error }}</span>
          <button type="button" class="btn btn-xs self-start" @click="loadSummary()">重试</button>
        </div>

        <template v-else-if="summary">
          <div v-if="feedback" class="panel p-3 text-xs break-words" :class="feedback.type === 'success' ? 'border-success/50 bg-success/10 text-success' : 'border-danger/50 bg-danger/10 text-danger'">{{ feedback.text }}</div>

          <section class="panel p-3 flex flex-col gap-2.5">
            <h3 class="text-sm font-semibold text-fg-primary">运行模式与状态</h3>
            <dl class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
              <div><dt class="text-fg-muted">当前模式</dt><dd class="text-fg-primary">{{ modeLabel(summary.mode) }}（{{ summary.mode || '-' }}）</dd></div>
              <div><dt class="text-fg-muted">环境变量锁定</dt><dd :class="summary.isModeLockedByEnv ? 'text-warning' : 'text-fg-primary'">{{ summary.isModeLockedByEnv ? '已锁定' : '未锁定' }}</dd></div>
              <div><dt class="text-fg-muted">维护状态</dt><dd :class="maintenancePaused ? 'text-warning' : 'text-success'">{{ maintenancePaused ? '维护挂起中' : '正常运行' }}</dd></div>
              <div><dt class="text-fg-muted">版本 / 架构</dt><dd class="break-all">{{ summary.version || '-' }} · {{ summary.osArch || '-' }}</dd></div>
              <div><dt class="text-fg-muted">底座支持</dt><dd :class="launcherActive ? 'text-success' : 'text-warning'">{{ launcherActive ? 'lwt-launcher 已就绪' : '未检测到 lwt-launcher' }}</dd></div>
              <div><dt class="text-fg-muted">代理令牌</dt><dd>{{ summary.agentInvokeEnabled ? '已开启' : '未开启' }} · {{ summary.tokenSource || '-' }}</dd></div>
            </dl>
            <p v-if="summary.isModeLockedByEnv" class="text-xs text-warning">部署模式由环境变量 LWT_DEPLOY_MODE 锁定，无法在线切换。</p>
            <p v-if="!summary.agentInvokeEnabled" class="text-xs text-warning">尚未开启代理令牌，无法切换到代理模式。</p>
            <div class="flex flex-wrap gap-1.5">
              <button type="button" class="btn btn-xs" :disabled="busy || summary.isModeLockedByEnv || currentMode === 'full'" @click="switchMode('full')">完整模式</button>
              <button type="button" class="btn btn-xs" :disabled="busy || summary.isModeLockedByEnv || currentMode === 'agent' || !summary.agentInvokeEnabled" @click="switchMode('agent')">代理模式</button>
              <button type="button" class="btn btn-xs" :disabled="busy" @click="toggleMaintenance()">{{ maintenancePaused ? '恢复运行' : '维护挂起' }}</button>
              <button type="button" class="btn btn-xs text-danger" :disabled="busy" @click="restartNode()">平滑重启</button>
            </div>
            <label class="flex items-center gap-2 text-xs text-fg-secondary"><input v-model="detachPlugins" type="checkbox" />重启时保活插件</label>
            <div v-if="restartNotice" class="text-xs" :class="probingOnline ? 'text-action' : 'text-fg-muted'">{{ restartNotice }}</div>
          </section>

          <section class="panel p-3 flex flex-col gap-2.5">
            <h3 class="text-sm font-semibold text-fg-primary">安全凭据</h3>
            <p class="text-xs text-fg-muted">通过远端两阶段无损轮换更新代理令牌，主控与远端自动切换；全程不展示令牌明文。</p>
            <button type="button" class="btn btn-xs self-start" :disabled="busy" @click="rotateToken()"><AppIcon name="key" :size="14" /> 无损轮换密钥</button>
          </section>

          <section class="panel p-3 flex flex-col gap-2.5">
            <h3 class="text-sm font-semibold text-fg-primary">内核同步与升级</h3>
            <div v-if="!launcherActive" class="panel border-warning/50 bg-warning/10 text-warning text-xs p-2.5 flex items-start gap-1.5">
              <AppIcon name="alert" :size="14" />
              <span>远端节点未检测到 lwt-launcher 底座，已禁用内核自动激活与槽位回滚。</span>
            </div>
            <div class="flex flex-wrap gap-x-3 gap-y-1.5">
              <label class="flex items-center gap-1.5 text-xs text-fg-secondary"><input v-model="autoActivate" type="checkbox" :disabled="!launcherActive || busy" />自动激活</label>
              <label class="flex items-center gap-1.5 text-xs text-fg-secondary"><input v-model="idleSwitch" type="checkbox" :disabled="busy" />空闲窗切换</label>
              <label class="flex items-center gap-1.5 text-xs text-fg-secondary"><input v-model="detachPlugins" type="checkbox" :disabled="busy" />插件保活</label>
            </div>
            <div class="flex flex-wrap gap-1.5">
              <button type="button" class="btn btn-xs" :disabled="busy" @click="pushKernel()"><AppIcon name="upload" :size="14" /> 推送本机内核到此节点</button>
              <button type="button" class="btn btn-xs" :disabled="busy" @click="pullKernel()"><AppIcon name="download" :size="14" /> 拉取此节点内核到本机</button>
            </div>
            <div class="flex flex-col sm:flex-row sm:items-end gap-2 border-t border-line-subtle/60 pt-2.5">
              <label class="flex flex-col gap-1 text-xs text-fg-secondary flex-1 min-w-0">
                <span>Release Tag（留空使用最新版本）</span>
                <input v-model="tag" type="text" class="input" placeholder="例如 v1.5.0" autocomplete="off" />
              </label>
              <button type="button" class="btn btn-xs btn-primary shrink-0" :disabled="busy" @click="upgradeRelease()"><AppIcon name="rocket" :size="14" /> 云端 Release 升级</button>
            </div>
            <div class="border-t border-line-subtle/60 pt-2.5 flex flex-col gap-2">
              <label class="flex items-center gap-1.5 text-xs text-fg-secondary"><input v-model="restoreDb" type="checkbox" :disabled="!launcherActive || busy" />回滚时恢复 DB 快照（L3 确认）</label>
              <button type="button" class="btn btn-xs text-danger self-start" :disabled="busy || !launcherActive || !summary.canRollback" @click="rollbackNode()"><AppIcon name="rotateCcw" :size="14" /> 槽位回滚</button>
            </div>
            <div class="max-h-48 overflow-y-auto panel p-2 flex flex-col gap-1.5">
              <div class="text-xs text-fg-muted">运行时槽位（{{ slots.length }}）</div>
              <div v-for="slot in slots" :key="slot.slotId" class="panel p-2 text-xs flex flex-wrap items-center gap-1.5">
                <span class="font-mono break-all">{{ slot.slotId }}</span>
                <span v-if="slot.isCurrent" class="badge badge-success">当前</span>
                <span v-if="slot.isPrevious" class="badge badge-warning">上一槽位</span>
                <span v-if="slot.hasDbBackup" class="badge badge-info">含 DB 备份</span>
                <span class="text-fg-muted">{{ slot.version || '-' }} · {{ slot.runtimeMode || '-' }}</span>
              </div>
              <div v-if="slots.length === 0" class="text-xs text-fg-muted">暂无可用的槽位信息。</div>
            </div>
          </section>

          <NodeConfigSyncPanel v-if="node?.id" :node="node" />
        </template>

        <DangerConfirmModal
          :open="showDanger"
          :action="dangerAction"
          :target="node?.name || ''"
          :params="dangerParams"
          :title="dangerTitle"
          :prepare-url="dangerPrepareUrl"
          @close="showDanger = false"
          @confirm="onDangerConfirm"
        />
      </aside>
    </div>
  `,
});
