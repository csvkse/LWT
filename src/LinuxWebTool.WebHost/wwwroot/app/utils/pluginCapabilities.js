import { PluginStateMachine } from './pluginStateMachine.js';

export const PLUGIN_GOVERNANCE_STATE = Object.freeze({
  ACTIVE: 'active',
  ARCHIVED: 'archived',
});

const ARCHIVED_BLOCK_REASON = '插件已归档，请先取消归档后再运行';

/**
 * 声明式插件能力矩阵：集中解析治理态（归档）与运行时态下的可执行能力位。
 * 纯函数，无副作用，供视图与组件统一消费。
 */
export function resolvePluginCapabilities(plugin, { archived = false } = {}) {
  if (archived === true) {
    return {
      governanceState: PLUGIN_GOVERNANCE_STATE.ARCHIVED,
      archived: true,
      canStart: false,
      canRestart: false,
      canExecute: false,
      canToggleAutoStart: false,
      canOpenWorkbench: false,
      blockReason: ARCHIVED_BLOCK_REASON,
    };
  }

  const hasPlugin = Boolean(plugin);
  return {
    governanceState: PLUGIN_GOVERNANCE_STATE.ACTIVE,
    archived: false,
    canStart: PluginStateMachine.canStart(plugin),
    canRestart: PluginStateMachine.canRestart(plugin),
    canExecute: hasPlugin,
    canToggleAutoStart: hasPlugin,
    canOpenWorkbench: hasPlugin,
    blockReason: '',
  };
}
