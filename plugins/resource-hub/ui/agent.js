import { bindTarget, importJobSummary } from './agent-rag.js';
import { bindSkillDiscovery } from './agent-skills.js';
import { fileDownloadUrl } from './api.js';

export async function loadAgentData(request) {
  const cap = await request('agent-capabilities');
  if (!cap.available) return { cap, data: {}, library: {} };
  const [data, library] = await Promise.all([request('agent-sources'), request('files')]);
  return { cap, data, library };
}

export function collectVideo(request, url, allowTranscription = false, allowVisual = false) {
  return request('agent-collect', { method: 'POST', body: { url, allowTranscription, allowVisual } });
}

export function archiveRequests(fields, files, topic, pending) {
  if (fields.repeatHours != null && (!fields.runAt || fields.repeatHours < 24 || fields.repeatHours > 720 ||
    fields.repeatCount < 2 || fields.repeatCount > 30)) throw new Error('请填写预约时间、间隔和总次数');
  if (topic != null && (files.length < 2 || !topic.trim())) throw new Error('专题需要至少两份原稿和一个标题');
  const inputs = topic == null ? files.map(fileId => ({ kind: 'library-text', fileId })) :
    [{kind: 'topic', fileIds: files, title: topic.trim()}];
  return inputs.map(input => {
    const key = JSON.stringify([fields, input]);
    if (!pending.has(key)) pending.set(key, Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'));
    return { ...fields, input, idempotencyKey: pending.get(key) };
  });
}

export async function submitArchive(request, input, approve) {
  const bodies = Array.isArray(input) ? input : [input];
  const jobs = [], descriptions = [];
  for (const body of bodies) {
    const preview = await request('agent-sources/' + encodeURIComponent(body.sourceId) + '/preview',
      { method: 'POST', body });
    if (!preview.snapshot) throw new Error('预览缺少原稿快照，请刷新后再试');
    jobs.push({ ...body, snapshot: preview.snapshot });
    const title = body.input.kind === 'topic' ? body.input.title + ' (' + body.input.fileIds.join('、') + ')' : body.input.fileId;
    descriptions.push(title + ' · ' + preview.bytes + ' 字节 · ' + preview.profile +
      ' · ' + preview.skills.join('、') + ' · ' + preview.promptTemplate);
  }
  if (!approve([
    '将提交 ' + jobs.length + ' 项全文处理任务（文件 ID · 大小 · 执行配置 · Skill · 模板）',
    ...descriptions,
    bodies[0]?.runAt ? '预约 · ' + new Date(bodies[0].runAt).toLocaleString() : '立即执行',
    ...(bodies[0]?.repeatCount ? ['每 ' + bodies[0].repeatHours + ' 小时检查一次，共 ' + bodies[0].repeatCount +
      ' 次。授权后续自动处理同一文件 ID 变化后的内容。'] : []),
    ...(bodies[0]?.ragKbId ? ['自动导入摘要至知识库 ' + bodies[0].ragKbId] : []),
    '摘要和章节将保存至本地库。模型调用可能产生费用，确认执行？',
  ].join('\n'))) return false;
  for (const [index, body] of jobs.entries()) {
    try { await request('agent-jobs', { method: 'POST', body }); }
    catch (error) { throw new Error('已提交 ' + index + ' 份，后续提交中断。' + error.message); }
  }
  return true;
}

const labels = { skipped: '原稿未变化，已跳过', reviewing: '复核中', running: '执行中', queued: '排队中', validating: '校验中', committing: '入库中',
  succeeded: '已完成', failed: '失败', cancelled: '已取消', cancelling: '取消中',
  needs_input: '需补充材料', needs_review: '需人工核对' };

export function createAgentPanel(request, toast) {
  const el = name => document.getElementById('ag-' + name);
  let generation = 0, pollVersion = 0, timer, sources = [], active = false, submitting = false;
  const pending = new Map();
  const selection = () => Array.from(el('file').selectedOptions, option => option.value);

  bindTarget(el, toast);
  bindSkillDiscovery(el, request, toast, () => {
    if (active) activate(true, selection(), el('source').value);
  });
  function topicChanged() {
    el('topic').disabled = selection().length < 2;
    if (el('topic').disabled) el('topic').checked = false;
    el('title').disabled = !el('topic').checked;
  }
  el('file').onchange = topicChanged;
  el('topic').onchange = topicChanged;
  el('repeat').onchange = () => {
    const repeat = el('repeat').checked;
    el('due').required = repeat;
    el('schedule').classList.toggle('hidden', !repeat);
    el('schedule').disabled = !repeat;
  };

  function edit() {
    const source = sources.find(s => s.id === el('edit').value);
    el('id').disabled = !!source;
    el('id').value = source?.id || '';
    el('name').value = source?.name || '';
    el('enabled').checked = source?.enabled ?? true;
    el('language').value = source?.promptVars.language || 'zh-CN';
    el('max').value = source?.promptVars.maxPoints || 5;
    for (const input of el('skills').querySelectorAll('input')) {
      input.checked = source?.skills.includes(input.value) || false;
    }
    el('profile').value = source?.profile || el('profile').options[0]?.value;
    el('review').value = source?.reviewProfile || '';
    for (const option of el('specialists').options) option.selected = source?.specialists?.includes(option.value) || false;
    el('template').value = source?.promptTemplate || el('template').options[0]?.value;
  }

  async function busy(button, action) {
    button.disabled = true;
    const token = generation;
    try { await action(); }
    catch (error) { toast(error.message, true); }
    finally { if (generation === token) button.disabled = false; }
  }

  el('edit').onchange = edit;
  el('form').onsubmit = event => {
    event.preventDefault();
    const selected = sources.find(s => s.id === el('edit').value);
    const body = {
      id: el('id').value, name: el('name').value.trim(), enabled: el('enabled').checked,
      revision: selected?.revision || 0, profile: el('profile').value,
      skills: Array.from(el('skills').querySelectorAll('input:checked'), input => input.value),
      reviewProfile: el('review').value,
      specialists: Array.from(el('specialists').selectedOptions, option => option.value),
      promptTemplate: el('template').value,
      promptVars: { language: el('language').value.trim(), maxPoints: el('max').valueAsNumber },
    };
    if (!body.skills.length) return toast('请至少选择一个 Skill', true);
    busy(el('save'), async () => {
      await request(selected ? 'agent-sources/' + encodeURIComponent(selected.id) : 'agent-sources',
        { method: selected ? 'PUT' : 'POST', body });
      toast('已保存智能来源');
      if (active) activate(true, selection(), body.id);
    });
  };

  el('video').onsubmit = async event => {
    event.preventDefault();
    const button = el('collect');
    if (button.disabled) return;
    button.disabled = true;
    el('video-status').textContent = '正在获取原稿，可能需要几分钟…';
    try {
      const result = await collectVideo(request, el('url').value.trim(), el('transcribe').checked, el('visual').checked);
      el('video-status').textContent = '已登记原稿 · ' + [result.method, result.language, result.fileId].filter(Boolean).join(' · ');
      el('transcribe').checked = el('visual').checked = false;
      if (active) activate(true, result.fileId, el('source').value);
    } catch (error) {
      el('video-status').textContent = error.message;
    } finally { button.disabled = false; }
  };

  let formRevision = 0;
  el('run').oninput = () => { formRevision++; };
  el('run').onsubmit = event => {
    event.preventDefault();
    const source = sources.find(s => s.id === el('source').value);
    if (!source || submitting || el('preview').disabled) return;
    const files = selection();
    const runAt = el('due').value ? new Date(el('due').value).toISOString() : '';
    const fields = { sourceId: source.id, sourceRevision: source.revision, runAt };
    if (el('repeat').checked) {
      fields.repeatHours = el('hours').valueAsNumber;
      fields.repeatCount = el('count').valueAsNumber;
    }
    if (el('rag').checked) {
      if (!el('kb').value) return toast('请选择知识库', true);
      fields.ragKbId = el('kb').value;
    }
    let bodies;
    try { bodies = archiveRequests(fields, files, el('topic').checked ? el('title').value : null, pending); }
    catch (error) { return toast(error.message, true); }
    const review = [source.reviewProfile && '复核执行配置 · ' + source.reviewProfile,
      source.specialists?.length && '专家组 · ' + source.specialists.join('、')].filter(Boolean);
    const revision = formRevision;
    const token = generation;
    submitting = true;
    busy(el('preview'), async () => {
      try {
        if (await submitArchive(request, bodies, message =>
          token === generation && source.id === el('source').value &&
          revision === formRevision && window.confirm([...review, message].join('\n')))) {
          const sent = new Set(bodies.map(body => body.idempotencyKey));
          for (const [key, value] of pending) if (sent.has(value)) pending.delete(key);
          toast('已提交 ' + files.length + ' 份原稿');
        }
      } finally {
        submitting = false;
        if (token === generation) {
          clearTimeout(timer);
          poll(token);
        }
      }
    });
  };

  function jobCard(job) {
    const card = document.createElement('div');
    card.className = 'rh-card';
    const title = document.createElement('strong');
    title.textContent = [job.sourceId, labels[job.state] || job.state, new Date(job.createdAt).toLocaleString(),
      job.runAt && '预约 ' + new Date(job.runAt).toLocaleString(), job.error].filter(Boolean).join(' · ');
    const actions = document.createElement('div');
    actions.className = 'rh-actions';
    card.append(title, actions);
    const info = document.createElement('p');
    const usage = job.usage;
    info.textContent = [job.input?.title, job.reviewRunId && '复核记录 ' + job.reviewRunId,
      usage && '输入 ' + (usage.inputTokens ?? '未知') + ' / 输出 ' + (usage.outputTokens ?? '未知') + ' tokens',
      usage?.costUsd != null && '费用 $' + usage.costUsd,
      job.repeatHours && '每 ' + job.repeatHours + ' 小时检查 · ' + job.repeatCount + ' 次',
    ].filter(Boolean).join(' · ');
    if (info.textContent) card.append(info);
    if (job.ragKbId && job.state === 'succeeded') {
      const status = document.createElement('p');
      const prefix = 'ReferenceRAG · ' + job.ragKbId + ' · ';
      status.textContent = prefix + '检查导入记录…';
      card.append(status);
      importJobSummary(job).then(result => {
        status.textContent = prefix + (result || '未找到摘要文件');
      }).catch(() => { status.textContent = prefix + '无法读取或写入导入记录，请核对知识库。'; });
    }
    const originals = job.input?.fileIds || [job.input?.fileId];
    for (const id of [...originals, ...(job.fileIds || [])].filter(Boolean)) {
      const link = document.createElement('a');
      link.href = fileDownloadUrl(id);
      link.className = 'rh-btn';
      link.textContent = originals.includes(id) ? '原稿 ' + id : id.replace(job.id + '-', '');
      actions.append(link);
    }
    if (job.state === 'needs_review') {
      const resolve = document.createElement('button');
      resolve.className = 'rh-btn';
      resolve.textContent = '核对后关闭';
      resolve.onclick = () => busy(resolve, async () => {
        if (!window.confirm('请在执行器和网关确认该任务已经结束。关闭记录不会停止远端执行，也不会退款。确认已核对？')) return;
        await request('agent-jobs/' + encodeURIComponent(job.id) + '/resolve', { method: 'POST', body: { checked: true } });
        if (active) poll(generation);
      });
      actions.append(resolve);
    }
    const cancel = ['queued', 'running', 'validating'].includes(job.state);
    if (cancel || job.state === 'failed') {
      const button = document.createElement('button');
      button.className = 'rh-btn';
      button.textContent = cancel ? '取消' : '重试';
      button.onclick = () => busy(button, async () => {
        if (cancel && job.repeatHours && !window.confirm('同时停止本系列的后续检查？')) return;
        if (!cancel && !window.confirm('重试可能再次产生模型费用，继续？')) return;
        await request('agent-jobs/' + encodeURIComponent(job.id) + (cancel ? '/cancel' : '/retry'), { method: 'POST' });
        if (active) {
          clearTimeout(timer);
          poll(generation);
        }
      });
      actions.append(button);
    }
    return card;
  }

  async function poll(token) {
    const version = ++pollVersion;
    try {
      const { jobs } = await request('agent-jobs');
      if (generation !== token || pollVersion !== version) return;
      el('jobs').replaceChildren(...(jobs || []).map(jobCard));
      if (!jobs?.length) el('jobs').textContent = '暂无归档任务';
      if (jobs?.some(job => ['queued','running','reviewing','validating','committing','cancelling'].includes(job.state))) {
        timer = setTimeout(() => poll(token), 2500);
      }
    } catch (error) { if (generation === token) toast(error.message, true); }
  }

  async function activate(open, fileId, sourceId) {
    const token = ++generation;
    clearTimeout(timer);
    active = open;
    if (!open) return;
    el('preview').disabled = el('save').disabled = true;
    el('status').textContent = '正在读取智能来源…';
    el('video').classList.add('hidden');
    el('market').classList.add('hidden');
    el('jobs').replaceChildren();
    try {
      const { cap, data, library } = await loadAgentData(request);
      if (generation !== token) return;
      el('video').classList.toggle('hidden', !cap.available || !cap.collector);
      el('market').classList.toggle('hidden', !cap.available);
      if (cap.available) poll(token);
      sources = data.sources || [];
      const enabled = sources.filter(s => s.enabled);
      const files = (library.files || []).filter(f => f.mime?.startsWith('text/') || f.filename?.endsWith('.txt'));
      el('file').replaceChildren(...files.map(f => new Option((f.title || f.filename) + ' · ' + f.id, f.id)));
      if (fileId) {
        const ids = new Set(Array.isArray(fileId) ? fileId : [fileId]);
        for (const option of el('file').options) option.selected = ids.has(option.value);
      }
      topicChanged();
      el('edit').replaceChildren(new Option('新增来源', ''), ...sources.map(s => new Option(s.name, s.id)));
      el('source').replaceChildren(...enabled.map(s => new Option(s.name, s.id)));
      if (enabled.some(s => s.id === sourceId)) el('source').value = sourceId;
      el('profile').replaceChildren(...(cap.profiles || []).map(v => new Option(v, v)));
      el('review').replaceChildren(new Option('不复核', ''), ...(cap.profiles || []).map(v => new Option(v, v)));
      el('specialists').replaceChildren(...(cap.specialists || []).map(v => new Option(v, v)));
      el('template').replaceChildren(...(cap.templates || []).map(v => new Option(v, v)));
      el('skills').replaceChildren(...(cap.skills || []).map(id => {
        const label = document.createElement('label');
        label.className = 'rh-checkbox';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = id;
        label.append(input, id);
        return label;
      }));
      edit();
      el('save').disabled = !cap.available;
      el('preview').disabled = !cap.available || !enabled.length || !files.length;
      el('status').textContent = !cap.available ? cap.reason || '执行器不可用' :
        !enabled.length ? '请先配置并启用智能来源。' : !files.length ? '请先在本地库登记文本。' :
        '预览不调用模型。确认后将使用所选来源处理全文。';
    } catch (error) { if (generation === token) el('status').textContent = error.message; }
  }
  el('refresh').onclick = () => activate(true, selection(), el('source').value);
  return { activate };
}
