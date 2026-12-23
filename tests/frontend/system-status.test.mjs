import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

function syntheticModule(name, exportsObj, context) {
  return new vm.SyntheticModule(Object.keys(exportsObj), function () {
    for (const [k, v] of Object.entries(exportsObj)) this.setExport(k, v);
  }, { context, identifier: name });
}

async function loadExplorerHelpers() {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/ProcessSampleExplorer.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const mod = new vm.SourceTextModule(source, { context });
  const noop = () => {};
  const deps = {
    vue: syntheticModule('vue', { computed: noop, defineComponent: (o) => o, ref: (v) => ({ value: v }), watch: noop }, context),
    '../utils/format.js': syntheticModule('format', { formatBps: noop, formatBytes: noop, formatTime: noop, usageColor: () => ({ text: '', bar: '' }) }, context),
    './AppIcon.js': syntheticModule('AppIcon', { default: {} }, context),
  };
  await mod.link((spec) => deps[spec]);
  await mod.evaluate();
  return mod.namespace;
}

async function loadSystemStatusHelpers() {
  const source = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/views/SystemStatusView.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const mod = new vm.SourceTextModule(source, { context });
  const noop = () => {};
  const deps = {
    vue: syntheticModule('vue', {
      computed: noop, defineComponent: (o) => o, onActivated: noop, onDeactivated: noop,
      onMounted: noop, onUnmounted: noop, ref: (v) => ({ value: v }), watch: noop, nextTick: noop,
    }, context),
    'vue-router': syntheticModule('vue-router', { useRoute: () => ({ query: {} }), useRouter: () => ({ replace: noop }) }, context),
    '../api/client.js': syntheticModule('client', { http: noop }, context),
    '../config.js': syntheticModule('config', { API: { systemStatus: {} } }, context),
    '../utils/format.js': syntheticModule('format', { formatBps: noop, formatBytes: noop, formatTime: noop, formatUptime: noop, usageColor: () => ({ text: '', bar: '' }) }, context),
    '../utils/chartTheme.js': syntheticModule('chartTheme', { USAGE_SERIES: [], NET_SERIES: [], DISK_COLORS: [], CHART_AXIS: {} }, context),
    '../components/AppIcon.js': syntheticModule('AppIcon', { default: {} }, context),
    '../components/ProcessSampleExplorer.js': syntheticModule('ProcessSampleExplorer', {
      default: {}, PROCESS_SORTS: [], buildResourceSamplePoints: noop, sortProcessesBy: (list) => list,
    }, context),
    '../utils/hardwareHealth.js': syntheticModule('hardwareHealth', {
      DEFAULT_HARDWARE_THRESHOLDS: {},
      HARDWARE_STATUS_META: { ok: {}, warning: {}, critical: {}, acknowledged: {}, unknown: {} },
      acknowledgeHardwareAlerts: (state) => state || { perMetric: {} },
      evaluateHardwareHealth: () => ({ overall: 'unknown', items: [], alerts: [], state: { perMetric: {} } }),
      groupHardwareMetrics: () => ({ gpus: [], temperatures: [], fans: [], disks: [] }),
    }, context),
  };
  await mod.link((spec) => deps[spec]);
  await mod.evaluate();
  return { ns: mod.namespace, source };
}

test('STATUS-01: buildResourceSamplePoints 按时间倒序排列，并按 ±60s 容差补齐整机 CPU/内存快照', async () => {
  const { buildResourceSamplePoints } = await loadExplorerHelpers();
  const points = buildResourceSamplePoints(
    [
      { time: '2026-12-17T16:18:00.000Z', cpuUsage: 22.5, memUsage: 48.1 },
      { time: '2026-12-17T19:20:00.000Z', cpuUsage: 81.2, memUsage: 73.4 },
    ],
    [{ time: '2026-12-17T19:20:07.000Z', mount: '/', usagePercent: 64.9, usedBytes: 80, totalBytes: 124 }],
    [],
    [
      { time: '2026-12-17T16:18:07.000Z', pid: 101, name: 'old-proc', cpuPercent: 12, memBytes: 100, memPercent: 1 },
      { time: '2026-12-17T19:20:07.000Z', pid: 202, name: 'new-proc', cpuPercent: 65, memBytes: 200, memPercent: 2 },
    ],
  );
  assert.equal(points.length, 2);
  assert.equal(points[0].processes[0].name, 'new-proc', '最新采样点应置顶');
  assert.equal(points[0].system?.cpuUsage, 81.2, '7 秒偏差应容差匹配最近整机采样');
  assert.equal(points[1].system?.cpuUsage, 22.5);
});

test('STATUS-02: deduplicateDiskMounts 折叠同源 bind mount 卷，但保留异常与叠挂项', async () => {
  const { ns } = await loadSystemStatusHelpers();
  const { primary, hiddenCount } = ns.deduplicateDiskMounts([
    { mount: '/', fileSystem: 'ext4', health: 'Healthy', totalBytes: 124, usedBytes: 80, usagePercent: 64.9, mountStackCount: 1 },
    { mount: '/data/lwt', fileSystem: 'ext4', health: 'Healthy', totalBytes: 124, usedBytes: 80, usagePercent: 64.9, mountStackCount: 1 },
    { mount: '/var/docker', fileSystem: 'ext4', health: 'Healthy', totalBytes: 124, usedBytes: 80, usagePercent: 64.9, mountStackCount: 1 },
    { mount: '/mnt/smb', fileSystem: 'cifs', health: 'Healthy', totalBytes: 297, usedBytes: 195, usagePercent: 65.5, mountStackCount: 2 },
  ]);
  assert.equal(hiddenCount, 2);
  assert.deepEqual([...primary.map((d) => d.mount)], ['/', '/mnt/smb']);
});

test('STATUS-03: SystemStatusView 启用 uPlot 悬停读数、原地 setSize 缩放、硬件默认折叠与 Master-Detail 采样浏览器', async () => {
  const { source } = await loadSystemStatusHelpers();
  const explorerSource = await readFile(new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/ProcessSampleExplorer.js', import.meta.url), 'utf8');
  assert.match(source, /cursor:\s*\{\s*x:\s*true,\s*y:\s*false,\s*lock:\s*false\s*\}/, '趋势图应开启悬停十字线');
  assert.match(source, /legend:\s*\{\s*show:\s*true,\s*live:\s*true\s*\}/, '趋势图应开启实时悬停读数');
  assert.match(source, /usageChart\.setSize\(/, '窗口缩放应原地 setSize 而非重发 HTTP 请求');
  assert.match(source, /const hardwareExpanded = ref\(false\);/, '硬件设备列表默认折叠以平衡左右卡片高度');
  assert.match(source, /<ProcessSampleExplorer\b/, '使用独立 Master-Detail 采样点浏览器');
  assert.match(source, /border-accent\/50 text-accent-soft.*GPU/, 'GPU 徽章应使用强调色而非故障红');
  assert.match(source, /swapPercent/, 'Swap 应展示独立占比进度条');
  assert.match(source, /<span>进程 \(PID\)<\/span>/, '即时进程 TOP 桌面端应展示清晰对齐列头');
  assert.match(source, /const viewMode = ref\((?:'overview'|resolveTabFromQuery\(route\.query\?\.tab\))\);/, '默认进入概览分页，桌面端一屏看完');
  assert.match(source, /const CHART_HEIGHT = 180;/, '历史趋势图高度收紧为 180px');
  assert.match(source, /aria-label="移动端图表切换"/, '移动端提供单图切换避免连刷三张大图');
  assert.match(explorerSource, /lg:grid-cols-\[18rem_1fr\]/, '桌面端采用左右分栏 Master-Detail 布局');
  assert.match(explorerSource, /data-testid="mobile-sample-pills"/, '移动端采样点采用横向时间胶囊条');
});

test('STATUS-04: filterAndSortProcesses 支持按进程名与 PID 过滤并排序', async () => {
  const { ns } = await loadSystemStatusHelpers();
  const status = {
    topCpuProcesses: [
      { pid: 101, name: 'MainThread', cpuPercent: 12.5, memBytes: 100 },
      { pid: 202, name: 'node', cpuPercent: 5.1, memBytes: 300 },
    ],
    topMemProcesses: [
      { pid: 202, name: 'node', cpuPercent: 5.1, memBytes: 300 },
      { pid: 303, name: 'dockerd', cpuPercent: 1.2, memBytes: 500 },
    ],
  };
  const byName = ns.filterAndSortProcesses(status, 'cpu', 'NODE');
  assert.equal(byName.length, 1);
  assert.equal(byName[0].pid, 202);
  const byPid = ns.filterAndSortProcesses(status, 'cpu', '303');
  assert.equal(byPid.length, 1);
  assert.equal(byPid[0].name, 'dockerd');
});
