/**
 * 插件中心有限状态机与生命周期守卫（Finite State Machine Pattern）
 *
 * 与后端 LinuxWebTool.Contracts.Features.Plugins.Contracts.PluginState 严格对齐：
 * 0: Stopped, 1: Starting, 2: Running, 3: Crashed, 4: Backoff, 5: Degraded, 6: Disabled, 7: MissingRuntime
 */

export const PLUGIN_STATE = { STOPPED: 0,
  STARTING: 1,
  RUNNING: 2,
  CRASHED: 3,
  BACKOFF: 4,
  DEGRADED: 5,
  DISABLED: 6,
  MISSING_RUNTIME: 7,
  MISSING_DEPENDENCIES: 8,
  PROBING: 9,
  DRAINING: 10,
};

export const RUNTIME_MAP = {
  0: { label: 'Node.js', icon: 'dot', color: 'text-success border-success/30 bg-success/10' },
  1: { label: 'Python', icon: 'terminal', color: 'text-warning border-warning/30 bg-warning/10' },
  2: { label: '.NET AOT', icon: 'zap', color: 'text-accent-soft border-accent/30 bg-accent/10' },
  3: { label: 'Bash', icon: 'terminal', color: 'text-info border-info/30 bg-info/10' },
  4: { label: 'PowerShell', icon: 'terminal', color: 'text-info border-info/30 bg-info/10' },
  5: { label: 'Native', icon: 'settings', color: 'text-fg-secondary border-line-control/30 bg-fg-muted/10' },
  6: { label: 'Go', icon: 'box', color: 'text-action-soft border-action/30 bg-action/10' },
  7: { label: 'Wasm', icon: 'zap', color: 'text-accent-soft border-accent/30 bg-accent/10' },
};

export const STATE_META_MAP = {
  0: { label: '已停止', color: 'bg-surface-3 text-fg-secondary', dotClass: 'bg-fg-muted', textClass: 'text-fg-muted', isAnimated: false },
  1: { label: '启动中', color: 'bg-warning/20 text-warning border border-warning/40 animate-pulse', dotClass: 'bg-warning', textClass: 'text-warning', isAnimated: true },
  2: { label: '运行中', color: 'bg-success/20 text-success border border-success/40', dotClass: 'bg-success', textClass: 'text-success', isAnimated: false },
  3: { label: '异常崩溃', color: 'bg-danger/20 text-danger border border-danger/40', dotClass: 'bg-danger', textClass: 'text-danger', isAnimated: false },
  4: { label: '重试等待', color: 'bg-warning/20 text-warning border border-warning/50', dotClass: 'bg-warning', textClass: 'text-warning', isAnimated: false },
  5: { label: '降级', color: 'bg-warning/20 text-warning border border-warning/50', dotClass: 'bg-warning', textClass: 'text-warning', isAnimated: false },
  6: { label: '已禁用', color: 'bg-surface-3 text-fg-secondary', dotClass: 'bg-fg-muted', textClass: 'text-fg-muted', isAnimated: false },
  7: { label: '缺少环境', color: 'bg-warning/20 text-warning border border-warning/40', dotClass: 'bg-warning', textClass: 'text-warning', isAnimated: false },
  8: { label: '缺少依赖', color: 'bg-danger/20 text-danger border border-danger/40', dotClass: 'bg-danger', textClass: 'text-danger', isAnimated: false },
  9: { label: '探测中', color: 'bg-info/20 text-info border border-info/40 animate-pulse', dotClass: 'bg-info', textClass: 'text-info', isAnimated: true },
  10: { label: '排空中', color: 'bg-warning/20 text-warning border border-warning/40 animate-pulse', dotClass: 'bg-warning', textClass: 'text-warning', isAnimated: true },
};

export class PluginStateMachine {
  /**
   * 判断插件当前是否允许执行【启动】操作
   */
  static canStart(plugin) {
    if (!plugin) return false;
    if (plugin.isMissingRuntime || plugin.state === PLUGIN_STATE.MISSING_RUNTIME) return false;
    if (plugin.isMissingDependencies || plugin.state === PLUGIN_STATE.MISSING_DEPENDENCIES) return false;
    if (plugin.manifest?.enabled === false) return false;

    // 常驻微服务与 Serverless：已停止、崩溃、重试退避、降级状态下允许启动
    if (plugin.profile === 0 || plugin.profile === 2) {
      return (
        plugin.state === PLUGIN_STATE.STOPPED ||
        plugin.state === PLUGIN_STATE.CRASHED ||
        plugin.state === PLUGIN_STATE.BACKOFF ||
        plugin.state === PLUGIN_STATE.DEGRADED
      );
    }

    // 一次性脚本与 Wasm 微函数：只要未禁用且依赖完整，均可执行启动/触发
    return true;
  }

  /**
   * 判断插件当前是否允许执行【停止】操作
   * 支持运行中、启动中以及降级/崩溃/退避状态下的手动停止与熔断重置
   */
  static canStop(plugin) {
    if (!plugin) return false;
    if (plugin.profile !== 0 && plugin.profile !== 2) return false; // 仅常驻微服务与 Serverless 具有运行和停止/休眠概念
    return (
      plugin.state === PLUGIN_STATE.RUNNING ||
      plugin.state === PLUGIN_STATE.STARTING ||
      plugin.state === PLUGIN_STATE.PROBING ||
      plugin.state === PLUGIN_STATE.CRASHED ||
      plugin.state === PLUGIN_STATE.BACKOFF ||
      plugin.state === PLUGIN_STATE.DEGRADED
    );
  }

  /**
   * 判断插件当前是否允许执行【重启】操作
   */
  static canRestart(plugin) {
    if (!plugin) return false;
    if (plugin.profile !== 0 && plugin.profile !== 2) return false;
    if (plugin.isMissingRuntime || plugin.state === PLUGIN_STATE.MISSING_RUNTIME) return false;
    if (plugin.isMissingDependencies || plugin.state === PLUGIN_STATE.MISSING_DEPENDENCIES) return false;
    return plugin.state === PLUGIN_STATE.RUNNING || plugin.state === PLUGIN_STATE.STARTING || plugin.state === PLUGIN_STATE.PROBING;
  }

  /**
   * 获取插件的展示状态元数据
   */
  static getStateMeta(plugin) {
    if (!plugin) return STATE_META_MAP[PLUGIN_STATE.STOPPED];

    if (plugin.isMissingDependencies || plugin.state === PLUGIN_STATE.MISSING_DEPENDENCIES) {
      return STATE_META_MAP[PLUGIN_STATE.MISSING_DEPENDENCIES];
    }
    const isMissing = Boolean(plugin.isMissingRuntime || plugin.state === PLUGIN_STATE.MISSING_RUNTIME);
    if (isMissing) {
      return STATE_META_MAP[PLUGIN_STATE.MISSING_RUNTIME];
    }

    // 一次性脚本类
    if (plugin.profile !== 0) {
      return plugin.manifest?.enabled !== false
        ? { label: '已就绪', color: 'bg-info/20 text-info border border-info/40', dotClass: 'bg-info', textClass: 'text-fg-secondary', isAnimated: false }
        : STATE_META_MAP[PLUGIN_STATE.DISABLED];
    }

    return STATE_META_MAP[plugin.state] || STATE_META_MAP[PLUGIN_STATE.STOPPED];
  }

  /**
   * 获取插件的运行环境元数据
   */
  static getRuntimeMeta(runtime) {
    return RUNTIME_MAP[runtime] || RUNTIME_MAP[5];
  }
}
