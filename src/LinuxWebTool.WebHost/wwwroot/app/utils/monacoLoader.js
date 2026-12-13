// Monaco 加载器：负责脚本注入、AMD 配置、Worker 寻址与按需语言分词器注册。
// 只使用 monaco-editor-core（最小编辑器内核，353KB gzip 前约 3.7MB 原始）+ basic-languages
// 的 Monarch 分词器，避免完整包在首次加载时急切拉取 TS/CSS/HTML/JSON 语言服务（额外 7MB+）。
//
// 关键约束（均已实测）：
//  1. 资源必须用绝对 URL：Monaco 的默认 Worker 工厂会在 Blob 内 importScripts，
//     相对路径会按 origin 而非 <base href> 解析，导致 /app/ 前缀丢失。
//  2. loader.js 只能注入一次；重复注入会覆盖全局 define/require。
//  3. 语言分词器按需 require，并做 Promise 记忆，防止并发重复注册。

import { JSON_MONARCH, MONARCH_LANGUAGES } from './monacoLanguages.js';

const VENDOR_BASE = new URL('../vendor/monaco/vs/', import.meta.url).href;
const LOADER_URL = `${VENDOR_BASE}loader.js`;
const WORKER_URL = `${VENDOR_BASE}base/worker/workerMain.js`;

let loaderPromise = null;
let monacoPromise = null;
const languagePromises = new Map();

function injectLoader() {
  if (loaderPromise) return loaderPromise;
  loaderPromise = new Promise((resolve, reject) => {
    if (typeof globalThis.require === 'function' && globalThis.require.config) {
      resolve();
      return;
    }
    const existing = document.querySelector('script[data-lwt-monaco-loader]');
    if (existing) {
      existing.addEventListener('load', () => resolve());
      existing.addEventListener('error', () => reject(new Error('Monaco loader 加载失败')));
      return;
    }
    const script = document.createElement('script');
    script.src = LOADER_URL;
    script.async = true;
    script.dataset.lwtMonacoLoader = '1';
    script.addEventListener('load', () => resolve());
    script.addEventListener('error', () => reject(new Error('Monaco loader 加载失败')));
    document.head.appendChild(script);
  });
  return loaderPromise;
}

function requireAsync(moduleIds) {
  return new Promise((resolve, reject) => {
    globalThis.require(moduleIds, resolve, reject);
  });
}

function registerMonarch(monaco, id, mod) {
  if (!monaco.languages.getLanguages().some((item) => item.id === id)) {
    monaco.languages.register({ id });
  }
  monaco.languages.setMonarchTokensProvider(id, mod.language || JSON_MONARCH);
  if (mod.conf) monaco.languages.setLanguageConfiguration(id, mod.conf);
}

function ensureLanguage(monaco, id) {
  if (languagePromises.has(id)) return languagePromises.get(id);
  const dir = MONARCH_LANGUAGES[id];
  const promise = (async () => {
    if (id === 'json') {
      registerMonarch(monaco, id, { language: JSON_MONARCH });
      return;
    }
    if (!dir) return;
    const mod = await requireAsync([`vs/basic-languages/${dir}/${dir}`]);
    registerMonarch(monaco, id, mod);
  })();
  languagePromises.set(id, promise);
  return promise;
}

/**
 * 加载 Monaco 并返回 monaco 命名空间（幂等）。
 * @returns {Promise<typeof import('monaco-editor')>}
 */
export function loadMonaco() {
  if (monacoPromise) return monacoPromise;
  monacoPromise = (async () => {
    await injectLoader();
    globalThis.require.config({
      paths: { vs: VENDOR_BASE.replace(/\/$/, '') },
      'vs/nls': { availableLanguages: { '*': 'zh-cn' } },
      catchError: true,
    });
    globalThis.MonacoEnvironment = {
      getWorkerUrl() {
        return WORKER_URL;
      },
    };
    await requireAsync(['vs/editor/editor.main']);
    if (!globalThis.monaco) throw new Error('Monaco 初始化失败：全局 monaco 未定义');
    return globalThis.monaco;
  })().catch((error) => {
    monacoPromise = null;
    loaderPromise = null;
    throw error;
  });
  return monacoPromise;
}

/**
 * 确保语言分词器已注册（可重复调用）。
 * @param {typeof import('monaco-editor')} monaco
 * @param {string} languageId
 */
export function ensureLanguageRegistered(monaco, languageId) {
  return ensureLanguage(monaco, languageId || 'plaintext');
}
