import { computed, defineComponent, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { openConfirm } from '../store/modal.js';
import { toast } from '../store/toast.js';
import { formatTime } from '../utils/format.js';
import AppIcon from '../components/AppIcon.js';

const NEW_GROUP = '__new__';

// 常用 Cron 预设（Unix 5 段格式，服务端会自动转为 Quartz 格式）
const CRON_PRESETS = [
  { label: '每分钟', value: '* * * * *' },
  { label: '每 5 分钟', value: '*/5 * * * *' },
  { label: '每 30 分钟', value: '*/30 * * * *' },
  { label: '每小时', value: '0 * * * *' },
  { label: '每天 09:00', value: '0 9 * * *' },
  { label: '工作日 09:00', value: '0 9 * * 1-5' },
  { label: '每周日 03:00', value: '0 3 * * 0' },
  { label: '每月 1 号 00:00', value: '0 0 1 * *' },
];

export default defineComponent({
  name: 'SchedulesView',
  components: { AppIcon },
  setup() {
    const router = useRouter();
    const tasks = ref([]);
    const commands = ref([]);
    const workflows = ref([]);
    const plugins = ref([]);
    const mcpTools = ref([]);
    const remoteHosts = ref([]);
    const groups = ref([]);
    const loading = ref(false);
    const runningId = ref(null);
    const isPrivilegedContainer = ref(false);
    const showMobileStats = ref(false);
    const enabledTaskCount = computed(() => tasks.value.filter((t) => t.enabled).length);

    const showEditor = ref(false);
    const editingId = ref(null);
    const saving = ref(false);
    const form = reactive({
      name: '',
      commandId: '',
      cronExpression: '*/5 * * * *',
      enabled: true,
      groupId: '',
      newGroupName: '',
      timeoutSeconds: 60,
      isPinned: false,
      arguments: '',
      targetBizType: 0,
      workflowId: '',
      targetHostMode: 0,
      targetHostId: '',
      targetHostIds: '',
      failurePolicy: 0,
      executionTarget: 'container',
      pluginId: '',
      pluginMethod: 'POST',
      pluginPath: '',
      pluginPayload: '',
      pluginAutoStart: true,
      mcpToolName: '',
      mcpArgsJson: '{}',
      maxRetries: 0,
      notifyOnFailure: false,
      misfirePolicy: 0,
    });

    const selectedCommand = computed(() => commands.value.find((c) => c.id === form.commandId));
    const selectedWorkflow = computed(() => workflows.value.find((w) => w.id === form.workflowId));

    // 检查是否存在关联已删除主机的孤儿任务
    const orphanedTasks = computed(() => {
      return tasks.value.filter((t) => t.targetHostMode === 1 && t.targetHostId && !remoteHosts.value.some((h) => h.id === t.targetHostId));
    });

    function getHostStatus(hostId) {
      if (!hostId) return { label: '未指定', dot: 'bg-fg-muted', isDeleted: false };
      const host = remoteHosts.value.find((h) => h.id === hostId);
      if (!host) return { label: '已删除主机', dot: 'bg-danger', isDeleted: true };
      return {
        label: `${host.name || host.host}`,
        dot: 'bg-success',
        isDeleted: false,
      };
    }

    function optionLabel(command) {
      if (command.scriptType === 1) return `${command.name}（脚本）`;
      const text = command.commandText.replace(/\s+/g, ' ').trim();
      return `${command.name}（${text.length > 48 ? text.slice(0, 48) + '…' : text}）`;
    }

    async function load() {
      loading.value = true;
      try {
        const [taskResult, commandResult, groupResult, hostResult, wfResult, plgResult, mcpResult] = await Promise.all([
          http(API.schedules.list, { method: 'GET' }),
          http(API.commands.list, { method: 'GET' }),
          http(API.groups.list, { method: 'GET', params: { bizType: 1 } }),
          http(API.remoteHosts.list, { method: 'GET' }),
          http(API.workflows.list, { method: 'GET' }),
          http(API.plugins.list, { method: 'GET' }),
          http(API.schedules.mcpTools, { method: 'GET' }),
        ]);
        if (taskResult.ok) tasks.value = taskResult.data;
        if (commandResult.ok) commands.value = commandResult.data;
        if (groupResult.ok) groups.value = groupResult.data;
        if (hostResult.ok) remoteHosts.value = hostResult.data || [];
        if (wfResult.ok) workflows.value = wfResult.data || [];
        if (plgResult.ok) plugins.value = Array.isArray(plgResult.data) ? plgResult.data : (plgResult.data?.items || []);
        if (mcpResult.ok) mcpTools.value = Array.isArray(mcpResult.data) ? mcpResult.data : [];
        try {
          const envRes = await http(API.services.environment);
          if (envRes.ok && envRes.data) {
            isPrivilegedContainer.value = envRes.data.isPrivilegedContainer === true;
          }
        } catch { }
      } finally {
        loading.value = false;
      }
    }

    function onCommandSelectChange(e) {
      const cmdId = e.target.value;
      form.commandId = cmdId;
      // 智能非侵入预选偏好目标主机
      if (!editingId.value) {
        const cmd = commands.value.find((c) => c.id === cmdId);
        if (cmd?.defaultTargetHostId) {
          form.targetHostMode = 1;
          form.targetHostId = cmd.defaultTargetHostId;
        } else {
          form.targetHostMode = 0;
          form.targetHostId = '';
        }
        if (cmd?.executionTarget) {
          form.executionTarget = cmd.executionTarget;
        }
      }
    }

    function openCreate() {
      editingId.value = null;
      const firstCmd = commands.value[0];
      Object.assign(form, {
        name: '',
        commandId: firstCmd?.id || '',
        cronExpression: '*/5 * * * *',
        enabled: true,
        groupId: '',
        newGroupName: '',
        timeoutSeconds: 60,
        isPinned: false,
        arguments: '',
        targetBizType: 0,
        workflowId: workflows.value[0]?.id || '',
        targetHostMode: firstCmd?.defaultTargetHostId ? 1 : 0,
        targetHostId: firstCmd?.defaultTargetHostId || '',
        targetHostIds: '',
        failurePolicy: 0,
        executionTarget: firstCmd?.executionTarget || 'container',
        pluginId: plugins.value[0]?.id || '',
        pluginMethod: 'POST',
        pluginPath: '',
        pluginPayload: '',
        pluginAutoStart: true,
        mcpToolName: mcpTools.value[0]?.name || '',
        mcpArgsJson: '{}',
        maxRetries: 0,
        notifyOnFailure: false,
        misfirePolicy: 0,
      });
      showEditor.value = true;
    }

    function openEdit(task) {
      editingId.value = task.id;
      let pCfg = {};
      if (task.pluginConfigJson) {
        try { pCfg = JSON.parse(task.pluginConfigJson) || {}; } catch { pCfg = {}; }
      }
      Object.assign(form, {
        name: task.name,
        commandId: task.commandId,
        cronExpression: task.cronExpression,
        enabled: task.enabled,
        groupId: task.groupId || '',
        newGroupName: '',
        timeoutSeconds: task.timeoutSeconds || 60,
        isPinned: task.isPinned,
        arguments: task.arguments || '',
        targetBizType: task.targetBizType || 0,
        workflowId: task.workflowId || '',
        targetHostMode: task.targetHostMode || 0,
        targetHostId: task.targetHostId || '',
        targetHostIds: task.targetHostIds || '',
        failurePolicy: task.failurePolicy || 0,
        executionTarget: task.executionTarget || 'container',
        pluginId: pCfg.pluginId || plugins.value[0]?.id || '',
        pluginMethod: pCfg.method || 'POST',
        pluginPath: pCfg.path || '',
        pluginPayload: pCfg.payload || '',
        pluginAutoStart: pCfg.autoStart !== false,
        mcpToolName: pCfg.toolName || mcpTools.value[0]?.name || '',
        mcpArgsJson: pCfg.argumentsJson || '{}',
        maxRetries: task.maxRetries || 0,
        notifyOnFailure: Boolean(task.notifyOnFailure),
        misfirePolicy: task.misfirePolicy || 0,
      });
      showEditor.value = true;
    }

    async function save() {
      if (!form.name.trim()) return toast.error('请输入任务名称');
      const bizType = Number(form.targetBizType) || 0;
      let pluginConfigJson = null;
      if (bizType === 1) {
        if (!form.workflowId) return toast.error('请选择要执行的工作流');
      } else if (bizType === 2) {
        if (!form.pluginId) return toast.error('请选择目标插件');
        pluginConfigJson = JSON.stringify({
          pluginId: form.pluginId,
          method: form.pluginMethod || 'GET',
          path: form.pluginPath || '',
          payload: form.pluginPayload || null,
          contentType: 'application/json',
          autoStart: Boolean(form.pluginAutoStart),
        });
      } else if (bizType === 3) {
        if (!form.mcpToolName) return toast.error('请选择 MCP 工具');
        if (form.mcpArgsJson.trim()) {
          try { JSON.parse(form.mcpArgsJson); } catch { return toast.error('MCP 参数必须是有效 JSON'); }
        }
        pluginConfigJson = JSON.stringify({
          toolName: form.mcpToolName,
          argumentsJson: form.mcpArgsJson.trim() || null,
        });
      } else {
        if (!form.commandId) return toast.error('请选择要执行的指令');
      }
      saving.value = true;
      try {
        let groupId = form.groupId;
        if (groupId === NEW_GROUP) {
          const name = form.newGroupName.trim();
          if (!name) return toast.error('请输入新分组名称');
          const created = await http(API.groups.list, { method: 'POST', body: { name, bizType: 1, sortOrder: 0 } });
          if (!created.ok) return;
          groupId = created.data.id;
          await load();
        }
        const payload = {
          name: form.name,
          commandId: bizType === 0 ? form.commandId : '00000000-0000-0000-0000-000000000000',
          cronExpression: form.cronExpression,
          enabled: form.enabled,
          groupId: groupId || null,
          isPinned: form.isPinned,
          timeoutSeconds: Number(form.timeoutSeconds) || null,
          arguments: form.arguments || null,
          targetBizType: bizType,
          workflowId: bizType === 1 ? (form.workflowId || null) : null,
          targetHostMode: Number(form.targetHostMode) || 0,
          targetHostId: form.targetHostId || null,
          targetHostIds: form.targetHostIds || null,
          failurePolicy: Number(form.failurePolicy) || 0,
          executionTarget: form.executionTarget || 'container',
          pluginConfigJson,
          maxRetries: Number(form.maxRetries) || 0,
          notifyOnFailure: Boolean(form.notifyOnFailure),
          misfirePolicy: Number(form.misfirePolicy) || 0,
        };
        const request = editingId.value
          ? http(API.schedules.item(editingId.value), { method: 'PUT', body: payload })
          : http(API.schedules.list, { method: 'POST', body: payload });
        const result = await request;
        if (result.ok) {
          toast.success(editingId.value ? '任务已更新并同步调度' : '任务已创建并启用调度');
          showEditor.value = false;
          await load();
        }
      } finally {
        saving.value = false;
      }
    }

    async function rerouteOrphanedToLocal() {
      openConfirm({
        title: '一键改派本地执行',
        message: `检测到 ${orphanedTasks.value.length} 个任务关联的主机已不存在，是否全部自动改派为「本地执行」并保留原调度？`,
        confirmText: '立即改派',
        onConfirm: async () => {
          for (const task of orphanedTasks.value) {
            await http(API.schedules.item(task.id), {
              method: 'PUT',
              body: {
                name: task.name,
                commandId: task.commandId,
                cronExpression: task.cronExpression,
                enabled: task.enabled,
                groupId: task.groupId,
                isPinned: task.isPinned,
                timeoutSeconds: task.timeoutSeconds,
                arguments: task.arguments,
                targetBizType: task.targetBizType,
                workflowId: task.workflowId,
                targetHostMode: 0,
                targetHostId: null,
                targetHostIds: null,
                failurePolicy: task.failurePolicy,
                executionTarget: task.executionTarget || 'container',
                pluginConfigJson: task.pluginConfigJson || null,
                maxRetries: task.maxRetries || 0,
                notifyOnFailure: Boolean(task.notifyOnFailure),
                misfirePolicy: task.misfirePolicy || 0,
              },
            });
          }
          toast.success('已全部安全改派至本地主机');
          await load();
        },
      });
    }

    async function toggleEnabled(task) {
      const result = await http(API.schedules.toggle(task.id), { method: 'POST' });
      if (result.ok) {
        toast.success(result.data.enabled ? '任务已启用' : '任务已停用');
        await load();
      }
    }

    async function runNow(task) {
      runningId.value = task.id;
      try {
        const result = await http(API.schedules.runNow(task.id), { method: 'POST' });
        if (result.ok) toast.success(`「${task.name}」已触发，稍后在执行历史中查看结果`);
      } finally {
        runningId.value = null;
      }
    }

    async function togglePin(task) {
      const result = await http(API.schedules.item(task.id), {
        method: 'PUT',
        body: {
          name: task.name,
          commandId: task.commandId,
          cronExpression: task.cronExpression,
          enabled: task.enabled,
          groupId: task.groupId,
          isPinned: !task.isPinned,
          timeoutSeconds: task.timeoutSeconds,
          arguments: task.arguments || null,
          targetBizType: task.targetBizType,
          workflowId: task.workflowId,
          targetHostMode: task.targetHostMode,
          targetHostId: task.targetHostId,
          targetHostIds: task.targetHostIds,
          failurePolicy: task.failurePolicy,
          executionTarget: task.executionTarget || 'container',
          pluginConfigJson: task.pluginConfigJson || null,
          maxRetries: task.maxRetries || 0,
          notifyOnFailure: Boolean(task.notifyOnFailure),
          misfirePolicy: task.misfirePolicy || 0,
        },
      });
      if (result.ok) await load();
    }

    function remove(task) {
      openConfirm({
        title: '删除定时任务',
        message: `确定删除任务「${task.name}」（${task.cronExpression}）？调度将同步移除。`,
        confirmText: '删除',
        danger: true,
        onConfirm: async () => {
          const result = await http(API.schedules.item(task.id), { method: 'DELETE' });
          if (result.ok) {
            toast.success('任务已删除');
            await load();
          }
        },
      });
    }

    function goRecords(task) {
      router.push({ path: '/history', query: { taskId: task.id } });
    }

    onMounted(load);

    return {
      tasks, commands, workflows, plugins, mcpTools, remoteHosts, groups, loading, runningId,
      showEditor, editingId, form, saving, openCreate, openEdit, save,
      toggleEnabled, runNow, togglePin, remove, goRecords,
      selectedCommand, selectedWorkflow, optionLabel, onCommandSelectChange,
      orphanedTasks, rerouteOrphanedToLocal, getHostStatus,
      CRON_PRESETS, NEW_GROUP, formatTime, isPrivilegedContainer,
      showMobileStats, enabledTaskCount,
    };
  },
  template: `
    <div class="flex flex-col gap-4">
      <!-- 孤儿主机一键改派横幅 -->
      <div v-if="orphanedTasks.length > 0"
           class="panel p-3.5 border-warning/50 bg-warning/10 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-sm">
        <div class="flex items-center gap-2 text-warning min-w-0">
          <AppIcon class="shrink-0" name="alert" :size="14" />
          <span>检测到 {{ orphanedTasks.length }} 个定时任务关联的远端主机已被删除，调度已触发自动跳过防护。</span>
        </div>
        <button class="btn btn-xs btn-primary shrink-0" @click="rerouteOrphanedToLocal()">一键改派本地执行</button>
      </div>

      <div class="hidden md:flex items-center gap-2">
        <h2 class="text-sm text-fg-secondary min-w-0 truncate">定时任务 <span class="hidden md:inline text-fg-muted">（支持单机、远端主机分发与工作流编排，具备熔断与缺失自动跳过）</span></h2>
        <button class="btn btn-primary ml-auto shrink-0" @click="openCreate()"><AppIcon name="plus" :size="14" /> 新建任务</button>
      </div>
      <div class="md:hidden panel mobile-toolbar" data-testid="schedules-mobile-toolbar">
        <button type="button" class="flex-1 min-w-0 flex items-center gap-1.5 text-left" :aria-expanded="showMobileStats ? 'true' : 'false'" aria-controls="schedules-mobile-stats" @click="showMobileStats = !showMobileStats">
          <AppIcon name="activity" :size="14" class="shrink-0 text-action-soft" />
          <span class="text-xs text-fg-secondary truncate">任务 {{ tasks.length }} · 启用 {{ enabledTaskCount }}</span>
          <AppIcon :name="showMobileStats ? 'chevron-up' : 'chevron-down'" :size="14" class="shrink-0 text-fg-muted" />
        </button>
        <button class="btn btn-xs btn-primary hit-target shrink-0 whitespace-nowrap" @click="openCreate()"><AppIcon name="plus" :size="14" /> 新建任务</button>
      </div>
      <div v-if="showMobileStats" id="schedules-mobile-stats" class="md:hidden grid grid-cols-3 gap-2">
        <div class="panel p-3"><div class="text-xs text-fg-secondary">任务总数</div><div class="mt-0.5 text-lg font-semibold text-fg-primary font-mono">{{ tasks.length }}</div></div>
        <div class="panel p-3"><div class="text-xs text-success">已启用</div><div class="mt-0.5 text-lg font-semibold text-fg-primary font-mono">{{ enabledTaskCount }}</div></div>
        <div class="panel p-3"><div class="text-xs text-fg-muted">已停用</div><div class="mt-0.5 text-lg font-semibold text-fg-primary font-mono">{{ tasks.length - enabledTaskCount }}</div></div>
      </div>

      <div class="hidden md:block panel overflow-x-auto list-viewport">
        <table class="data-table min-w-[58rem]">
          <thead>
            <tr>
              <th class="w-8 whitespace-nowrap"></th>
              <th class="whitespace-nowrap">任务名称</th>
              <th class="whitespace-nowrap">目标对象</th>
              <th class="whitespace-nowrap">执行目标</th>
              <th class="whitespace-nowrap">Cron 计划</th>
              <th class="whitespace-nowrap">分组</th>
              <th class="whitespace-nowrap">状态</th>
              <th class="whitespace-nowrap">上次执行</th>
              <th class="whitespace-nowrap">下次执行</th>
              <th class="text-right whitespace-nowrap">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!tasks.length && !loading"><td colspan="10" class="text-fg-muted py-8 text-center">暂无定时任务，点右上角「新建任务」</td></tr>
            <tr v-for="task in tasks" :key="task.id">
              <td>
                <button class="w-5 h-5 inline-flex items-center justify-center text-sm transition-colors" :class="task.isPinned ? 'text-warning' : 'text-fg-muted hover:text-warning'" @click="togglePin(task)" aria-label="收藏"><AppIcon name="star" :size="16" /></button>
              </td>
              <td class="text-fg-primary font-medium">{{ task.name }}</td>
              <td class="max-w-[12rem]">
                <div class="truncate text-action-soft font-mono text-xs flex items-center gap-1.5" :title="task.commandText">
                  <span class="truncate">{{ task.commandName }}</span>
                  <span v-if="task.targetBizType === 1" class="badge border-accent/50 text-accent-soft !text-[0.625rem] shrink-0">工作流</span>
                  <span v-else-if="task.targetBizType === 2" class="badge border-info/50 text-info !text-[0.625rem] shrink-0">插件</span>
                  <span v-else-if="task.targetBizType === 3" class="badge border-warning/50 text-warning !text-[0.625rem] shrink-0">MCP</span>
                  <span v-else-if="task.scriptType === 1" class="badge border-accent/50 text-accent-soft !text-[0.625rem] shrink-0">脚本</span>
                </div>
              </td>
              <td class="whitespace-nowrap text-xs">
                <template v-if="task.targetHostMode === 1">
                  <span class="badge" :class="getHostStatus(task.targetHostId).isDeleted ? 'border-danger/60 text-danger' : 'border-action/50 text-action-soft'">
                    <span class="inline-block w-1.5 h-1.5 rounded-full mr-1" :class="getHostStatus(task.targetHostId).dot"></span>
                    {{ getHostStatus(task.targetHostId).label }}
                  </span>
                </template>
                <template v-else-if="task.targetHostMode === 2">
                  <span class="badge border-info/50 text-info"><AppIcon name="globe" :size="12" /> 多主机分发</span>
                </template>
                <template v-else>
                  <span v-if="task.executionTarget === 'host'" class="badge border-warning/50 text-warning"><AppIcon name="server" :size="12" /> 宿主主机</span>
                  <span v-else class="badge border-line-strong/50 text-fg-secondary"><AppIcon name="box" :size="12" /> 当前容器</span>
                </template>
              </td>
              <td><span class="badge border-accent/50 text-accent-soft font-mono">{{ task.cronExpression }}</span></td>
              <td class="text-fg-muted">{{ task.groupName || '—' }}</td>
              <td>
                <button class="badge" :class="task.enabled ? 'border-success/50 text-success' : 'border-line-strong/60 text-fg-muted'"
                        @click="toggleEnabled(task)"><AppIcon name="dot" :size="16" />{{ task.enabled ? ' 启用' : ' 停用' }}</button>
              </td>
              <td class="whitespace-nowrap text-fg-secondary text-xs">{{ formatTime(task.lastRunTime) }}</td>
              <td class="whitespace-nowrap text-xs" :class="task.enabled ? 'text-action-soft' : 'text-fg-muted'">{{ formatTime(task.nextRunTime) }}</td>
              <td class="text-right whitespace-nowrap">
                <div class="inline-flex items-center gap-1.5">
                  <button class="btn btn-xs btn-primary" :disabled="runningId === task.id || !task.enabled" @click="runNow(task)">
                    <AppIcon name="play" :size="16" />{{ runningId === task.id ? '触发中…' : ' 运行' }}
                  </button>
                  <button class="btn btn-xs" @click="goRecords(task)">记录</button>
                  <button class="btn btn-xs" @click="openEdit(task)">编辑</button>
                  <button class="btn btn-xs btn-danger" @click="remove(task)">删除</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 移动端卡片列表：无横向滚动 -->
      <div class="md:hidden flex flex-col gap-2 list-viewport" data-testid="schedules-mobile-list">
        <div v-if="!tasks.length && !loading" class="panel p-6 text-center text-fg-muted text-xs">暂无定时任务</div>
        <div v-for="task in tasks" :key="task.id" class="panel p-3 flex flex-col gap-2 min-w-0">
          <div class="flex items-start justify-between gap-2 min-w-0">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5 min-w-0">
                <button class="w-5 h-5 inline-flex items-center justify-center shrink-0" :class="task.isPinned ? 'text-warning' : 'text-fg-muted'" @click="togglePin(task)" aria-label="收藏"><AppIcon name="star" :size="16" /></button>
                <span class="font-medium text-fg-primary truncate">{{ task.name }}</span>
              </div>
              <div class="mt-1 font-mono text-xs text-action-soft truncate">{{ task.commandName }}</div>
            </div>
            <button class="badge shrink-0" :class="task.enabled ? 'border-success/50 text-success' : 'border-line-strong/60 text-fg-muted'" @click="toggleEnabled(task)">{{ task.enabled ? '启用' : '停用' }}</button>
          </div>
          <div class="flex flex-wrap items-center gap-1.5 text-xs">
            <span class="badge border-accent/50 text-accent-soft font-mono">{{ task.cronExpression }}</span>
            <span class="badge">{{ task.groupName || '未分组' }}</span>
            <span class="text-fg-muted">上次 {{ formatTime(task.lastRunTime) }}</span>
            <span class="text-fg-muted">下次 {{ formatTime(task.nextRunTime) }}</span>
          </div>
          <div class="card-actions">
            <button class="btn btn-xs btn-primary hit-target" :disabled="runningId === task.id || !task.enabled" @click="runNow(task)"><AppIcon name="play" :size="14" />{{ runningId === task.id ? '触发中…' : '运行' }}</button>
            <button class="btn btn-xs hit-target" @click="goRecords(task)">记录</button>
            <button class="btn btn-xs hit-target" @click="openEdit(task)">编辑</button>
            <button class="btn btn-xs btn-danger hit-target" @click="remove(task)">删除</button>
          </div>
        </div>
      </div>

      <!-- 编辑任务弹窗 -->
      <div v-if="showEditor" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="定时任务编辑器">
        <div class="panel w-full max-w-lg p-5 max-h-[90vh] overflow-y-auto">
          <h3 class="font-display text-base text-action-soft mb-4">{{ editingId ? '编辑任务' : '新建任务' }}</h3>
          <div class="flex flex-col gap-3">
            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">任务名称 *</span>
              <input class="input" v-model="form.name" placeholder="例如：每日清理临时目录" />
            </label>

            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">调度对象类型</span>
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <button class="btn btn-xs" :class="Number(form.targetBizType) === 0 ? 'btn-primary' : ''" @click="form.targetBizType = 0"><AppIcon name="terminal" :size="14" /> 指令/脚本</button>
                <button class="btn btn-xs" :class="Number(form.targetBizType) === 1 ? 'btn-primary' : ''" @click="form.targetBizType = 1"><AppIcon name="shuffle" :size="14" /> 工作流</button>
                <button class="btn btn-xs" :class="Number(form.targetBizType) === 2 ? 'btn-primary' : ''" @click="form.targetBizType = 2"><AppIcon name="puzzle" :size="14" /> 插件直调</button>
                <button class="btn btn-xs" :class="Number(form.targetBizType) === 3 ? 'btn-primary' : ''" @click="form.targetBizType = 3"><AppIcon name="zap" :size="14" /> MCP 工具</button>
              </div>
            </label>

            <!-- 指令模式 -->
            <template v-if="Number(form.targetBizType) === 0">
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">执行指令 / 脚本 *</span>
                <select class="input" :value="form.commandId" @change="onCommandSelectChange($event)">
                  <option value="" disabled>请选择指令</option>
                  <option v-for="command in commands" :key="command.id" :value="command.id">{{ optionLabel(command) }}</option>
                </select>
                <template v-if="selectedCommand">
                  <div class="output-block !max-h-24 !text-[0.7rem] mt-1.5 overflow-x-auto whitespace-pre-wrap break-all">{{ selectedCommand.commandText }}</div>
                  <template v-if="selectedCommand.scriptType === 1">
                    <label class="block mt-1.5">
                      <span class="text-xs text-fg-muted mb-1 block">脚本位置参数</span>
                      <input class="input font-mono" v-model="form.arguments" placeholder="例如：/var/log 20" />
                    </label>
                  </template>
                </template>
              </label>

              <!-- 执行目标节点选择 -->
              <div class="panel p-3 border-line-subtle/60 bg-surface-1/50 flex flex-col gap-2">
                <span class="text-xs text-action-soft font-medium">执行目标节点绑定</span>
                <div class="flex gap-2">
                  <button class="btn btn-xs flex-1" :class="Number(form.targetHostMode) === 0 ? 'btn-primary' : ''" @click="form.targetHostMode = 0"><AppIcon name="server" :size="14" /> 本地主机</button>
                  <button class="btn btn-xs flex-1" :class="Number(form.targetHostMode) === 1 ? 'btn-primary' : ''" @click="form.targetHostMode = 1"><AppIcon name="globe" :size="14" /> 远端单主机</button>
                  <button class="btn btn-xs flex-1" :class="Number(form.targetHostMode) === 2 ? 'btn-primary' : ''" @click="form.targetHostMode = 2"><AppIcon name="globe" :size="14" /> 多主机分发</button>
                </div>
                <div v-if="Number(form.targetHostMode) === 0 && isPrivilegedContainer" class="flex flex-col gap-1 p-2 rounded bg-surface-0/60 border border-line-subtle/40 text-xs">
                  <div class="flex items-center justify-between">
                    <span class="text-fg-secondary font-medium">执行目标 (Target):</span>
                    <span class="text-xs text-action font-mono">特权容器穿透</span>
                  </div>
                  <div class="flex flex-wrap items-center gap-2 sm:gap-4 mt-0.5">
                    <label class="flex items-center gap-1.5 cursor-pointer text-fg-secondary">
                      <input type="radio" v-model="form.executionTarget" value="container" class="accent-action" />
                      <span class="inline-flex items-center gap-1.5"><AppIcon name="package" :size="14" /> 当前容器</span>
                    </label>
                    <label class="flex items-center gap-1.5 cursor-pointer text-fg-secondary">
                      <input type="radio" v-model="form.executionTarget" value="host" class="accent-action" />
                      <span class="inline-flex items-center gap-1.5"><AppIcon name="server" :size="14" /> 宿主主机 (nsenter穿透)</span>
                    </label>
                  </div>
                </div>
                <div v-if="Number(form.targetHostMode) === 1" class="mt-1">
                  <select class="input" v-model="form.targetHostId">
                    <option value="" disabled>请选择目标远端主机</option>
                    <option v-for="h in remoteHosts" :key="h.id" :value="h.id"> {{ h.name || h.host }} ({{ h.host }}:{{ h.port }})</option>
                  </select>
                </div>
                <div v-if="Number(form.targetHostMode) === 2" class="mt-1">
                  <input class="input font-mono" v-model="form.targetHostIds" placeholder="主机 ID 列表，用英文逗号分隔" />
                </div>
              </div>
            </template>

            <!-- 工作流模式 -->
            <template v-else-if="Number(form.targetBizType) === 1">
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">工作流定义 *</span>
                <select class="input" v-model="form.workflowId">
                  <option value="" disabled>请选择工作流</option>
                  <option v-for="wf in workflows" :key="wf.id" :value="wf.id"> {{ wf.name }}</option>
                </select>
                <div v-if="selectedWorkflow" class="text-xs text-fg-secondary mt-1">
                  {{ selectedWorkflow.description || '无工作流描述' }}
                </div>
              </label>
            </template>

            <!-- 插件直调模式 -->
            <template v-else-if="Number(form.targetBizType) === 2">
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <label class="block sm:col-span-2">
                  <span class="text-xs text-fg-muted mb-1 block">目标插件 *</span>
                  <select class="input" v-model="form.pluginId">
                    <option value="" disabled>请选择插件</option>
                    <option v-for="p in plugins" :key="p.id" :value="p.id">{{ p.name || p.id }} ({{ p.id }})</option>
                  </select>
                </label>
                <label class="block">
                  <span class="text-xs text-fg-muted mb-1 block">HTTP 方法</span>
                  <select class="input font-mono" v-model="form.pluginMethod">
                    <option value="GET">GET</option>
                    <option value="POST">POST</option>
                    <option value="PUT">PUT</option>
                    <option value="PATCH">PATCH</option>
                    <option value="DELETE">DELETE</option>
                  </select>
                </label>
              </div>
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">接口路径 / 动作名</span>
                <input class="input font-mono" v-model="form.pluginPath" placeholder="例如：/providers/reconcile 或 /api/v1/gc" />
              </label>
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">请求体 JSON（可选）</span>
                <textarea class="input font-mono" rows="3" v-model="form.pluginPayload" placeholder='{"dryRun": false}'></textarea>
              </label>
              <label class="flex items-center gap-2 text-xs text-fg-secondary">
                <input type="checkbox" v-model="form.pluginAutoStart" class="accent-action" /> 插件未运行时自动拉起（经 PluginBroker 统一注入内部密钥）
              </label>
            </template>

            <!-- MCP 工具直调模式 -->
            <template v-else-if="Number(form.targetBizType) === 3">
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">MCP 工具 *</span>
                <select class="input font-mono" v-model="form.mcpToolName">
                  <option value="" disabled>请选择 MCP 工具</option>
                  <option v-for="tool in mcpTools" :key="tool.name" :value="tool.name">{{ tool.name }} — {{ (tool.description || '').slice(0, 36) }}</option>
                </select>
              </label>
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">工具参数 JSON</span>
                <textarea class="input font-mono" rows="3" v-model="form.mcpArgsJson" placeholder='{}'></textarea>
              </label>
            </template>

            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">Cron 表达式 *</span>
              <input class="input font-mono" v-model="form.cronExpression" placeholder="*/5 * * * *" />
              <div class="flex flex-wrap gap-1.5 mt-1.5">
                <button v-for="preset in CRON_PRESETS" :key="preset.value" class="btn btn-xs font-mono"
                        :class="form.cronExpression === preset.value ? 'btn-primary' : ''"
                        @click="form.cronExpression = preset.value">{{ preset.label }}</button>
              </div>
            </label>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">分组</span>
                <select class="input" v-model="form.groupId">
                  <option value="">不分组</option>
                  <option v-for="group in groups" :key="group.id" :value="group.id">{{ group.name }}</option>
                  <option :value="NEW_GROUP">＋ 新建分组…</option>
                </select>
              </label>
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">超时（秒）</span>
                <input class="input" type="number" min="1" max="86400" v-model="form.timeoutSeconds" />
              </label>
            </div>

            <input v-if="form.groupId === NEW_GROUP" class="input" v-model="form.newGroupName" placeholder="新分组名称" />
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">瞬时故障重试（Polly 退避）</span>
                <select class="input" v-model.number="form.maxRetries">
                  <option :value="0">不重试 (0)</option>
                  <option :value="1">重试 1 次</option>
                  <option :value="2">重试 2 次</option>
                  <option :value="3">重试 3 次</option>
                </select>
              </label>
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">错失触发策略</span>
                <select class="input" v-model.number="form.misfirePolicy">
                  <option :value="0">跳过漏跑 (DoNothing)</option>
                  <option :value="1">重启后补跑一次 (FireAndProceed)</option>
                </select>
              </label>
            </div>
            <div class="flex flex-wrap gap-5">
              <label class="flex items-center gap-2 text-sm text-fg-secondary">
                <input type="checkbox" v-model="form.enabled" class="accent-action" /> 创建后启用
              </label>
              <label class="flex items-center gap-2 text-sm text-fg-secondary">
                <input type="checkbox" v-model="form.isPinned" class="accent-action" /> 置顶显示
              </label>
              <label class="flex items-center gap-2 text-sm text-fg-secondary">
                <input type="checkbox" v-model="form.notifyOnFailure" class="accent-action" /> 失败自动告警
              </label>
            </div>
          </div>
          <div class="flex justify-end gap-2 mt-5">
            <button class="btn" @click="showEditor = false">取消</button>
            <button class="btn btn-primary" :disabled="saving" @click="save()">{{ saving ? '保存中…' : '保存' }}</button>
          </div>
        </div>
      </div>
    </div>
  `,
});
