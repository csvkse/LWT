// 图片翻译阅读浮层：经统一请求层调用可配置视觉端点，支持原文/译文对照、语言切换与本地缓存。
import { computed, defineComponent, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { buildAuthorizedUrl, http, readUiStorage, writeUiStorage } from '../../api/client.js';
import { API } from '../../config.js';
import { copyToClipboard } from '../../utils/markdown.js';
import AppIcon from '../AppIcon.js';

export const IMAGE_TRANSLATE_CONFIG_KEY = 'lwt.image.translate.config.v1';
export const IMAGE_TRANSLATE_CACHE_KEY = 'lwt.image.translate.cache.v1';
export const TRANSLATE_LANGUAGES = Object.freeze([
  { value: 'zh', label: '中文' },
  { value: 'en', label: '英文' },
  { value: 'ja', label: '日文' },
]);
export const TRANSLATE_GUIDE = '翻译阅读未配置：请先在「插件中心 → AI 网关助手」配置视觉模型并启用数据面，或在下方填写同源 OpenAI 兼容视觉端点与模型名称；浏览器不会保存任何密钥，图片仅在点击翻译时发送。';
const CACHE_LIMIT = 30;
const THUMB_WIDTH = 1280;

export function normalizeTranslateConfig(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const lang = TRANSLATE_LANGUAGES.some((item) => item.value === value.lang) ? value.lang : 'zh';
  return { endpoint: String(value.endpoint || '').trim(), model: String(value.model || '').trim(), lang };
}
export function isSafeTranslateEndpoint(endpoint) {
  const value = String(endpoint || '').trim();
  if (!value) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    try { return typeof window !== 'undefined' && Boolean(window.location) && new URL(value).origin === window.location.origin; } catch { return false; }
  }
  return value.startsWith('/') && !value.startsWith('//');
}
export function resolveTranslateEndpoint(raw) {
  const value = String(raw || '').trim();
  if (!isSafeTranslateEndpoint(value)) return '';
  if (value.startsWith('/plugins/')) return `/..${value}`;
  if (value.startsWith('/')) return value;
  try { return new URL(value).pathname + new URL(value).search; } catch { return ''; }
}
export function parseTranslationPayload(data) {
  if (!data || typeof data !== 'object') return { source: '', translation: '' };
  if (typeof data.translation === 'string' && data.translation.trim()) {
    return { source: String(data.source || data.fullTextSource || ''), translation: data.translation.trim() };
  }
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  let content = '';
  if (choice) {
    const message = choice.message;
    if (typeof message?.content === 'string') content = message.content;
    else if (Array.isArray(message?.content)) content = message.content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('');
    else if (typeof choice.text === 'string') content = choice.text;
  }
  if (!content && typeof data.result === 'string') content = data.result;
  if (!content && typeof data.content === 'string') content = data.content;
  content = String(content || '').trim();
  if (!content) return { source: '', translation: '' };
  const stripped = content.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    const parsed = JSON.parse(stripped);
    if (parsed && typeof parsed === 'object') {
      const translation = String(parsed.translation || parsed.translated || parsed.fullTextTranslation || '').trim();
      if (translation) return { source: String(parsed.source || parsed.original || parsed.fullTextSource || '').trim(), translation };
    }
  } catch { /* plain text fallback */ }
  return { source: '', translation: stripped };
}
export function buildTranslatePrompt(targetLabel, fileName) {
  return `你是漫画/图片翻译助手。请识别图片中的文字并翻译为${targetLabel}。只返回 JSON：{"source":"原文","translation":"译文"}，保留换行；无法识别时返回空字符串。文件名：${fileName || '未命名图片'}。`;
}
export function translateCacheKey(target, filePath, lang, model, endpoint) {
  return `${target || 'container'}|${filePath}|${lang}|${model}|${endpoint}`;
}
export function readCachedTranslation(key) {
  const cache = readUiStorage(IMAGE_TRANSLATE_CACHE_KEY, null);
  const hit = cache && typeof cache === 'object' ? cache[key] : null;
  if (!hit || typeof hit !== 'object') return null;
  return { source: String(hit.source || ''), translation: String(hit.translation || ''), updatedAt: Number(hit.updatedAt) || 0 };
}
export function writeCachedTranslation(key, payload) {
  const raw = readUiStorage(IMAGE_TRANSLATE_CACHE_KEY, null);
  const cache = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  cache[key] = { source: String(payload.source || ''), translation: String(payload.translation || ''), updatedAt: Date.now() };
  const trimmed = Object.fromEntries(Object.entries(cache).sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0)).slice(0, CACHE_LIMIT));
  writeUiStorage(IMAGE_TRANSLATE_CACHE_KEY, trimmed);
  return cache[key];
}
export function imageToDataUrl(src, maxEdge = 1400) {
  if (!src) return Promise.resolve('');
  if (/^data:image\//i.test(String(src))) return Promise.resolve(String(src));
  return new Promise((resolve) => {
    try {
      if (typeof document === 'undefined' || typeof Image !== 'function') { resolve(''); return; }
      const image = new Image();
      let settled = false;
      const done = (value) => { if (!settled) { settled = true; resolve(String(value || '')); } };
      image.onload = () => {
        try {
          const width = Number(image.naturalWidth || image.width) || 0;
          const height = Number(image.naturalHeight || image.height) || 0;
          if (!width || !height) { done(''); return; }
          const scale = Math.min(1, maxEdge / Math.max(width, height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(width * scale));
          canvas.height = Math.max(1, Math.round(height * scale));
          const ctx = canvas.getContext && canvas.getContext('2d');
          if (!ctx || typeof ctx.drawImage !== 'function') { done(''); return; }
          ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
          done(typeof canvas.toDataURL === 'function' ? canvas.toDataURL('image/jpeg', 0.86) : '');
        } catch { done(''); }
      };
      image.onerror = () => done('');
      image.src = src;
    } catch { resolve(''); }
  });
}

export default defineComponent({
  name: 'ImageTranslateOverlay',
  components: { AppIcon },
  props: {
    filePath: { type: String, default: '' },
    fileName: { type: String, default: '' },
    target: { type: String, default: 'container' },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const languages = TRANSLATE_LANGUAGES;
    const stored = normalizeTranslateConfig(readUiStorage(IMAGE_TRANSLATE_CONFIG_KEY, null));
    const config = ref(stored), lang = ref(stored.lang), loading = ref(false), error = ref(''), result = ref(null), copied = ref(false);
    const form = reactive({ endpoint: stored.endpoint, model: stored.model });
    const editing = ref(!stored.endpoint || !stored.model);
    let requestSeq = 0;
    const resolvedEndpoint = computed(() => resolveTranslateEndpoint(config.value.endpoint));
    const configured = computed(() => Boolean(resolvedEndpoint.value && config.value.model));
    const needsConfig = computed(() => !configured.value);
    const cacheKey = (cfg = config.value, endpoint = resolvedEndpoint.value) => translateCacheKey(props.target, props.filePath, lang.value, cfg.model, endpoint);
    function loadCached() {
      result.value = configured.value ? (() => { const hit = readCachedTranslation(cacheKey()); return hit ? { ...hit, cached: true } : null; })() : null;
    }
    function reloadForPageOrLang() { error.value = ''; copied.value = false; loadCached(); }
    function saveConfig() {
      const next = normalizeTranslateConfig({ endpoint: form.endpoint, model: form.model, lang: lang.value });
      if (next.endpoint && !resolveTranslateEndpoint(next.endpoint)) {
        error.value = '翻译端点必须是同源路径（以 / 开头，例如 /plugins/ai-gateway/v1/chat/completions），不会向第三方域名发送登录凭据。';
        return;
      }
      config.value = next;
      writeUiStorage(IMAGE_TRANSLATE_CONFIG_KEY, next);
      editing.value = !configured.value;
      error.value = configured.value ? '' : TRANSLATE_GUIDE;
      loadCached();
    }
    function onLangChange() {
      config.value = normalizeTranslateConfig({ ...config.value, lang: lang.value });
      writeUiStorage(IMAGE_TRANSLATE_CONFIG_KEY, config.value);
      reloadForPageOrLang();
    }
    async function copyGuide() {
      try { copied.value = Boolean(await copyToClipboard(`${TRANSLATE_GUIDE}\n端点示例：/plugins/ai-gateway/v1/chat/completions\n模型名称：vision-alias`)); } catch { copied.value = false; }
    }
    async function translate(force = false) {
      if (loading.value) return;
      if (!configured.value) { editing.value = true; error.value = TRANSLATE_GUIDE; result.value = null; return; }
      const key = cacheKey();
      if (!force) {
        const hit = readCachedTranslation(key);
        if (hit) { result.value = { ...hit, cached: true }; error.value = ''; return; }
      }
      const seq = ++requestSeq;
      loading.value = true;
      error.value = '';
      try {
        const sourceUrl = buildAuthorizedUrl(API.files.thumbnail, { path: props.filePath, target: props.target || 'container', w: THUMB_WIDTH });
        const dataUrl = await imageToDataUrl(sourceUrl);
        if (seq !== requestSeq) return;
        if (!dataUrl) { error.value = '无法读取当前图片数据用于翻译，请确认图片可正常预览后重试。'; return; }
        const label = languages.find((item) => item.value === lang.value)?.label || '中文';
        const response = await http(resolvedEndpoint.value, {
          method: 'POST',
          timeoutMs: 60000,
          suppressErrorToast: true,
          body: {
            model: config.value.model,
            temperature: 0.1,
            messages: [{ role: 'user', content: [{ type: 'text', text: buildTranslatePrompt(label, props.fileName) }, { type: 'image_url', image_url: { url: dataUrl } }] }],
          },
        });
        if (seq !== requestSeq) return;
        if (!response?.ok) {
          const status = Number(response?.status) || 0;
          if (status === 404) error.value = `翻译端点未就绪（404）。${TRANSLATE_GUIDE}`;
          else if (status === 502 || status === 503) error.value = 'AI 网关数据面未启用或模型未配置，请检查网关状态后重试。';
          else error.value = response?.message || '翻译服务请求失败，请检查端点与模型配置。';
          return;
        }
        const parsed = parseTranslationPayload(response.data);
        if (!parsed.translation) { error.value = '模型未返回可用译文，请确认已配置支持图片输入的视觉模型。'; return; }
        result.value = { ...parsed, cached: false };
        writeCachedTranslation(key, parsed);
      } catch (cause) {
        if (seq === requestSeq) error.value = String(cause?.message || '翻译请求失败，请检查网络或端点配置。');
      } finally {
        if (seq === requestSeq) loading.value = false;
      }
    }
    watch(() => props.filePath, () => reloadForPageOrLang());
    onBeforeUnmount(() => { requestSeq += 1; });
    return { languages, config, form, lang, editing, loading, error, result, copied, configured, needsConfig, hint: TRANSLATE_GUIDE, saveConfig, onLangChange, copyGuide, translate, reloadForPageOrLang };
  },
  template: `
    <div class="absolute inset-x-0 bottom-0 z-30 flex max-h-[72%] flex-col gap-2 overflow-y-auto rounded-t-lg border-t border-line-subtle bg-surface-2/95 p-3 shadow-lg backdrop-blur sm:inset-y-0 sm:left-auto sm:right-0 sm:max-h-none sm:w-80 sm:rounded-none sm:rounded-l-lg sm:border-l sm:border-t-0" style="padding-bottom: calc(0.75rem + env(safe-area-inset-bottom, 0px));" data-testid="image-translate-overlay" role="dialog" aria-modal="false" aria-label="图片翻译阅读">
      <div class="flex shrink-0 items-center justify-between gap-2">
        <div class="min-w-0">
          <h4 class="truncate font-display text-sm text-fg-primary">翻译阅读</h4>
          <p class="truncate text-xs text-fg-muted">{{ fileName || '当前图片' }}</p>
        </div>
        <button type="button" class="btn btn-xs hit-target preview-icon-btn shrink-0" aria-label="关闭翻译阅读" title="关闭翻译阅读" @click="$emit('close')"><AppIcon name="close" :size="16" /></button>
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        <select v-model="lang" class="input hit-target min-w-0 flex-1" aria-label="目标语言" @change="onLangChange()"><option v-for="item in languages" :key="item.value" :value="item.value">{{ item.label }}</option></select>
        <button type="button" class="btn btn-primary btn-xs hit-target shrink-0" data-testid="image-translate-run" :disabled="loading" @click="translate(false)"><AppIcon name="refresh" :size="14" /><span>{{ loading ? '翻译中…' : '翻译当前页' }}</span></button>
      </div>
      <div v-if="needsConfig" class="rounded border border-line-subtle bg-surface-1 p-2.5 text-xs leading-relaxed text-fg-secondary" data-testid="image-translate-config-hint">
        <p>{{ hint }}</p>
        <button type="button" class="btn btn-xs hit-target mt-2" data-testid="image-translate-copy-hint" @click="copyGuide()"><AppIcon name="copy" :size="13" /><span>{{ copied ? '已复制' : '复制配置提示' }}</span></button>
      </div>
      <form v-if="editing || needsConfig" class="flex flex-col gap-1.5 rounded border border-line-subtle bg-surface-1 p-2.5 text-xs" @submit.prevent="saveConfig()">
        <label class="flex flex-col gap-1 text-fg-muted">翻译端点（同源路径）<input v-model.trim="form.endpoint" type="text" class="input hit-target w-full" placeholder="/plugins/ai-gateway/v1/chat/completions" autocomplete="off" spellcheck="false" data-testid="image-translate-endpoint" /></label>
        <label class="flex flex-col gap-1 text-fg-muted">视觉模型名称<input v-model.trim="form.model" type="text" class="input hit-target w-full" placeholder="vision-alias" autocomplete="off" spellcheck="false" data-testid="image-translate-model" /></label>
        <p class="text-fg-muted">浏览器不保存密钥；经统一请求层发送，仅点击翻译时上传当前图片。</p>
        <div class="flex gap-1.5">
          <button type="submit" class="btn btn-primary btn-xs hit-target" data-testid="image-translate-save">保存配置</button>
          <button v-if="configured" type="button" class="btn btn-xs hit-target" @click="editing = false">取消</button>
        </div>
      </form>
      <p v-if="error" class="rounded border border-warning/40 bg-surface-1 p-2 text-xs text-warning" role="alert" data-testid="image-translate-error">{{ error }}</p>
      <p v-if="!result && !error && configured" class="text-xs text-fg-muted">点击「翻译当前页」识别并翻译当前图片，结果按语言缓存。</p>
      <div v-if="result" class="flex flex-col gap-2" data-testid="image-translate-result">
        <div class="rounded border border-line-subtle bg-surface-1 p-2.5">
          <div class="mb-1 flex items-center justify-between gap-2 text-xs text-fg-muted"><span>原文</span><span v-if="result.cached">缓存</span></div>
          <p class="whitespace-pre-wrap break-words text-sm text-fg-primary" data-testid="image-translate-source">{{ result.source || '（模型未返回原文）' }}</p>
        </div>
        <div class="rounded border border-action/30 bg-surface-1 p-2.5">
          <div class="mb-1 text-xs text-fg-muted">译文</div>
          <p class="whitespace-pre-wrap break-words text-sm text-fg-primary" data-testid="image-translate-translation">{{ result.translation }}</p>
        </div>
        <button v-if="configured" type="button" class="btn btn-xs hit-target self-start" :disabled="loading" @click="translate(true)"><AppIcon name="refresh" :size="13" /><span>重新翻译</span></button>
      </div>
      <button v-if="configured && !editing && !needsConfig" type="button" class="btn btn-xs hit-target self-start" data-testid="image-translate-edit" @click="editing = true"><AppIcon name="settings" :size="13" /><span>修改端点配置</span></button>
    </div>
  `,
});
