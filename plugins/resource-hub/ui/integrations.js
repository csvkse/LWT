import { buildRelativeApiPath } from './state.js';

/**
 * Resolve the same-origin LWT plugin mount prefix (e.g. "/plugins").
 */
export function resolvePluginsBase(pathname = (typeof location !== 'undefined' ? location.pathname : '/plugins/resource-hub/')) {
  const match = String(pathname || '').match(/^(.*\/plugins)\/[^/]+/);
  return match ? match[1] : '/plugins';
}

async function parseSiblingError(resp, pluginLabel) {
  let detail = '';
  try {
    const ct = resp.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const data = await resp.json();
      detail = (data && (data.error?.message || data.error || data.message)) || '';
    } else {
      detail = (await resp.text()).slice(0, 200).trim();
    }
  } catch {
    // ignore parse failures
  }
  if (resp.status === 401) {
    return new Error(`宿主会话已失效 (401)，请重新登录 LWT 后重试调用 ${pluginLabel}`);
  }
  if (resp.status === 502 || resp.status === 503) {
    return new Error(`${pluginLabel} 未启动或暂不可用 (HTTP ${resp.status})${detail ? '：' + detail : '，请先在插件中心启动该插件'}`);
  }
  return new Error(`${pluginLabel} 调用失败 (HTTP ${resp.status})${detail ? '：' + detail : ''}`);
}

/**
 * Probe ReferenceRAG readiness and list available knowledge bases over the same-origin host session.
 */
export async function probeReferenceRAG({ fetchImpl = fetch, pluginsBase = resolvePluginsBase() } = {}) {
  const healthResp = await fetchImpl(`${pluginsBase}/reference-rag/health`, {
    method: 'GET',
    credentials: 'same-origin',
  });
  if (!healthResp.ok) {
    throw await parseSiblingError(healthResp, 'ReferenceRAG');
  }
  const health = await healthResp.json().catch(() => ({}));
  if (!(health.ready ?? (health.ok && health.state === 'HEALTHY'))) {
    throw new Error(`ReferenceRAG 运行时未就绪（当前状态: ${health.state || 'STOPPED'}），请先在 ReferenceRAG 控制台启动服务`);
  }

  const kbResp = await fetchImpl(`${pluginsBase}/reference-rag/api/knowledge-bases`, {
    method: 'GET',
    credentials: 'same-origin',
  });
  if (!kbResp.ok) {
    throw await parseSiblingError(kbResp, 'ReferenceRAG 知识库列表');
  }
  const raw = await kbResp.json().catch(() => []);
  const list = Array.isArray(raw)
    ? raw
    : (raw.items || raw.data || raw.knowledgeBases || raw.sources || []);
  const knowledgeBases = list
    .filter(item => (item.Enabled ?? item.enabled) !== false && !(item.IsBookshelf ?? item.isBookshelf))
    .map((item) => ({
      id: String(item.Id || item.id || item.kbId || item.name || ''),
      name: String(item.Name || item.name || item.title || item.Id || item.id || ''),
    }))
    .filter((item) => item.id);
  return { health, knowledgeBases };
}

/**
 * Explicitly import a registered resource-hub file directly into ReferenceRAG via same-origin host session.
 */
export async function importFileToReferenceRAG({
  fileId,
  filename,
  kbId,
  fetchImpl = fetch,
  pluginsBase = resolvePluginsBase(),
}) {
  if (!fileId || !kbId) {
    throw new Error('请选择有效的本地文件与目标 ReferenceRAG 知识库');
  }
  const fileResp = await fetchImpl(buildRelativeApiPath(`files/${encodeURIComponent(fileId)}/content`), {
    method: 'GET',
    credentials: 'same-origin',
  });
  if (!fileResp.ok) {
    throw await parseSiblingError(fileResp, '资源中心文件读取');
  }
  const bytes = await fileResp.arrayBuffer();
  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('请先将文件转换为 UTF-8 文本再导入。');
  }
  if (!content.trim() || content.includes('\0') || content.startsWith('%PDF-')) {
    throw new Error('请选择包含正文的 UTF-8 文本导出件。');
  }
  const uploadResp = await fetchImpl(
    `${pluginsBase}/reference-rag/api/knowledge-bases/${encodeURIComponent(kbId)}/documents`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Title: filename || fileId, Content: content, SourceKey: 'resource-hub:' + fileId }),
      credentials: 'same-origin',
    },
  );
  if (!uploadResp.ok) {
    throw await parseSiblingError(uploadResp, 'ReferenceRAG 文档导入');
  }
  const result = await uploadResp.json();
  if (!(result?.Id || result?.id || result?.documentId)) throw new Error('未收到知识库文档 ID，请先核对导入记录。');
  return { ok: true, kbId, filename, result };
}

/**
 * List available voices from local-tts over same-origin host session.
 */
export async function listLocalTTSVoices({ fetchImpl = fetch, pluginsBase = resolvePluginsBase() } = {}) {
  const resp = await fetchImpl(`${pluginsBase}/local-tts/api/voices`, {
    method: 'GET',
    credentials: 'same-origin',
  });
  if (!resp.ok) {
    throw await parseSiblingError(resp, 'local-tts');
  }
  return resp.json();
}

/**
 * Explicitly synthesize speech with local-tts and return a playable same-origin audio URL.
 */
export async function synthesizeLocalTTS({
  text,
  voice = '',
  speed = 1.0,
  fetchImpl = fetch,
  pluginsBase = resolvePluginsBase(),
}) {
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    throw new Error('无可朗读的文本内容');
  }
  const resp = await fetchImpl(`${pluginsBase}/local-tts/api/synthesize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: trimmed.slice(0, 1000),
      voice: voice || undefined,
      speed: Number(speed) || 1.0,
    }),
    credentials: 'same-origin',
  });
  if (!resp.ok) {
    throw await parseSiblingError(resp, 'local-tts 语音合成');
  }
  const meta = await resp.json();
  if (!meta || !meta.audioId) {
    throw new Error('local-tts 未返回有效的 audioId');
  }
  return {
    ...meta,
    audioUrl: `${pluginsBase}/local-tts/api/audio/${encodeURIComponent(meta.audioId)}`,
  };
}

/**
 * Explicitly locate a registered file in disk-explorer:
 * fetches container directory from resource-hub, triggers a scoped disk-explorer scan,
 * and returns a direct deep-link URL to browse in disk-explorer.
 */
export async function locateInDiskExplorer({
  fileId,
  fetchImpl = fetch,
  pluginsBase = resolvePluginsBase(),
}) {
  if (!fileId) {
    throw new Error('缺少文件 ID');
  }
  const locResp = await fetchImpl(buildRelativeApiPath(`files/${encodeURIComponent(fileId)}/location`), {
    method: 'GET',
    credentials: 'same-origin',
  });
  if (!locResp.ok) {
    throw await parseSiblingError(locResp, '资源中心文件定位');
  }
  const loc = await locResp.json();
  const target = loc.target || 'container';
  const dirPath = loc.directoryPath || '/';
  const browseUrl = `${pluginsBase}/disk-explorer/?path=${encodeURIComponent(dirPath)}&target=${encodeURIComponent(target)}&auto=1`;

  const scanResp = await fetchImpl(`${pluginsBase}/disk-explorer/api/scans`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target,
      path: dirPath,
      maxDepth: 2,
      oneFileSystem: true,
      engine: 'auto',
    }),
    credentials: 'same-origin',
  });
  if (!scanResp.ok) {
    const err = await parseSiblingError(scanResp, 'disk-explorer 扫描');
    err.browseUrl = browseUrl;
    err.location = loc;
    throw err;
  }
  const scan = await scanResp.json().catch(() => ({}));
  return { location: loc, browseUrl, scan };
}

/**
 * Explicitly send a user-triggered notification via notify-center over same-origin host session.
 * Never invoked automatically in background flows.
 */
export async function sendNotifyCenterMessage({
  title,
  body,
  severity = 'info',
  dedupeKey = '',
  metadata = {},
  fetchImpl = fetch,
  pluginsBase = resolvePluginsBase(),
}) {
  if (!String(title || '').trim() && !String(body || '').trim()) {
    throw new Error('通知标题与正文不能同时为空');
  }
  const resp = await fetchImpl(`${pluginsBase}/notify-center/api/v1/notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: String(title || 'LWT 资源中心通知'),
      body: String(body || ''),
      severity,
      type: 'task',
      source: 'resource-hub',
      tags: ['resource-hub'],
      dedupeKey: dedupeKey || `rh-manual-${Date.now()}`,
      metadata,
    }),
    credentials: 'same-origin',
  });
  if (!resp.ok) {
    throw await parseSiblingError(resp, 'notify-center 通知中心');
  }
  return resp.json();
}
