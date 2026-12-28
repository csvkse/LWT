#!/usr/bin/env node
/**
 * Real-browser (Chromium + hls.js + MSE) E2E acceptance script for MobileTool GPU ZeroCopy via pfd70.
 * Verifies:
 *   1. pfd70 /api/Files/Hls/Session returns playbackRoute === "direct" with directPlaylistUrl.
 *   2. Real Chromium browser on the target LWT node's /app/ loads /app/vendor/hls.min.js and plays
 *      the cross-origin 2-Hop direct stream from the remote worker with CORS + HMAC ?pt=.
 *   3. Asserts videoWidth > 0, videoHeight > 0, readyState >= 3, buffered > 0, mediaError === null, no fatal hls.js errors.
 *
 * Usage:
 *   node scripts/accept-mobiletool-gpu-browser.mjs [videoPath]
 *   LWT_PLAYER_UI=1 exercises FilesView and the actual player. LWT_NARROW=1 resizes the player.
 *   LWT_PROXY=1 forces the proxy playlist in the MSE probe. LWT_PLAY_SECONDS=125 tests sustained playback.
 */
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ENV_PATH = process.env.LWT_ENV_PATH || path.resolve('env/.env.prodfordev.70');
const DEFAULT_VIDEO = '/data/lwt/rd/r755/f/视频/AMV/「iM@S：SS 4K120fps MV」ダンス・ダンス・ダンス spy ver..mkv';

function loadEnv(filePath) {
  const out = {};
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const idx = line.indexOf('=');
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

function resolveBase(env) {
  const base = (process.env.LWT_BASE_URL || env.WEB_BASE_URL || '').replace(/\/+$/, '');
  if (!base) throw new Error('Missing base URL: set LWT_BASE_URL or WEB_BASE_URL in ' + ENV_PATH);
  return base;
}

async function loadChromium() {
  for (const pkg of ['playwright', 'playwright-core']) {
    try {
      const mod = createRequire(import.meta.url)(pkg);
      if (mod?.chromium) return mod.chromium;
    } catch {
      // try next
    }
  }
  throw new Error('Playwright not found. Install playwright or run via lwt-browser-playwright MCP.');
}

async function runPlayerUi(videoPath, password, base) {
  const LWT_BASE = base;
  const expectedWorkerHost = process.env.LWT_WORKER_HOST || '';
  const chromium = await loadChromium();
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1366, height: 850 } });
  const page = await context.newPage();
  const errors = [];
  const owned = new Set();
  let segmentCount = 0;
  page.on('pageerror', error => errors.push(error.name));
  page.on('response', response => {
    const u = new URL(response.url());
    if ((!expectedWorkerHost || u.host === expectedWorkerHost) && u.pathname.endsWith('.m4s') && response.ok()) segmentCount++;
  });
  try {
    const login = await context.request.post(LWT_BASE + '/api/Auth/Login', { data: { username: 'admin', password } });
    if (!login.ok()) throw new Error('UI login failed: ' + login.status());
    await context.addInitScript(() => {
      localStorage.setItem('lwt.video.transcodePrefs', JSON.stringify({
        allowTranscode: true, allowRemux: true, profile: 'hd', containerFormat: process.env.LWT_CONTAINER || 'fmp4',
        segmentStrategy: 'balanced', bitrateTier: 'balanced', resolutionCap: '1080p',
      }));
    });
    await page.goto(LWT_BASE + '/app/#/files', { waitUntil: 'domcontentloaded' });
    await page.locator('[aria-label="手动输入路径"]:visible').first().click();
    const input = page.locator('input[placeholder^="输入完整路径"]:visible').first();
    await input.fill(path.dirname(videoPath));
    const listing = page.waitForResponse(r => r.request().method() === 'GET' &&
      new URL(r.url()).searchParams.get('path') === path.dirname(videoPath));
    await input.press('Enter');
    await listing;
    await page.locator('input[aria-label="过滤当前目录"]:visible').fill(path.basename(videoPath));
    const file = page.locator('tr[data-entry-name]:visible').filter({ hasText: path.basename(videoPath) }).first();
    await file.locator('td').nth(1).click();
    if (process.env.LWT_NARROW === '1') await page.setViewportSize({ width: 399, height: 709 });
    const trigger = page.locator('[data-testid="video-hls-unsupported"]:visible, [data-testid="video-quality-toggle"]:visible').first();
    const create = async action => {
      const response = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/Hls/Session') &&
        r.request().method() === 'GET', { timeout: 70000 });
      const [r] = await Promise.all([response, action()]);
      const session = await r.json();
      if (session.sessionId) owned.add(session.sessionId);
      if (session.playbackRoute !== 'direct') throw new Error('UI route: ' + session.playbackRoute);
      const start = Number(new URL(r.url()).searchParams.get('start'));
      console.log('UI session', { start, route: session.playbackRoute });
      return start;
    };
    const toggle = async () => {
      if (process.env.LWT_NARROW === '1' && !await trigger.isVisible()) {
        await page.locator('.lwt-vp-root [aria-label="更多操作"]:visible').first().click();
        return page.getByTestId('video-more-hls').click();
      }
      return trigger.click();
    };
    await create(toggle);
    const video = page.locator('video.lwt-vp-video:visible').first();
    const check = async seconds => {
      await video.waitFor();
      await page.waitForFunction(s => {
        const v = document.querySelector('video.lwt-vp-video');
        return v && !v.error && !v.paused && v.readyState >= 3 && v.videoWidth > 0 && v.currentTime >= s;
      }, seconds, { timeout: 45000 });
      const data = await video.evaluate(v => ({
        time: v.currentTime, width: v.videoWidth, height: v.videoHeight,
        frames: v.getVideoPlaybackQuality().totalVideoFrames, audioBytes: v.webkitAudioDecodedByteCount,
      }));
      console.log('Player', data);
      if (!data.frames || (videoPath === DEFAULT_VIDEO && data.audioBytes === 0)) throw new Error('No decoded video/audio');
    };
    await check(10);
    if (segmentCount < 2) throw new Error('No cross-segment direct playback');
    await video.hover();
    const slider = page.locator('.lwt-vp-progress:visible').first();
    const box = await slider.boundingBox();
    if (!box) throw new Error('Missing seek bar');
    const start = await create(() => page.mouse.click(box.x + box.width * 0.75, box.y + box.height / 2));
    if (start <= 10) throw new Error('Seek did not advance');
    await check(3);
    await video.hover();
    await toggle();
    if (errors.length) throw new Error('pageerror: ' + errors.join(','));
    console.log('Player UI passed', { segmentCount });
  } finally {
    for (const id of owned) await context.request.delete(LWT_BASE + '/api/Files/Hls/Session?session=' + encodeURIComponent(id)).catch(() => {});
    await context.close();
    await browser.close();
  }
}

async function main() {
  const videoPath = process.argv[2] || DEFAULT_VIDEO;
  const env = loadEnv(ENV_PATH);
  const LWT_BASE = resolveBase(env);

  if (process.env.LWT_PLAYER_UI === '1') return runPlayerUi(videoPath, env.WEB_ADMIN_PASSWORD, LWT_BASE);

  const seconds = Number(process.env.LWT_PLAY_SECONDS || 10);
  if (!Number.isFinite(seconds) || seconds < 10) throw new Error('LWT_PLAY_SECONDS must be >= 10');
  // 1. Login to pfd70
  const loginRes = await fetch(`${LWT_BASE}/api/Auth/Login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: env.WEB_ADMIN_PASSWORD }),
  });
  if (!loginRes.ok) throw new Error(`Login failed: HTTP ${loginRes.status}`);
  const { token } = await loginRes.json();

  // 2. Request HLS session
  const qs = new URLSearchParams({
    viewerGeneration: randomUUID().replaceAll('-', ''),
    path: videoPath,
    start: '0',
    profile: 'hd',
    allowRemux: 'true',
    allowTranscode: 'true',
    resolutionCap: '1080p',
    bitrateTier: 'balanced',
    videoCodec: 'h264',
    container: process.env.LWT_CONTAINER || 'fmp4',
    segmentStrategy: 'balanced',
    trace: '1',
  });
  const sessRes = await fetch(`${LWT_BASE}/api/Files/Hls/Session?${qs}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!sessRes.ok) throw new Error(`Hls/Session failed: HTTP ${sessRes.status}`);
  const sess = await sessRes.json();
  try {
    console.log('[1/3] Hls/Session:', JSON.stringify({
      sessionId: sess.sessionId,
      playbackRoute: sess.playbackRoute,
      fallbackReason: sess.fallbackReason || '',
      hasDirectUrl: Boolean(sess.directPlaylistUrl),
    }));

    if (sess.playbackRoute !== 'direct' || !sess.directPlaylistUrl) {
      throw new Error(`Expected 2-Hop direct playback, got playbackRoute=${sess.playbackRoute}, fallbackReason=${sess.fallbackReason}`);
    }

    // 3. Real Chromium browser MSE playback verification
    const chromium = await loadChromium();
    const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const proxy = process.env.LWT_PROXY === '1';
      if (proxy || seconds >= 60) {
        const login = await page.request.post(LWT_BASE + '/api/Auth/Login', { data: { username: 'admin', password: env.WEB_ADMIN_PASSWORD } });
        if (!login.ok()) throw new Error('Proxy login failed');
      }
      const pageErrors = [];
      page.on('pageerror', err => pageErrors.push(String(err)));
      await page.goto(`${LWT_BASE}/app/`, { waitUntil: 'domcontentloaded' });

      const result = await page.evaluate(async ({ url, seconds, session }) => {
        if (!window.Hls) {
          await new Promise((res, rej) => {
            const s = document.createElement('script');
            s.src = '/app/vendor/hls.min.js';
            s.onload = res;
            s.onerror = rej;
            document.head.appendChild(s);
          });
        }
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        document.body.appendChild(video);

        const hlsErrors = [];
        const hls = new window.Hls({ enableWorker: true });
        hls.on(window.Hls.Events.ERROR, (_, data) => {
          if (data.fatal) console.warn(data.error?.name);
          hlsErrors.push({ type: data.type, details: data.details, fatal: data.fatal, error: data.error?.message?.replace(/https?:[^ ]+/g, '[redacted]'), event: data.event });
        });
        hls.loadSource(url);
        hls.attachMedia(video);

        hls.on(window.Hls.Events.MANIFEST_PARSED, () => { video.play().catch(() => {}); });
        const deadline = performance.now() + 35000 + seconds * 1250;
        let waitingAt = 0, waitingMs = 0, leaseFailed = false;
        const heartbeat = seconds >= 60 ? setInterval(async () => {
          try {
            const r = await fetch('/api/Files/Hls/Diagnostics?heartbeat=1&sessionId=' + encodeURIComponent(session));
            if (!r.ok) leaseFailed = true;
          } catch { leaseFailed = true; }
        }, 15000) : null;
        video.addEventListener('waiting', () => {
          if (started && !waitingAt) waitingAt = performance.now();
        });
        video.addEventListener('playing', () => {
          if (waitingAt) waitingMs += performance.now() - waitingAt;
          waitingAt = 0;
        });
        let firstTime;
        let started;
        while (performance.now() < deadline && !video.error && !hlsErrors.some(e => e.fatal)) {
          if (!video.paused && video.readyState >= 3) {
            firstTime ??= video.currentTime;
            started ??= performance.now();
            if (video.currentTime - firstTime >= seconds) break;
          }
          await new Promise(resolve => setTimeout(resolve, 200));
        }

        const buffered = [];
        for (let i = 0; i < video.buffered.length; i++) {
          buffered.push([Number(video.buffered.start(i).toFixed(2)), Number(video.buffered.end(i).toFixed(2))]);
        }
        clearInterval(heartbeat);
        const out = {
          waitingMs: Math.round(waitingMs), leaseFailed, audioBytes: video.webkitAudioDecodedByteCount,
          advanced: video.currentTime - (firstTime ?? video.currentTime),
          elapsed: (performance.now() - (started ?? performance.now())) / 1000,
          videoWidth: video.videoWidth,
          videoHeight: video.videoHeight,
          readyState: video.readyState,
          networkState: video.networkState,
          currentTime: Number(video.currentTime.toFixed(2)),
          buffered,
          mediaError: video.error ? { code: video.error.code, message: video.error.message } : null,
          hlsErrors,
        };
        hls.destroy();
        video.remove();
        return out;
      }, { url: proxy ? new URL(sess.proxyPlaylistUrl || sess.playlistUrl, LWT_BASE).href : sess.directPlaylistUrl, seconds, session: sess.sessionId });

      console.log('[2/3] Chromium MSE playback:', JSON.stringify(result));
      if (result.videoWidth <= 0 || result.videoHeight <= 0) throw new Error(`Invalid resolution: ${result.videoWidth}x${result.videoHeight}`);
      if (result.readyState < 3) throw new Error(`Expected readyState >= 3, got ${result.readyState}`);
      if (result.advanced < seconds || result.elapsed > seconds * 1.2) throw new Error('Insufficient playback progress');
      if (result.leaseFailed) throw new Error('Heartbeat failed');
      if (videoPath === DEFAULT_VIDEO && result.audioBytes === 0) throw new Error('Missing decoded audio');
      if (seconds >= 60 && result.waitingMs >= 10 * result.elapsed) throw new Error('Stall ratio >= 1%');
      if (!result.buffered.some(([a,b]) => a <= result.currentTime && b > result.currentTime)) throw new Error('Expected non-empty MSE buffer');
      if (result.mediaError) throw new Error(`Video mediaError: ${JSON.stringify(result.mediaError)}`);
      if (result.hlsErrors.some(e => e.fatal)) throw new Error(`Fatal hls.js error: ${JSON.stringify(result.hlsErrors)}`);
      if (pageErrors.length > 0) throw new Error(`Uncaught pageerror: ${pageErrors.join('; ')}`);

      console.log('[3/3] MSE checks passed', { path: proxy ? 'proxy' : 'direct', seconds });
    } finally {
      await browser.close();
    }
  } finally {
    if (sess.sessionId) {
      const stop = await fetch(`${LWT_BASE}/api/Files/Hls/Session?session=${encodeURIComponent(sess.sessionId)}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
      });
      if (!stop.ok) throw new Error(`Release failed: HTTP ${stop.status}`);
    }
  }
}

main().catch((err) => {
  console.error('❌ Acceptance failed:', err.message || err);
  process.exit(1);
});
