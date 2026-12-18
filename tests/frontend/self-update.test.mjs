import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

function syntheticModule(name, exportsObj, context) {
  return new vm.SyntheticModule(Object.keys(exportsObj), function () {
    for (const [k, v] of Object.entries(exportsObj)) this.setExport(k, v);
  }, { context, identifier: name });
}

const noop = () => {};

function vueStub(extra = {}) {
  return {
    computed: (fn) => ({ get value() { return fn(); } }),
    defineComponent: (o) => o,
    onActivated: noop,
    onDeactivated: noop,
    onMounted: noop,
    onUnmounted: noop,
    ref: (v) => ({ value: v }),
    watch: noop,
    ...extra,
  };
}

async function loadConfigApi() {
  const source = (await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/config.js', import.meta.url), 'utf8'))
    .replace(/\bexport\s+const\s+/g, 'const ');
  const sandbox = {
    window: { location: { origin: 'http://localhost:5000', host: 'localhost:5000', protocol: 'http:' } },
    URLSearchParams: globalThis.URLSearchParams,
    encodeURIComponent: globalThis.encodeURIComponent,
    Boolean: globalThis.Boolean,
  };
  return new vm.Script(`${source}; ({ API });`).runInNewContext(sandbox).API;
}

async function loadSelfUpdateApi() {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/api/selfUpdate.js', import.meta.url), 'utf8');
  const api = await loadConfigApi();
  const calls = [];
  const context = vm.createContext({});
  const mod = new vm.SourceTextModule(source, { context });
  const deps = {
    './client.js': syntheticModule('client', {
      httpGet: (url, options) => { calls.push({ method: 'GET', url, options }); return { ok: true, data: {} }; },
      httpPost: (url, body, options) => { calls.push({ method: 'POST', url, body, options }); return { ok: true, data: {} }; },
    }, context),
    '../config.js': syntheticModule('config', { API: api }, context),
  };
  await mod.link((spec) => deps[spec]);
  await mod.evaluate();
  return { ns: mod.namespace, calls, api };
}

async function loadCardHelpers() {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/system/SelfUpdateCard.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const mod = new vm.SourceTextModule(source, { context });
  const deps = {
    vue: syntheticModule('vue', vueStub(), context),
    '../../api/client.js': syntheticModule('client', { httpGet: noop, httpPost: noop }, context),
    '../../config.js': syntheticModule('config', { API: { selfUpdate: {} } }, context),
    '../../store/toast.js': syntheticModule('toast', { toast: { success: noop, error: noop, warning: noop, info: noop } }, context),
    '../AppIcon.js': syntheticModule('AppIcon', { default: {} }, context),
  };
  await mod.link((spec) => deps[spec]);
  await mod.evaluate();
  return { ns: mod.namespace, source };
}

async function loadBannerHelpers() {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/SelfUpdateBanner.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const mod = new vm.SourceTextModule(source, { context });
  const deps = {
    vue: syntheticModule('vue', vueStub(), context),
    'vue-router': syntheticModule('vue-router', { useRoute: () => ({ meta: {} }), useRouter: () => ({ push: noop }) }, context),
    '../api/client.js': syntheticModule('client', { httpGet: noop, httpPost: noop }, context),
    '../config.js': syntheticModule('config', { API: { selfUpdate: {} } }, context),
    '../store/auth.js': syntheticModule('auth', { auth: { token: '' } }, context),
    '../store/toast.js': syntheticModule('toast', { toast: { success: noop, error: noop, warning: noop, info: noop } }, context),
    './AppIcon.js': syntheticModule('AppIcon', { default: {} }, context),
  };
  await mod.link((spec) => deps[spec]);
  await mod.evaluate();
  return { ns: mod.namespace, source };
}

test('SELFUPD-01: SelfUpdate API 客户端覆盖全部 9 个端点并复用 client.js 请求层', async () => {
  const { ns, calls, api } = await loadSelfUpdateApi();
  assert.deepEqual(Object.keys(api.selfUpdate).sort(), [
    'activate', 'cancelPending', 'checkRelease', 'rollback', 'slots', 'stageLocal', 'stageRelease', 'status', 'workloads',
  ]);
  assert.equal(api.selfUpdate.status, '/SelfUpdate/status');
  assert.equal(api.selfUpdate.rollback, '/SelfUpdate/rollback');

  ns.getSelfUpdateStatus({ suppressErrorToast: true });
  ns.getSelfUpdateWorkloads();
  ns.checkReleaseUpdate({ proxyPrefix: 'https://mirror.example.com/', includePrerelease: true });
  ns.stageReleaseUpdate({ tag: 'v1.2.3', policy: 'WhenIdle' });
  ns.stageLocalUpdate({ sourcePath: '/build/publish' });
  ns.activateSelfUpdate({ force: true, policy: 'Immediate' });
  ns.cancelPendingSelfUpdate({ cleanStaging: false });
  ns.rollbackSelfUpdate({ targetSlotId: 'slot-a', restoreDatabase: true });
  ns.getSelfUpdateSlots();

  assert.equal(calls.length, 9);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    'GET /SelfUpdate/status',
    'GET /SelfUpdate/workloads',
    'POST /SelfUpdate/check-release',
    'POST /SelfUpdate/stage-release',
    'POST /SelfUpdate/stage-local',
    'POST /SelfUpdate/activate',
    'POST /SelfUpdate/cancel-pending',
    'POST /SelfUpdate/rollback',
    'GET /SelfUpdate/slots',
  ]);
  assert.equal(calls[0].options.suppressErrorToast, true);
  assert.equal(calls[2].body.includePrerelease, true);
  assert.equal(calls[7].body.restoreDatabase, true);
});

test('SELFUPD-02: 状态、策略、层级与活跃任务快照格式化输出稳定中文文案', async () => {
  const { ns } = await loadCardHelpers();
  assert.equal(ns.formatSelfUpdateState('WaitingIdle'), '等待空闲');
  assert.equal(ns.formatSelfUpdateState('RolledBack'), '已自动回滚');
  assert.equal(ns.formatSelfUpdateState('CustomState'), 'CustomState');
  assert.equal(ns.formatSelfUpdateState(''), '未知');
  assert.match(ns.formatPolicy('WhenIdle'), /空闲时自动应用/);
  assert.match(ns.formatPolicy('Manual'), /仅手动确认/);
  assert.match(ns.formatPolicy('Immediate'), /立即应用/);
  assert.match(ns.formatLayer('L3'), /L3 后端/);
  assert.equal(ns.formatWorkloadCategory('Pty'), 'PTY 终端会话');
  assert.equal(ns.formatWorkloadCategory('Transcode'), '媒体转码任务');
  assert.equal(ns.formatWorkloadCategory('unknown-x'), 'unknown-x');
  assert.match(ns.describeWorkloads({ isIdle: true, totalActive: 0, items: [] }), /可安全重启/);
  assert.match(ns.describeWorkloads({ isIdle: false, totalActive: 3, items: [] }), /3 项活跃任务/);
  assert.equal(
    ns.formatPendingPlan({ slotId: 'slot-1', version: 'v1.4.0', layer: 'L3', policy: 'WhenIdle' }),
    'v1.4.0 · L3 后端（需重启） · 空闲时自动应用（WhenIdle）',
  );
  assert.equal(ns.formatPendingPlan(null), '');
  assert.equal(ns.formatBytesSize(2048), '2.0 KB');
});

test('SELFUPD-03: 升级卡片包含检查 Release、本地热更、活跃任务、待生效与一键回滚入口', async () => {
  const { source } = await loadCardHelpers();
  assert.match(source, /data-testid="self-update-card"/);
  assert.match(source, /getSelfUpdateStatus|API\.selfUpdate\.status/);
  assert.match(source, /API\.selfUpdate\.checkRelease/);
  assert.match(source, /API\.selfUpdate\.stageRelease/);
  assert.match(source, /API\.selfUpdate\.stageLocal/);
  assert.match(source, /API\.selfUpdate\.activate/);
  assert.match(source, /API\.selfUpdate\.cancelPending/);
  assert.match(source, /API\.selfUpdate\.rollback/);
  assert.match(source, /同时恢复升级前数据库快照/);
  assert.match(source, /活跃任务/);
  assert.match(source, /一键回滚/);
});

test('SELFUPD-04: 顶部待生效横幅仅在非公开页、已登录且存在 pending 时显示', async () => {
  const { ns, source } = await loadBannerHelpers();
  const pending = { slotId: 'slot-2', version: 'v2.0.0', layer: 'L3', policy: 'WhenIdle' };
  assert.equal(ns.shouldShowSelfUpdateBanner({ isPublic: false, token: 'jwt', pending }), true);
  assert.equal(ns.shouldShowSelfUpdateBanner({ isPublic: true, token: 'jwt', pending }), false);
  assert.equal(ns.shouldShowSelfUpdateBanner({ isPublic: false, token: '', pending }), false);
  assert.equal(ns.shouldShowSelfUpdateBanner({ isPublic: false, token: 'jwt', pending: null }), false);
  assert.equal(ns.shouldShowSelfUpdateBanner({}), false);
  assert.equal(ns.describeBannerPending(pending), '发现待生效更新 v2.0.0 · L3 · WhenIdle');
  assert.equal(ns.describeBannerPending(null), '');
  assert.match(source, /suppressErrorToast: true/);
  assert.match(source, /立即应用/);
  assert.match(source, /前往详情/);
  assert.match(source, /取消/);
  assert.match(source, /path:\s*'\/settings'/);
  assert.match(source, /tab:\s*'update'/);
  const layout = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/AppLayout.js', import.meta.url), 'utf8');
  assert.match(layout, /<SelfUpdateBanner v-if="!isPublic" \/>/);
  const settingsView = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/views/SettingsView.js', import.meta.url), 'utf8');
  assert.match(settingsView, /id:\s*'update',\s*label:\s*'系统更新',\s*component:\s*SelfUpdateCard/);
  const statusView = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/views/SystemStatusView.js', import.meta.url), 'utf8');
  assert.doesNotMatch(statusView, /SelfUpdateCard/);
});
