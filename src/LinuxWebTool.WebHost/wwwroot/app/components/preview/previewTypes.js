// 文件预览类型与模式能力纯函数：按扩展名/二进制状态解析默认模式与可用视图。

const MEDIA_PATTERNS = [
  ['pdf', /\.pdf$/],
  ['image', /\.(png|jpe?g|gif|webp|bmp|ico|svg|avif|heic|tiff|tif)$/],
  ['video', /\.(mp4|webm|mov|m4v|mkv|avi|ogv|m3u8|flv)$/],
  ['audio', /\.(mp3|wav|ogg|flac|m4a|aac|opus)$/],
];

const EXTRA_PATTERNS = [
  ['epub', /\.epub$/],
  ['chm', /\.chm$/],
  ['archive', /\.(zip|tar|tgz|tar\.gz)$/],
  ['csv', /\.(csv|tsv)$/],
  ['html', /\.(html|htm)$/],
  ['docx', /\.(docx|doc)$/],
  ['excel', /\.(xlsx|xls|ods)$/],
  ['pptx', /\.(pptx|ppt)$/],
];

const CODE_PATTERN = /\.(c|h|cc|cpp|cxx|cs|csx|cake|js|mjs|cjs|jsx|ts|tsx|mts|cts|py|go|rs|java|kt|kts|swift|php|rb|sh|bash|zsh|ps1|psm1|bat|cmd|yaml|yml|xml|html|htm|css|scss|less|ini|conf|cfg|properties|toml|sql|graphql|proto|vue|lua|pl|r|dart)$/;

export const PREVIEW_MODE_LABELS = {
  auto: '自动',
  code: '代码编辑器',
  text: '纯文本',
  reader: '阅读模式',
  markdown: 'Markdown',
  json: 'JSON',
  csv: '表格预览',
  html: '网页预览',
  docx: 'Word 文档',
  excel: 'Excel 表格',
  pptx: 'PPT 演示',
  epub: 'EPUB 阅读',
  chm: 'CHM 文档',
  archive: '压缩包清单',
  media: '媒体预览',
  hex: '十六进制',
};

export const MODE_LABELS = PREVIEW_MODE_LABELS;

function baseName(value) {
  const raw = String(value ?? '');
  const parts = raw.split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

function normalizeInput(input, options = {}) {
  if (input && typeof input === 'object') {
    const fileName = String(input.fileName ?? input.name ?? baseName(input.path ?? input.filePath ?? '') ?? '');
    return {
      fileName,
      binary: Boolean(input.binary ?? input.isBinary ?? options.binary ?? options.isBinary ?? false),
    };
  }
  const source = typeof options === 'string'
    ? options
    : (options && typeof options === 'object' ? options : {});
  const text = String(input ?? '');
  return {
    fileName: baseName(text),
    binary: Boolean(source.binary ?? source.isBinary ?? false),
  };
}

/** 解析媒体大类；非媒体返回空字符串。 */
export function mediaKindOf(name) {
  const lower = String(name ?? '').toLowerCase();
  for (const [kind, pattern] of MEDIA_PATTERNS) {
    if (pattern.test(lower)) return kind;
  }
  return '';
}

/** 解析扩展格式大类（epub/archive/csv）；非扩展格式返回空字符串。 */
export function extraFormatKindOf(name) {
  const lower = String(name ?? '').toLowerCase();
  for (const [kind, pattern] of EXTRA_PATTERNS) {
    if (pattern.test(lower)) return kind;
  }
  return '';
}

/** 是否为可交给代码编辑器/语法高亮处理的代码文件。 */
export function isCodeFile(name) {
  const lower = baseName(name).toLowerCase();
  if (!lower) return false;
  if (lower === 'dockerfile' || lower === 'makefile') return true;
  return CODE_PATTERN.test(lower);
}

/** 读取文件内容时映射到后端 mode 参数。 */
export function requestModeFor(targetMode) {
  if (targetMode === 'hex') return 'hex';
  if (targetMode === 'text') return 'text';
  return 'auto';
}

/** 自动模式解析结果（不考虑用户手动覆盖）。 */
export function autoResolvedModeFor(input, options = {}) {
  const info = normalizeInput(input, options);
  const extra = extraFormatKindOf(info.fileName);
  if (extra) return extra;
  if (info.binary) return 'hex';
  if (mediaKindOf(info.fileName)) return 'media';
  const lower = info.fileName.toLowerCase();
  if (/\.(txt|log)$/.test(lower)) return 'reader';
  if (/\.(md|markdown)$/.test(lower)) return 'markdown';
  if (/\.(json|jsonc)$/.test(lower)) return 'json';
  if (isCodeFile(lower)) return 'code';
  return /\.(csv|tsv)$/.test(lower) ? 'csv' : 'code';
}

function modeLabelFromMode(mode, mediaKind = '') {
  if (mode === 'media') {
    return { image: '图片', video: '视频', pdf: 'PDF', audio: '音频' }[mediaKind] || '媒体';
  }
  return {
    epub: 'EPUB',
    chm: 'CHM',
    archive: '压缩包',
    csv: '表格',
    html: 'HTML',
    docx: 'Word',
    excel: 'Excel',
    pptx: 'PPT',
    reader: '阅读',
    markdown: 'Markdown',
    json: 'JSON',
    code: '代码',
    hex: '十六进制',
    text: '纯文本',
  }[mode] || '文本';
}

/** 自动模式展示标签；也支持直接传入模式名。 */
export function autoModeLabel(input, options = {}) {
  let mode = '';
  let fileName = '';
  let mediaKind = '';
  if (typeof input === 'string' && Object.prototype.hasOwnProperty.call(PREVIEW_MODE_LABELS, input) && !/[./\\]/.test(input)) {
    mode = input === 'auto' ? '' : input;
  } else {
    const info = normalizeInput(input, typeof options === 'string' ? {} : options);
    fileName = info.fileName;
    mediaKind = mediaKindOf(fileName);
    const opts = typeof options === 'string' ? {} : (options && typeof options === 'object' ? options : {});
    mode = String(opts.mode || opts.autoMode || autoResolvedModeFor(input, opts));
    if (!mode || mode === 'auto') mode = autoResolvedModeFor(input, opts);
  }
  if (!mediaKind && fileName) mediaKind = mediaKindOf(fileName);
  return modeLabelFromMode(mode, mediaKind);
}

/** 当前文件可用的打开方式列表（按文件类型过滤无关选项）。 */
export function availableModesFor(input, options = {}) {
  const info = normalizeInput(input, options);
  const lower = info.fileName.toLowerCase();
  const extra = extraFormatKindOf(lower);
  if (extra === 'html') return ['auto', 'html', 'code', 'text', 'reader'];
  if (extra === 'docx') return ['auto', 'docx'];
  if (extra === 'excel') return ['auto', 'excel'];
  if (extra === 'pptx') return ['auto', 'pptx'];
  if (extra === 'epub') return ['auto', 'epub'];
  if (extra === 'chm') return ['auto', 'chm'];
  if (extra === 'archive') return ['auto', 'archive'];
  if (extra === 'csv') return ['auto', 'csv', 'text', 'code'];
  if (info.binary) return ['auto', 'hex', 'text'];
  const media = mediaKindOf(lower);
  if (media === 'pdf') return ['auto', 'media'];
  if (media) return ['auto', 'media', 'hex'];
  if (/\.(md|markdown)$/.test(lower)) return ['auto', 'markdown', 'reader', 'text', 'code'];
  if (/\.(json|jsonc)$/.test(lower)) return ['auto', 'json', 'code', 'text'];
  if (/\.(txt|log)$/.test(lower)) return ['auto', 'reader', 'text'];
  if (isCodeFile(lower)) return ['auto', 'code', 'text', 'reader'];
  return ['auto', 'text', 'reader', 'code', 'hex'];
}
