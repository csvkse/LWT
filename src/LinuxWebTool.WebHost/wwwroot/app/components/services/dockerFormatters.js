// Docker 容器与镜像格式化工具：端口去重、状态中文化与字节格式化

const STATE_LABELS = {
  running: '运行中',
  exited: '已停止',
  paused: '已暂停',
  restarting: '重启中',
  created: '已创建',
  dead: '已终止',
  removing: '移除中',
};

export function formatContainerState(state) {
  const key = String(state || '').toLowerCase();
  return STATE_LABELS[key] || state || '未知';
}

export function formatUniquePorts(ports) {
  if (!Array.isArray(ports) || ports.length === 0) return [];
  const seen = new Set();
  const list = [];
  for (const p of ports) {
    if (!p) continue;
    const proto = p.type || 'tcp';
    const text = p.publicPort ? `${p.publicPort}->${p.privatePort}/${proto}` : `${p.privatePort}/${proto}`;
    if (!seen.has(text)) {
      seen.add(text);
      list.push(text);
    }
  }
  return list;
}

export function formatPortsText(ports) {
  const unique = formatUniquePorts(ports);
  return unique.length > 0 ? unique.join(', ') : '-';
}

export function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
}
