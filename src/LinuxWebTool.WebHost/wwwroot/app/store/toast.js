import { reactive } from 'vue';

export const toastState = reactive({ items: [] });

const DEDUP_WINDOW_MS = 2500;
const MAX_VISIBLE_TOASTS = 4;
const recentMap = new Map();
let seed = 0;

function push(type, message, duration) {
  const key = `${type}:${String(message || '')}`;
  const now = Date.now();
  const prev = recentMap.get(key);
  if (prev && (now - prev) < DEDUP_WINDOW_MS) return;
  recentMap.set(key, now);
  if (recentMap.size > 64) {
    for (const [k, ts] of recentMap) {
      if (now - ts >= DEDUP_WINDOW_MS) recentMap.delete(k);
    }
  }
  while (toastState.items.length >= MAX_VISIBLE_TOASTS) {
    toastState.items.shift();
  }
  const id = ++seed;
  toastState.items.push({ id, type, message });
  const timerFn = typeof window !== 'undefined' && typeof window.setTimeout === 'function' ? window.setTimeout : setTimeout;
  timerFn(() => dismiss(id), duration);
}

export function dismiss(id) {
  const index = toastState.items.findIndex((item) => item.id === id);
  if (index >= 0) toastState.items.splice(index, 1);
}

export const toast = {
  success: (message) => push('success', message, 2800),
  error: (message) => push('error', message, 4200),
  warning: (message) => push('warning', message, 3500),
  warn: (message) => push('warning', message, 3500),
  info: (message) => push('info', message, 3200),
};
