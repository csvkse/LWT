// 后端 REST/MCP 适配器：复用 api/client.js 与 config.js，白名单 + 脱敏 + 截断。
import { API } from '../config.js';
import {
  DEFAULT_LIMITS,
  ERROR_CODES,
  RISK,
  classifyMcpName,
  evaluatePolicy,
  redactString,
  sanitizeValue,
  truncateString,
} from './policy.js';

const API_PREFIX = '/api';
const PLUGIN_MCP_PATH = '/../mcp';
const ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const READ_ROUTE_PATHS = Object.freeze([
  API.overview,
  API.systemStatus.current,
  API.systemStatus.history,
  API.systemStatus.resourceHistory,
  API.plugins.list(),
  API.plugins.discovery,
  API.plugins.groups,
  API.services.environment,
  API.smbMounts.list,
  API.smbMounts.support,
  API.rcloneMounts.list,
  API.rcloneMounts.support,
  API.webDavMounts.list,
  API.webDavMounts.support,
  API.mounts.optionSchemas,
  API.history.list,
  API.commands.list,
  API.workflows.list,
  API.schedules.list,
  API.groups.list,
  API.gateway.routes,
  API.gateway.clusters,
  API.gateway.websites,
  API.gateway.tcpRoutes,
  API.logs.operations,
  API.logs.files,
  API.easytier.nodes,
  API.easytier.engineStatus,
  API.backupSync.records,
]);
const READ_ROUTES = new Map(READ_ROUTE_PATHS.map((route) => [route.toLowerCase(), route]));
const READ_OPERATIONS = Object.freeze({
  'overview.get': API.overview,
  'system.status': API.systemStatus.current,
  'system.history': API.systemStatus.history,
  'system.resource_history': API.systemStatus.resourceHistory,
  'plugins.list': API.plugins.list(),
  'plugins.discovery': API.plugins.discovery,
  'plugins.groups': API.plugins.groups,
  'services.environment': API.services.environment,
  'mounts.list': API.smbMounts.list,
  'smbmounts.list': API.smbMounts.list,
  'smbmounts.support': API.smbMounts.support,
  'rclonemounts.list': API.rcloneMounts.list,
  'webdavmounts.list': API.webDavMounts.list,
  'history.list': API.history.list,
  'commands.list': API.commands.list,
  'workflows.list': API.workflows.list,
  'schedules.list': API.schedules.list,
  'gateway.routes': API.gateway.routes,
  'gateway.tcp_routes': API.gateway.tcpRoutes,
  'logs.operations': API.logs.operations,
  'logs.files': API.logs.files,
  'easytier.nodes': API.easytier.nodes,
  'easytier.status': API.easytier.engineStatus,
  'system_cleaner.capabilities': '/plugins/system-cleaner/api/capabilities',
  'system_cleaner.latest_scan': '/plugins/system-cleaner/api/scans/latest',
  'system_cleaner.docker_audit': '/plugins/system-cleaner/api/docker/audit',
  'system_cleaner.history': '/plugins/system-cleaner/api/history',
});
const READ_ITEM_RESOURCES = Object.freeze({
  plugins: ['Plugins', null],
  commands: ['Commands', { history: 'History' }],
  workflows: ['Workflows', { history: 'History' }],
  schedules: ['Schedules', { records: 'Records' }],
  groups: ['Groups', null],
  smbmounts: ['SmbMounts', null],
  rclonemounts: ['RcloneMounts', null],
  webdavmounts: ['WebDavMounts', null],
});
const CREATE_ROUTES = Object.freeze({
  [API.schedules.list]: API.schedules.list,
  [API.commands.list]: API.commands.list,
  [API.workflows.list]: API.workflows.list,
  '/plugins/system-cleaner/api/scans': '/plugins/system-cleaner/api/scans',
  '/plugins/system-cleaner/api/plans': '/plugins/system-cleaner/api/plans',
});
const PROTECTED_PATTERN = /Auth|ApiKeys?|SecurityPolic|Credential|Secret/i;

export const BACKEND_TOOL_RISKS = Object.freeze({
  'api.get': RISK.R0,
  'mcp.list_tools': RISK.R0,
  'api.create': RISK.R2,
  'api.update': RISK.R2,
  'plugin_control': RISK.R2,
  'workflow_run': RISK.R2,
  'schedule_create': RISK.R2,
  'command_create': RISK.R2,
  'mcp.call_tool': RISK.R3,
});

let defaultClientPromise = null;
function loadClient() {
  if (!defaultClientPromise) defaultClientPromise = import('../api/client.js');
  return defaultClientPromise;
}

async function defaultRequest(url, options = {}) {
  const client = await loadClient();
  return client.http(url, { method: 'GET', ...options });
}

function ok(data) {
  return { ok: true, data };
}

function fail(code, message) {
  return { ok: false, error: { code, message: truncateString(redactString(String(message || code)), 300) } };
}

function normalizeClientResult(result) {
  if (!result || typeof result !== 'object') {
    return { ok: false, error: { code: ERROR_CODES.INTERNAL_ERROR, message: 'empty client response' } };
  }
  if (result.ok === true) return { ok: true, data: result.data };
  const nested = result.data?.error;
  const code = typeof nested?.code === 'string' ? nested.code : (result.status ? `HTTP_${result.status}` : ERROR_CODES.INTERNAL_ERROR);
  const message = nested?.message || result.message || `request failed (${result.status ?? 'unknown'})`;
  return { ok: false, error: { code, message } };
}

function stripApiPrefix(rawPath) {
  const path = String(rawPath || '').trim();
  if (!path) return '';
  const lower = path.toLowerCase();
  if (lower === API_PREFIX) return '/';
  if (lower.startsWith(`${API_PREFIX}/`)) return path.slice(API_PREFIX.length);
  if (path.startsWith('/')) return path;
  return `/${path}`;
}

function splitPath(rawPath) {
  const value = stripApiPrefix(rawPath);
  const queryIndex = value.indexOf('?');
  const pathname = queryIndex >= 0 ? value.slice(0, queryIndex) : value;
  const search = queryIndex >= 0 ? value.slice(queryIndex) : '';
  if (pathname.includes('..') || /%2e/i.test(pathname)) return null;
  return { pathname, search, full: `${pathname}${search}` };
}

function resolveDynamicRead(pathname) {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length < 2 || parts.length > 3) return null;
  const entry = READ_ITEM_RESOURCES[parts[0].toLowerCase()];
  if (!entry || !ID_PATTERN.test(parts[1])) return null;
  const [resource, subroutes] = entry;
  if (parts.length === 2) return `/${resource}/${parts[1]}`;
  const sub = subroutes?.[parts[2].toLowerCase()];
  return sub ? `/${resource}/${parts[1]}/${sub}` : null;
}

function resolveGetRoute(pathname) {
  if (!pathname || PROTECTED_PATTERN.test(pathname)) return null;
  const normalized = pathname.replace(/\/+$/, '') || '/';
  const exact = READ_ROUTES.get(normalized.toLowerCase());
  if (exact) return exact;
  return resolveDynamicRead(normalized);
}

function mcpEnvelope(method, params, seq) {
  return { jsonrpc: '2.0', id: `lwt-ui-assistant-${seq}`, method, params: params || {} };
}

function unwrapMcp(result) {
  if (!result.ok) return result;
  if (result.data?.error) {
    const err = result.data.error;
    return fail(err.code || ERROR_CODES.INTERNAL_ERROR, err.message || 'MCP request failed');
  }
  return { ok: true, data: result.data?.result ?? result.data };
}

export const BACKEND_READ_OPERATIONS = READ_OPERATIONS;

export function createBackend(options = {}) {
  const request = typeof options.request === 'function' ? options.request : defaultRequest;
  const limits = {
    maxDepth: options.maxDepth ?? DEFAULT_LIMITS.maxDepth,
    maxArray: options.maxArray ?? DEFAULT_LIMITS.maxArray,
    maxString: options.maxString ?? DEFAULT_LIMITS.maxString,
  };
  let mcpSeq = 0;

  function finish(result) {
    if (!result || !result.ok) return result || fail(ERROR_CODES.INTERNAL_ERROR, 'empty result');
    const data = result.data === undefined ? null : sanitizeValue(result.data, limits);
    return ok(data);
  }

  async function call(clientPath, requestOptions) {
    try {
      return finish(normalizeClientResult(await request(clientPath, requestOptions)));
    } catch (error) {
      return fail(ERROR_CODES.INTERNAL_ERROR, error?.message || String(error));
    }
  }

  const handlers = {
    'api.get': (args) => {
      const operation = typeof args?.operation === 'string' ? args.operation.trim().toLowerCase() : '';
      if (operation && (args?.path !== undefined || !Object.hasOwn(READ_OPERATIONS, operation))) {
        return fail(ERROR_CODES.POLICY_DENIED, 'use one known read operation or one allowlisted path');
      }
      const rawPath = args?.path || (operation ? READ_OPERATIONS[operation] : '');
      if (operation && !rawPath) {
        return fail(ERROR_CODES.POLICY_DENIED, `unknown read operation; examples: ${Object.keys(READ_OPERATIONS).slice(0, 5).join(', ')}`);
      }
      const target = splitPath(rawPath);
      const canonical = target ? resolveGetRoute(target.pathname) : null;
      if (!target || !canonical) {
        return fail(ERROR_CODES.POLICY_DENIED, `path is not in the read-only allowlist; examples: ${READ_ROUTE_PATHS.slice(0, 5).join(', ')}`);
      }
      return call(`${canonical}${target.search}`, { method: 'GET' });
    },

    'mcp.list_tools': () => call(PLUGIN_MCP_PATH, {
      method: 'POST',
      body: mcpEnvelope('tools/list', {}, ++mcpSeq),
    }).then(unwrapMcp),

    'mcp.call_tool': (args) => {
      const tool = String(args?.tool || '').trim();
      if (!tool || tool.length > 128 || !ID_PATTERN.test(tool)) {
        return fail(ERROR_CODES.INVALID_SCHEMA, 'tool name is invalid');
      }
      if (classifyMcpName(tool) === RISK.R4) {
        return fail(ERROR_CODES.FORBIDDEN_BY_POLICY, 'R4 MCP tools are forbidden');
      }
      const toolArgs = args?.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments) ? args.arguments : {};
      return call(PLUGIN_MCP_PATH, {
        method: 'POST',
        body: mcpEnvelope('tools/call', { name: tool, arguments: toolArgs }, ++mcpSeq),
      }).then(unwrapMcp);
    },

    'plugin_control': (args) => {
      const pluginId = String(args?.pluginId || '').trim();
      const action = String(args?.action || '').trim().toLowerCase();
      if (!pluginId || pluginId.length > 128 || !ID_PATTERN.test(pluginId)) {
        return fail(ERROR_CODES.INVALID_SCHEMA, 'pluginId is invalid');
      }
      if (action === 'stop') return fail(ERROR_CODES.POLICY_DENIED, 'plugin stop escalates to R3 and is not in the R2 allowlist');
      if (action !== 'start' && action !== 'restart') return fail(ERROR_CODES.INVALID_SCHEMA, 'action must be start or restart');
      const path = action === 'start' ? API.plugins.start(pluginId) : API.plugins.restart(pluginId);
      return call(path, { method: 'POST' });
    },

    'workflow_run': (args) => {
      const workflowId = String(args?.workflowId || '').trim();
      if (!workflowId || workflowId.length > 128 || !ID_PATTERN.test(workflowId)) {
        return fail(ERROR_CODES.INVALID_SCHEMA, 'workflowId is invalid');
      }
      return call(API.workflows.run(workflowId), { method: 'POST' });
    },

    'schedule_create': (args) => {
      const name = String(args?.name || '').trim();
      const cron = String(args?.cron || '').trim();
      if (!name || !cron) return fail(ERROR_CODES.INVALID_SCHEMA, 'name and cron are required');
      const body = { name, cron, command: String(args?.command || '') };
      return call(API.schedules.list, { method: 'POST', body });
    },

    'command_create': (args) => {
      const name = String(args?.name || '').trim();
      const command = String(args?.command || '').trim();
      if (!name || !command) return fail(ERROR_CODES.INVALID_SCHEMA, 'name and command are required');
      return call(API.commands.list, { method: 'POST', body: { name, command } });
    },

    'api.create': (args) => {
      const target = splitPath(args?.path);
      if (!target || target.search || !CREATE_ROUTES[target.pathname]) {
        return fail(ERROR_CODES.POLICY_DENIED, 'create path is not in the R2 allowlist');
      }
      const body = args?.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return fail(ERROR_CODES.INVALID_SCHEMA, 'body must be an object');
      }
      return call(CREATE_ROUTES[target.pathname], { method: 'POST', body });
    },

    'api.update': (args) => {
      const target = splitPath(args?.path);
      if (!target || target.search) return fail(ERROR_CODES.POLICY_DENIED, 'update path is not in the R2 allowlist');
      const match = /^\/(Schedules|Commands|Workflows)\/([A-Za-z0-9._-]+)$/.exec(target.pathname);
      if (!match) return fail(ERROR_CODES.POLICY_DENIED, 'update path is not in the R2 allowlist');
      const [, resource, id] = match;
      if (!ID_PATTERN.test(id)) return fail(ERROR_CODES.INVALID_SCHEMA, 'resource id is invalid');
      const body = args?.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return fail(ERROR_CODES.INVALID_SCHEMA, 'body must be an object');
      }
      const path = resource === 'Schedules' ? API.schedules.item(id)
        : resource === 'Commands' ? API.commands.item(id)
          : API.workflows.item(id);
      return call(path, { method: 'PUT', body });
    },
  };

  async function execute(toolName, args = {}, context = undefined) {
    const handler = handlers[toolName];
    if (!handler) return fail(ERROR_CODES.UNKNOWN_TOOL, `unknown backend tool: ${toolName}`);
    const risk = toolName === 'mcp.call_tool' ? classifyMcpName(args?.tool) : BACKEND_TOOL_RISKS[toolName];
    if (risk === RISK.R4) return fail(ERROR_CODES.FORBIDDEN_BY_POLICY, 'R4 is forbidden');
    if (context && context.enforcePolicy) {
      const decision = evaluatePolicy({
        risk,
        mode: context.mode,
        allowR3: context.allowR3,
        approvalId: context.approvalId,
        argsHash: context.argsHash,
        callId: context.callId,
        expectedArgsHash: context.expectedArgsHash,
        expectedCallId: context.expectedCallId,
      });
      if (!decision.allowed) return fail(decision.code, decision.reason);
    }
    try {
      return await handler(args || {});
    } catch (error) {
      return fail(ERROR_CODES.INTERNAL_ERROR, error?.message || String(error));
    }
  }

  return {
    execute,
    has: (toolName) => Boolean(handlers[toolName]),
    riskOf: (toolName, args) => (toolName === 'mcp.call_tool' ? classifyMcpName(args?.tool) : BACKEND_TOOL_RISKS[toolName]),
    listTools: () => Object.keys(handlers).map((name) => ({ name, risk: BACKEND_TOOL_RISKS[name], source: 'backend' })),
  };
}
