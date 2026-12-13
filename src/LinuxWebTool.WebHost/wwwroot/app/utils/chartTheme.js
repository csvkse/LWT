/**
 * 图表配色（uPlot 运行时主题）。
 *
 * 为什么是裸 Hex：uPlot 直接写 canvas 2d context 的 strokeStyle/fillStyle，
 * 传入 `var(--x)` 不会被解析。这是设计文档 §10.3 允许的「数据可视化色独立管理」例外，
 * 与 Theme/Accent/Status 分开维护。
 *
 * 取值与设计系统语义色的对应关系：
 *   series 1 → action   (#22c6e0)
 *   series 2 → accent   (#8b72f7)
 *   series 3 → success  (#34c98a)
 *   series 4 → warning  (#e0a83a)
 *   series 5 → danger   (#ff8f8f)
 *   series 6 → info     (#6fb0ff)
 *
 * 磁盘等多序列场景按固定顺序循环取色，保证同一图表内颜色不重复。
 */

/** 折线主色（与语义令牌对齐）。 */
export const CHART = {
  action: '#22d3ee',
  accent: '#a78bfa',
  success: '#34d399',
  warning: '#fbbf24',
  danger: '#fb7185',
  info: '#38bdf8',
  orange: '#f97316',
  lime: '#a3e635',
};

/** 面积填充（同色 8% 透明度）。 */
export const CHART_FILL = {
  action: 'rgba(34,211,238,0.08)',
  accent: 'rgba(167,139,250,0.08)',
};

/** 系统监控页的资源曲线。 */
export const USAGE_SERIES = [
  {},
  { label: 'CPU%', stroke: CHART.action, width: 1.5, fill: CHART_FILL.action },
  { label: '内存%', stroke: CHART.accent, width: 1.5, fill: CHART_FILL.accent },
  { label: '根分区%', stroke: CHART.success, width: 1.5 },
];

/** 系统监控页的网络吞吐曲线。 */
export const NET_SERIES = [
  {},
  { label: '下载', stroke: CHART.success, width: 1.5 },
  { label: '上传', stroke: CHART.warning, width: 1.5 },
];

/** 坐标轴与网格（与 border-subtle / text-muted 对齐）。 */
export const CHART_AXIS = {
  stroke: '#475569',
  grid: 'rgba(29,44,74,0.6)',
};

/** 磁盘使用率多序列配色（顺序固定，避免同一图表内重复）。 */
export const DISK_COLORS = [
  CHART.success,
  CHART.warning,
  CHART.action,
  CHART.accent,
  CHART.danger,
  CHART.info,
  CHART.orange,
  CHART.lime,
];
