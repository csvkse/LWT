export async function reviewSkill(request, id, approve) {
  const staged = await request('agent-skills/stage', { method: 'POST', body: { id } });
  if (!staged.digest || !staged.text?.trim()) throw new Error('未收到有效的技能说明和内容摘要');
  if (!await approve(staged)) return false;
  await request('agent-skills/approve', { method: 'POST', body: { id, digest: staged.digest } });
  return true;
}

export function bindSkillDiscovery(el, request, toast, refresh) {
  function inspect(skill, staged) {
    const dialog = el('review-dialog');
    if (dialog.open) throw new Error('请先完成当前技能的审核。');
    el('review-name').textContent = skill.name + ' · ' + skill.id;
    el('review-digest').textContent = staged.digest;
    el('review-text').textContent = staged.text;
    dialog.returnValue = 'cancel';
    dialog.showModal();
    return new Promise(resolve => dialog.addEventListener('close', () =>
      resolve(dialog.returnValue === 'approve'), { once: true }));
  }

  function card(skill) {
    const box = document.createElement('div');
    box.className = 'rh-card';
    const title = document.createElement('strong');
    title.textContent = [skill.name, skill.origin, skill.id].filter(Boolean).join(' · ');
    const description = document.createElement('p');
    description.textContent = skill.description;
    const actions = document.createElement('div');
    actions.className = 'rh-actions';
    box.append(title, description, actions);
    if (/^https:\/\//i.test(skill.url)) {
      const link = document.createElement('a');
      link.href = skill.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = '查看来源';
      actions.append(link);
    }
    const button = document.createElement('button');
    button.className = 'rh-btn';
    button.type = 'button';
    button.disabled = !!skill.approved;
    button.textContent = skill.approved ? '已批准' : '获取并审阅纯指令';
    button.onclick = async () => {
      button.disabled = true;
      try {
        if (await reviewSkill(request, skill.id, staged => inspect(skill, staged))) {
          skill.approved = true;
          button.textContent = '已批准';
          toast('已批准该版本，请在来源中选择 Skill。');
          refresh();
        }
      } catch (error) { toast(error.message, true); }
      finally { button.disabled = !!skill.approved; }
    };
    actions.append(button);
    return box;
  }

  el('discover').onsubmit = async event => {
    event.preventDefault();
    const list = el('results');
    el('find').disabled = true;
    list.textContent = '正在搜索…';
    try {
      const { skills } = await request('agent-skills?q=' + encodeURIComponent(el('query').value.trim()));
      list.replaceChildren(...(skills || []).map(card));
      if (!skills?.length) list.textContent = '未找到匹配项。';
    } catch (error) { list.textContent = error.message; }
    finally { el('find').disabled = false; }
  };
}
