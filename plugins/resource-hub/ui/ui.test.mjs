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
