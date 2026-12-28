// PromptRegistry + PresetApiAdapter for AI Assistant.
// Bridges /api/presets/custom CRUD and quick creative instruction snippets.
import { apiJSON } from './api.js';
import { createPresetsPanel } from './presets-panel.js';

export const QUICK_PROMPT_SNIPPETS = [
  { label: '✨ 细腻润色', text: '请保持原剧情不变，用更细腻、有画面感与情绪张力的文风润色当前章节：' },
  { label: '🎭 视角改写', text: '请从对方角色的内心视角重新试写这一段，突出微表情与心理拉扯：' },
  { label: '🧭 剧情体检', text: '请审阅当前章节的节奏、人物动机与前后逻辑，指出 3 个最值得改进的问题并给出修改建议。' },
  { label: '📑 细纲拆解', text: '请承接前序章节前情，为当前章节生成 4~6 拍高张力细纲（含情绪转折与钩子）。' },
];

export class PresetApiAdapter {
  async listCustom() {
    try {
      const items = await apiJSON('/presets/custom');
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  }
}

export function openPromptManagerModal({ el, onChange }) {
  const dialog = el('dialog', { class: 'book-dialog asst-preset-dialog', 'aria-label': '提示词与预设管理' });
  const statusEl = el('div', { class: 'asst-hint', style: 'min-height:18px;' });
  const panel = createPresetsPanel({
    el,
    setStatus: (msg) => { statusEl.textContent = msg || ''; },
    onChange,
  });
  const closeBtn = el('button', {
    class: 'btn btn-sm',
    text: '关闭',
    onclick: () => dialog.close(),
  });
  dialog.append(
    el('div', { class: 'row', style: 'justify-content:space-between;align-items:center;' }, [
      el('strong', { text: '🎨 AI 助手提示词与预设管理' }),
      closeBtn,
    ]),
    statusEl,
    panel,
  );
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}
