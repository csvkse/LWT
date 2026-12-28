import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const PREFS_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/settings/mediaTranscodePrefs.js', import.meta.url);
const TAB_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/settings/SettingsMediaTab.js', import.meta.url);
const VIEW_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/views/SettingsView.js', import.meta.url);
const PANE_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/VideoPlayerPane.js', import.meta.url);
const SERVICE_URL = new URL('../../src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs', import.meta.url);

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
}

async function loadPrefs(storage = new Map()) {
  const context = vm.createContext({ console });
  const client = syntheticModule('client', {
    readUiStorage: (key, fallback) => (storage.has(key) ? JSON.parse(storage.get(key)) : fallback),
    writeUiStorage: (key, val) => { storage.set(key, JSON.stringify(val)); return true; },
  }, context);
  const mod = new vm.SourceTextModule(await readFile(PREFS_URL, 'utf8'), { context, identifier: 'prefs' });
  await mod.link((s) => {
    if (s === '../../api/client.js') return client;
    throw new Error(`unexpected import ${s}`);
  });
  await mod.evaluate();
  return { ...mod.namespace, storage };
}

test('MEDIA-SET-01: 切片与转码独立配置、旧版 enabled 字段向后兼容', async () => {
  const { readMediaTranscodePrefs, writeMediaTranscodePrefs, normalizeMediaTranscodePrefs } = await loadPrefs();
  const plain = (v) => JSON.parse(JSON.stringify(v));

  const plan = { bitrateTier: 'auto', containerFormat: 'fmp4', defaultPlaybackMode: 'native',
    hardwarePolicy: 'auto', segmentStrategy: 'balanced', throttleAheadSec: 60, videoCodec: 'h264' };
  assert.equal(normalizeMediaTranscodePrefs({ containerFormat: 'mpegts' }).containerFormat, 'mpegts');
  assert.deepEqual(plain(readMediaTranscodePrefs()), {
    ...plan, resolutionCap: '1080p',
    allowRemux: true, allowTranscode: true, enabled: true, profile: 'smooth', autoFallbackOnStall: false,
  });
  // 旧版仅含 enabled: false 自动映射为双关
  assert.deepEqual(plain(normalizeMediaTranscodePrefs({ enabled: false, profile: 'hd' })), {
    ...plan, resolutionCap: '1080p', allowRemux: false, allowTranscode: false, enabled: false, profile: 'hd', autoFallbackOnStall: false,
  });
  // 历史 localStorage 中的 autoFallbackOnStall: true 兼容读取但归一化为 false（不再自动切换）
  assert.deepEqual(plain(normalizeMediaTranscodePrefs({ allowRemux: true, allowTranscode: true, autoFallbackOnStall: true })), {
    ...plan, resolutionCap: '720p', allowRemux: true, allowTranscode: true, enabled: true, profile: 'smooth', autoFallbackOnStall: false,
  });
  // 允许只开切片、关闭转码
  const saved = plain(writeMediaTranscodePrefs({ allowRemux: true, allowTranscode: false, profile: 'smooth', autoFallbackOnStall: true }));
  assert.deepEqual(saved, { ...plan, resolutionCap: '720p', allowRemux: true, allowTranscode: false, enabled: true, profile: 'smooth', autoFallbackOnStall: false });
  assert.deepEqual(plain(readMediaTranscodePrefs()), saved);
});

test('MEDIA-SET-02: 四级硬件推荐区分切片与转码（弱算力推荐仅切片不转码）', async () => {
  const { evaluateTranscodeRecommendation, extractGpuDevices } = await loadPrefs();

  const pending = evaluateTranscodeRecommendation({ detection: null, systemStatus: null, loading: true });
  assert.equal(pending.level, 'pending');
  assert.equal(pending.badge, '探测中');

  const failed = evaluateTranscodeRecommendation({ detection: null, systemStatus: null, loading: false, error: 'network error' });
  assert.equal(failed.level, 'unavailable');
  assert.equal(failed.badge, '探测失败');

  const unavailable = evaluateTranscodeRecommendation({ detection: { available: false }, systemStatus: {} });
  assert.equal(unavailable.level, 'unavailable');
  assert.equal(unavailable.suggestedAllowRemux, false);
  assert.equal(unavailable.suggestedAllowTranscode, false);

  const optimal = evaluateTranscodeRecommendation({
    detection: { available: true, hardwareReady: true, hwBackends: ['nvenc'], gpuName: 'RTX 3060' },
    systemStatus: { cpu: { coreCount: 8, usagePercent: 20 }, memory: { totalBytes: 16 * 1024 ** 3 } },
  });
  assert.equal(optimal.level, 'optimal');
  assert.equal(optimal.suggestedAllowRemux, true);
  assert.equal(optimal.suggestedAllowTranscode, true);
  assert.equal(optimal.suggestedProfile, 'hd');

  const pfd70 = evaluateTranscodeRecommendation({
    detection: { available: true, hardwareReady: false, hwBackends: [] },
    systemStatus: {
      cpu: { modelName: 'AMD Ryzen 7 5825U', coreCount: 6, usagePercent: 86 },
      memory: { totalBytes: 8326262784 },
      hardware: [{ type: 'pci', description: 'VGA compatible controller: Red Hat, Inc. QXL paravirtual graphic card', isGpu: false }],
    },
  });
  assert.equal(pfd70.level, 'balanced');
  assert.equal(pfd70.onlyVirtualGpu, true);
  assert.equal(pfd70.suggestedAllowRemux, true);
  assert.equal(pfd70.suggestedAllowTranscode, true);
  assert.equal(pfd70.suggestedProfile, 'smooth');
  assert.equal(extractGpuDevices([{ description: 'Red Hat QXL paravirtual graphic card' }])[0].isVirtual, true);

  const limited = evaluateTranscodeRecommendation({
    detection: { available: true, hardwareReady: false, hwBackends: [] },
    systemStatus: { cpu: { coreCount: 2, usagePercent: 15 }, memory: { totalBytes: 2 * 1024 ** 3 } },
  });
  assert.equal(limited.level, 'limited');
  assert.equal(limited.suggestedAllowRemux, true, '弱算力仍推荐开启零 CPU 无损切片');
  assert.equal(limited.suggestedAllowTranscode, false, '弱算力推荐关闭实时转码');
});

test('MEDIA-SET-03: 前后端独立开关接线契约', async () => {
  const [view, tab, pane, service] = await Promise.all([
    readFile(VIEW_URL, 'utf8'),
    readFile(TAB_URL, 'utf8'),
    readFile(PANE_URL, 'utf8'),
    readFile(SERVICE_URL, 'utf8'),
  ]);
  assert.match(view, /id: 'media', label: '媒体转码', component: SettingsMediaTab/);
  assert.match(tab, /data-testid="media-allow-remux"/);
  assert.match(tab, /data-testid="media-allow-transcode"/);
  assert.match(tab, /data-testid="media-apply-rec"/);
  assert.match(pane, /v-if="transcodeEnabled"[^>]*data-testid="video-hls-unsupported"/);
  assert.match(service, /bool allowRemux = true/);
  assert.match(service, /bool allowTranscode = true/);
  assert.match(service, /StatusCodes\.Status409Conflict/);
  assert.ok(tab.split('\n').length <= 400);
});
