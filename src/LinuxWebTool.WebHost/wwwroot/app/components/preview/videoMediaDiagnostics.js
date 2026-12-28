import { http, fetchTextAsset } from '../../api/client.js';
import { API } from '../../config.js';

export async function fetchHlsDiagnostics(sessionId, heartbeat = false) {
  if (!sessionId) return null;
  const result = await http(API.files.hlsDiagnostics, { method: 'GET', params: heartbeat ? { sessionId, heartbeat: 1 } : { sessionId }, timeoutMs: 5000, suppressErrorToast: true });
  return result && result.ok && result.data && typeof result.data === 'object' ? result.data : null;
}

export async function fetchMediaTracks({ path, target = 'container' } = {}) {
  if (!path) return { audio: [], subtitles: [] };
  const result = await http(API.files.mediaTracks, { method: 'GET', params: { path, target: target || 'container' }, timeoutMs: 15000, suppressErrorToast: true });
  const data = result && result.ok && result.data ? result.data : {};
  return {
    audio: Array.isArray(data.audio) ? data.audio : [],
    subtitles: Array.isArray(data.subtitles) ? data.subtitles : [],
  };
}

export async function fetchMediaSubtitle({ path, target = 'container', index = 0 } = {}) {
  const idx = Number(index);
  if (!path || !Number.isInteger(idx) || idx < 0) return '';
  return fetchTextAsset(API.files.mediaSubtitle + '?' + new URLSearchParams({ path, target, index: idx }));
}

export function formatHlsDiagnostics(d = {}, extra = {}) {
  if (!d || typeof d !== 'object') return 'HLS 诊断数据不可用';
  const p = d.progress && typeof d.progress === 'object' ? d.progress : {}, attempts = Array.isArray(d.attempts) ? d.attempts : [];
  const routeText = d.route === 'remote' ? '远程' : (d.route === 'local' ? '本机' : '未知');
  const reasons = {
    no_progress: '转码无进展', no_segment: '没有生成首片', ffmpeg_exit: '转码进程提前退出',
    create_timeout: '远程会话创建超时', ready_timeout: '远端首片超时', path_cooldown: '失败路径冷却中',
    worker_failed: '远端转码失败', poll_timeout: '远端状态查询超时', hdr_filters_missing: '远端缺少 HDR 滤镜',
    worker_connection: '远端连接失败', worker_auth: '远端认证失败', unsupported_plan: '远端不支持所选转码参数',
    worker_busy: '远端槽位已满', worker_unavailable: '远端服务暂不可用',
    create_http_error: '远端拒绝创建会话', create_invalid: '远端会话响应格式不兼容', poll_error: '远端状态查询失败',
    mixed_content_blocked: 'HTTPS 页面拦截 HTTP 直连', mode_proxy: '已配置仅走 LWT 代理',
    direct_ticket_unavailable: '远端未签发直连票据', direct_network_fallback: '直连不可达自动回退代理',
  };
  const reason = code => Object.hasOwn(reasons, code) ? reasons[code] : code;
  const fallbackText = d.fallbackReason ? `是（${d.route === 'local' ? '远端转本机' : '远端内部降级'} · ${reason(d.fallbackReason)}）` : (attempts.length ? '是（已自动切换路径）' : '否');
  const historyText = attempts.length ? attempts.map((a, i) => `  ${i + 1}. ${a?.decoder || 'software'} → ${a?.encoder || '—'} · ${reason(a?.reason) || '未知'} · ${a?.frames ?? 0}帧${a?.errorClass ? ` · ${a.errorClass}` : ''}`).join('\n') : '  无';
  const speed = p.speed || '—';
  const firstSeg = p.readyMs !== undefined ? `${p.readyMs}ms` : ('—');
  const seekMs = extra.seekMs !== undefined && extra.seekMs !== null ? `${Math.round(Number(extra.seekMs))}ms` : (p.seekMs !== undefined ? `${p.seekMs}ms` : '—');
  const buffer = extra.bufferAhead !== undefined && Number.isFinite(Number(extra.bufferAhead)) ? `${Number(extra.bufferAhead).toFixed(1)}s` : (p.bufferAhead !== undefined ? `${p.bufferAhead}s` : '—');
  const r = d.request && typeof d.request === 'object' ? d.request : null;
  const t = d.timings && typeof d.timings === 'object' ? d.timings : null;
  const timingLine = r
    ? `启动耗时：准备${r.prepareMs ?? 0}ms（探测${r.probeMs ?? 0}ms）· 排队${r.scheduleWaitMs ?? 0}ms · 创建${r.createMs ?? 0}ms · 就绪${r.readyMs ?? 0}ms · 总${r.totalMs ?? 0}ms`
    : (t ? `启动耗时：解析${t.sourceProbeMs ?? 0}ms · 编码启动${t.ffmpegSpawnMs ?? 0}ms · 首片${t.firstSegmentMs ?? 0}ms` : '');
  const mediaPathMap = {
    direct: '远端直连 (2-Hop · 省 LWT 中转)',
    proxy: 'LWT 代理中转 (3-Hop)',
    'proxy-fallback': '直连降级 → LWT 代理 (3-Hop)',
    local: '本机直出',
  };
  const mediaPathText = mediaPathMap[extra.playbackRoute] || (d.route === 'remote' ? 'LWT 代理中转 (3-Hop)' : '本机直出');
  const mediaReasonSuffix = extra.playbackFallbackReason ? `（${reason(extra.playbackFallbackReason)}）` : '';
  const targetNodeLine = (d.targetNode || extra.targetNode) ? `目标节点：${d.targetNode || extra.targetNode}` : '';
  const filePathLine = (d.filePath || extra.filePath) ? `文件路径：${d.filePath || extra.filePath}` : '';
  return [
    ...(filePathLine ? [filePathLine] : []),
    `路由：${routeText}${d.stale ? '（上次快照）' : ''} · 实际节点：${d.node || '—'}${targetNodeLine ? ` · ${targetNodeLine}` : ''}`,
    `媒体路径：${mediaPathText}${mediaReasonSuffix}`,
    `编码：${d.encoder || '—'} · 解码：${d.decoder || (d.encoder === 'copy' ? '直通' : '默认解码')} · 音频：${d.audioEncoder || '—'} · HDR色调映射：${d.hdrTonemap ? '开启' : '关闭'}`,
    `是否回退：${fallbackText}`, `尝试历史（${attempts.length}）：\n${historyText}`,
    `冷却：${Number(d.cooldownSeconds) || 0}s · 编码节流：${d.paused ? '是' : '否'}`,
    `转码倍率：${speed} · 缓冲：${buffer}`, `首片：${firstSeg} · 跳转耗时：${seekMs}`,
    ...(timingLine ? [timingLine] : []),
  ].join('\n');
}
export function shiftWebVtt(vttText, offsetSeconds = 0) {
  const raw = String(vttText || ''), offset = Math.max(0, Number(offsetSeconds) || 0);
  if (!raw || offset <= 0) return raw;
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  function stamp(ms) {
    const n = Math.max(0, Math.round(ms)), sec = Math.floor(n / 1000);
    return [pad(Math.floor(sec / 3600)), pad(Math.floor(sec / 60) % 60), pad(sec % 60)].join(':') + '.' + pad(n % 1000, 3);
  }
  const parse = t => t.split(':').reduce((sum, v) => sum * 60 + Number(v), 0) * 1000 - offset * 1000;
  return raw.split(/\r?\n\r?\n/).map(block => {
    const match = block.match(/^((?:\d+:)?\d{2}:\d{2}\.\d{3}) --> ((?:\d+:)?\d{2}:\d{2}\.\d{3})/m);
    if (!match) return block;
    if (parse(match[2]) <= 0) return '';
    return block.replace(match[0], stamp(parse(match[1])) + ' --> ' + stamp(parse(match[2])));
  }).filter(Boolean).join('\n\n') + '\n';
}
