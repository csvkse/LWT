// 展示格式化工具
export function formatTime(value) {
  if (!value) return '—';
  if (typeof value === 'string' && /^\s*0{4}-/.test(value)) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.getFullYear() <= 1970) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || Number.isNaN(Number(bytes))) return '—';
  let value = Number(bytes);
  if (Math.abs(value) < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let unit = -1;
  do {
    value /= 1024;
    unit++;
  } while (Math.abs(value) >= 1024 && unit < units.length - 1);
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

export function formatBps(bytesPerSec) {
  return formatBytes(bytesPerSec) + '/s';
}

export function formatUptime(seconds) {
  if (!seconds || seconds < 0) return '—';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分钟`;
}

// 使用率对应的进度条颜色 class
export function usageColor(percent) {
  if (percent >= 85) return { bar: 'bg-danger', text: 'text-danger' };
  if (percent >= 60) return { bar: 'bg-warning', text: 'text-warning' };
  return { bar: 'bg-success', text: 'text-success' };
}

export const SOURCE_META = {
  0: { label: '手动', class: 'border-action/50 text-action-soft' },
  1: { label: '定时', class: 'border-accent/50 text-accent-soft' },
  2: { label: '快速', class: 'border-warning/50 text-warning' },
};

export const STATUS_META = {
  0: { label: '成功', class: 'border-success/50 text-success' },
  1: { label: '失败', class: 'border-danger/50 text-danger' },
  2: { label: '超时', class: 'border-warning/50 text-warning' },
  3: { label: '取消', class: 'border-line-control/50 text-fg-secondary' },
  4: { label: '已跳过', class: 'border-warning/50 text-warning' },
};

export const SOURCE_OPTIONS = [
  { value: '', label: '全部来源' },
  { value: 0, label: '手动' },
  { value: 1, label: '定时' },
  { value: 2, label: '快速' },
];

export const TRANSCODE_JOB_META = {
  0: { label: '排队', class: 'border-line-control/50 text-fg-secondary' },
  1: { label: '转码中', class: 'border-action/50 text-action-soft' },
  2: { label: '成功', class: 'border-success/50 text-success' },
  3: { label: '失败', class: 'border-danger/50 text-danger' },
  4: { label: '已取消', class: 'border-warning/50 text-warning' },
  5: { label: '中断', class: 'border-warning/50 text-warning' },
};

export function transcodeStatusMeta(status) {
  return TRANSCODE_JOB_META[status] || { label: '未知', class: 'border-line-strong/60 text-fg-muted' };
}

export function transcodeModeLabel(mode) {
  return mode === 0 ? '替换源文件' : '并存';
}

export function transcodeTriggerLabel(trigger) {
  return trigger === 1 ? '监听触发' : '手动';
}

export const STATUS_OPTIONS = [
  { value: '', label: '全部状态' },
  { value: 0, label: '成功' },
  { value: 1, label: '失败' },
  { value: 2, label: '超时' },
  { value: 3, label: '取消' },
  { value: 4, label: '已跳过' },
];

export function sourceMeta(source) {
  return SOURCE_META[source] || { label: '未知', class: 'border-line-control/50 text-fg-secondary' };
}

export function statusMeta(status) {
  return STATUS_META[status] || { label: '未知', class: 'border-line-control/50 text-fg-secondary' };
}

export async function copyText(text) {
  if (!text) return false;
  if (navigator?.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 降级使用 textarea + execCommand 模式
    }
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '0';
    textarea.style.width = '2em';
    textarea.style.height = '2em';
    textarea.style.padding = '0';
    textarea.style.border = 'none';
    textarea.style.outline = 'none';
    textarea.style.boxShadow = 'none';
    textarea.style.background = 'transparent';
    textarea.setAttribute('readonly', '');
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    const successful = document.execCommand('copy');
    document.body.removeChild(textarea);
    return successful;
  } catch {
    return false;
  }
}
