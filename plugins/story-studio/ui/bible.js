import { apiJSON, apiUrl } from './api.js';

// Extracted Bible (Characters + Worlds/Lorebook) tab renderer.
export function renderBibleView({
  workspace, state, el, refreshAll, render,
  openCharModal, openImportV2Modal, openWorldModal, openEnrichCharacterModal, openLorebookModal, deleteShared,
}) {
  workspace.innerHTML = '';
  const container = el('div', { class: 'settings-wrap' }, [
    el('div', { class: 'row', style: 'justify-content:space-between;margin-bottom:16px;' }, [
      el('h2', { text: '📚 角色卡与世界观设定库', style: 'margin:0;font-size:18px;' }),
      el('div', { class: 'btn-group' }, [
        el('button', { class: 'btn btn-primary btn-sm', text: '+ 新建角色卡', onclick: () => openCharModal(null) }),
        el('button', { class: 'btn btn-sm', text: '📥 导入 SillyTavern V2', onclick: openImportV2Modal }),
        el('button', { class: 'btn btn-primary btn-sm', text: '+ 新建世界观', onclick: () => openWorldModal(null) }),
      ]),
    ]),
    el('div', { class: 'card-box', style: 'margin-bottom:16px;' }, [
      el('strong', { text: `角色卡 (${state.characters.length})` }),
      el('div', { style: 'margin-top:10px;display:flex;flex-direction:column;gap:8px;' },
        state.characters.length === 0
          ? [el('div', { class: 'list-item-sub', text: '暂无角色卡' })]
          : state.characters.map((c) => el('div', { class: 'list-item' }, [
              el('div', {}, [
                el('div', { class: 'list-item-title', text: c.name + (c.archived ? ' · 已归档' : '') }),
                el('div', { class: 'list-item-sub', text: c.description || c.personality || '无简介' }),
              ]),
              el('div', { class: 'btn-group' }, [
                el('button', { class: 'btn btn-sm', text: '✨ 丰满人设', onclick: () => openEnrichCharacterModal(c) }),
                el('button', { class: 'btn btn-sm', text: '✎ 编辑', onclick: () => openCharModal(c) }),
                el('button', {
                  class: 'btn btn-sm', text: '复制',
                  onclick: async () => { await apiJSON(`/characters/${c.id}/clone`, { method: 'POST' }); await refreshAll(); render(); },
                }),
                el('button', {
                  class: 'btn btn-sm', text: c.archived ? '取消归档' : '归档',
                  onclick: async () => { await apiJSON(`/characters/${c.id}/archive`, { method: 'POST', body: JSON.stringify({ archived: !c.archived }) }); await refreshAll(); render(); },
                }),
                el('a', { class: 'btn btn-sm', href: apiUrl(`/characters/${c.id}/export-v2`), download: `${c.name}.v2.json`, text: '导出 V2', style: 'text-decoration:none;' }),
                el('button', { class: 'btn btn-danger btn-sm', text: '删除', onclick: () => deleteShared(`/characters/${c.id}`) }),
              ]),
            ]))
      ),
    ]),
    el('div', { class: 'card-box' }, [
      el('strong', { text: `世界观与世界书 (${state.worlds.length})` }),
      el('div', { style: 'margin-top:10px;display:flex;flex-direction:column;gap:8px;' },
        state.worlds.length === 0
          ? [el('div', { class: 'list-item-sub', text: '暂无世界观' })]
          : state.worlds.map((w) => el('div', { class: 'card-box', style: 'padding:12px;' }, [
              el('div', { class: 'row', style: 'justify-content:space-between;' }, [
                el('div', {}, [
                  el('div', { class: 'list-item-title', text: `${w.name} (${w.genre || '通用'})${w.archived ? ' · 已归档' : ''}` }),
                  el('div', { class: 'list-item-sub', text: `Lorebook 词条: ${w.lorebook?.length || 0}` }),
                ]),
                el('div', { class: 'btn-group' }, [
                  el('button', { class: 'btn btn-sm', text: '✎ 编辑', onclick: () => openWorldModal(w) }),
                  el('button', { class: 'btn btn-sm', text: '+ 词条', onclick: () => openLorebookModal(w, -1) }),
                  el('button', {
                    class: 'btn btn-sm', text: w.archived ? '取消归档' : '归档',
                    onclick: async () => { await apiJSON(`/worlds/${w.id}/archive`, { method: 'POST', body: JSON.stringify({ archived: !w.archived }) }); await refreshAll(); render(); },
                  }),
                  el('button', { class: 'btn btn-danger btn-sm', text: '删除', onclick: () => deleteShared(`/worlds/${w.id}`) }),
                ]),
              ]),
              ...(w.lorebook || []).map((lb, idx) => el('div', { class: 'list-item', style: 'margin-top:8px;' }, [
                el('div', {}, [
                  el('div', { class: 'list-item-title', text: `${lb.enabled ? '🟢' : '⚪'} ${lb.name || '词条'} [${(lb.keys || []).join(', ')}]` }),
                  el('div', { class: 'list-item-sub', text: lb.content }),
                ]),
                el('button', { class: 'btn btn-sm', text: '编辑', onclick: () => openLorebookModal(w, idx) }),
              ])),
            ]))
      ),
    ]),
  ]);
  workspace.appendChild(container);
}
