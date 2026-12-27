// A library card can have exactly one active mode in a novel. Editing a copy
// converts it to a local person, never writing back to the shared card.
export function castPanel({ project, chapters = [], state, el, button, field, group, apiJSON, run, propose }) {
  const panel = el('div', { class: 'book-cast' });
  const heading = text => el('strong', { text });
  const note = text => el('p', { text });
  const choose = (label, items) => el('select', { 'aria-label': label }, [
    el('option', { value: '', text: label }),
    ...items.map(c => el('option', { text: c.name + ' · ' + c.id.slice(-5), value: c.id })),
  ]);
  function actions(kind, picker) {
    function pick(mode) {
      if (!picker.value) { picker.focus(); return; }
      propose(kind, mode, picker.value);
    }
    return group(button('复制为固定快照', () => pick('pinned'), true),
      button('跟随共享更新', () => pick('linked')));
  }
  function edit(person = {}, id = '') {
    const dialog = el('dialog', { class: 'book-dialog', 'aria-label': '本书独立人物' });
    function input(key, label, rows) {
      const node = el('textarea', { rows, 'aria-label': label });
      node.value = person[key] || '';
      dialog.append(field(label, node));
      return node;
    }
    dialog.append(heading('本书独立人物'), note('仅保存在当前作品。已引用的角色将解除关联，保留修改后的资料。'));
    const name = input('name', '人物姓名', 1);
    const description = input('description', '人物简介', 3);
    const personality = input('personality', '人物性格', 2);
    dialog.append(group(button('预览人物', () => {
      if (!name.value.trim()) { name.focus(); return; }
      dialog.close();
      propose('cast', 'local', id, { name: name.value.trim(), description: description.value, personality: personality.value });
    }, true), button('取消', () => dialog.close())));
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  }
  function editOverride(card, current = {}) {
    const dialog = el('dialog', { class: 'book-dialog', 'aria-label': '继承并覆盖本书字段' });
    const ov = current.overrides || {};
    function input(key, label, rows) {
      const node = el('textarea', { rows, 'aria-label': label, placeholder: '留空则继承共享卡：' + (card[key] || '') });
      node.value = ov[key] ?? '';
      dialog.append(field(label, node));
      return node;
    }
    dialog.append(heading('继承覆盖 · ' + card.name), note('留空字段将实时继承共享卡，填写的字段仅在本书生效，不会写回共享卡。'));
    const name = input('name', '覆盖姓名（可选）', 1);
    const description = input('description', '覆盖简介（可选）', 3);
    const personality = input('personality', '覆盖性格（可选）', 2);
    dialog.append(group(button('预览覆盖', () => {
      const overrides = {};
      if (name.value.trim()) overrides.name = name.value.trim();
      if (description.value.trim()) overrides.description = description.value.trim();
      if (personality.value.trim()) overrides.personality = personality.value.trim();
      dialog.close();
      propose('cast', 'override', card.id, { overrides });
    }, true), button('取消', () => dialog.close())));
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  }
  function openStartRP() {
    const dialog = el('dialog', { class: 'book-dialog', 'aria-label': '从本书发起角色扮演试演' });
    dialog.append(heading('小说 → RP 剧情试演'), note('按选定章节截点创建固定快照 RP 会话，严格屏蔽后续章节防止剧透。'));
    const chSelect = el('select', { 'aria-label': '截点章节' }, [
      ...(chapters.length ? chapters.map(c => el('option', { value: c.id, text: `截至第${c.chapter_no}章 · ${c.title}` })) : [el('option', { value: '', text: '无章节（仅带入当前设定）' })]),
    ]);
    if (chapters.length) chSelect.value = chapters[chapters.length - 1].id;
    const titleInput = el('input', { type: 'text', placeholder: '试演会话标题（可选）' });
    const previewBox = el('p', { text: '' });
    let token = '';
    const confirmBtn = button('确认创建试演', async () => {
      if (!token) return;
      confirmBtn.disabled = true;
      try {
        const created = await apiJSON('/rp/sessions/apply', { method: 'POST', body: JSON.stringify({ token }) });
        dialog.close();
        alert(`已创建固定快照 RP 会话《${created.session.title}》，可切至「角色扮演」页签继续试演。`);
      } catch (e) {
        previewBox.textContent = '创建失败：' + e.message;
        confirmBtn.disabled = false;
      }
    }, true);
    confirmBtn.disabled = true;
    const previewBtn = button('预览截点资料', async () => {
      previewBox.textContent = '正在生成防剧透截点预览…';
      try {
        const res = await apiJSON('/rp/sessions/preview', {
          method: 'POST',
          body: JSON.stringify({
            novel_id: project.id,
            upto_chapter_id: chSelect.value || undefined,
            title: titleInput.value.trim() || undefined,
            idempotency_key: `novel2rp_${project.id}_${chSelect.value || '0'}_${Date.now()}`,
          }),
        });
        token = res.token;
        previewBox.textContent = res.proposal.summary;
        confirmBtn.disabled = false;
      } catch (e) {
        previewBox.textContent = '预览失败：' + e.message;
      }
    });
    dialog.append(field('时间线截点', chSelect), field('会话标题', titleInput), previewBox,
      group(previewBtn, confirmBtn, button('取消', () => dialog.close())));
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  }
  async function openImportRP() {
    const dialog = el('dialog', { class: 'book-dialog', 'aria-label': '从 RP 剧情导入小说' });
    dialog.append(heading('RP → 小说取材改编'), note('仅提取选中回合的当前候选内容，不带入未选候选与私注，也不会修改源 RP 会话。'));
    const sessSelect = el('select', { 'aria-label': '来源 RP 会话' }, [el('option', { value: '', text: '加载中…' })]);
    const turnBox = el('div', { class: 'rp-turn-picker' });
    const targetSelect = el('select', { 'aria-label': '写入目标' }, [
      el('option', { value: 'bible', text: '追加至本书设定/素材库' }),
      el('option', { value: 'outline', text: '改编并追加至总纲' }),
      el('option', { value: 'chapter', text: '改编为新章节正文' }),
    ]);
    const instInput = el('textarea', { rows: 2, placeholder: '改编要求（可选，留空则自动整理为小说风格）' });
    const statusNote = el('p', { text: '' });
    const selectedTurns = new Set();
    async function loadTurns(sid) {
      selectedTurns.clear();
      turnBox.replaceChildren();
      if (!sid) return;
      const detail = await apiJSON('/rp/sessions/' + sid);
      const turns = (detail.turns || []).slice(-12);
      if (!turns.length) { turnBox.append(note('该会话暂无回合。')); return; }
      for (const t of turns) {
        const active = (t.candidates && t.candidates[t.active_candidate_idx || 0]?.content) || '';
        const cb = el('input', { type: 'checkbox' });
        cb.onchange = () => cb.checked ? selectedTurns.add(t.id) : selectedTurns.delete(t.id);
        turnBox.append(el('label', { style: 'display:block;margin:4px 0' }, [
          cb, ` [${t.speaker_name || t.role}] ${active.slice(0, 60)}${active.length > 60 ? '…' : ''}`,
        ]));
      }
    }
    sessSelect.onchange = () => loadTurns(sessSelect.value).catch(e => { statusNote.textContent = e.message; });
    dialog.append(field('选择会话', sessSelect), field('勾选回合', turnBox), field('写入目标', targetSelect), field('改编要求', instInput), statusNote,
      group(button('预览导入', () => {
        if (!sessSelect.value || !selectedTurns.size) { statusNote.textContent = '请先选择会话并勾选至少一条回合。'; return; }
        dialog.close();
        run('import_excerpt', '从 RP 导入剧情', null, undefined, {
          session_id: sessSelect.value,
          turn_ids: Array.from(selectedTurns),
          target_kind: targetSelect.value,
          instruction: instInput.value.trim(),
          idempotency_key: `rp2novel_${sessSelect.value}_${Array.from(selectedTurns).join('_')}`,
        });
      }, true), button('取消', () => dialog.close())));
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
    try {
      const sessions = await apiJSON('/rp/sessions');
      sessSelect.replaceChildren(el('option', { value: '', text: '请选择 RP 会话' }),
        ...(sessions || []).map(s => el('option', { value: s.id, text: `${s.title} (${s.turn_count || 0}回合)` })));
    } catch (e) {
      statusNote.textContent = '加载会话失败：' + e.message;
    }
  }

  panel.append(heading('本书人物'), note('复制仅保留姓名、简介和性格。跟随会在下次创作读取共享卡，不会带入 RP 对话和开场白。'));
  const links = project.character_ids || [];
  const people = project.cast || [];
  const isLegacy = !project.legacy_confirmed && !people.length && !project.fixed_world && (links.length > 0 || !!project.world_id);
  if (isLegacy) {
    panel.append(el('div', { class: 'cast-row' }, [
      note('检测到旧版动态引用，建议确认或转为固定快照以防共享卡变更影响本书。'),
      group(button('确认旧引用', () => propose('cast', 'confirm_legacy', ''))),
    ]));
  }
  for (const id of [...links, ...people.map(c => c.id)]) {
    const fixed = people.find(c => c.id === id);
    const card = state.characters.find(c => c.id === id);
    const person = fixed || card;
    const effMode = fixed ? (fixed.mode || (fixed.source_id ? 'pinned' : 'local')) : 'linked';
    const hasOverrides = fixed?.overrides && Object.keys(fixed.overrides).length > 0;
    const mode = effMode === 'linked'
      ? (hasOverrides ? '继承覆盖 v' + (fixed.source_revision || 0) : '跟随共享')
      : effMode === 'pinned' ? '固定快照 v' + (fixed.source_revision || 0) : '本书独立';
    const row = el('div', { class: 'cast-row' }, [heading((person?.name || id) + ' · ' + mode)]);
    if (person) {
      const desc = fixed?.overrides?.description || person.description;
      const pers = fixed?.overrides?.personality || person.personality;
      row.append(note([desc, pers].filter(Boolean).join(' · ')));
    }
    if (!card && (!fixed || effMode === 'linked')) row.append(note('共享卡已缺失，请移出后再生成。'));
    if (fixed?.source_id && effMode === 'pinned' && !card) row.append(note('来源已删除，继续使用本书快照。'));
    if (fixed?.source_id && card && card.revision !== fixed.source_revision) {
      row.append(note(effMode === 'linked' ? '共享卡有新版本，可同步或解决覆盖冲突。' : '共享卡有新版本，当前快照不受影响。'));
    }
    row.append(group(
      person && button(effMode === 'local' ? '编辑人物' : '转为独立人物', () => edit(person, id)),
      card && button('覆盖本书字段', () => editOverride(card, fixed || {})),
      card && effMode === 'linked' && fixed && card.revision !== fixed.source_revision && button('同步新版', () => propose('cast', 'resolve', id, {}, { resolve_fields: { name: 'local', description: 'local', personality: 'local' } })),
      card && (!fixed || (effMode === 'pinned' && card.revision !== fixed.source_revision)) && button(fixed ? '更新快照' : '固定当前版本', () => propose('cast', 'pinned', id)),
      card && fixed && effMode === 'pinned' && button('改为跟随', () => propose('cast', 'linked', id)),
      button('移出本书', () => propose('cast', 'remove', id)),
    ));
    panel.append(row);
  }
  panel.append(group(
    button('新建独立人物', () => edit()),
    apiJSON && button('发起 RP 试演', () => openStartRP()),
    apiJSON && run && button('从 RP 导入剧情', () => openImportRP()),
  ));
  const available = state.characters.filter(c => !links.includes(c.id) && !people.some(p => p.id === c.id));
  if (available.length) {
    const picker = choose('从设定库选角色', available);
    panel.append(picker, actions('cast', picker));
  }
  const fixed = project.fixed_world;
  const linked = state.worlds.find(w => w.id === project.world_id);
  panel.append(heading('世界观 · ' + (fixed ? fixed.name + '（固定快照）' : project.world_id ? (linked?.name || '来源缺失') + '（跟随共享）' : '未关联')));
  if (project.world_id || fixed) panel.append(group(button('解除世界观关联', () => propose('world', 'remove', ''))));
  if (state.worlds.length) {
    const picker = choose('选择世界观及世界书', state.worlds);
    panel.append(picker, actions('world', picker));
  }
  return panel;
}
