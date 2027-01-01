import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applySearchSnapshot,
  beginSearchRequest,
  buildRelativeApiPath,
  collectBatchDownloadItems,
  createHubState,
  getSelectedFormat,
  setButtonBusy,
  setSelectedFormat,
  toggleResourceSelection,
  toggleSelectAllResources,
} from './state.js';
import { apiRequest } from './api.js';
import {
  importFileToReferenceRAG,
  listLocalTTSVoices,
  locateInDiskExplorer,
  probeReferenceRAG,
  resolvePluginsBase,
  sendNotifyCenterMessage,
  synthesizeLocalTTS,
} from './integrations.js';

test('stale search responses never overwrite newer search results', () => {
  const st = createHubState();
  const tok1 = beginSearchRequest(st);
  const tok2 = beginSearchRequest(st);

  const appliedNew = applySearchSnapshot(st, tok2, {
    id: 'srch-2',
    status: 'completed',
    sources: {
      daizhige: { status: 'ok', items: [{ id: 'daizhige::new', title: '黄帝内经素问' }] },
    },
  });
  assert.equal(appliedNew, true);
  assert.equal(st.results.length, 1);
  assert.equal(st.results[0].id, 'daizhige::new');

  const appliedStale = applySearchSnapshot(st, tok1, {
    id: 'srch-1',
    status: 'completed',
    sources: {
      daizhige: { status: 'ok', items: [{ id: 'daizhige::old', title: '过期结果' }] },
    },
  });
  assert.equal(appliedStale, false);
  assert.equal(st.results[0].id, 'daizhige::new');
});

test('desktop table and mobile cards share selection and busy/error state', () => {
  const st = createHubState();
  const tok = beginSearchRequest(st);
  applySearchSnapshot(st, tok, {
    id: 'srch-1',
    status: 'completed',
    sources: {
      p1: { status: 'ok', items: [{ id: 'a' }, { id: 'b' }] },
    },
  });

  toggleResourceSelection(st, 'a', true);
  assert.equal(st.selectedResourceIds.has('a'), true);
  assert.equal(st.selectedResourceIds.size, 1);

  toggleSelectAllResources(st, true);
  assert.equal(st.selectedResourceIds.size, 2);

  setButtonBusy(st, 'dl:a', true);
  assert.equal(st.busyButtons.has('dl:a'), true);
  setButtonBusy(st, 'dl:a', false, '网络超时');
  assert.equal(st.busyButtons.has('dl:a'), false);
  assert.equal(st.buttonErrors.get('dl:a'), '网络超时');
});

test('relative subpath API URLs and 401 session-expired handling', async () => {
  assert.equal(buildRelativeApiPath('downloads'), './api/v1/downloads');
  assert.equal(buildRelativeApiPath('/files/1/content'), './api/v1/files/1/content');

  const origFetch = globalThis.fetch;
  let expiredCalled = false;
  globalThis.fetch = async (url) => {
    assert.equal(url, './api/v1/providers');
    return new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: '登录已过期', retryable: false } }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    await assert.rejects(
      () => apiRequest('providers', {}, () => { expiredCalled = true; }),
      (err) => err.status === 401 && err.sessionExpired === true && err.code === 'UNAUTHORIZED',
    );
    assert.equal(expiredCalled, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('shared format selection and batch download skips unknown-rights items', () => {
  const st = createHubState();
  const tok = beginSearchRequest(st);
  applySearchSnapshot(st, tok, {
    id: 'srch-3',
    status: 'completed',
    sources: {
      gutendex: {
        status: 'ok',
        items: [
          {
            id: 'gutendex::1',
            title: 'Book A',
            rightsStatus: 'public-domain',
            formats: [{ formatId: 'txt-utf8' }, { formatId: 'epub' }],
          },
          {
            id: 'gutendex::2',
            title: 'Unknown Rights',
            rightsStatus: 'unknown',
            formats: [{ formatId: 'txt-utf8' }],
          },
        ],
      },
    },
  });

  assert.equal(getSelectedFormat(st, st.results[0]), 'txt-utf8');
  setSelectedFormat(st, 'gutendex::1', 'epub');
  assert.equal(getSelectedFormat(st, st.results[0]), 'epub');

  toggleSelectAllResources(st, true);
  const { items, skipped } = collectBatchDownloadItems(st, 's2t');
  assert.equal(skipped, 1);
  assert.equal(items.length, 1);
  assert.equal(items[0].formatId, 'epub');
  assert.equal(items[0].options.scriptConvert, 's2t');
});

test('same-origin ReferenceRAG probe, direct import, and stopped-service error feedback', async () => {
  assert.equal(resolvePluginsBase('/plugins/resource-hub/'), '/plugins');
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, credentials: opts.credentials });
    if (url === '/plugins/reference-rag/health') {
      return new Response(JSON.stringify({ ok: true, state: 'HEALTHY' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/plugins/reference-rag/api/knowledge-bases') {
      return new Response(JSON.stringify([{ Id: 'kb-classics', Name: '古籍知识库', Enabled: true },{Id:'disabled',Enabled:false}]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === './api/v1/files/f-1/content') {
      return new Response('黄帝内经素问', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    if (url === '/plugins/reference-rag/api/knowledge-bases/kb-classics/documents') {
      assert.equal(opts.headers['Content-Type'], 'application/json');
      assert.deepEqual(JSON.parse(opts.body), { Title: 'huangdi.txt', Content: '黄帝内经素问', SourceKey: 'resource-hub:f-1' });
      return new Response(JSON.stringify({ ok: true, documentId: 'doc-42' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const probe = await probeReferenceRAG({ fetchImpl: mockFetch, pluginsBase: '/plugins' });
  assert.equal(probe.knowledgeBases.length, 1);
  assert.equal(probe.knowledgeBases[0].id, 'kb-classics');

  const res = await importFileToReferenceRAG({
    fileId: 'f-1',
    filename: 'huangdi.txt',
    kbId: 'kb-classics',
    fetchImpl: mockFetch,
    pluginsBase: '/plugins',
  });
  assert.equal(res.ok, true);
  assert.equal(calls.every((c) => c.credentials === 'same-origin'), true);

  // Error feedback when ReferenceRAG is stopped (503)
  await assert.rejects(
    () => probeReferenceRAG({
      fetchImpl: async () => new Response(JSON.stringify({ error: 'stopped' }), { status: 503, headers: { 'content-type': 'application/json' } }),
      pluginsBase: '/plugins',
    }),
    /ReferenceRAG 未启动或暂不可用/,
  );
});

test('same-origin local-tts voices, synthesize audioUrl, and error feedback', async () => {
  const mockFetch = async (url, opts) => {
    assert.equal(opts.credentials, 'same-origin');
    if (url === '/plugins/local-tts/api/voices') {
      return new Response(JSON.stringify({ activeBackend: 'piper', defaultVoice: 'zh-cn', voices: [{ id: 'zh-cn', label: '中文' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/plugins/local-tts/api/synthesize') {
      const body = JSON.parse(opts.body);
      assert.equal(body.voice, 'zh-cn');
      return new Response(JSON.stringify({ audioId: 'a'.repeat(64), backend: 'piper', durationMs: 1200 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: '文本过长' }), { status: 413, headers: { 'content-type': 'application/json' } });
  };

  const voices = await listLocalTTSVoices({ fetchImpl: mockFetch, pluginsBase: '/plugins' });
  assert.equal(voices.activeBackend, 'piper');
  const synth = await synthesizeLocalTTS({ text: '床前明月光', voice: 'zh-cn', speed: 1.0, fetchImpl: mockFetch, pluginsBase: '/plugins' });
  assert.equal(synth.audioUrl, `/plugins/local-tts/api/audio/${'a'.repeat(64)}`);
});

test('same-origin disk-explorer locate & notify-center explicit send', async () => {
  const mockFetch = async (url, opts) => {
    assert.equal(opts.credentials, 'same-origin');
    if (url === './api/v1/files/f-2/location') {
      return new Response(JSON.stringify({
        fileId: 'f-2',
        filename: 'poet.txt',
        directoryPath: '/app/data/plugins/resource-hub/downloads',
        target: 'container',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === '/plugins/disk-explorer/api/scans') {
      const body = JSON.parse(opts.body);
      assert.equal(body.target, 'container');
      assert.equal(body.path, '/app/data/plugins/resource-hub/downloads');
      return new Response(JSON.stringify({ success: true, data: { taskId: 'scan-9' } }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/plugins/notify-center/api/v1/notify') {
      const body = JSON.parse(opts.body);
      assert.equal(body.source, 'resource-hub');
      assert.equal(body.type, 'task');
      return new Response(JSON.stringify({ ok: true, notificationId: 'ntf_123', queuedDeliveries: 1 }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('err', { status: 503 });
  };

  const loc = await locateInDiskExplorer({ fileId: 'f-2', fetchImpl: mockFetch, pluginsBase: '/plugins' });
  assert.equal(loc.scan.data.taskId, 'scan-9');
  assert.match(loc.browseUrl, /^\/plugins\/disk-explorer\/\?path=%2Fapp%2Fdata%2Fplugins%2Fresource-hub%2Fdownloads&target=container&auto=1$/);

  const ntf = await sendNotifyCenterMessage({
    title: '资源中心文件：静夜思',
    body: '已完成下载',
    fetchImpl: mockFetch,
    pluginsBase: '/plugins',
  });
  assert.equal(ntf.ok, true);
  assert.equal(ntf.notificationId, 'ntf_123');

  // Verify 401 session expired error feedback
  await assert.rejects(
    () => sendNotifyCenterMessage({
      title: 't',
      body: 'b',
      fetchImpl: async () => new Response('', { status: 401 }),
      pluginsBase: '/plugins',
    }),
    /宿主会话已失效 \(401\)/,
  );
});

import { signalQuery, formatMetadata } from './catalog.js';

test('wind signals preserve version and never forward an arbitrary URL', () => {
  assert.deepEqual(signalQuery({ canonical_url: 'http://arxiv.org/abs/1706.03762v1' }),
    { source: 'arxiv', type: 'paper', keyword: '1706.03762v1' });
  assert.deepEqual(signalQuery({ canonical_url: 'https://arxiv.org.example.org/abs/1706.03762v1', title: 'T' }), { keyword: 'T' });
  assert.equal(signalQuery({ canonical_url: 'https://www.rfc-editor.org/rfc/rfc9110.txt' }).keyword, 'RFC 9110');
  assert.equal(formatMetadata({ type: 'chip', metadata: { model: 'X' } },
    [{ id: 'chip', fields: [{ key: 'model', label: '型号' }] }]), '型号：X');
});

import { buildCatalogDraft } from './catalog.js';

test('catalog builder requires mapped fields and creates disabled metadata-only sources', () => {
  const type = { id: 'chip', fields: [{ key: 'model', required: true }] };
  const values = { id: 'catalog', name: 'test', endpoint: 'https://example.org/items',
    itemsPath: '$', externalId: '$.id', title: '$.name', parameter: 'q' };
  assert.throws(() => buildCatalogDraft(values, type));
  values['metadata.model'] = '$.partNumber';
  const draft = buildCatalogDraft(values, type);
  assert.equal(draft.enabled, false);
  assert.deepEqual(draft.capabilities, ['search', 'jump']);
  assert.equal(draft.mapping['metadata.model'], '$.partNumber');
  assert.equal(draft.query.q, '{{keyword}}');
  assert.throws(() => buildCatalogDraft({ ...values, endpoint: 'https://user:pass@example.org' }, type));
});

test('policy handoff accepts official document identifiers only', () => {
  const canonical_url = 'https://www.gov.cn/zhengce/content/202612/content_7090197.htm';
  assert.equal(signalQuery({ canonical_url }).source, 'gov-cn');
  assert.equal(signalQuery({ canonical_url: canonical_url + '?x=private', title: '备用标题' }).keyword, '备用标题');
  assert.equal(signalQuery({ canonical_url: 'https://www.federalregister.gov/documents/2026/12/31/2026-26659/notice' }).keyword, '2026-26659');
});
