'use strict';

// Reject login redirects and HTML fallback pages even when they return 200.
async function probeUrl(url, timeoutMs = 2500) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) {
      await res.body?.cancel();
      return { ok: false, error: 'Invalid RR health response: HTTP ' + res.status };
    }
    const data = await res.json();
    const status = String(data?.status ?? data?.Status ?? '').toLowerCase();
    return ['healthy', 'ok'].includes(status)
      ? { ok: true, statusCode: res.status }
      : { ok: false, error: 'RR service not healthy' };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

module.exports = { probeUrl };
