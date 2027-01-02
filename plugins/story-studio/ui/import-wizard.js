// External Novel Import Wizard (zero-build native ESM)
// Supports TXT/MD/EPUB/DOCX/ZIP upload & raw text paste, encoding confirmation/reparse,
// chapter preview/merge/split/rename/exclude, create-new or append-existing, and idempotent commit.

import {
  apiUploadNovelFile,
  apiUploadNovelText,
  apiGetImportJob,
  apiGetImportChapter,
  apiReparseImportJob,
  apiPatchImportChapter,
  apiCommitImportJob,
  apiDeleteImportJob,
} from './api.js';

const ACCEPT_EXTS = '.txt,.md,.markdown,.epub,.docx,.zip';
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const MAX_PASTE_BYTES = 5 * 1024 * 1024;
const PAGE_SIZE = 100;

const ENCODING_OPTIONS = [
  { value: '', label: '自动检测' },
  { value: 'utf-8', label: 'UTF-8' },
  { value: 'gb18030', label: 'GB18030（简体中文全集）' },
  { value: 'gbk', label: 'GBK（简体中文）' },
  { value: 'big5', label: 'Big5（繁体中文）' },
  { value: 'utf-16le', label: 'UTF-16 LE' },
  { value: 'utf-16be', label: 'UTF-16 BE' },
];

const STRATEGY_OPTIONS = [
  { value: 'auto', label: '智能自动分章' },
  { value: 'zh_standard', label: '中文标准章回（第X章/回/节）' },
  { value: 'en_chapter', label: '英文 Chapter / Part' },
  { value: 'markdown', label: 'Markdown 标题（# / ##）' },
  { value: 'one_file_per_chapter', label: 'ZIP 每文件一章' },
  { value: 'length', label: '按字数均匀切分' },
  { value: 'custom', label: '自定义正则表达式' },
];

const WARNING_LABELS = {
  too_short: '篇幅过短',
  too_long: '篇幅过长',
  number_gap: '章号跳跃',
  duplicate_title: '标题重复',
  prologue_preamble: '前置/广告',
};

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function warningText(code) {
  return WARNING_LABELS[code] || code;
}

function defaultEl(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (typeof c === 'string') node.appendChild(document.createTextNode(c));
    else if (c) node.appendChild(c);
  }
  return node;
}

export function openImportWizard({
  el = defaultEl,
  novels = [],
  defaultTargetMode = 'create_new',
  defaultTargetNovelId = '',
  defaultTargetNovelTitle = '',
  onCommitted,
  setStatus = () => {},
} = {}) {
  const wiz = {
    step: 1, // 1: upload/paste, 2: preview/edit, 3: commit
    inputMode: 'file', // 'file' | 'paste'
    file: null,
    pasteTitle: '',
    pasteText: '',
    encoding: '',
    splitStrategy: 'auto',
    customRegex: '',
    maxChunkWords: 3000,
    targetMode: defaultTargetMode === 'append_existing' && (defaultTargetNovelId || novels.length)
      ? 'append_existing'
      : 'create_new',
    targetNovelId: defaultTargetNovelId || novels[0]?.id || '',

    job: null,
    page: 1,
    filter: 'all', // 'all' | 'warnings' | 'excluded'
    search: '',
    selectedIndex: null,
    selectedChapter: null,
    loadingChapter: false,
    splitLineNo: 0,
    splitNewTitle: '',
    showReparsePanel: false,

    // Step 3 fields
    commitTitle: '',
    commitPremise: '',
    commitStyleGuide: '',
    dedupeByTitle: true,
    startAIEnrich: false,
    enrichRange: 'first:10',

    busy: false,
    busyText: '',
    progressPct: 0,
    error: '',
    committed: false,
    commitResult: null,
  };

  const dialog = el('dialog', {
    class: 'book-dialog import-wizard-dialog',
    'aria-label': '外部小说导入向导',
  });

  function cleanupUncommittedJob() {
    if (wiz.job?.id && !wiz.committed) {
      apiDeleteImportJob(wiz.job.id).catch(() => {});
    }
  }

  function closeWizard() {
    cleanupUncommittedJob();
    dialog.close();
  }

  dialog.oncancel = (e) => {
    e.preventDefault();
    if (!wiz.busy) closeWizard();
  };
  dialog.onclose = () => dialog.remove();

  function applyJobState(job, { resetSelection = false } = {}) {
    wiz.job = job;
    if (!wiz.commitTitle && job.title) wiz.commitTitle = job.title;
    if (!wiz.commitPremise && job.premise) wiz.commitPremise = job.premise;
    if (job.detected_encoding && !wiz.encoding) wiz.encoding = job.detected_encoding;
    if (job.split_strategy) wiz.splitStrategy = job.split_strategy;
    wiz.showReparsePanel = job.status === 'encoding_confirm' || job.encoding_confidence === 'uncertain';

    const list = job.chapters || [];
    if (resetSelection || wiz.selectedIndex === null) {
      wiz.selectedIndex = list.length ? list[0].index : null;
      wiz.selectedChapter = null;
      wiz.splitLineNo = 0;
      wiz.splitNewTitle = '';
    } else if (!list.some((c) => c.index === wiz.selectedIndex)) {
      wiz.selectedIndex = list.length ? list[0].index : null;
      wiz.selectedChapter = null;
    }
  }

  async function loadSelectedChapter(idx) {
    if (!wiz.job?.id || idx === null || idx === undefined) return;
    wiz.selectedIndex = idx;
    wiz.loadingChapter = true;
    wiz.splitLineNo = 0;
    wiz.splitNewTitle = '';
    render();
    try {
      const data = await apiGetImportChapter(wiz.job.id, idx);
      if (wiz.selectedIndex === idx) {
        wiz.selectedChapter = data;
      }
    } catch (err) {
      wiz.error = err.message;
    } finally {
      wiz.loadingChapter = false;
      render();
    }
  }

  async function loadPage(page) {
    if (!wiz.job?.id || wiz.busy) return;
    wiz.busy = true;
    wiz.busyText = `正在加载第 ${page} 页章节目录…`;
    wiz.error = '';
    render();
    try {
      const job = await apiGetImportJob(wiz.job.id, page, PAGE_SIZE);
      wiz.page = page;
      applyJobState(job, { resetSelection: true });
      wiz.busy = false;
      wiz.busyText = '';
      render();
      if (wiz.selectedIndex !== null) await loadSelectedChapter(wiz.selectedIndex);
    } catch (err) {
      wiz.busy = false;
      wiz.busyText = '';
      wiz.error = err.message;
      render();
    }
  }

  async function handleParseStart() {
    if (wiz.busy) return;
    wiz.error = '';

    if (wiz.inputMode === 'file') {
      if (!wiz.file) { wiz.error = '请先选择或拖入要导入的小说文件。'; render(); return; }
      if (wiz.file.size > MAX_UPLOAD_BYTES) {
        wiz.error = `文件大小 (${formatBytes(wiz.file.size)}) 超过 30 MiB 限制。`;
        render();
        return;
      }
    } else {
      const raw = wiz.pasteText.trim();
      if (!raw) { wiz.error = '请粘贴要导入的小说正文。'; render(); return; }
      if (new Blob([raw]).size > MAX_PASTE_BYTES) {
        wiz.error = '粘贴文本超过 5 MiB 限制，请保存为文件后上传。';
        render();
        return;
      }
    }

    if (wiz.splitStrategy === 'custom' && !wiz.customRegex.trim()) {
      wiz.error = '选择自定义正则分章时，请填写正则表达式。';
      render();
      return;
    }

    wiz.busy = true;
    wiz.progressPct = 30;
    wiz.busyText = wiz.inputMode === 'file' ? '正在上传并解析章节结构…' : '正在解析粘贴文本并分章…';
    setStatus(wiz.busyText);
    render();

    try {
      if (wiz.job?.id && !wiz.committed) {
        apiDeleteImportJob(wiz.job.id).catch(() => {});
        wiz.job = null;
      }
      const commonOpts = {
        encoding: wiz.encoding,
        split_strategy: wiz.splitStrategy,
        custom_regex: wiz.splitStrategy === 'custom' ? wiz.customRegex.trim() : '',
        max_chunk_words: wiz.splitStrategy === 'length' ? Number(wiz.maxChunkWords) || 3000 : 0,
        target_mode: wiz.targetMode,
        target_novel_id: wiz.targetMode === 'append_existing' ? wiz.targetNovelId : '',
      };
      const job = wiz.inputMode === 'file'
        ? await apiUploadNovelFile(wiz.file, commonOpts)
        : await apiUploadNovelText({
            ...commonOpts,
            title: wiz.pasteTitle.trim(),
            text: wiz.pasteText,
          });
      wiz.page = 1;
      wiz.commitTitle = job.title || wiz.pasteTitle.trim() || '';
      wiz.commitPremise = job.premise || '';
      applyJobState(job, { resetSelection: true });
      wiz.step = 2;
      wiz.progressPct = 100;
      wiz.busy = false;
      wiz.busyText = '';
      setStatus(`解析完成：共 ${job.total_chapters || job.chapters?.length || 0} 章`);
      render();
      if (wiz.selectedIndex !== null) {
        await loadSelectedChapter(wiz.selectedIndex);
      }
    } catch (err) {
      wiz.busy = false;
      wiz.busyText = '';
      wiz.progressPct = 0;
      wiz.error = err.message || '解析失败';
      setStatus('导入解析失败');
      render();
    }
  }

  async function handleReparse() {
    if (!wiz.job?.id || wiz.busy) return;
    if (wiz.splitStrategy === 'custom' && !wiz.customRegex.trim()) {
      wiz.error = '自定义分章正则表达式不能为空。';
      render();
      return;
    }
    wiz.busy = true;
    wiz.busyText = '正在按新编码/分章策略重新解析…';
    wiz.error = '';
    render();
    try {
      const job = await apiReparseImportJob(wiz.job.id, {
        encoding: wiz.encoding,
        split_strategy: wiz.splitStrategy,
        custom_regex: wiz.splitStrategy === 'custom' ? wiz.customRegex.trim() : '',
        max_chunk_words: wiz.splitStrategy === 'length' ? Number(wiz.maxChunkWords) || 3000 : 0,
      });
      wiz.page = 1;
      applyJobState(job, { resetSelection: true });
      wiz.busy = false;
      wiz.busyText = '';
      setStatus(`重解析完成：${job.detected_encoding} · ${job.total_chapters || job.chapters?.length || 0} 章`);
      render();
      if (wiz.selectedIndex !== null) await loadSelectedChapter(wiz.selectedIndex);
    } catch (err) {
      wiz.busy = false;
      wiz.busyText = '';
      wiz.error = err.message;
      render();
    }
  }

  async function handlePatch(patch, { reloadIndex } = {}) {
    if (!wiz.job?.id || wiz.busy) return;
    wiz.busy = true;
    wiz.busyText = '正在更新章节清单…';
    wiz.error = '';
    render();
    try {
      await apiPatchImportChapter(wiz.job.id, patch);
      const refreshed = await apiGetImportJob(wiz.job.id, wiz.page, PAGE_SIZE);
      applyJobState(refreshed, { resetSelection: false });
      if (reloadIndex !== undefined) {
        wiz.selectedIndex = reloadIndex;
      }
      wiz.busy = false;
      wiz.busyText = '';
      render();
      if (wiz.selectedIndex !== null) {
        await loadSelectedChapter(wiz.selectedIndex);
      }
    } catch (err) {
      wiz.busy = false;
      wiz.busyText = '';
      wiz.error = err.message;
      render();
    }
  }

  async function handleBulkExcludeAds() {
    if (!wiz.job?.id || wiz.busy) return;
    const targets = (wiz.job.chapters || []).filter(
      (c) => !c.excluded && (c.warnings || []).some((w) => w === 'too_short' || w === 'prologue_preamble'),
    );
    if (!targets.length) return;
    wiz.busy = true;
    wiz.busyText = `正在批量剔除 ${targets.length} 个疑似广告/过短章节…`;
    wiz.error = '';
    render();
    try {
      for (const ch of targets) {
        await apiPatchImportChapter(wiz.job.id, { op: 'exclude', index: ch.index });
      }
      const refreshed = await apiGetImportJob(wiz.job.id, wiz.page, PAGE_SIZE);
      applyJobState(refreshed, { resetSelection: false });
      wiz.busy = false;
      wiz.busyText = '';
      render();
      if (wiz.selectedIndex !== null) await loadSelectedChapter(wiz.selectedIndex);
    } catch (err) {
      wiz.busy = false;
      wiz.busyText = '';
      wiz.error = err.message;
      render();
    }
  }

  async function handleCommit() {
    if (!wiz.job?.id || wiz.busy) return;
    wiz.error = '';
    if (wiz.targetMode === 'create_new' && !wiz.commitTitle.trim()) {
      wiz.error = '请填写新作品标题。';
      render();
      return;
    }
    if (wiz.targetMode === 'append_existing' && !wiz.targetNovelId) {
      wiz.error = '请选择要追加章节的目标作品。';
      render();
      return;
    }

    wiz.busy = true;
    wiz.progressPct = 45;
    wiz.busyText = '正在原子写入作品与章节目录…';
    setStatus(wiz.busyText);
    render();

    try {
      const res = await apiCommitImportJob(wiz.job.id, {
        target_mode: wiz.targetMode,
        target_novel_id: wiz.targetMode === 'append_existing' ? wiz.targetNovelId : '',
        title: wiz.commitTitle.trim(),
        premise: wiz.commitPremise.trim(),
        style_guide: wiz.commitStyleGuide.trim(),
        dedupe_by_title: wiz.targetMode === 'append_existing' ? Boolean(wiz.dedupeByTitle) : false,
        start_ai_enrich: Boolean(wiz.startAIEnrich),
        enrich_range: wiz.startAIEnrich ? wiz.enrichRange : '',
      });
      wiz.committed = true;
      wiz.commitResult = res;
      wiz.progressPct = 100;
      wiz.busy = false;
      wiz.busyText = '';

      const msg = res.idempotent
        ? `幂等命中：已定位作品《${res.novel?.title || wiz.commitTitle}》`
        : `导入成功：入库 ${res.imported_count || 0} 章${res.skipped_count ? `，跳过重复 ${res.skipped_count} 章` : ''}`;
      setStatus(msg);

      const novelId = res.novel?.id || (wiz.targetMode === 'append_existing' ? wiz.targetNovelId : '');
      if (novelId) {
        try {
          sessionStorage.setItem('story-studio:post-import:' + novelId, JSON.stringify({
            importJobId: wiz.job.id,
            importedCount: res.imported_count || 0,
            skippedCount: res.skipped_count || 0,
            enrichJobId: res.enrich_job?.id || '',
            idempotent: Boolean(res.idempotent),
            dismissed: false,
            at: Date.now(),
          }));
        } catch { /* ignore storage errors */ }
      }

      if (onCommitted) {
        await onCommitted({ ...res, import_job_id: wiz.job.id });
      }
      dialog.close();
    } catch (err) {
      wiz.busy = false;
      wiz.progressPct = 0;
      wiz.busyText = '';
      wiz.error = err.message || '提交入库失败';
      setStatus('小说导入提交失败');
      render();
    }
  }

  function renderStepper() {
    const steps = [
      { id: 1, label: '1. 上传 / 粘贴' },
      { id: 2, label: '2. 分章预览与修正' },
      { id: 3, label: '3. 确认入库' },
    ];
    return el('div', { class: 'import-stepper', role: 'tablist' }, steps.map((s) =>
      el('span', {
        class: `import-step-pill ${wiz.step === s.id ? 'active' : ''} ${wiz.step > s.id ? 'done' : ''}`,
        text: s.label,
      }),
    ));
  }

  function renderTargetControls() {
    const modeSel = el('select', { 'aria-label': '导入目标模式' }, [
      el('option', { value: 'create_new', text: '新建作品' }),
      el('option', { value: 'append_existing', text: '追加至现有作品' }),
    ]);
    modeSel.value = wiz.targetMode;
    if (!novels.length && !defaultTargetNovelId) {
      modeSel.options[1].disabled = true;
    }
    modeSel.onchange = () => {
      wiz.targetMode = modeSel.value;
      if (wiz.targetMode === 'append_existing' && !wiz.targetNovelId && novels.length) {
        wiz.targetNovelId = novels[0].id;
      }
      render();
    };

    const children = [
      el('div', { class: 'field' }, [el('label', { text: '导入方式' }), modeSel]),
    ];

    if (wiz.targetMode === 'append_existing') {
      const novelSel = el('select', { 'aria-label': '选择目标作品' });
      const list = novels.length
        ? novels
        : (defaultTargetNovelId ? [{ id: defaultTargetNovelId, title: defaultTargetNovelTitle || defaultTargetNovelId }] : []);
      for (const n of list) {
        novelSel.appendChild(el('option', { value: n.id, text: `${n.title} (${n.chapter_count || 0}章)` }));
      }
      novelSel.value = wiz.targetNovelId;
      novelSel.onchange = () => { wiz.targetNovelId = novelSel.value; };
      children.push(el('div', { class: 'field' }, [el('label', { text: '追加目标作品' }), novelSel]));
    }
    return el('div', { class: 'import-grid-2' }, children);
  }

  function renderStep1() {
    const fileTab = el('button', {
      type: 'button',
      class: `seg-tab ${wiz.inputMode === 'file' ? 'active' : ''}`,
      text: '📁 上传文件（TXT/MD/EPUB/DOCX/ZIP）',
      onclick: () => { wiz.inputMode = 'file'; wiz.error = ''; render(); },
    });
    const pasteTab = el('button', {
      type: 'button',
      class: `seg-tab ${wiz.inputMode === 'paste' ? 'active' : ''}`,
      text: '📋 直接粘贴长文本',
      onclick: () => { wiz.inputMode = 'paste'; wiz.error = ''; render(); },
    });

    let inputBlock;
    if (wiz.inputMode === 'file') {
      const fileInput = el('input', {
        type: 'file',
        accept: ACCEPT_EXTS,
        class: 'import-file-input',
      });
      fileInput.onchange = () => {
        if (fileInput.files?.[0]) {
          wiz.file = fileInput.files[0];
          wiz.error = '';
          render();
        }
      };

      const dropzone = el('div', {
        class: `import-dropzone ${wiz.file ? 'has-file' : ''}`,
        onclick: () => fileInput.click(),
      }, [
        el('div', { class: 'import-drop-title', text: wiz.file ? `已选择：${wiz.file.name}` : '拖拽小说文件到此处，或点击选择文件' }),
        el('div', {
          class: 'import-drop-sub',
          text: wiz.file
            ? `${formatBytes(wiz.file.size)} · 点击可重新选择`
            : '支持 .txt / .md / .epub / .docx / .zip（最大 30 MiB，自动识别 UTF-8 / GB18030 / GBK / Big5 / UTF-16）',
        }),
        fileInput,
      ]);
      dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('dragover');
      });
      dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
      dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
        const f = e.dataTransfer?.files?.[0];
        if (f) {
          wiz.file = f;
          wiz.error = '';
          render();
        }
      });
      inputBlock = dropzone;
    } else {
      const titleIn = el('input', {
        placeholder: '可选：暂定书名（留空将自动从首行推断）',
        value: wiz.pasteTitle,
        oninput: (e) => { wiz.pasteTitle = e.target.value; },
      });
      const textIn = el('textarea', {
        rows: 9,
        placeholder: '在此粘贴完整或部分小说正文（支持自动识别“第一章 / Chapter 1 / # 标题”等分章标记，最大 5 MiB）…',
        oninput: (e) => { wiz.pasteText = e.target.value; },
      });
      textIn.value = wiz.pasteText;
      inputBlock = el('div', { class: 'import-paste-box' }, [
        el('div', { class: 'field' }, [el('label', { text: '作品名（可选）' }), titleIn]),
        el('div', { class: 'field' }, [el('label', { text: '粘贴正文' }), textIn]),
      ]);
    }

    const encSel = el('select', { 'aria-label': '文件编码' }, ENCODING_OPTIONS.map((o) =>
      el('option', { value: o.value, text: o.label }),
    ));
    encSel.value = wiz.encoding;
    encSel.onchange = () => { wiz.encoding = encSel.value; };

    const stratSel = el('select', { 'aria-label': '分章规则' }, STRATEGY_OPTIONS.map((o) =>
      el('option', { value: o.value, text: o.label }),
    ));
    stratSel.value = wiz.splitStrategy;
    stratSel.onchange = () => { wiz.splitStrategy = stratSel.value; render(); };

    const extraFields = [];
    if (wiz.splitStrategy === 'custom') {
      const rxIn = el('input', {
        placeholder: '如：^第[0-9一二三四五六七八九十百千万]+[章节回].*$',
        value: wiz.customRegex,
        oninput: (e) => { wiz.customRegex = e.target.value; },
      });
      extraFields.push(el('div', { class: 'field' }, [el('label', { text: '自定义分章正则（每行匹配）' }), rxIn]));
    } else if (wiz.splitStrategy === 'length') {
      const lenIn = el('input', {
        type: 'number',
        min: 500,
        max: 20000,
        step: 500,
        value: wiz.maxChunkWords,
        oninput: (e) => { wiz.maxChunkWords = Number(e.target.value) || 3000; },
      });
      extraFields.push(el('div', { class: 'field' }, [el('label', { text: '单章目标字数' }), lenIn]));
    }

    const parseBtn = el('button', {
      type: 'button',
      class: 'btn btn-primary btn-sm',
      text: wiz.busy ? '解析中…' : '开始解析并预览 →',
      onclick: handleParseStart,
    });
    parseBtn.disabled = wiz.busy;

    const cancelBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm',
      text: '取消',
      onclick: closeWizard,
    });
    cancelBtn.disabled = wiz.busy;

    return [
      el('div', { class: 'seg-tabs' }, [fileTab, pasteTab]),
      inputBlock,
      renderTargetControls(),
      el('div', { class: 'import-grid-2' }, [
        el('div', { class: 'field' }, [el('label', { text: '文本编码' }), encSel]),
        el('div', { class: 'field' }, [el('label', { text: '分章规则' }), stratSel]),
      ]),
      ...extraFields,
      el('div', { class: 'btn-group import-footer-actions' }, [cancelBtn, parseBtn]),
    ];
  }

  function renderEncodingAndReparsePanel(job) {
    const needsConfirm = job.status === 'encoding_confirm' || job.encoding_confidence === 'uncertain';
    const encSel = el('select', { 'aria-label': '切换编码' }, ENCODING_OPTIONS.filter((o) => o.value).map((o) =>
      el('option', { value: o.value, text: o.label }),
    ));
    encSel.value = wiz.encoding || job.detected_encoding || 'utf-8';
    encSel.onchange = () => { wiz.encoding = encSel.value; };

    const stratSel = el('select', { 'aria-label': '切换分章规则' }, STRATEGY_OPTIONS.map((o) =>
      el('option', { value: o.value, text: o.label }),
    ));
    stratSel.value = wiz.splitStrategy || job.split_strategy || 'auto';
    stratSel.onchange = () => { wiz.splitStrategy = stratSel.value; render(); };

    const reparseBtn = el('button', {
      type: 'button',
      class: 'btn btn-primary btn-sm',
      text: wiz.busy ? '重解析中…' : '应用编码与分章规则重跑',
      onclick: handleReparse,
    });
    reparseBtn.disabled = wiz.busy;

    const nodes = [
      el('div', { class: 'import-encoding-head' }, [
        el('strong', {
          text: needsConfirm
            ? '编码置信度较低，请对照下方试译样本确认正确编码并重跑解析'
            : '编码与分章策略重跑',
        }),
      ]),
    ];

    const previews = job.encoding_previews || {};
    const previewKeys = Object.keys(previews);
    if (previewKeys.length) {
      nodes.push(el('div', { class: 'import-enc-previews' }, previewKeys.map((enc) =>
        el('div', {
          class: `import-enc-card ${(wiz.encoding || job.detected_encoding) === enc ? 'active' : ''}`,
          onclick: () => { wiz.encoding = enc; render(); },
        }, [
          el('div', { class: 'import-enc-card-title', text: enc.toUpperCase() }),
          el('pre', { class: 'import-enc-sample', text: previews[enc] }),
        ]),
      )));
    }

    const controls = [
      el('div', { class: 'field' }, [el('label', { text: '指定编码' }), encSel]),
      el('div', { class: 'field' }, [el('label', { text: '分章策略' }), stratSel]),
    ];
    nodes.push(el('div', { class: 'import-grid-2' }, controls));

    if (wiz.splitStrategy === 'custom') {
      const rxIn = el('input', {
        placeholder: '自定义分章正则表达式',
        value: wiz.customRegex,
        oninput: (e) => { wiz.customRegex = e.target.value; },
      });
      nodes.push(el('div', { class: 'field' }, [el('label', { text: '自定义正则' }), rxIn]));
    } else if (wiz.splitStrategy === 'length') {
      const lenIn = el('input', {
        type: 'number',
        min: 500,
        max: 20000,
        step: 500,
        value: wiz.maxChunkWords,
        oninput: (e) => { wiz.maxChunkWords = Number(e.target.value) || 3000; },
      });
      nodes.push(el('div', { class: 'field' }, [el('label', { text: '每章目标字数' }), lenIn]));
    }

    nodes.push(el('div', { class: 'btn-group' }, [reparseBtn]));

    return el('div', {
      class: `import-encoding-box ${needsConfirm ? 'is-alert' : ''}`,
    }, nodes);
  }

  function renderStep2() {
    const job = wiz.job;
    if (!job) return [el('p', { text: '暂无解析任务。' })];

    const chapters = job.chapters || [];
    const totalChapters = job.total_chapters || chapters.length;
    const warningChapters = chapters.filter((c) => (c.warnings || []).length > 0);
    const excludedChapters = chapters.filter((c) => c.excluded);
    const includedCount = chapters.filter((c) => !c.excluded).length;
    const needsConfirm = job.status === 'encoding_confirm' || job.encoding_confidence === 'uncertain';

    const encBadgeClass = needsConfirm
      ? 'import-badge danger'
      : (job.encoding_confidence === 'medium' ? 'import-badge warn' : 'import-badge ok');

    const topBar = el('div', { class: 'import-summary-bar' }, [
      el('div', { class: 'import-summary-meta' }, [
        el('span', {
          class: encBadgeClass,
          text: `编码: ${(job.detected_encoding || 'utf-8').toUpperCase()} (${job.encoding_confidence || 'high'})`,
        }),
        el('span', { class: 'import-badge', text: `格式: ${(job.format || 'txt').toUpperCase()}` }),
        el('span', { class: 'import-badge', text: `共 ${totalChapters} 章 · ${(job.total_words || 0).toLocaleString()} 字` }),
      ]),
      el('div', { class: 'btn-group' }, [
        el('button', {
          type: 'button',
          class: 'btn btn-sm',
          text: wiz.showReparsePanel ? '收起编码/重跑' : '切换编码 / 重分章',
          onclick: () => { wiz.showReparsePanel = !wiz.showReparsePanel; render(); },
        }),
      ]),
    ]);

    const filterRow = el('div', { class: 'import-filter-bar' }, [
      el('div', { class: 'btn-group' }, [
        el('button', {
          type: 'button',
          class: `btn btn-sm ${wiz.filter === 'all' ? 'btn-primary' : ''}`,
          text: `全部 (${chapters.length})`,
          onclick: () => { wiz.filter = 'all'; render(); },
        }),
        el('button', {
          type: 'button',
          class: `btn btn-sm ${wiz.filter === 'warnings' ? 'btn-primary' : ''}`,
          text: `仅看异常 (${warningChapters.length})`,
          onclick: () => { wiz.filter = 'warnings'; render(); },
        }),
        el('button', {
          type: 'button',
          class: `btn btn-sm ${wiz.filter === 'excluded' ? 'btn-primary' : ''}`,
          text: `已剔除 (${excludedChapters.length})`,
          onclick: () => { wiz.filter = 'excluded'; render(); },
        }),
      ]),
      el('div', { class: 'import-filter-right' }, [
        el('input', {
          type: 'search',
          class: 'import-search-input',
          placeholder: '搜索章节标题或卷名…',
          value: wiz.search,
          oninput: (e) => { wiz.search = e.target.value; render(); },
        }),
        warningChapters.some((c) => !c.excluded && (c.warnings || []).some((w) => w === 'too_short' || w === 'prologue_preamble'))
          ? el('button', {
              type: 'button',
              class: 'btn btn-sm',
              text: '一键剔除过短/广告章',
              onclick: handleBulkExcludeAds,
            })
          : null,
      ]),
    ]);

    // Filter visible list
    const q = wiz.search.trim().toLowerCase();
    const visible = chapters.filter((c) => {
      if (wiz.filter === 'warnings' && !(c.warnings || []).length) return false;
      if (wiz.filter === 'excluded' && !c.excluded) return false;
      if (q && !(`${c.volume || ''} ${c.title || ''}`).toLowerCase().includes(q)) return false;
      return true;
    });

    const totalPages = Math.max(1, Math.ceil(totalChapters / PAGE_SIZE));
    const listItems = visible.length
      ? visible.map((c) => {
          const cb = el('input', { type: 'checkbox', 'aria-label': `包含 ${c.title}` });
          cb.checked = !c.excluded;
          cb.onclick = (e) => e.stopPropagation();
          cb.onchange = () => handlePatch({ op: cb.checked ? 'include' : 'exclude', index: c.index });

          const badges = (c.warnings || []).map((w) =>
            el('span', { class: 'import-warn-chip', text: warningText(w) }),
          );

          return el('div', {
            class: `import-ch-item ${wiz.selectedIndex === c.index ? 'active' : ''} ${c.excluded ? 'excluded' : ''}`,
            onclick: () => loadSelectedChapter(c.index),
          }, [
            cb,
            el('div', { class: 'import-ch-main' }, [
              el('div', { class: 'import-ch-title-row' }, [
                el('span', { class: 'import-ch-no', text: `#${c.index + 1}` }),
                c.volume ? el('span', { class: 'import-vol-chip', text: c.volume }) : null,
                el('span', { class: 'import-ch-title', text: c.title || `第 ${c.index + 1} 章` }),
              ]),
              el('div', { class: 'import-ch-meta' }, [
                el('span', { text: `${c.word_count || 0} 字` }),
                ...badges,
              ]),
            ]),
          ]);
        })
      : [el('div', { class: 'import-empty-box', text: '当前筛选条件下没有章节。' })];

    const pager = totalPages > 1
      ? el('div', { class: 'import-pager' }, [
          (() => {
            const b = el('button', { type: 'button', class: 'btn btn-sm', text: '上一页', onclick: () => loadPage(wiz.page - 1) });
            b.disabled = wiz.page <= 1 || wiz.busy;
            return b;
          })(),
          el('span', { class: 'import-pager-info', text: `第 ${wiz.page} / ${totalPages} 页` }),
          (() => {
            const b = el('button', { type: 'button', class: 'btn btn-sm', text: '下一页', onclick: () => loadPage(wiz.page + 1) });
            b.disabled = wiz.page >= totalPages || wiz.busy;
            return b;
          })(),
        ])
      : null;

    const leftPane = el('div', { class: 'import-ch-list-pane' }, [
      el('div', { class: 'import-ch-list' }, listItems),
      pager,
    ]);

    // Right inspector pane
    const rightPane = renderChapterInspector(chapters);

    const backBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm',
      text: '← 返回重新上传',
      onclick: () => { wiz.step = 1; wiz.error = ''; render(); },
    });
    backBtn.disabled = wiz.busy;

    const nextBtn = el('button', {
      type: 'button',
      class: 'btn btn-primary btn-sm',
      text: '下一步：确认入库 →',
      onclick: () => {
        if (needsConfirm) {
          wiz.error = '请先确认编码并点击“应用编码与分章规则重跑”。';
          render();
          return;
        }
        if (totalChapters === 0 || (totalPages === 1 && includedCount === 0)) {
          wiz.error = '至少保留 1 个有效章节才能入库。';
          render();
          return;
        }
        wiz.step = 3;
        wiz.error = '';
        render();
      },
    });
    nextBtn.disabled = wiz.busy || needsConfirm;

    return [
      topBar,
      wiz.showReparsePanel ? renderEncodingAndReparsePanel(job) : null,
      filterRow,
      el('div', { class: 'import-split-pane' }, [leftPane, rightPane]),
      el('div', { class: 'btn-group import-footer-actions' }, [
        backBtn,
        el('button', { type: 'button', class: 'btn btn-sm', text: '取消', onclick: closeWizard }),
        nextBtn,
      ]),
    ].filter(Boolean);
  }

  function renderChapterInspector(chapters) {
    const entry = chapters.find((c) => c.index === wiz.selectedIndex);
    if (!entry) {
      return el('div', { class: 'import-preview-pane' }, [
        el('div', { class: 'import-empty-box', text: '请在左侧选择章节进行预览与修正。' }),
      ]);
    }

    const titleIn = el('input', {
      value: entry.title || '',
      placeholder: '章节标题',
      'aria-label': '编辑章节标题',
    });
    const volIn = el('input', {
      value: entry.volume || '',
      placeholder: '卷名（可选）',
      'aria-label': '编辑卷名',
    });

    const saveMetaBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm',
      text: '保存标题/卷名',
      onclick: () => handlePatch({
        op: 'rename',
        index: entry.index,
        title: titleIn.value.trim(),
        volume: volIn.value.trim(),
      }, { reloadIndex: entry.index }),
    });
    saveMetaBtn.disabled = wiz.busy;

    const mergeBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm',
      text: '合并至上一章',
      onclick: () => handlePatch({ op: 'merge_prev', index: entry.index }, { reloadIndex: Math.max(0, entry.index - 1) }),
    });
    mergeBtn.disabled = wiz.busy || entry.index <= 0;

    const toggleExcludeBtn = el('button', {
      type: 'button',
      class: `btn btn-sm ${entry.excluded ? '' : 'btn-danger'}`,
      text: entry.excluded ? '恢复本章' : '剔除本章',
      onclick: () => handlePatch({ op: entry.excluded ? 'include' : 'exclude', index: entry.index }, { reloadIndex: entry.index }),
    });
    toggleExcludeBtn.disabled = wiz.busy;

    const editBar = el('div', { class: 'import-inspector-head' }, [
      el('div', { class: 'import-grid-2' }, [
        el('div', { class: 'field' }, [el('label', { text: '章节标题' }), titleIn]),
        el('div', { class: 'field' }, [el('label', { text: '所属卷名' }), volIn]),
      ]),
      el('div', { class: 'btn-group' }, [saveMetaBtn, mergeBtn, toggleExcludeBtn]),
    ]);

    let bodyNode;
    if (wiz.loadingChapter) {
      bodyNode = el('div', { class: 'import-empty-box', text: '正在加载章节正文…' });
    } else if (!wiz.selectedChapter || wiz.selectedChapter.index !== entry.index) {
      bodyNode = el('pre', { class: 'import-preview-pre', text: entry.preview || '（无预览）' });
    } else {
      const content = wiz.selectedChapter.content || '';
      const lines = content.split('\n');
      const maxRenderLines = 600;
      const shownLines = lines.slice(0, maxRenderLines);

      const lineNoIn = el('input', {
        type: 'number',
        min: 2,
        max: Math.max(2, lines.length),
        placeholder: '拆分行号',
        value: wiz.splitLineNo ? String(wiz.splitLineNo) : '',
        class: 'import-split-line-input',
        oninput: (e) => { wiz.splitLineNo = Number(e.target.value) || 0; },
      });
      const newTitleIn = el('input', {
        placeholder: '新章标题（留空将自动取拆分行首句）',
        value: wiz.splitNewTitle,
        oninput: (e) => { wiz.splitNewTitle = e.target.value; },
      });
      const splitBtn = el('button', {
        type: 'button',
        class: 'btn btn-sm',
        text: '在此行拆分为新章',
        onclick: () => {
          const ln = Number(lineNoIn.value) || wiz.splitLineNo;
          if (!ln || ln < 2 || ln > lines.length) {
            wiz.error = `请输入有效的拆分行号（2 ~ ${lines.length}），或直接点击下方正文某一行。`;
            render();
            return;
          }
          const t = newTitleIn.value.trim();
          const patch = { op: 'split_at', index: entry.index, line_no: ln };
          if (t) patch.title = t;
          handlePatch(patch, { reloadIndex: entry.index + 1 });
        },
      });
      splitBtn.disabled = wiz.busy || lines.length < 2;

      const splitBar = el('div', { class: 'import-split-bar' }, [
        el('span', { class: 'import-split-hint', text: '点击正文行可快速定位拆分点：' }),
        el('div', { class: 'import-split-controls' }, [lineNoIn, newTitleIn, splitBtn]),
      ]);

      const lineNodes = shownLines.map((line, i) => {
        const ln = i + 1;
        return el('div', {
          class: `import-line ${wiz.splitLineNo === ln ? 'selected' : ''}`,
          onclick: () => {
            if (ln < 2) return;
            wiz.splitLineNo = ln;
            if (!wiz.splitNewTitle && line.trim()) {
              wiz.splitNewTitle = line.trim().slice(0, 40);
            }
            render();
          },
        }, [
          el('span', { class: 'import-line-no', text: String(ln) }),
          el('span', { class: 'import-line-text', text: line || ' ' }),
        ]);
      });
      if (lines.length > maxRenderLines) {
        lineNodes.push(el('div', {
          class: 'import-line-more',
          text: `… 仅渲染前 ${maxRenderLines} 行预览（本章共 ${lines.length} 行，可通过上方行号框直接指定任意行拆分）`,
        }));
      }

      bodyNode = el('div', { class: 'import-body-wrap' }, [
        splitBar,
        el('div', { class: 'import-lines-box' }, lineNodes),
      ]);
    }

    return el('div', { class: 'import-preview-pane' }, [editBar, bodyNode]);
  }

  function renderStep3() {
    const job = wiz.job;
    if (!job) return [el('p', { text: '暂无待提交任务。' })];

    const totalChapters = job.total_chapters || (job.chapters || []).length;
    const excludedLocal = (job.chapters || []).filter((c) => c.excluded).length;

    const nodes = [
      el('div', { class: 'import-confirm-card' }, [
        el('strong', { text: '入库摘要' }),
        el('div', {
          class: 'import-confirm-meta',
          text: `来源：${job.filename || '粘贴文本'} · 共 ${totalChapters} 章${excludedLocal ? `（当前页已剔除 ${excludedLocal} 章）` : ''} · 约 ${(job.total_words || 0).toLocaleString()} 字`,
        }),
      ]),
      renderTargetControls(),
    ];

    if (wiz.targetMode === 'create_new') {
      const titleIn = el('input', {
        value: wiz.commitTitle,
        placeholder: '输入作品标题',
        oninput: (e) => { wiz.commitTitle = e.target.value; },
      });
      const premiseIn = el('textarea', {
        rows: 3,
        placeholder: '作品简介 / 故事大纲（可选）',
        oninput: (e) => { wiz.commitPremise = e.target.value; },
      });
      premiseIn.value = wiz.commitPremise;
      const styleIn = el('input', {
        value: wiz.commitStyleGuide,
        placeholder: '文风指南（可选，如：节奏紧凑、古风细腻）',
        oninput: (e) => { wiz.commitStyleGuide = e.target.value; },
      });

      nodes.push(
        el('div', { class: 'field' }, [el('label', { text: '作品标题' }), titleIn]),
        el('div', { class: 'field' }, [el('label', { text: '作品简介（可选）' }), premiseIn]),
        el('div', { class: 'field' }, [el('label', { text: '文风指南（可选）' }), styleIn]),
      );
    } else {
      const dedupeCb = el('input', { type: 'checkbox' });
      dedupeCb.checked = wiz.dedupeByTitle;
      dedupeCb.onchange = () => { wiz.dedupeByTitle = dedupeCb.checked; };
      nodes.push(el('label', { class: 'check-item' }, [
        dedupeCb,
        '按标题去重（自动跳过目标作品中已存在的同名章节）',
      ]));
    }

    const aiCb = el('input', { type: 'checkbox' });
    aiCb.checked = wiz.startAIEnrich;
    aiCb.onchange = () => { wiz.startAIEnrich = aiCb.checked; render(); };

    const enrichWrap = [
      el('label', { class: 'check-item' }, [
        aiCb,
        '入库后自动后台提取前 N 章摘要与反推设定 Bible（默认关闭，按需开启）',
      ]),
    ];
    if (wiz.startAIEnrich) {
      const rangeSel = el('select', { 'aria-label': 'AI 反推范围' }, [
        el('option', { value: 'first:10', text: '前 10 章（推荐，控制 Token 消耗）' }),
        el('option', { value: 'first:20', text: '前 20 章' }),
        el('option', { value: 'all', text: '全部章节' }),
      ]);
      rangeSel.value = wiz.enrichRange;
      rangeSel.onchange = () => { wiz.enrichRange = rangeSel.value; };
      enrichWrap.push(el('div', { class: 'field import-enrich-range' }, [
        el('label', { text: 'AI 摘要与设定反推范围' }),
        rangeSel,
      ]));
    }
    enrichWrap.push(el('div', {
      class: 'import-rag-privacy-note',
      text: '隐私与限流保护：导入章节默认落入私有原稿区（private/），不会自动暴露给 ReferenceRAG；入库后可通过顶部引导条一键启动 AI 逆向解析或按需勾选章节纳入 memory/ 对账。',
    }));
    nodes.push(el('div', { class: 'import-enrich-box' }, enrichWrap));

    const backBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm',
      text: '← 返回预览',
      onclick: () => { wiz.step = 2; wiz.error = ''; render(); },
    });
    backBtn.disabled = wiz.busy;

    const commitBtn = el('button', {
      type: 'button',
      class: 'btn btn-primary btn-sm',
      text: wiz.busy ? '正在导入入库…' : (wiz.targetMode === 'create_new' ? '确认导入并打开作品' : '确认追加章节'),
      onclick: handleCommit,
    });
    commitBtn.disabled = wiz.busy;

    nodes.push(el('div', { class: 'btn-group import-footer-actions' }, [
      backBtn,
      el('button', { type: 'button', class: 'btn btn-sm', text: '取消', onclick: closeWizard }),
      commitBtn,
    ]));

    return nodes;
  }

  function render() {
    const header = el('div', { class: 'import-wizard-header' }, [
      el('h3', { text: '📥 外部小说导入向导' }),
      el('button', {
        type: 'button',
        class: 'btn btn-sm',
        text: '✕',
        'aria-label': '关闭',
        onclick: () => { if (!wiz.busy) closeWizard(); },
      }),
    ]);

    const progressNode = wiz.busy
      ? el('div', { class: 'import-progress-bar' }, [
          el('div', { class: 'import-progress-text', text: wiz.busyText || '处理中…' }),
          el('div', { class: 'import-progress-track' }, [
            el('div', {
              class: 'import-progress-fill',
              style: `width:${Math.max(15, Math.min(100, wiz.progressPct || 60))}%`,
            }),
          ]),
        ])
      : null;

    const errorNode = wiz.error
      ? el('div', { class: 'error-banner', role: 'alert', text: wiz.error })
      : null;

    const stepNodes = wiz.step === 1
      ? renderStep1()
      : (wiz.step === 2 ? renderStep2() : renderStep3());

    dialog.replaceChildren(
      ...[header, renderStepper(), progressNode, errorNode, ...stepNodes].filter(Boolean),
    );
  }

  document.body.append(dialog);
  dialog.showModal();
  render();
  return { close: closeWizard };
}
