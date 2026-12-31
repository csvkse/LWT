// The browser uses the authenticated RR subpath. No manuscript bytes cross this API.
async function rr(path, body) {
  const response = await fetch('/plugins/reference-rag/api/' + path, {
    method: body ? 'POST' : 'GET', cache: 'no-store', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) throw Error('RR 对账失败 HTTP ' + response.status);
  return response.json();
}

export async function reconcile(snapshot, manual, request = rr) {
  if (!snapshot.kb) throw Error('请选择一个专用知识库并将用途设为作品记忆');
  const base = 'knowledge-bases/' + encodeURIComponent(snapshot.kb);
  const connectors = await request(base + '/connectors');
  const c = connectors[0];
  if (connectors.length !== 1 || !c.enabled || c.kind !== 'Folder' ||
      c.targetPath !== snapshot.path || c.filePattern !== '*.md') {
    throw Error('请在 RR 专用库中仅绑定下方目录，类型 Folder，匹配 *.md');
  }
  const preview = () => request(base + '/connectors/' + encodeURIComponent(c.id) + '/reconciliation');
  const plan = await preview();
  const pending = p => [...p.diskOnly, ...p.modified, ...p.parseFailures, ...p.indexOnly];
  const safe = p => p.isComplete && !p.errors.length && !p.ambiguous.length &&
    !p.excludedByRule.length && !p.retainedIndexPaths.length && !p.deferredPaths.length &&
    p.diskCount === Object.keys(snapshot.files).length;
  if (!safe(plan)) throw Error('目录不完整或存在排除项，请在 RR 核对');
  if (!pending(plan).length) return;
  if (!plan.planToken) throw Error('RR 未提供对账令牌');
  const needsConfirmation = plan.requiresConfirmation || plan.indexOnly.length > 0;
  if (needsConfirmation && (!manual || !confirm('确认以下索引变更？\n移除：' +
      plan.indexOnly.join('、') + '\n变更总数：' + pending(plan).length))) {
    throw Error('需手动确认索引变更');
  }
  let job = await request(base + '/jobs', {
    connectorId: c.id, reconciliationToken: plan.planToken, confirmReconciliation: needsConfirmation,
  });
  for (let i = 0; i < 90; i++) {
    if (job.status === 4 || String(job.status).toLowerCase() === 'succeeded') {
      const after = await preview();
      if (!safe(after) || pending(after).length) throw Error('仍有未索引变更');
      return;
    }
    if (!job.id || job.finishedAt) throw Error('索引未成功，请检查 RR 作业');
    await new Promise(resolve => setTimeout(resolve, 1000));
    job = await request('jobs/' + encodeURIComponent(job.id));
  }
  throw Error('索引仍在进行，请稍后核对');
}

export function memoryQueue(api, notify) {
  const timers = new Map(), running = new Map();
  async function update(id, manual = false) {
    if (running.has(id)) return running.get(id);
    const path = '/novels/' + encodeURIComponent(id) + '/memory';
    const task = (async () => {
      const m = await api(path);
      if (!manual && (m.indexed || !m.kb)) return;
      notify(id, '正在核对作品记忆…');
      await reconcile(m, manual);
      await api(path, { method: 'POST', body: JSON.stringify({ token: m.token }) });
      notify(id, '作品记忆索引已对账');
    })();
    running.set(id, task);
    try { await task; } finally { running.delete(id); }
  }
  function schedule(id, retry = 0) {
    const prev = timers.get(id);
    clearTimeout(prev?.timer);
    const deadline = prev?.deadline ?? Date.now() + 120000;
    const timer = setTimeout(async () => {
      timers.delete(id);
      if (running.has(id)) return schedule(id);
      try { await update(id); }
      catch (error) {
        notify(id, '原稿已保存 · ' + error.message);
        if (retry < 3 && !timers.has(id)) schedule(id, retry + 1);
      }
    }, Math.min(15000 * 2 ** retry, deadline - Date.now()));
    timers.set(id, { timer, deadline });
  }
  return { schedule, update };
}
