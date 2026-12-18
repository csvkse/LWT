// 工作台增强偏好模型：默认值、白名单与归一化（前后端同步与本地存储共用）。
import { WORKBENCH_COLOR_PRESETS, DEFAULT_COLOR_PRESET } from './workbenchColor.js';

export { DEFAULT_COLOR_PRESET };

export const WORKBENCH_PREFS_KEY = 'lwt_workbench_enhancer_v1';

export const SCROLLBAR_OPTIONS = [
  { value: 'auto', label: '自动', desc: '按来源自动选择安全默认' },
  { value: 'lwt-dark', label: 'LWT 暗色', desc: '8px 细滚动条 + 暗色色彩方案' },
  { value: 'lwt-minimal', label: '极简细条', desc: '6px 悬浮感滚动条' },
  { value: 'native-dark', label: '原生暗色', desc: '仅 color-scheme，零宽度侵入' },
  { value: 'off', label: '原生还原', desc: '卸载全部滚动条注入' },
];

export const ENHANCER_ATOMS = [
  { id: 'layout:safe-area', label: '安全区兜底', kind: 'css', desc: '移动端 env(safe-area-inset-*) 底部留白' },
  { id: 'layout:compact', label: '紧凑密度', kind: 'css', desc: '缩减字号与控件间距' },
  { id: 'behavior:hotkey-bridge', label: '快捷键桥接', kind: 'js', desc: 'Ctrl+K / Escape 透传宿主' },
  { id: 'behavior:mobile-viewport', label: '移动视口同步', kind: 'js', desc: 'visualViewport 软键盘高度同步' },
];

export const ATOM_IDS = new Set(ENHANCER_ATOMS.map((a) => a.id));
export const SCROLLBAR_VALUES = new Set(SCROLLBAR_OPTIONS.map((o) => o.value));
export const COLOR_PRESET_VALUES = new Set(WORKBENCH_COLOR_PRESETS.map((p) => p.value));

export function normalizeColorPreset(value) {
  const key = String(value || '');
  return COLOR_PRESET_VALUES.has(key) ? key : DEFAULT_COLOR_PRESET;
}

export function normalizePluginPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  const out = { ...patch };
  out.colorPreset = normalizeColorPreset(out.colorPreset);
  if (out.scrollbar !== undefined && !SCROLLBAR_VALUES.has(out.scrollbar)) out.scrollbar = 'auto';
  if (Array.isArray(out.enhancers)) out.enhancers = out.enhancers.filter((id) => ATOM_IDS.has(id));
  for (const key of ['customCss', 'customHtml', 'customJs']) {
    if (out[key] !== undefined && typeof out[key] !== 'string') out[key] = '';
  }
  if (out.trustPluginCustomScripts !== undefined) out.trustPluginCustomScripts = out.trustPluginCustomScripts === true;
  return out;
}

export function normalizeProfile(profile) {
  if (!profile || typeof profile !== 'object' || !profile.id) return null;
  const text = (v) => (typeof v === 'string' ? v : '');
  return {
    id: String(profile.id),
    name: String(profile.name || '未命名方案'),
    scope: profile.scope === 'plugin' ? 'plugin' : 'global',
    matchPlugins: Array.isArray(profile.matchPlugins) && profile.matchPlugins.length
      ? profile.matchPlugins.map(String) : ['*'],
    scrollbar: SCROLLBAR_VALUES.has(profile.scrollbar) ? profile.scrollbar : 'auto',
    enhancers: Array.isArray(profile.enhancers) ? profile.enhancers.filter((id) => ATOM_IDS.has(id)) : [],
    customCss: text(profile.customCss),
    customHtml: text(profile.customHtml),
    customJs: text(profile.customJs),
    enabled: profile.enabled !== false,
  };
}

export function normalizePrefs(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const perPlugin = {};
  for (const [pluginId, patch] of Object.entries(source.perPluginWorkbench || {})) {
    const normalized = normalizePluginPatch(patch);
    if (Object.keys(normalized).length) perPlugin[pluginId] = normalized;
  }
  return {
    workbenchProfiles: (Array.isArray(source.workbenchProfiles) ? source.workbenchProfiles : [])
      .map(normalizeProfile).filter(Boolean),
    activeGlobalWorkbenchProfileId: typeof source.activeGlobalWorkbenchProfileId === 'string'
      ? source.activeGlobalWorkbenchProfileId : 'auto',
    perPluginWorkbench: perPlugin,
  };
}
