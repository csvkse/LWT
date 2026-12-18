// ui-assistant HTTP+SSE 协议辅助：插件路径、SSE URL 与事件信封校验。
import { API } from '../config.js';

export const PLUGIN_ID = 'ui-assistant';

export const SSE_EVENT_TYPES = Object.freeze([
  'hello', 'state', 'phase', 'thinking_delta', 'assistant_delta', 'turn_completed', 'turn_end',
  'turn_cancelled', 'tool_request', 'tool_result', 'approval_request', 'approval_resolved',
  'cancel_tool', 'error', 'cancelled',
  'context_usage', 'context_compacted', 'context_compact_failed',
]);

export const TURN_PHASES = Object.freeze(['planning', 'thinking', 'streaming', 'executing_tool', 'awaiting_approval', 'idle']);

export const RISK_VALUES = new Set(['R0', 'R1', 'R2', 'R3', 'R4']);

export const RECONNECT_DELAYS = Object.freeze([1000, 2000, 5000, 15000]);

let defaultClientPromise = null;
function loadClient() {
  if (!defaultClientPromise) defaultClientPromise = import('../api/client.js');
  return defaultClientPromise;
}

export function pluginBaseUrl() {
  return API.plugins['gatewayUrl'](PLUGIN_ID);
}

export function pluginEndpoint(...segments) {
  return `${pluginBaseUrl()}${segments.join('/')}`;
}

export function toClientPath(pluginUrl) {
  // api/client.js 固定拼接 /api 前缀；URL 解析会把 /api/../plugins/... 归一化为 /plugins/...
  return `/..${pluginUrl}`;
}

export async function defaultRequest(pluginUrl, requestOptions = {}) {
  const client = await loadClient();
  return client.http(toClientPath(pluginUrl), { method: 'GET', ...requestOptions });
}

export function buildEventsUrl(sessionId, clientId) {
  const base = pluginEndpoint('api', 'sessions', encodeURIComponent(sessionId), 'events');
  return `${base}?clientId=${encodeURIComponent(clientId)}`;
}

function invalidEvent(code, message) {
  return { ok: false, error: { code, message } };
}

export function parseEventEnvelope(raw, expectedSessionId = '') {
  let data = raw;
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw);
    } catch {
      return invalidEvent('INVALID_EVENT', 'event payload is not valid JSON');
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return invalidEvent('INVALID_EVENT', 'event envelope must be an object');
  }
  if (typeof data.type !== 'string' || !SSE_EVENT_TYPES.includes(data.type)) {
    return invalidEvent('INVALID_EVENT', 'unknown event type');
  }
  if (typeof data.sessionId !== 'string' || !data.sessionId) {
    return invalidEvent('INVALID_EVENT', 'event sessionId is required');
  }
  if (expectedSessionId && data.sessionId !== expectedSessionId) {
    return invalidEvent('SESSION_LOCKED', 'event sessionId does not match the active session');
  }
  if (data.type === 'tool_request') {
    if (typeof data.callId !== 'string' || !data.callId || typeof data.name !== 'string' || !data.name) {
      return invalidEvent('INVALID_EVENT', 'tool_request requires callId and name');
    }
    if (data.risk !== undefined && !RISK_VALUES.has(data.risk)) {
      return invalidEvent('INVALID_EVENT', 'tool_request risk is invalid');
    }
  } else if (data.type === 'approval_request') {
    if (typeof data.approvalId !== 'string' || !data.approvalId || typeof data.callId !== 'string' || typeof data.argsHash !== 'string') {
      return invalidEvent('INVALID_EVENT', 'approval_request requires approvalId, callId and argsHash');
    }
  } else if (data.type === 'approval_resolved') {
    if (typeof data.approvalId !== 'string' || !data.approvalId) {
      return invalidEvent('INVALID_EVENT', 'approval_resolved requires approvalId');
    }
  } else if (data.type === 'assistant_delta' || data.type === 'thinking_delta') {
    if (typeof data.delta !== 'string') return invalidEvent('INVALID_EVENT', `${data.type} requires delta`);
  } else if (data.type === 'phase') {
    if (typeof data.phase !== 'string' || !data.phase) return invalidEvent('INVALID_EVENT', 'phase requires phase');
  } else if (data.type === 'tool_result') {
    if (typeof data.callId !== 'string' || !data.callId) return invalidEvent('INVALID_EVENT', 'tool_result requires callId');
  } else if (data.type === 'cancel_tool') {
    if (typeof data.callId !== 'string' || !data.callId) return invalidEvent('INVALID_EVENT', 'cancel_tool requires callId');
  } else if (data.type === 'error') {
    if (typeof data.code !== 'string' || typeof data.message !== 'string') return invalidEvent('INVALID_EVENT', 'error requires code and message');
  }
  return { ok: true, event: data };
}
