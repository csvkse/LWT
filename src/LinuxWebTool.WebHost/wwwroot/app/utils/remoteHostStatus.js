/** 远程主机连通状态 → 文案/徽标/圆点纯函数。 */

export const HOST_STATUS_META = Object.freeze({
  online: { label: '在线', dotClass: 'bg-success', badgeClass: 'border-success/50 text-success bg-success/10' },
  offline: { label: '离线', dotClass: 'bg-danger', badgeClass: 'border-danger/50 text-danger bg-danger/10' },
  authFailed: { label: '认证失败', dotClass: 'bg-warning', badgeClass: 'border-warning/50 text-warning bg-warning/10' },
  checking: { label: '检测中', dotClass: 'bg-action', badgeClass: 'border-action/50 text-action-soft bg-action/15' },
  disabled: { label: '已停用', dotClass: 'bg-fg-muted', badgeClass: 'border-line-strong text-fg-muted bg-surface-1' },
  unknown: { label: '未检测', dotClass: 'bg-fg-muted', badgeClass: 'border-line-subtle text-fg-secondary bg-surface-1' },
});

export function resolveHostStatus(host, localTest) {
  if (host?.enabled === false) return 'disabled';
  if (localTest && localTest.success === true) return 'online';
  if (localTest && localTest.error) {
    return String(localTest.error).includes('认证') ? 'authFailed' : 'offline';
  }
  const raw = String(host?.status || '').trim();
  if (raw && HOST_STATUS_META[raw]) return raw;
  if (host?.isOnline === true) return 'online';
  if (host?.isOnline === false) return 'offline';
  return 'unknown';
}

export function statusMeta(status) {
  return HOST_STATUS_META[status] || HOST_STATUS_META.unknown;
}

export function statusLabel(status) {
  return statusMeta(status).label;
}

export function statusTextForHost(host, localTest) {
  const status = resolveHostStatus(host, localTest);
  if (status === 'online') {
    const latency = localTest?.latencyMs ?? host?.latencyMs;
    return typeof latency === 'number' ? `${latency} ms` : '在线';
  }
  if (status === 'offline' || status === 'authFailed') {
    const err = localTest?.error || host?.statusText;
    return err ? String(err) : statusLabel(status);
  }
  return host?.statusText || statusLabel(status);
}

export function isHostConnectable(host) {
  return host?.enabled !== false;
}
