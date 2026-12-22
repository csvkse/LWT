import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const url = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoMediaDiagnostics.js', import.meta.url);
const context = vm.createContext({ URLSearchParams });
const mod = new vm.SourceTextModule(await readFile(url, 'utf8'), { context });
await mod.link(name => {
  const values = name.endsWith('config.js') ? { API: { files: { mediaSubtitle: '/Files/MediaSubtitle' } } }
    : { http: async () => ({ ok: false }), fetchTextAsset: path => path };
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const key of Object.keys(values)) this.setExport(key, values[key]);
  }, { context });
});
await mod.evaluate();
const { formatHlsDiagnostics: format, shiftWebVtt, fetchMediaSubtitle, fetchHlsDiagnostics } = mod.namespace;

test('回退、冷却与陈旧快照区分显示', async () => {
  assert.match(format({route:'local', fallbackReason:'ready_timeout'}), /远端转本机 · 远端首片超时/);
  const result = format({route:'remote', stale:true, fallbackReason:'no_progress', cooldownSeconds:12,
    attempts:[{encoder:'qsv',reason:'no_progress'}], progress:{speed:'1.3x',readyMs:1400}}, {bufferAhead:2.52,seekMs:202});
  for (const text of ['上次快照','远端内部降级','qsv','12s','1.3x','1400ms','2.5s','202ms']) assert.ok(result.includes(text));
  assert.match(format({route:'remote', encoder:'copy'}), /是否回退：否/);
  assert.equal(await fetchHlsDiagnostics('unknown'), null);
});

test('跳转后移除过期字幕，保留跨界字幕与样式、正文', () => {
  const source = 'WEBVTT\n\n00:01.000 --> 00:02.000\nold\n\n00:00:02.000 --> 00:00:05.100 align:start\n00:00:05.000';
  const shifted = shiftWebVtt(source, 3);
  assert.doesNotMatch(shifted, /old/);
  assert.match(shifted, /00:00:00.000 --> 00:00:02.100 align:start\n00:00:05.000/);
});

test('字幕路径编码与相对索引校验', async () => {
  const path = '/视频/a #&.mkv';
  const parsed = new URL(await fetchMediaSubtitle({path,index:1}), 'https://example.com');
  assert.equal(parsed.searchParams.get('path'), path);
  assert.equal(parsed.searchParams.get('index'), '1');
  assert.equal(await fetchMediaSubtitle({path,index:-1}), '');
});
