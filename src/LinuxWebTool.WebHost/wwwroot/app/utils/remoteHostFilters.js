/** 远程主机筛选、标签解析与命令/协议常量纯函数。 */

export const PROTOCOL_OPTIONS = [
  { value: 'ssh', label: 'SSH (标准终端 & SFTP)', available: true, badge: 'SSH' },
  { value: 'winrm', label: 'WinRM (Windows 远程管理 - 规划中)', available: false, badge: 'WinRM' },
  { value: 'telnet', label: 'Telnet (网络设备协议 - 规划中)', available: false, badge: 'Telnet' },
  { value: 'agent', label: 'LWT Agent (轻量代理 - 规划中)', available: false, badge: 'Agent' },
];

export const EXEC_PRESETS = [
  { label: '系统信息', cmd: 'uname -a' },
  { label: '发行版版本', cmd: 'cat /etc/os-release' },
  { label: '磁盘空间', cmd: 'df -h' },
  { label: '内存情况', cmd: 'free -m' },
  { label: '高占用进程', cmd: 'ps aux --sort=-%mem | head -n 15' },
  { label: '系统运行时间', cmd: 'uptime' },
];

export function parseTags(input) {
  if (Array.isArray(input)) {
    return input.map((t) => String(t || '').trim()).filter(Boolean);
  }
  return String(input || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

export function uniqueTagList(hosts) {
  const set = new Set();
  for (const host of Array.isArray(hosts) ? hosts : []) {
    for (const tag of hostTagList(host)) set.add(tag);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

export function hostTagList(host) {
  if (Array.isArray(host?.tagList)) return parseTags(host.tagList);
  return parseTags(host?.tags);
}

export function hostMatchesQuery(host, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  const tags = hostTagList(host).join(',');
  return (
    String(host?.name || '').toLowerCase().includes(q) ||
    String(host?.host || '').toLowerCase().includes(q) ||
    tags.toLowerCase().includes(q) ||
    String(host?.remark || '').toLowerCase().includes(q) ||
    String(host?.username || '').toLowerCase().includes(q)
  );
}

/**
 * @param {Array<object>} hosts
 * @param {{query?: string, protocol?: string, groupId?: string, tag?: string, status?: string, onlyEnabled?: boolean}} filters
 */
export function filterHosts(hosts, filters = {}) {
  const protocol = filters.protocol || 'all';
  const groupId = filters.groupId || 'all';
  const tag = filters.tag || '';
  const status = filters.status || 'all';
  return (Array.isArray(hosts) ? hosts : []).filter((host) => {
    if (protocol !== 'all' && host.protocol !== protocol) return false;
    if (groupId !== 'all') {
      if (groupId === '__ungrouped__') {
        if (host.groupId) return false;
      } else if (host.groupId !== groupId) return false;
    }
    if (tag && !hostTagList(host).includes(tag)) return false;
    if (filters.onlyEnabled && host.enabled === false) return false;
    if (status !== 'all') {
      const hostStatus = host.status || (host.enabled === false ? 'disabled' : 'unknown');
      if (status === 'online' && !(hostStatus === 'online' || host.isOnline === true)) return false;
      if (status === 'offline' && !(hostStatus === 'offline' || hostStatus === 'authFailed' || host.isOnline === false)) return false;
      if (status === 'unknown' && hostStatus !== 'unknown') return false;
    }
    return hostMatchesQuery(host, filters.query);
  });
}

export function stripAnsi(text) {
  if (!text) return '';
  return String(text)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\]133;[A-Za-z0-9;=._-]*/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .trim();
}

export function emptyHostForm() {
  return {
    name: '',
    protocol: 'ssh',
    host: '',
    port: 22,
    authType: 'Password',
    username: 'root',
    credential: '',
    passphrase: '',
    hostKeyFingerprint: '',
    tags: '',
    remark: '',
    sortOrder: 0,
    groupId: '',
    enabled: true,
    monitorEnabled: true,
  };
}
