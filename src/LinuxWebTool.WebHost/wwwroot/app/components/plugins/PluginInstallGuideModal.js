import { computed, defineComponent, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import { DISTRO_TABS,
  RUNTIME_NAMES,
  buildAggregatedCommand,
  getDependencyScope,
  preferredInstallTarget,
  resolveInstallDistro,
} from './pluginCommandBuilder.js';

export default defineComponent({
  name: 'PluginInstallGuideModal',
  components: { AppIcon },
  props: {
    closeOnBackdrop: { type: Boolean, default: true },
    show: { type: Boolean, default: false },
    plugin: { type: Object, default: () => ({}) },
    env: { type: Object, default: () => ({}) },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const router = useRouter();
    const selectedDistro = ref('');
    const selectedDeps = ref(new Set());
    const includeCoreRuntime = ref(false);
    const editedCommand = ref('');
    const selectedTarget = ref('container');

    const runtimeName = computed(() => {
      const rt = props.plugin?.runtime;
      return RUNTIME_NAMES[rt] || '未知运行时';
    });

    const isPrivilegedContainer = computed(() => {
      return props.env?.isPrivilegedContainer === true;
    });
    const hostTargetNotice = computed(() => `宿主依赖只会安装到宿主，不会自动让容器内插件连接宿主服务。${props.env?.hostDistroKey ? `已检测宿主发行版：${props.env.hostDistroKey}。` : '未能确认宿主发行版；请先手动选择，避免运行错误的包管理命令。'}安装 Incus 后还需单独配置经过审查的 socket 或 TLS API 连接。${isPrivilegedContainer.value ? '' : '当前部署没有宿主执行通道，可复制命令后在目标宿主人工审查并执行。'}`);

    const dependencyList = computed(() => {
      const deps = props.plugin?.dependencies || props.plugin?.manifest?.dependencies;
      if (Array.isArray(deps)) return deps;
      if (deps && typeof deps === 'object' && Array.isArray(deps.items)) return deps.items;
      return [];
    });

    function updateAggregatedCommand() {
      editedCommand.value = buildAggregatedCommand(
        props.plugin,
        dependencyList.value,
        selectedDistro.value,
        selectedDeps.value,
        includeCoreRuntime.value,
        selectedTarget.value
      );
    }

    function isDepSelected(id) {
      return selectedDeps.value.has(id);
    }

    function toggleDep(dep) {
      if (dep.required) return;
      const set = new Set(selectedDeps.value);
      if (set.has(dep.id)) {
        set.delete(dep.id);
      } else {
        set.add(dep.id);
      }
      selectedDeps.value = set;
      updateAggregatedCommand();
    }

    function selectDistro(distroKey) {
      selectedDistro.value = distroKey;
      updateAggregatedCommand();
    }

    function toggleCoreRuntime() {
      includeCoreRuntime.value = !includeCoreRuntime.value;
      updateAggregatedCommand();
    }

    function resetCommand() {
      const set = new Set();
      for (const dep of dependencyList.value) {
        if (dep.required || (dep.recommended && !dep.isInstalled)) {
          set.add(dep.id);
        }
      }
      selectedTarget.value = preferredInstallTarget(
        dependencyList.value.filter((dep) => set.has(dep.id))
      );
      selectedDistro.value = resolveInstallDistro(selectedTarget.value, props.env);
      selectedDeps.value = set;
      includeCoreRuntime.value = props.plugin?.isMissingRuntime === true;
      updateAggregatedCommand();
    }

    watch(
      () => [props.show, props.plugin],
      ([show, p]) => {
        if (show && p) {
          selectedTarget.value = 'container';
          resetCommand();
        }
      },
      { immediate: true }
    );
    watch(selectedTarget, (scope) => {
      selectedDistro.value = resolveInstallDistro(scope, props.env);
      updateAggregatedCommand();
    });

    function closeModal() {
      emit('close');
    }

    function runInTerminal() {
      if (selectedTarget.value === 'host' && !isPrivilegedContainer.value) {
        toast.error('当前部署没有可用的宿主执行通道；请复制命令后在目标宿主上人工审查并执行');
        return;
      }
      if (!editedCommand.value || !editedCommand.value.trim()) {
        toast.info('安装命令为空');
        return;
      }
      router.push({
        path: '/terminal',
        query: {
          exec: editedCommand.value.trim(),
          target: selectedTarget.value,
        },
      });
      closeModal();
    }

    async function copyGuide(text) {
      const content = text || editedCommand.value;
      if (!content) return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(content);
        } else {
          const ta = document.createElement('textarea');
          ta.value = content;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        }
        toast.success('安装命令已成功复制到剪贴板');
      } catch (err) {
        toast.error('复制失败: ' + err.message);
      }
    }

    return { DISTRO_TABS,
      runtimeName,
      isPrivilegedContainer,
      hostTargetNotice,
      selectedDistro,
      selectedDeps,
      includeCoreRuntime,
      editedCommand,
      selectedTarget,
      getDependencyScope,
      dependencyList,
      isDepSelected,
      toggleDep,
      selectDistro,
      toggleCoreRuntime,
      resetCommand,
      closeModal,
      runInTerminal,
      copyGuide,
    };
  },
  template: `
    <div v-if="show" class="fixed inset-0 z-dropdown flex items-center justify-center p-4 bg-scrim-strong backdrop-blur-sm animate-fade-in" role="dialog" aria-modal="true" aria-label="插件安装引导" @click.self="closeOnBackdrop && closeModal()">
      <div class="panel max-w-2xl w-full p-5 flex flex-col gap-4 border-warning/40 animate-scale-up max-h-[92vh] overflow-y-auto">
        <!-- 弹窗标题栏 -->
        <div class="flex items-center justify-between border-b border-line-subtle/50 pb-3">
          <div class="flex items-center gap-2.5">
            <div class="w-8 h-8 rounded bg-warning/10 border border-warning/30 text-warning flex items-center justify-center text-lg">
              <AppIcon name="wrench" :size="18" />
            </div>
            <div>
              <div class="font-display font-semibold text-fg-primary text-sm">插件运行环境与依赖安装引导</div>
              <div class="text-xs text-warning font-mono mt-0.5">
                {{ plugin?.name }} (v{{ plugin?.manifest?.version || '1.0.0' }}) · 目标运行时: {{ runtimeName }}
              </div>
            </div>
          </div>
          <button type="button" class="btn btn-xs hover:border-line-control" @click="closeModal()" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
        </div>

        <!-- 发行版选择 Tab 栏 -->
        <div class="flex items-center gap-1.5 p-1 bg-surface-1/80 rounded border border-line-subtle/50 text-xs overflow-x-auto">
          <button
            v-for="tab in DISTRO_TABS"
            :key="tab.key"
            type="button"
            class="px-2.5 py-1.5 rounded transition-colors whitespace-nowrap text-xs flex items-center gap-1"
            :class="selectedDistro === tab.key ? 'bg-action/20 text-action-soft border border-action/40 font-medium shadow-sm' : 'text-fg-secondary hover:text-fg-primary'"
            @click="selectDistro(tab.key)"
          >
            <span>{{ tab.label }}</span>
          </button>
        </div>

        <!-- 区域 1：核心运行时检测与勾选 -->
        <div class="space-y-1.5">
          <div class="flex items-center justify-between text-xs font-semibold text-fg-secondary">
            <span class="inline-flex items-center gap-1.5"><AppIcon name="rocket" :size="14" /> 1. 核心语言运行时 (Core Runtime)</span>
            <span
              v-if="plugin?.isMissingRuntime"
              class="px-1.5 py-0.5 rounded text-xs bg-warning/20 text-warning border border-warning/30 font-mono"
            >
              <span class="inline-flex items-center gap-1"><AppIcon name="alert" :size="12" /> 缺失待安装</span>
            </span>
            <span
              v-else
              class="px-1.5 py-0.5 rounded text-xs bg-success/20 text-success border border-success/30 font-mono"
            >
              <span class="inline-flex items-center gap-1"><AppIcon name="checkCircle" :size="12" /> 已就绪</span>
            </span>
          </div>

          <div
            class="p-2.5 rounded border transition-colors cursor-pointer flex items-start gap-2.5"
            :class="includeCoreRuntime ? 'bg-action/15 border-action/40' : 'bg-surface-1/60 border-line-strong/50'"
            @click="toggleCoreRuntime()"
          >
            <input
              type="checkbox"
              :checked="includeCoreRuntime"
              class="mt-0.5 accent-action cursor-pointer pointer-events-none"
            />
            <div class="space-y-0.5 flex-1">
              <div class="flex items-center justify-between text-xs">
                <span class="font-medium text-fg-primary">{{ runtimeName }} 解释器与标准库</span>
                <span class="text-xs text-fg-secondary font-mono">
                  {{ plugin?.isMissingRuntime ? '推荐勾选安装' : '环境已存在 (如需重装可勾选)' }}
                </span>
              </div>
              <div class="text-xs text-fg-secondary leading-relaxed font-mono">
                {{ plugin?.missingRuntimeMessage || '提供该插件主进程启动运行的基础环境。' }}
              </div>
            </div>
          </div>
        </div>

        <!-- 区域 2：扩展工具链与可选依赖 (Ecosystem Dependencies) -->
        <div v-if="dependencyList.length > 0" class="space-y-2">
          <div class="flex items-center justify-between text-xs font-semibold text-fg-secondary">
            <span class="inline-flex items-center gap-1.5"><AppIcon name="package" :size="14" /> 2. 可选生态工具链与下游依赖 (Optional Dependencies)</span>
            <span class="text-xs text-action font-mono">勾选后自动聚合为原子安装指令</span>
          </div>

          <div class="space-y-1.5 max-h-48 overflow-y-auto pr-1">
            <div
              v-for="dep in dependencyList"
              :key="dep.id"
              class="p-2.5 rounded border transition-colors cursor-pointer flex items-start gap-2.5"
              :class="isDepSelected(dep.id) ? 'bg-action/15 border-action/40' : 'bg-surface-1/60 border-line-strong/50'"
              @click="toggleDep(dep)"
            >
              <input
                type="checkbox"
                :checked="isDepSelected(dep.id)"
                :disabled="dep.required"
                class="mt-0.5 accent-action cursor-pointer pointer-events-none"
              />
              <div class="space-y-1 flex-1">
                <div class="flex items-center justify-between text-xs">
                  <div class="flex items-center gap-1.5">
                    <span class="font-medium text-fg-primary">{{ dep.name }}</span>
                    <span
                      v-if="dep.required"
                      class="px-1 py-0.2 rounded text-xs bg-danger/20 text-danger border border-danger/30"
                    >必需</span>
                    <span
                      v-else-if="dep.recommended"
                      class="px-1 py-0.2 rounded text-xs bg-action/20 text-action-soft border border-action/30"
                    >推荐</span>
                  </div>
                  <span
                    v-if="dep.isInstalled"
                    class="px-1.5 py-0.2 rounded text-xs bg-success/20 text-success border border-success/30 font-mono"
                  >已就绪</span>
                  <span
                    v-else
                    class="px-1.5 py-0.2 rounded text-xs bg-warning/20 text-warning border border-warning/30 font-mono"
                  >待安装</span>
                </div>
                <div class="text-xs text-fg-secondary leading-relaxed font-mono">
                  {{ dep.description }}
                </div>
                <div class="text-xs text-warning font-mono">目标：{{ getDependencyScope(dep) === 'host' ? '宿主环境' : getDependencyScope(dep) === 'container' ? '当前容器' : '未支持/未知环境' }} · {{ dep.probeStatus === 'Installed' ? '已检测' : dep.probeStatus === 'Missing' ? '未安装' : dep.probeStatus === 'Unsupported' ? '不支持自动探测' : '尚未验证' }}</div>
                <a v-if="dep.installDocumentationUrl" :href="dep.installDocumentationUrl" target="_blank" rel="noopener noreferrer" class="text-xs text-action-soft underline">查看安装说明</a>
                <div
                  v-if="dep.installGuide && dep.installGuide[selectedDistro]"
                  class="text-xs text-action font-mono bg-surface-sunken px-2 py-0.5 rounded truncate"
                  :title="dep.installGuide[selectedDistro]"
                >
                  $ {{ dep.installGuide[selectedDistro] }}
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 区域 3：执行目标切换器（特权容器双向可见） -->
        <div v-if="isPrivilegedContainer" class="p-2.5 rounded bg-surface-1/60 border border-line-subtle/50 text-xs flex flex-col gap-1.5">
          <div class="flex items-center justify-between">
            <span class="text-fg-secondary font-medium inline-flex items-center gap-1.5"><AppIcon name="compass" :size="14" /> 3. 执行目标环境 (Target Scope):</span>
            <span class="text-xs text-action font-mono">特权容器双向穿透支持</span>
          </div>
          <div class="flex items-center gap-4 mt-0.5">
            <label class="flex items-center gap-1.5 cursor-pointer text-fg-secondary text-xs">
              <input type="radio" v-model="selectedTarget" value="container" class="accent-action" />
              <span class="inline-flex items-center gap-1"><AppIcon name="package" :size="12" /> 当前容器</span>
            </label>
            <label class="flex items-center gap-1.5 cursor-pointer text-fg-secondary text-xs">
              <input type="radio" v-model="selectedTarget" value="host" class="accent-action" />
              <span class="inline-flex items-center gap-1"><AppIcon name="server" :size="12" /> 宿主主机</span>
            </label>
          </div>
        </div>

        <!-- 跨宿主安全风险告警守卫 -->
        <div v-if="selectedTarget === 'host'" class="p-2.5 rounded bg-warning/10 border border-warning/30 text-warning text-xs space-y-1">
          <div class="font-semibold flex items-center gap-1.5"><AppIcon name="alert" :size="16" /> 运行环境隔离提示</div>
          <div class="text-xs text-warning leading-relaxed">{{ hostTargetNotice }}</div>
        </div>

        <!-- 区域 4：聚合安装命令编辑区 -->
        <div class="space-y-1.5">
          <div class="flex items-center justify-between text-xs text-fg-secondary">
            <span class="font-semibold text-fg-secondary">
              <span class="inline-flex items-center gap-1.5"><AppIcon name="zap" :size="14" /> 4. 聚合安装执行命令 (已自动去重合并包管理器锁，支持在线编辑):</span>
            </span>
            <button
              type="button"
              class="text-xs text-action hover:text-action-soft"
              @click="resetCommand()"
              title="重置为默认推荐命令"
            >
              <AppIcon name="rotateCcw" :size="14" /> 重置
            </button>
          </div>
          <textarea
            v-model="editedCommand"
            rows="3"
            placeholder="输入或调整要在终端中执行的安装命令..."
            class="w-full p-2.5 bg-surface-0/90 rounded border border-line-subtle/60 font-mono text-xs text-warning focus:outline-none focus:border-action leading-relaxed select-all"
          ></textarea>
        </div>

        <!-- 底部操作按钮 -->
        <div class="flex items-center justify-between pt-2 border-t border-line-subtle/40">
          <button type="button" class="btn btn-xs hover:border-line-control" @click="closeModal()">
            关闭
          </button>
          <div class="flex items-center gap-2">
            <button
              type="button"
              class="btn btn-xs hover:border-action"
              @click="copyGuide(editedCommand)"
            >
              <AppIcon name="clipboard" :size="14" /> 复制命令
            </button>
            <button
              type="button"
              class="btn btn-xs btn-primary flex items-center gap-1.5"
              @click="runInTerminal()"
              :disabled="!editedCommand.trim()"
              title="跳转至 Web 终端自动建立会话并执行"
            >
              <span><AppIcon name="terminal" :size="14" /> 在终端中执行</span>
              <span v-if="isPrivilegedContainer" class="text-xs opacity-80 font-mono">
                ({{ selectedTarget === 'host' ? '宿主' : '容器' }})
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  `,
});
