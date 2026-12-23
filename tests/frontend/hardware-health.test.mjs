import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_HARDWARE_THRESHOLDS,
  acknowledgeHardwareAlerts,
  evaluateHardwareHealth,
  groupHardwareMetrics,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/hardwareHealth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

function tempMetric(value, id = 'hwmon:cpu:temp1') {
  return { id, kind: 'temperature', name: 'CPU 温度', value, unit: '°C', status: 'ok', source: 'hwmon' };
}

test('HW-HEALTH-01: 空指标或不可用指标返回 unknown 且不告警', () => {
  const empty = evaluateHardwareHealth([], DEFAULT_HARDWARE_THRESHOLDS, null);
  assert.equal(empty.overall, 'unknown');
  assert.equal(empty.alerts.length, 0);
  const unavailable = evaluateHardwareHealth([
    { id: 'gpu0', kind: 'gpu', name: 'GPU', status: 'unavailable', value: null },
    { id: 't1', kind: 'temperature', name: 'Temp', status: 'unknown', value: null },
  ]);
  assert.equal(unavailable.overall, 'unknown');
  assert.equal(unavailable.alerts.length, 0);
});

test('HW-HEALTH-02: 低于 warn 为 ok；warning 需连续 2 次，满足迟滞才回落', () => {
  let state = null;
  let result = evaluateHardwareHealth([tempMetric(60)], DEFAULT_HARDWARE_THRESHOLDS, state);
  assert.equal(result.overall, 'ok');
  state = result.state;

  // 第一次进入 warning 区间（75..85）只累计 streak，不告警
  result = evaluateHardwareHealth([tempMetric(78)], DEFAULT_HARDWARE_THRESHOLDS, state);
  assert.equal(result.items[0].status, 'ok');
  assert.equal(result.state.perMetric['hwmon:cpu:temp1'].streak, 1);
  state = result.state;

  // 连续第二次 -> warning
  result = evaluateHardwareHealth([tempMetric(79)], DEFAULT_HARDWARE_THRESHOLDS, state);
  assert.equal(result.items[0].status, 'warning');
  assert.equal(result.overall, 'warning');
  assert.equal(result.alerts.length, 1);
  state = result.state;

  // 处于迟滞带内（>= 75-5 = 70）保持 warning
  result = evaluateHardwareHealth([tempMetric(72)], DEFAULT_HARDWARE_THRESHOLDS, state);
  assert.equal(result.items[0].status, 'warning');
  state = result.state;

  // 低于 warn - hysteresis (70) 回落 ok
  result = evaluateHardwareHealth([tempMetric(69)], DEFAULT_HARDWARE_THRESHOLDS, state);
  assert.equal(result.items[0].status, 'ok');
  assert.equal(result.alerts.length, 0);
});

test('HW-HEALTH-03: critical 即时触发，带迟滞回落到 warning，再回落 ok', () => {
  let result = evaluateHardwareHealth([tempMetric(86)], DEFAULT_HARDWARE_THRESHOLDS, null);
  assert.equal(result.overall, 'critical');
  assert.equal(result.alerts.length, 1);
  let state = result.state;

  // >= crit - hyst (80) 保持 critical
  result = evaluateHardwareHealth([tempMetric(81)], DEFAULT_HARDWARE_THRESHOLDS, state);
  assert.equal(result.items[0].status, 'critical');
  state = result.state;

  // 80 以下但 >= warn - hyst (70) 回落 warning
  result = evaluateHardwareHealth([tempMetric(75)], DEFAULT_HARDWARE_THRESHOLDS, state);
  assert.equal(result.items[0].status, 'warning');
  state = result.state;

  result = evaluateHardwareHealth([tempMetric(65)], DEFAULT_HARDWARE_THRESHOLDS, state);
  assert.equal(result.items[0].status, 'ok');
});

test('HW-HEALTH-04: 已确认且仍 critical 保持 acknowledged 不再告警，回落后再升高为新事件', () => {
  let result = evaluateHardwareHealth([tempMetric(90)], DEFAULT_HARDWARE_THRESHOLDS, null);
  let state = acknowledgeHardwareAlerts(result.state);
  result = evaluateHardwareHealth([tempMetric(89)], DEFAULT_HARDWARE_THRESHOLDS, state);
  assert.equal(result.items[0].status, 'acknowledged');
  assert.equal(result.alerts.length, 0);
  state = result.state;

  // 回落解除确认
  result = evaluateHardwareHealth([tempMetric(60)], DEFAULT_HARDWARE_THRESHOLDS, state);
  assert.equal(result.items[0].status, 'ok');
  state = result.state;
  assert.equal(state.perMetric['hwmon:cpu:temp1'].acknowledged, false);

  // 再次达到 critical 视为新事件（需要重新确认）
  result = evaluateHardwareHealth([tempMetric(90)], DEFAULT_HARDWARE_THRESHOLDS, state);
  assert.equal(result.items[0].status, 'critical');
  assert.equal(result.alerts.length, 1);
});

test('HW-HEALTH-05: GPU 利用率/显存与磁盘 SMART/风扇/温度缺失分支', () => {
  const metrics = [
    { id: 'gpu0', kind: 'gpu', name: 'RTX', value: 20, used: 60, total: 100, unit: '%', status: 'ok' },
    { id: 'gpu0:temp', kind: 'temperature', name: 'RTX 温度', value: null, unit: '°C', status: 'ok' },
    { id: 'fan1', kind: 'fan', name: 'fan1', value: 1200, unit: 'RPM', status: 'ok' },
    { id: 'disk:sda', kind: 'disk_smart', name: 'sda', status: 'warning' },
    { id: 'disk:sdb', kind: 'disk_smart', name: 'sdb', status: 'ok' },
  ];
  const result = evaluateHardwareHealth(metrics, DEFAULT_HARDWARE_THRESHOLDS, null);
  const byId = Object.fromEntries(result.items.map((i) => [i.id, i]));
  assert.equal(byId['gpu0'].status, 'ok');
  assert.equal(byId['gpu0:temp'].status, 'unknown');
  assert.equal(byId.fan1.status, 'ok');
  assert.equal(byId['disk:sda'].status, 'warning');
  assert.equal(byId['disk:sdb'].status, 'ok');
  assert.equal(result.overall, 'warning');
  assert.equal(result.alerts.length, 1);

  // GPU 显存超阈值触发 warning/critical
  const memHigh = evaluateHardwareHealth([{ id: 'gpu0', kind: 'gpu', name: 'RTX', value: 10, used: 99, total: 100, unit: '%', status: 'ok' }]);
  assert.equal(memHigh.overall, 'critical');

  const grouped = groupHardwareMetrics(metrics);
  assert.equal(grouped.gpus.length, 1);
  assert.equal(grouped.temperatures.length, 1);
  assert.equal(grouped.fans.length, 1);
  assert.equal(grouped.disks.length, 2);
});

test('HW-HEALTH-06: SystemStatusView 保持硬件折叠默认值、告警条、visibilitychange 暂停且不直用 Web Storage', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'src/LinuxWebTool.WebHost/wwwroot/app/views/SystemStatusView.js'), 'utf8');
  const util = fs.readFileSync(path.join(repoRoot, 'src/LinuxWebTool.WebHost/wwwroot/app/utils/hardwareHealth.js'), 'utf8');
  assert.match(source, /const hardwareExpanded = ref\(false\);/);
  assert.match(source, /hardwareHealth\.alerts\.length/);
  assert.match(source, /acknowledgeHardwareAlertsInMemory/);
  assert.match(source, /addEventListener\('visibilitychange', handleVisibilityChange\)/);
  assert.match(source, /removeEventListener\('visibilitychange', handleVisibilityChange\)/);
  assert.match(source, /data-testid="hardware-health-panel"/);
  assert.ok(!/\blocalStorage\b|\bsessionStorage\b/.test(source));
  assert.ok(!/\blocalStorage\b|\bsessionStorage\b/.test(util));
});
