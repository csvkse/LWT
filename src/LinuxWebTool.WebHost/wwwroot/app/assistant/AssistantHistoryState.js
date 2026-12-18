// 历史会话列表的纯过滤与重命名校验（零 Vue 依赖，供组件与单测复用）。
export function filterHistoryItems(items = [], query = '') {
  const list = Array.isArray(items) ? items : [];
  const keyword = String(query ?? '').trim().toLowerCase();
  if (!keyword) return list.slice();
  return list.filter((item) => [item?.title, item?.sessionId, item?.lastMessage, item?.mode, item?.state]
    .some((value) => String(value || '').toLowerCase().includes(keyword)));
}

export function normalizeHistoryTitle(value) {
  const title = String(value ?? '').trim();
  if (!title) return { ok: false, message: '标题不能为空' };
  if ([...title].length > 120) return { ok: false, message: '标题不能超过 120 个字符' };
  return { ok: true, title };
}
