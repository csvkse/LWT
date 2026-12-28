import { apiJSON } from './api.js';

// Standalone user-customizable presets CRUD panel for Settings tab.
export function createPresetsPanel({ el, setStatus, onChange } = {}) {
  const box = el('div', { class: 'card-box', style: 'margin-top:16px;' });
  const listEl = el('div', { style: 'margin-top:10px;display:flex;flex-direction:column;gap:8px;' });

  function openEditor(preset = null) {
    const dialog = el('dialog', { class: 'book-dialog', 'aria-label': preset ? '编辑自定义预设' : '新建自定义预设' });
    const nameIn = el('input', { type: 'text', value: preset?.name || '', placeholder: '预设名称，如：古风悬疑' });
    const modeIn = el('select', {}, [
      el('option', { value: 'assistant', text: 'AI 助手' }),
      el('option', { value: 'novel', text: '小说创作' }),
      el('option', { value: 'rp', text: '角色扮演' }),
      el('option', { value: 'general', text: '通用' }),
    ]);
    modeIn.value = preset?.mode || 'novel';
    const tempIn = el('input', { type: 'number', step: '0.05', value: String(preset?.temperature ?? 0.8) });
    const sysIn = el('textarea', { rows: 4, placeholder: '自定义系统提示词（可选）' });
    sysIn.value = preset?.system_prompt || '';

    const saveBtn = el('button', {
      class: 'btn btn-primary btn-sm',
      text: '保存预设',
      onclick: async () => {
        if (!nameIn.value.trim()) { nameIn.focus(); return; }
        try {
          const payload = {
            name: nameIn.value.trim(),
            mode: modeIn.value,
            temperature: parseFloat(tempIn.value) || 0.8,
            system_prompt: sysIn.value,
          };
          if (preset?.id) {
            await apiJSON(`/presets/${preset.id}`, { method: 'PUT', body: JSON.stringify(payload) });
          } else {
            await apiJSON('/presets', { method: 'POST', body: JSON.stringify(payload) });
          }
          dialog.close();
          setStatus?.('自定义预设已保存');
          await refresh();
          onChange?.();
        } catch (err) {
          setStatus?.('保存预设失败: ' + err.message);
        }
      },
    });
    const cancelBtn = el('button', { class: 'btn btn-sm', text: '取消', onclick: () => dialog.close() });
    dialog.append(
      el('strong', { text: preset ? '编辑自定义预设' : '新建自定义预设' }),
      el('label', { class: 'field-label', text: '名称' }), nameIn,
      el('label', { class: 'field-label', text: '适用模式' }), modeIn,
      el('label', { class: 'field-label', text: '温度 (Temperature)' }), tempIn,
      el('label', { class: 'field-label', text: '系统提示词' }), sysIn,
      el('div', { class: 'btn-group', style: 'margin-top:10px;' }, [saveBtn, cancelBtn]),
    );
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  }

  async function refresh() {
    listEl.replaceChildren(el('div', { class: 'list-item-sub', text: '加载中…' }));
    try {
      const items = (await apiJSON('/presets/custom')) || [];
      listEl.replaceChildren();
      if (!items.length) {
        listEl.append(el('div', { class: 'list-item-sub', text: '暂无自定义预设（内置预设为只读保护）。' }));
        return;
      }
      for (const p of items) {
        listEl.append(el('div', { class: 'list-item' }, [
          el('div', {}, [
            el('div', { class: 'list-item-title', text: `${p.name} (${p.mode || 'general'})` }),
            el('div', { class: 'list-item-sub', text: `Temperature: ${p.temperature ?? 0.8}` }),
          ]),
          el('div', { class: 'btn-group' }, [
            el('button', { class: 'btn btn-sm', text: '✎ 编辑', onclick: () => openEditor(p) }),
            el('button', {
              class: 'btn btn-danger btn-sm',
              text: '删除',
              onclick: async () => {
                if (!confirm(`删除自定义预设「${p.name}」？`)) return;
                await apiJSON(`/presets/${p.id}`, { method: 'DELETE' });
                setStatus?.('自定义预设已删除');
                await refresh();
                onChange?.();
              },
            }),
          ]),
        ]));
      }
    } catch (err) {
      listEl.replaceChildren(el('div', { class: 'list-item-sub', text: '加载预设失败: ' + err.message }));
    }
  }

  box.append(
    el('div', { class: 'row', style: 'justify-content:space-between;' }, [
      el('strong', { text: '🎨 自定义提示词与参数预设' }),
      el('button', { class: 'btn btn-primary btn-sm', text: '+ 新建预设', onclick: () => openEditor(null) }),
    ]),
    listEl,
  );
  refresh();
  return box;
}
