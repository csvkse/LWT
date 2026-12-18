// 可扩展前端同步桥：同浏览器 BroadcastChannel + storage 事件降级 + 预留 SSE/通用推送传输位。
// 统一载荷 { topic, action, entityId, ts, sourceId }；sourceId 防止本标签页自触发回环。
const CHANNEL_NAME = 'lwt-sync';
const SOURCE_ID = `lwt-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const subscriptions = new Map();
let transports = [];
let defaultTransportInstalled = false;

function dispatch(event) {
  if (!event || typeof event !== 'object' || typeof event.topic !== 'string') return;
  if (event.sourceId && event.sourceId === SOURCE_ID) return;
  const handlers = subscriptions.get(event.topic);
  if (!handlers || handlers.size === 0) return;
  for (const handler of [...handlers]) {
    try { handler(event); } catch { /* 单个订阅者异常不阻断其他订阅者 */ }
  }
}

function createDefaultTransport() {
  if (typeof BroadcastChannel === 'function') {
    let channel = null;
    const listener = (event) => dispatch(event && typeof event === 'object' && 'data' in event ? event.data : event);
    const close = () => {
      if (!channel) return;
      try { channel.close(); } catch { /* ignore */ }
      channel = null;
    };
    return {
      subscribe() {
        try { channel = new BroadcastChannel(CHANNEL_NAME); } catch { channel = null; return () => {}; }
        if (typeof channel.addEventListener === 'function') channel.addEventListener('message', listener);
        else channel.onmessage = listener;
        return () => {
          if (!channel) return;
          if (typeof channel.removeEventListener === 'function') channel.removeEventListener('message', listener);
          close();
        };
      },
      publish(event) { if (channel) channel.postMessage(event); },
      dispose: close,
    };
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    let storageListener = null;
    const removeStorage = () => {
      if (storageListener) window.removeEventListener('storage', storageListener);
      storageListener = null;
    };
    return {
      subscribe() {
        // 无 BroadcastChannel 时降级监听 storage 事件；仅检查 key，不访问 Web Storage API。
        storageListener = (event) => {
          if (!event || event.key !== CHANNEL_NAME || !event.newValue) return;
          try { dispatch(JSON.parse(event.newValue)); } catch { /* 忽略非法载荷 */ }
        };
        window.addEventListener('storage', storageListener);
        return removeStorage;
      },
      publish() { /* storage 降级无写入权限，仅作跨标签监听通道 */ },
      dispose: removeStorage,
    };
  }
  return { subscribe: () => () => {}, publish: () => {}, dispose: () => {} };
}

function removeTransport(entry) {
  if (!entry || !entry.active) return;
  entry.active = false;
  transports = transports.filter((item) => item !== entry);
  try {
    if (typeof entry.unsubscribe === 'function') entry.unsubscribe();
    else if (typeof entry.transport.dispose === 'function') entry.transport.dispose();
  } catch { /* ignore dispose errors */ }
}

export function registerSyncTransport(transport) {
  if (!transport || typeof transport.subscribe !== 'function') return () => {};
  let unsubscribe = null;
  try { unsubscribe = transport.subscribe(dispatch); } catch { unsubscribe = null; }
  const entry = { transport, unsubscribe, active: true };
  transports.push(entry);
  return () => removeTransport(entry);
}

export function publishSyncEvent(topic, payload = {}) {
  const event = {
    ...(payload && typeof payload === 'object' ? payload : {}),
    topic,
    action: payload?.action || 'update',
    entityId: payload?.entityId ?? null,
    ts: Date.now(),
    sourceId: SOURCE_ID,
  };
  for (const entry of [...transports]) {
    try { entry.transport.publish?.(event); } catch { /* 传输层异常不阻断其他通道 */ }
  }
  return event;
}

export function subscribeSyncEvent(topic, handler) {
  if (typeof topic !== 'string' || typeof handler !== 'function') return () => {};
  let handlers = subscriptions.get(topic);
  if (!handlers) {
    handlers = new Set();
    subscriptions.set(topic, handlers);
  }
  handlers.add(handler);
  return () => {
    const set = subscriptions.get(topic);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) subscriptions.delete(topic);
  };
}

function installDefaultTransport() {
  if (defaultTransportInstalled) return;
  defaultTransportInstalled = true;
  registerSyncTransport(createDefaultTransport());
}

export function resetSyncBridge({ installDefault = true } = {}) {
  for (const entry of [...transports]) removeTransport(entry);
  transports = [];
  subscriptions.clear();
  defaultTransportInstalled = false;
  if (installDefault) installDefaultTransport();
}

installDefaultTransport();
