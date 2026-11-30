/**
 * 插件中心顶部控制区状态机与活跃过滤胶囊适配器（FSM & Adapter Pattern）
 */

const PROFILE_LABELS = {
  service: '常驻微服务',
  function: '弹性微函数',
  task: '运维指令',
};

const LIFECYCLE_LABELS = {
  interpreted: '解释执行',
  precompiled: '预编译模块',
  sourcecompiled: '源码构建',
};

const PROTOCOL_LABELS = {
  http: 'HTTP',
  uds: 'UDS',
  wasmabi: 'WasmAbi',
  cli: 'CLI',
};

const STATE_LABELS = {
  running: '运行中',
  ready: '待命/就绪',
  stopped: '已停止',
  disabled: '已禁用',
  degraded: '异常/降级',
  missing: '缺少依赖',
};

/**
 * 活跃过滤条件胶囊适配器：将 8 个正交过滤维度统一映射为可一键移除的胶囊数组
 */
export class ActiveFilterChipsAdapter {
  static adapt(ctx, groups = []) {
    if (!ctx) return [];
    const chips = [];

    if (ctx.profileTab && ctx.profileTab !== 'all') {
      chips.push({
        key: 'profileTab',
        label: '工作负载',
        valueText: PROFILE_LABELS[ctx.profileTab] || ctx.profileTab,
      });
    }
    if (ctx.onlyFavorites) {
      chips.push({
        key: 'onlyFavorites',
        label: '仅看',
        valueText: '⭐ 收藏',
      });
    }
    if (ctx.customGroupFilter && ctx.customGroupFilter !== 'all') {
      const grp = ctx.customGroupFilter === '__ungrouped__'
        ? { icon: '🧩', name: '未分组' }
        : groups.find((g) => g.id === ctx.customGroupFilter);
      chips.push({
        key: 'customGroupFilter',
        label: '分组',
        valueText: grp ? `${grp.icon || '📁'} ${grp.name}` : ctx.customGroupFilter,
      });
    }
    if (ctx.lifecycleFilter && ctx.lifecycleFilter !== 'all') {
      chips.push({
        key: 'lifecycleFilter',
        label: '生命周期',
        valueText: LIFECYCLE_LABELS[ctx.lifecycleFilter] || ctx.lifecycleFilter,
      });
    }
    if (ctx.protocolFilter && ctx.protocolFilter !== 'all') {
      chips.push({
        key: 'protocolFilter',
        label: '协议',
        valueText: PROTOCOL_LABELS[ctx.protocolFilter] || ctx.protocolFilter,
      });
    }
    if (ctx.stateFilter && ctx.stateFilter !== 'all') {
      chips.push({
        key: 'stateFilter',
        label: '状态',
        valueText: STATE_LABELS[ctx.stateFilter] || ctx.stateFilter,
      });
    }
    if (ctx.categoryFilter && ctx.categoryFilter !== 'all') {
      chips.push({
        key: 'categoryFilter',
        label: '分类',
        valueText: ctx.categoryFilter,
      });
    }
    if (ctx.searchKeyword && String(ctx.searchKeyword).trim()) {
      chips.push({
        key: 'searchKeyword',
        label: '关键词',
        valueText: String(ctx.searchKeyword).trim(),
      });
    }

    return chips;
  }
}

/**
 * 顶部状态与过滤区有限状态机（HeaderPanelFSM）
 * 状态：COLLAPSED_SIMPLE | COLLAPSED_FILTER_DRAWER | EXPANDED_DETAIL
 */
export class HeaderPanelFSM {
  static resolveState(headerMode, filterDrawerOpen) {
    if (headerMode === 'expanded') return 'EXPANDED_DETAIL';
    return filterDrawerOpen ? 'COLLAPSED_FILTER_DRAWER' : 'COLLAPSED_SIMPLE';
  }

  static isExpanded(headerMode) {
    return headerMode === 'expanded';
  }

  static showAdvancedFilters(headerMode, filterDrawerOpen) {
    return headerMode === 'expanded' || Boolean(filterDrawerOpen);
  }
}
