// 视频播放列表纯逻辑（零 Vue / 零 DOM 依赖，可被 node --test 直接覆盖）。
import { formatPlaybackTime } from './videoPlayerCore.js';

export const PLAYLIST_SORT_MODES = ['default', 'natural', 'reverse'];

export const PLAYLIST_SORT_META = {
  default: { label: '原序', title: '当前目录顺序（点击切换自然序）' },
  natural: { label: '自然序', title: '按名称自然排序（点击切换倒序）' },
  reverse: { label: '倒序', title: '反转当前顺序（点击恢复原序）' },
};

export function normalizePlaylistSort(mode) {
  return PLAYLIST_SORT_MODES.includes(mode) ? mode : 'default';
}

export function cyclePlaylistSort(current) {
  const index = PLAYLIST_SORT_MODES.indexOf(normalizePlaylistSort(current));
  return PLAYLIST_SORT_MODES[(index + 1) % PLAYLIST_SORT_MODES.length];
}

export function getPlaylistEntryPath(entry) {
  return String((entry && (entry.path || entry.filePath)) || '');
}

export function getPlaylistEntryName(entry) {
  if (entry && entry.name) return String(entry.name);
  const path = getPlaylistEntryPath(entry);
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

export function getPlaylistEntryExt(entry) {
  const rawExt = entry && entry.extension ? String(entry.extension) : '';
  if (rawExt) return rawExt.replace(/^\./, '').toUpperCase();
  const name = getPlaylistEntryName(entry).split(/[?#]/)[0];
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toUpperCase() : '';
}

export function formatEpisodeIndex(index, total) {
  const padWidth = Math.max(2, String(Math.max(1, Number(total) || 1)).length);
  return String(Math.max(1, Number(index) + 1)).padStart(padWidth, '0');
}

export function compareNaturalNames(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'zh-CN', {
    numeric: true,
    sensitivity: 'base',
  });
}

export function summarizeVideoProgress(stored) {
  if (!stored || typeof stored !== 'object') {
    return { time: 0, duration: 0, percent: 0, status: 'unwatched', label: '', durationLabel: '' };
  }
  const time = Number(stored.time);
  const duration = Number(stored.duration);
  const safeTime = Number.isFinite(time) && time > 0 ? time : 0;
  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const durationLabel = safeDuration > 0 ? formatPlaybackTime(safeDuration) : '';

  if (safeTime < 3) {
    return { time: 0, duration: safeDuration, percent: 0, status: 'unwatched', label: '', durationLabel };
  }
  if (safeDuration > 0 && (safeTime >= safeDuration - 3 || safeTime / safeDuration >= 0.95)) {
    return { time: safeTime, duration: safeDuration, percent: 100, status: 'watched', label: '已看完', durationLabel };
  }
  if (safeDuration > 0) {
    const percent = Math.min(99, Math.max(1, Math.round((safeTime / safeDuration) * 100)));
    return {
      time: safeTime,
      duration: safeDuration,
      percent,
      status: 'watching',
      label: `已看 ${percent}%`,
      durationLabel,
    };
  }
  return {
    time: safeTime,
    duration: 0,
    percent: 0,
    status: 'watching',
    label: `观至 ${formatPlaybackTime(safeTime)}`,
    durationLabel: '',
  };
}

export function buildPlaylistItems({
  siblings = [],
  currentPath = '',
  sortMode = 'default',
  query = '',
  progressLookup = null,
} = {}) {
  const rawList = Array.isArray(siblings) ? siblings : [];
  const total = rawList.length;
  const indexed = rawList.map((entry, originalIndex) => {
    const path = getPlaylistEntryPath(entry);
    const name = getPlaylistEntryName(entry);
    const ext = getPlaylistEntryExt(entry);
    const size = Number(entry && entry.size);
    const rawProgress = typeof progressLookup === 'function' ? progressLookup(path) : null;
    const progress = summarizeVideoProgress(rawProgress);
    return {
      key: path || `idx-${originalIndex}`,
      entry,
      originalIndex,
      indexLabel: formatEpisodeIndex(originalIndex, total),
      path,
      name: name || `视频 ${originalIndex + 1}`,
      ext,
      size: Number.isFinite(size) && size > 0 ? size : 0,
      isCurrent: Boolean(currentPath) && path === currentPath,
      progress,
    };
  });

  const normalizedSort = normalizePlaylistSort(sortMode);
  let ordered = indexed;
  if (normalizedSort === 'natural') {
    ordered = [...indexed].sort((a, b) => compareNaturalNames(a.name, b.name) || (a.originalIndex - b.originalIndex));
  } else if (normalizedSort === 'reverse') {
    ordered = [...indexed].reverse();
  }

  const trimmed = String(query || '').trim().toLowerCase();
  if (!trimmed) return ordered;
  return ordered.filter((item) => item.name.toLowerCase().includes(trimmed));
}
