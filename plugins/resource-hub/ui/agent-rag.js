import { importFileToReferenceRAG, probeReferenceRAG, resolvePluginsBase } from './integrations.js';

let connection;
function database() {
  if (!connection) connection = new Promise((resolve, reject) => {
    const open = indexedDB.open('resource-hub-imports', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('results');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  return connection;
}

// A single read/write transaction claims a document across tabs before any upload.
async function remember(key, update) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('results', 'readwrite');
    const store = transaction.objectStore('results');
    const read = store.get(key);
    let value;
    read.onsuccess = () => {
      value = update(read.result);
      if (value !== read.result) store.put(value, key);
    };
    transaction.oncomplete = () => resolve(value);
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function importJobSummary(job, record = remember, upload = importFileToReferenceRAG) {
  const kbId = job.ragKbId;
  const fileId = job.id + '-summary.md';
  if (job.state !== 'succeeded' || !kbId || !job.fileIds?.includes(fileId)) return '';
  const key = JSON.stringify([resolvePluginsBase(), kbId, fileId]);
  let claimed = false;
  const current = await record(key, previous => {
    if (previous) return previous;
    claimed = true;
    return '正在导入。如长时间未更新，请到知识库核对。';
  });
  if (!claimed) return current;
  let message;
  try {
    const { result } = await upload({ kbId, fileId, filename: job.input?.title || fileId });
    message = '已导入文档 ' + (result.Id || result.id || result.documentId);
  } catch {
    message = '未确认导入结果，请先核对知识库。若无记录，可在本地库手动导入。';
  }
  await record(key, () => message);
  return message;
}

export function bindTarget(el, toast) {
  const enabled = el('rag');
  const target = el('kb');
  let version = 0;
  enabled.onchange = async () => {
    const token = ++version;
    target.required = enabled.checked;
    target.replaceChildren(new Option('请选择目标知识库', ''));
    target.disabled = !enabled.checked;
    if (!enabled.checked) return;
    try {
      await database();
      const { knowledgeBases } = await probeReferenceRAG();
      if (token !== version) return;
      if (!knowledgeBases.length) throw new Error('未找到可用知识库。');
      target.append(...knowledgeBases.map(kb => new Option(kb.name + ' · ' + kb.id, kb.id)));
    } catch (error) {
      if (token !== version) return;
      toast('无法启用自动导入，' + error.message, true);
      enabled.checked = false;
      target.disabled = true;
      target.required = false;
    }
  };
}
