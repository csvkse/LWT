/**
 * 硬件健康阈值与迟滞告警判定纯函数（内存态，无副作用，不访问 Web Storage）。
 *
 * 判定规则（对应架构方案 §5.3）：
 * - metric 缺失 / unavailable / unknown → unknown，不告警
 * - 温度 < warn - hysteresis → ok，清除告警
 * - warn <= temperature < crit 连续 >= 2 次 → warning
 * - temperature >= crit → critical（即时，可确认）
 * - 已确认且仍处于 critical（含迟滞带）→ acknowledged（保留红色，不再弹窗）
 * - 回落到 < crit - hysteresis 后解除确认；再次达到 critical 视为新事件
 * - disk_smart 非 ok 即 warning，critical 保持 critical
 */

export const DEFAULT_HARDWARE_THRESHOLDS = Object.freeze({
  temperatureWarn: 75,
  temperatureCrit: 85,
  hysteresis: 5,
  warningConsecutive: 2,
  gpuUtilWarn: 90,
  gpuUtilCrit: 98,
  gpuMemWarn: 90,
  gpuMemCrit: 96,
  cpuWarn: 85,
  cpuCrit: 95,
  memoryWarn: 85,
  memoryCrit: 95,
  diskWarn: 85,
  diskCrit: 95,
});

export const HARDWARE_STATUS_META = Object.freeze({
  ok: { label: '正常', badgeClass: 'border-success/50 text-success' },
  warning: { label: '告警', badgeClass: 'border-warning/50 text-warning' },
  critical: { label: '严重', badgeClass: 'border-danger/50 text-danger' },
  acknowledged: { label: '已确认', badgeClass: 'border-danger/50 text-danger' },
  unknown: { label: '不可用', badgeClass: 'border-line-subtle/60 text-fg-muted' },
  unavailable: { label: '不可用', badgeClass: 'border-line-subtle/60 text-fg-muted' },
});

const SEVERITY = { unknown: 0, ok: 0, warning: 1, critical: 2, acknowledged: 2 };

function mergeThresholds(thresholds) {
  return { ...DEFAULT_HARDWARE_THRESHOLDS, ...(thresholds || {}) };
}

function priorEntry(prevState, id) {
  const entry = prevState?.perMetric?.[id];
  return entry && typeof entry === 'object' ? entry : { level: 'ok', streak: 0, acknowledged: false };
}

function evaluateTemperature(metric, thresholds, prev) {
  const value = typeof metric.value === 'number' && Number.isFinite(metric.value) ? metric.value : null;
  const warn = thresholds.temperatureWarn;
  const crit = thresholds.temperatureCrit;
  const hyst = Math.max(0, thresholds.hysteresis);
  const prevLevel = prev.level || 'ok';
  const prevStreak = Number(prev.streak) || 0;
  const wasAcknowledged = prev.acknowledged === true;

  if (value == null) {
    return { level: 'unknown', streak: 0, acknowledged: false, status: 'unknown' };
  }

  if (wasAcknowledged) {
    if (value >= crit - hyst) {
      return { level: 'critical', streak: prevStreak, acknowledged: true, status: 'acknowledged' };
    }
    // 回落到迟滞带以下：解除确认并重新判定。
    return evaluateTemperature(metric, thresholds, { level: value >= warn - hyst ? 'warning' : 'ok', streak: 0, acknowledged: false });
  }

  if (prevLevel === 'critical') {
    if (value >= crit - hyst) return { level: 'critical', streak: prevStreak + 1, acknowledged: false, status: 'critical' };
    if (value >= warn - hyst) return { level: 'warning', streak: prevStreak + 1, acknowledged: false, status: 'warning' };
    return { level: 'ok', streak: 0, acknowledged: false, status: 'ok' };
  }
  if (prevLevel === 'warning') {
    if (value >= crit) return { level: 'critical', streak: 1, acknowledged: false, status: 'critical' };
    if (value >= warn - hyst) return { level: 'warning', streak: prevStreak + 1, acknowledged: false, status: 'warning' };
    return { level: 'ok', streak: 0, acknowledged: false, status: 'ok' };
  }

  if (value >= crit) return { level: 'critical', streak: 1, acknowledged: false, status: 'critical' };
  if (value >= warn) {
    const streak = prevStreak + 1;
    if (streak >= thresholds.warningConsecutive) {
      return { level: 'warning', streak, acknowledged: false, status: 'warning' };
    }
    return { level: 'ok', streak, acknowledged: false, status: 'ok' };
  }
  return { level: 'ok', streak: 0, acknowledged: false, status: 'ok' };
}

function evaluatePercent(metric, warn, crit, thresholds, prev) {
  const value = typeof metric.value === 'number' && Number.isFinite(metric.value) ? metric.value : null;
  const hyst = Math.max(0, thresholds.hysteresis / 10);
  if (value == null) return { level: 'unknown', streak: 0, acknowledged: false, status: 'unknown' };
  if (prev.acknowledged && value >= crit - hyst) {
    return { level: 'critical', streak: Number(prev.streak) || 0, acknowledged: true, status: 'acknowledged' };
  }
  if (value >= crit) return { level: 'critical', streak: (Number(prev.streak) || 0) + 1, acknowledged: false, status: 'critical' };
  if (value >= warn) {
    const streak = (prev.level === 'warning' ? Number(prev.streak) || 0 : 0) + 1;
    if (streak >= thresholds.warningConsecutive) return { level: 'warning', streak, acknowledged: false, status: 'warning' };
    return { level: 'ok', streak, acknowledged: false, status: 'ok' };
  }
  return { level: 'ok', streak: 0, acknowledged: false, status: 'ok' };
}

function evaluateMetric(metric, thresholds, prev) {
  const sourceStatus = String(metric?.status || '').toLowerCase();
  if (sourceStatus === 'unavailable' || sourceStatus === 'unknown') {
    return { level: 'unknown', streak: 0, acknowledged: false, status: 'unknown' };
  }
  const kind = String(metric?.kind || '').toLowerCase();
  if (kind === 'temperature') return evaluateTemperature(metric, thresholds, prev);
  if (kind === 'disk_smart') {
    if (sourceStatus === 'critical') return { level: 'critical', streak: 1, acknowledged: false, status: 'critical' };
    if (sourceStatus === 'warning' || sourceStatus !== 'ok') return { level: 'warning', streak: 1, acknowledged: false, status: 'warning' };
    return { level: 'ok', streak: 0, acknowledged: false, status: 'ok' };
  }
  if (kind === 'gpu') {
    const util = evaluatePercent(metric, thresholds.gpuUtilWarn, thresholds.gpuUtilCrit, thresholds, prev);
    const memPercent = metric.total > 0 && metric.used != null ? (metric.used / metric.total) * 100 : null;
    if (memPercent == null) return util;
    const mem = evaluatePercent({ value: memPercent }, thresholds.gpuMemWarn, thresholds.gpuMemCrit, thresholds, { level: 'ok', streak: 0 });
    return SEVERITY[mem.level] > SEVERITY[util.level] ? mem : util;
  }
  if (kind === 'cpu') return evaluatePercent(metric, thresholds.cpuWarn, thresholds.cpuCrit, thresholds, prev);
  if (kind === 'memory') return evaluatePercent(metric, thresholds.memoryWarn, thresholds.memoryCrit, thresholds, prev);
  if (kind === 'disk') return evaluatePercent(metric, thresholds.diskWarn, thresholds.diskCrit, thresholds, prev);
  if (kind === 'fan' || kind === 'power') {
    if (metric.value == null) return { level: 'unknown', streak: 0, acknowledged: false, status: 'unknown' };
    return { level: 'ok', streak: 0, acknowledged: false, status: 'ok' };
  }
  return sourceStatus === 'critical' || sourceStatus === 'warning'
    ? { level: sourceStatus, streak: 1, acknowledged: false, status: sourceStatus }
    : { level: 'ok', streak: 0, acknowledged: false, status: 'ok' };
}

/**
 * @param {Array<object>|null|undefined} metrics HardwareMetric[]
 * @param {object} [thresholds]
 * @param {{perMetric?: Record<string, {level: string, streak: number, acknowledged: boolean}>}|null} [prevState]
 * @returns {{overall: string, items: Array<object>, alerts: Array<object>, state: {perMetric: Record<string, object>}}}
 */
export function evaluateHardwareHealth(metrics, thresholds, prevState = null) {
  const merged = mergeThresholds(thresholds);
  const list = Array.isArray(metrics) ? metrics : [];
  const perMetric = {};
  const items = [];
  const alerts = [];
  let overall = 'unknown';
  let sawKnown = false;

  for (const metric of list) {
    if (!metric) continue;
    const id = String(metric.id || metric.name || `metric-${items.length}`);
    const prev = priorEntry(prevState, id);
    const evaluated = evaluateMetric(metric, merged, prev);
    perMetric[id] = { level: evaluated.level, streak: evaluated.streak, acknowledged: evaluated.acknowledged };
    const item = {
      id,
      kind: metric.kind || '',
      name: metric.name || id,
      value: metric.value ?? null,
      used: metric.used ?? null,
      total: metric.total ?? null,
      unit: metric.unit || '',
      source: metric.source || '',
      detail: metric.detail ?? null,
      status: evaluated.status,
      level: evaluated.level,
      acknowledged: evaluated.acknowledged,
    };
    items.push(item);
    if (evaluated.level !== 'unknown') {
      if (!sawKnown) { overall = evaluated.level; sawKnown = true; }
      else if (SEVERITY[evaluated.level] > SEVERITY[overall]) overall = evaluated.level;
    }
    if ((evaluated.level === 'warning' || evaluated.level === 'critical') && !evaluated.acknowledged) {
      alerts.push({ id, name: item.name, kind: item.kind, level: evaluated.level, status: evaluated.status, value: item.value, unit: item.unit });
    }
  }
  return { overall, items, alerts, state: { perMetric } };
}

/** 内存态确认：把当前仍处于 critical 的指标标记为 acknowledged，返回新的 prevState。 */
export function acknowledgeHardwareAlerts(prevState, metricIds = null) {
  const source = prevState?.perMetric || {};
  const perMetric = {};
  const targetIds = Array.isArray(metricIds) && metricIds.length ? new Set(metricIds) : null;
  for (const [id, entry] of Object.entries(source)) {
    const copy = { ...entry };
    if (copy.level === 'critical' && (!targetIds || targetIds.has(id))) copy.acknowledged = true;
    perMetric[id] = copy;
  }
  return { perMetric };
}

/** 将告警按类型分组并排序（温度最高置顶），用于前端卡片展示。 */
export function groupHardwareMetrics(metrics) {
  const list = Array.isArray(metrics) ? metrics : [];
  const gpus = list.filter((m) => m?.kind === 'gpu');
  const temperatures = list
    .filter((m) => m?.kind === 'temperature')
    .slice()
    .sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0));
  const fans = list.filter((m) => m?.kind === 'fan');
  const disks = list.filter((m) => m?.kind === 'disk_smart');
  return { gpus, temperatures, fans, disks };
}
