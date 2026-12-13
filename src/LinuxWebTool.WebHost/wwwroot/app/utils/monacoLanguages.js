// Monaco 语言注册表：扩展名 → Monaco 语言 ID，以及按需加载的 Monarch 分词器映射。
// 只声明 monaco-editor-core 之外、由 basic-languages 提供的分词器；JSON 没有官方
// Monarch 实现（完整版走语言服务 + worker），因此这里提供一个最小 Monarch 定义。
// 纯数据与纯函数，便于在 Node 中做行为测试（不依赖 DOM）。

/** 扩展名 → Monaco 语言 ID（含点号，小写）。 */
export const LANGUAGE_BY_EXTENSION = {
  '.cs': 'csharp',
  '.csx': 'csharp',
  '.cake': 'csharp',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.php': 'php',
  '.rb': 'ruby',
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.ps1': 'powershell',
  '.psm1': 'powershell',
  '.bat': 'bat',
  '.cmd': 'bat',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.xml': 'xml',
  '.html': 'html',
  '.htm': 'html',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.ini': 'ini',
  '.conf': 'ini',
  '.cfg': 'ini',
  '.properties': 'ini',
  '.toml': 'ini',
  '.sql': 'sql',
  '.dockerfile': 'dockerfile',
  '.json': 'json',
  '.jsonc': 'json',
};

/** Dockerfile 这类无扩展名文件按文件名识别。 */
const LANGUAGE_BY_FILENAME = {
  dockerfile: 'dockerfile',
  'makefile': 'shell',
};

/** 有 Monaco Monarch 分词器的语言 ID → basic-languages 目录名。 */
export const MONARCH_LANGUAGES = {
  bat: 'bat',
  csharp: 'csharp',
  css: 'css',
  dockerfile: 'dockerfile',
  go: 'go',
  html: 'html',
  ini: 'ini',
  java: 'java',
  javascript: 'javascript',
  less: 'less',
  markdown: 'markdown',
  php: 'php',
  powershell: 'powershell',
  python: 'python',
  ruby: 'ruby',
  rust: 'rust',
  scss: 'scss',
  shell: 'shell',
  sql: 'sql',
  typescript: 'typescript',
  xml: 'xml',
  yaml: 'yaml',
};

/** JSON 的最小 Monarch 定义（monaco-editor-core 未内置）。 */
export const JSON_MONARCH = {
  tokenizer: {
    root: [
      [/\s+/, ''],
      [/[{}[\]]/, '@brackets'],
      [/,/, 'delimiter'],
      [/:/, 'delimiter'],
      [/-?\d+(\.\d+)?([eE][+-]?\d+)?/, 'number'],
      [/"([^"\\]|\\.)*"(?=\s*:)/, 'key'],
      [/"([^"\\]|\\.)*"/, 'string'],
      [/\b(?:true|false|null)\b/, 'keyword'],
      [/\/\/.*$/, 'comment'],
    ],
  },
};

/**
 * 由文件路径解析 Monaco 语言 ID；无法识别时返回 'plaintext'。
 * @param {string} path
 * @returns {string}
 */
export function languageForPath(path) {
  if (typeof path !== 'string' || path.length === 0) return 'plaintext';
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const filenameHit = LANGUAGE_BY_FILENAME[name];
  if (filenameHit) return filenameHit;
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'plaintext';
  return LANGUAGE_BY_EXTENSION[name.slice(dot)] || 'plaintext';
}

/**
 * 需要向 Monaco 注册的语言 ID（去重 + 稳定排序，便于测试与缓存）。
 * @returns {string[]}
 */
export function registeredLanguageIds() {
  return Array.from(new Set(['plaintext', ...Object.values(LANGUAGE_BY_EXTENSION)])).sort();
}
