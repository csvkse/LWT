/** 远程主机指标归一化、分组与健康摘要纯函数。 */

export function normalizeRemoteMetric(metric) {
  if (!metric || typeof metric !== 'object') return null;
  const status = String(metric.status || '').toLowerCase();
  const value = typeof metric.value === 'number' && Number.isFinite(metric.value) ? metric.value : null;
  const normalizedStatus = (status === 'unavailable' || status === 'unknown') && value != null
    ? 'ok'
    : (metric.status || 'unknown');
  return { ...metric, status: normalizedStatus };
}

export function normalizeRemoteMetrics(metrics) {
  return (Array.isArray(metrics) ? metrics : []).map(normalizeRemoteMetric).filter(Boolean);
}

export function buildRemoteHealthInput(snapshot) {
  if (!snapshot || snapshot.disabled || snapshot.stale === true && !(snapshot.metrics?.length)) return [];
  const metrics = normalizeRemoteMetrics(snapshot.metrics);
  return metrics.filter((m) => ['cpu', 'memory', 'disk', 'temperature', 'fan', 'gpu', 'power'].includes(String(m.kind || '').toLowerCase()));
}

const METRICS_ERROR_LABELS = Object.freeze({
  collect_timeout: '采集超时',
  collect_failed: '采集失败',
  path_permission_denied: '路径权限不足',
  unsupported_os: '不支持的系统',
  monitor_disabled: '主机未启用监控',
  metrics_disabled: '监控服务已关闭',
});

export function describeMetricsErrorCode(code) {
  const key = String(code || '').trim();
  if (!key) return '';
  return METRICS_ERROR_LABELS[key] || `采集异常（${key}）`;
}

export function describeRemoteSnapshotIssue(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || snapshot.disabled) return '';
  const warnings = Array.isArray(snapshot.warnings) ? snapshot.warnings.map(String) : [];
  let code = String(snapshot.errorCode || '').trim();
  if (!code) {
    if (warnings.includes('collect_timeout')) code = 'collect_timeout';
    else if (warnings.includes('collect_failed')) code = 'collect_failed';
  }
  if (!code) return '';
  const parts = [describeMetricsErrorCode(code)];
  const diagnostics = Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics.map(String).filter(Boolean) : [];
  if (diagnostics.length) parts.push(diagnostics.join('; '));
  return parts.join(' · ');
}

const WARNING_LABEL_MAP = Object.freeze({
  cpu_unreadable: 'CPU',
  cpu_unavailable: 'CPU',
  loadavg_unreadable: '负载',
  load_unavailable: '负载',
  uptime_unreadable: '运行时长',
  net_unreadable: '网络',
  network_unavailable: '网络',
  temp_unreadable: '温度',
  mem_unreadable: '内存',
  memory_unavailable: '内存',
  disk_unreadable: '磁盘',
  disk_unavailable: '磁盘',
  gpu_unavailable: 'GPU',
});

export function formatRemoteWarnings(warnings) {
  if (!Array.isArray(warnings) || !warnings.length) return '';
  const labels = [];
  const seen = new Set();
  for (const raw of warnings) {
    const key = String(raw || '').trim();
    if (!key) continue;
    const label = WARNING_LABEL_MAP[key] || key;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels.join('、');
}

export function summarizeRemoteSnapshot(snapshot) {
  const metrics = normalizeRemoteMetrics(snapshot?.metrics);
  const byKind = (kind) => metrics.filter((m) => String(m.kind || '').toLowerCase() === kind);
  const cpu = byKind('cpu')[0] || null;
  const memory = byKind('memory')[0] || null;
  const disks = byKind('disk');
  const load = byKind('load')[0] || null;
  const uptime = byKind('uptime')[0] || null;
  const networks = byKind('network');
  const temperatures = byKind('temperature');
  const gpus = byKind('gpu');
  const osText = String(uptime?.detail || '');
  const [hostName = '', osName = ''] = osText.includes('|') ? osText.split('|') : [osText, ''];
  const maxDisk = disks.reduce((worst, d) => (typeof d.value === 'number' && (!worst || d.value > worst.value) ? d : worst), null);
  return {
    cpu,
    memory,
    disks,
    load,
    uptime,
    networks,
    temperatures,
    gpus,
    hostName,
    osName,
    maxDisk,
    sampledAt: snapshot?.sampledAt || null,
    durationMs: snapshot?.durationMs ?? null,
    stale: snapshot?.stale === true,
    partial: snapshot?.partial === true,
    disabled: snapshot?.disabled === true,
    warnings: Array.isArray(snapshot?.warnings) ? snapshot.warnings : [],
    errorCode: snapshot?.errorCode || null,
    diagnostics: Array.isArray(snapshot?.diagnostics) ? snapshot.diagnostics : [],
    metrics,
    hasData: metrics.length > 0,
  };
}

export function metricPercent(metric) {
  if (!metric) return null;
  if (typeof metric.value === 'number' && Number.isFinite(metric.value)) return Math.max(0, Math.min(100, metric.value));
  return null;
}

export function metricBadgeClass(percent) {
  if (percent == null) return 'border-line-subtle text-fg-muted';
  if (percent >= 95) return 'border-danger/50 text-danger';
  if (percent >= 85) return 'border-warning/50 text-warning';
  return 'border-success/50 text-success';
}
