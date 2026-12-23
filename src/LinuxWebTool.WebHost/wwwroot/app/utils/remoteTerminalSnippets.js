import { readUiStorage, writeUiStorage } from '../api/client.js';

const STORAGE_KEY = 'linuxwebtool.remoteTerminalSnippets';

export const DEFAULT_SNIPPET_GROUPS = [
  {
    id: 'system',
    label: '系统',
    items: [
      { label: '系统概况', cmd: 'uname -a && uptime' },
      { label: '发行版', cmd: 'cat /etc/os-release' },
      { label: '清屏', cmd: 'clear' },
    ],
  },
  {
    id: 'disk',
    label: '磁盘',
    items: [
      { label: '磁盘占用', cmd: 'df -h' },
      { label: '目录大小', cmd: 'du -sh * 2>/dev/null | sort -h | tail -n 15' },
    ],
  },
  {
    id: 'network',
    label: '网络',
    items: [
      { label: '网络地址', cmd: 'ip a || ifconfig' },
      { label: '监听端口', cmd: 'ss -tulnp 2>/dev/null || netstat -tulnp' },
    ],
  },
  {
    id: 'ops',
    label: '运维',
    items: [
      { label: '内存状态', cmd: 'free -h' },
      { label: 'Docker 容器', cmd: 'docker ps' },
      { label: '最近日志', cmd: 'journalctl -n 80 --no-pager 2>/dev/null || tail -n 80 /var/log/messages' },
    ],
  },
];

export const QUICK_SNIPPET_ITEMS = DEFAULT_SNIPPET_GROUPS
  .flatMap((group) => group.items)
  .slice(0, 6)
  .map((item) => ({ label: item.label, cmd: `${item.cmd}\n` }));

export function normalizeSnippet(item) {
  if (!item || typeof item !== 'object') return null;
  const label = String(item.label || '').trim();
  const cmd = String(item.cmd || '').trim();
  if (!label || !cmd) return null;
  return { label: label.slice(0, 32), cmd: cmd.slice(0, 500) };
}

export function loadCustomSnippets() {
  const raw = readUiStorage(STORAGE_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeSnippet).filter(Boolean).slice(0, 30);
}

export function saveCustomSnippets(list) {
  const normalized = (Array.isArray(list) ? list : []).map(normalizeSnippet).filter(Boolean).slice(0, 30);
  writeUiStorage(STORAGE_KEY, normalized);
  return normalized;
}
