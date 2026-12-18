// 可组合工作台增强引擎：滚动条模板 + 原子增强器 + 授权自定义资产。
// 网络与存储访问统一走 api/client.js（FE-NO-FETCH / FE-STORAGE）。
import { API } from '../config.js';
import { readEnhancerPrefs, writeEnhancerPrefs, fetchTextAsset } from '../api/client.js';
import {
  WORKBENCH_PREFS_KEY, DEFAULT_COLOR_PRESET, SCROLLBAR_OPTIONS, ENHANCER_ATOMS,
  ATOM_IDS, SCROLLBAR_VALUES, COLOR_PRESET_VALUES,
  normalizeProfile, normalizePluginPatch, normalizePrefs, normalizeColorPreset,
} from './workbenchPrefsModel.js';
import {
  getPendingWorkbenchPatch, markPendingWorkbenchPatch, clearPendingWorkbenchPatch,
  fetchRemoteWorkbenchPatch, saveRemoteWorkbenchPatch,
} from './workbenchRemotePrefs.js';

export { WORKBENCH_PREFS_KEY, DEFAULT_COLOR_PRESET, SCROLLBAR_OPTIONS, ENHANCER_ATOMS } from './workbenchPrefsModel.js';

// 由 config.js 端点派生来源标记，避免出现裸 API 路径字符串（FE-API-OWNERSHIP）。
const ASSET_PATH_MARK = API.plugins.asset('~id~', '~file~').split('~id~')[0];
const ASSET_TEXT_CACHE = new Map();
function loadAssetText(url) {
  if (!url) return Promise.resolve('');
  const key = String(url);
  if (ASSET_TEXT_CACHE.has(key)) return ASSET_TEXT_CACHE.get(key);
  const pending = fetchTextAsset(url).then((text) => {
    if (!text) ASSET_TEXT_CACHE.delete(key);
    return text;
  }).catch(() => {
    ASSET_TEXT_CACHE.delete(key);
    return '';
  });
  ASSET_TEXT_CACHE.set(key, pending);
  return pending;
}

export function loadWorkbenchPrefs() {
  return normalizePrefs(readEnhancerPrefs(WORKBENCH_PREFS_KEY));
}

export function saveWorkbenchPrefs(prefs) {
  const normalized = normalizePrefs(prefs);
  writeEnhancerPrefs(WORKBENCH_PREFS_KEY, normalized);
  return normalized;
}

export function upsertCustomProfile(profile) {
  const prefs = loadWorkbenchPrefs();
  const next = normalizeProfile(profile);
  if (!next) return null;
  const index = prefs.workbenchProfiles.findIndex((item) => item.id === next.id);
  if (index >= 0) prefs.workbenchProfiles[index] = next;
  else prefs.workbenchProfiles.push(next);
  saveWorkbenchPrefs(prefs);
  return next;
}

export function deleteCustomProfile(id) {
  const prefs = loadWorkbenchPrefs();
  prefs.workbenchProfiles = prefs.workbenchProfiles.filter((item) => item.id !== id);
  if (prefs.activeGlobalWorkbenchProfileId === id) prefs.activeGlobalWorkbenchProfileId = 'auto';
  for (const patch of Object.values(prefs.perPluginWorkbench)) {
    if (patch.profileId === id) patch.profileId = 'auto';
  }
  return saveWorkbenchPrefs(prefs);
}

export function setPluginWorkbenchPref(pluginId, patch) {
  const prefs = loadWorkbenchPrefs();
  const key = String(pluginId || '');
  if (!key) return prefs;
  prefs.perPluginWorkbench[key] = normalizePluginPatch({
    ...(prefs.perPluginWorkbench[key] || {}),
    ...(patch || {}),
  });
  const saved = saveWorkbenchPrefs(prefs);
  const nextPatch = saved.perPluginWorkbench[key];
  markPendingWorkbenchPatch(key, nextPatch);
  void saveRemoteWorkbenchPatch(key, nextPatch).then((ok) => {
    if (ok) clearPendingWorkbenchPatch(key);
  });
  return saved;
}

export function readPluginColorPreset(pluginId) {
  const key = String(pluginId || '');
  if (!key) return DEFAULT_COLOR_PRESET;
  const prefs = loadWorkbenchPrefs();
  const patch = prefs.perPluginWorkbench[key] || {};
  return COLOR_PRESET_VALUES.has(patch.colorPreset)
    ? patch.colorPreset : normalizeColorPreset(DEFAULT_COLOR_PRESET);
}

// 启动插件工作台时同步远端偏好：优先推送离线待同步补丁；远端有值则覆盖本地；
// 远端为空且本地有历史偏好时自动迁移上传（本地存储平滑迁移），网络失败保留本地兜底。
export async function syncPluginWorkbenchPrefs(pluginId) {
  const key = String(pluginId || '');
  if (!key) return loadWorkbenchPrefs();
  const pending = getPendingWorkbenchPatch(key);
  if (pending) {
    const pushed = await saveRemoteWorkbenchPatch(key, pending);
    if (pushed) clearPendingWorkbenchPatch(key);
    return loadWorkbenchPrefs();
  }
  const prefs = loadWorkbenchPrefs();
  const remote = await fetchRemoteWorkbenchPatch(key);
  if (!remote.ok) return prefs;
  if (remote.patch) {
    prefs.perPluginWorkbench[key] = normalizePluginPatch({
      ...(prefs.perPluginWorkbench[key] || {}),
      ...remote.patch,
    });
    return saveWorkbenchPrefs(prefs);
  }
  const localPatch = prefs.perPluginWorkbench[key];
  if (localPatch && Object.keys(localPatch).length) {
    const migrated = await saveRemoteWorkbenchPatch(key, localPatch);
    if (!migrated) markPendingWorkbenchPatch(key, localPatch);
  }
  return prefs;
}

const SCROLLBAR_CSS = {
  'lwt-dark': ':root{color-scheme:dark;}\n*{scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.22) transparent;}'
    + '\n::-webkit-scrollbar{width:8px;height:8px;}\n::-webkit-scrollbar-thumb{background:rgba(255,255,255,.22);border-radius:4px;}'
    + '\n::-webkit-scrollbar-thumb:hover{background:rgba(255,255,255,.34);}\n::-webkit-scrollbar-track{background:transparent;}'
    + '\n::-webkit-scrollbar-corner{background:transparent;}',
  'lwt-minimal': ':root{color-scheme:dark;}\n*{scrollbar-width:thin;scrollbar-color:transparent transparent;}'
    + '\n::-webkit-scrollbar{width:6px;height:6px;}\n::-webkit-scrollbar-thumb{background:transparent;border-radius:3px;}'
    + '\n*:hover::-webkit-scrollbar-thumb{background:rgba(255,255,255,.26);}\n::-webkit-scrollbar-track{background:transparent;}',
  'native-dark': ':root{color-scheme:dark;}',
};

const ATOM_CSS = {
  'layout:safe-area': 'body{box-sizing:border-box;padding-bottom:env(safe-area-inset-bottom,0px);}',
  'layout:compact': 'body{font-size:13px;line-height:1.45;}body :where(input,select,textarea,button){font-size:13px;}',
  'behavior:mobile-viewport': 'html{min-height:var(--lwt-viewport-height,100dvh);}',
};

const SANITIZE_RULES = [
  [/@import[^;]*;?/gi, ''],
  [/javascript\s*:/gi, ''],
  [/expression\s*\(/gi, ''],
  [/<\/style/gi, '<\\/style'],
  [/<\/script/gi, '<\\/script'],
];

function sanitizeAsset(text, kind) {
  let out = typeof text === 'string' ? text : '';
  for (const [pattern, replacement] of SANITIZE_RULES) out = out.replace(pattern, replacement);
  if (kind === 'html') out = out.replace(/<script\b[\s\S]*?<\/script\s*>/gi, '');
  return out;
}

function hasOwnScrollbar(doc) {
  const meta = doc.querySelector?.("meta[name='lwt-scrollbar']");
  if (meta && String(meta.getAttribute('content') || '').toLowerCase() === 'off') return true;
  for (const style of Array.from(doc.querySelectorAll('style'))) {
    if ((style.textContent || '').includes('::-webkit-scrollbar')) return true;
  }
  for (const sheet of Array.from(doc.styleSheets || [])) {
    try {
      for (const rule of Array.from(sheet.cssRules || [])) {
        if (String(rule.cssText || '').includes('::-webkit-scrollbar')) return true;
      }
    } catch {
      // 跨域样式表不可读，忽略。
    }
  }
  return false;
}

function upsertStyle(doc, key, css, created) {
  let node = doc.querySelector(`style[data-lwt-enhancer="${key}"]`);
  if (!node) {
    node = doc.createElement('style');
    node.setAttribute('data-lwt-enhancer', key);
    (doc.head || doc.documentElement).appendChild(node);
    created.push(node);
  }
  node.textContent = css;
}

function matchProfile(profile, pluginId) {
  if (!profile || profile.enabled === false) return false;
  const list = profile.matchPlugins.length ? profile.matchPlugins : ['*'];
  return list.includes('*') || list.includes(pluginId);
}

function bindHotkeys(doc, pluginId, cleanups) {
  const view = doc.defaultView || window;
  const onKey = (event) => {
    if (!(event.ctrlKey || event.metaKey) && event.key !== 'Escape') return;
    try {
      view.parent?.postMessage(
        { type: 'LWT_WORKBENCH_HOTKEY', pluginId, key: event.key, ctrl: Boolean(event.ctrlKey || event.metaKey) },
        window.location.origin,
      );
    } catch { /* 宿主不可达时静默 */ }
  };
  doc.addEventListener('keydown', onKey);
  cleanups.push(() => doc.removeEventListener('keydown', onKey));
}

function bindViewport(doc, cleanups) {
  const view = doc.defaultView || window;
  const sync = () => {
    const height = view.visualViewport?.height || view.innerHeight || 0;
    if (height > 0) doc.documentElement.style.setProperty('--lwt-viewport-height', `${Math.round(height)}px`);
  };
  sync();
  const viewport = view.visualViewport;
  viewport?.addEventListener?.('resize', sync);
  view.addEventListener?.('resize', sync);
  cleanups.push(() => {
    viewport?.removeEventListener?.('resize', sync);
    view.removeEventListener?.('resize', sync);
    doc.documentElement.style.removeProperty('--lwt-viewport-height');
  });
}

export async function applyWorkbenchEnhancers(iframe, plugin, iframeUrl) {
  const pluginId = String(plugin?.id || '');
  const created = [];
  const cleanups = [];
  const result = {
    status: 'idle',
    effectiveScrollbar: 'off',
    activeEnhancers: [],
    blockedPluginScripts: [],
    nestedFrames: 0,
    reason: '',
    cleanup: () => {
      for (const fn of cleanups.splice(0)) { try { fn(); } catch { /* ignore */ } }
      for (const node of created.splice(0)) { try { node.remove(); } catch { /* ignore */ } }
    },
  };

  // 守卫 1：同源 iframe 文档访问。
  let doc = null;
  try {
    doc = iframe && iframe.contentDocument ? iframe.contentDocument : null;
  } catch {
    doc = null;
  }
  if (!doc || !doc.documentElement) {
    result.status = 'cross-origin';
    result.reason = '跨域视图，浏览器限制样式注入';
    return result;
  }
  // 尚未完成首次导航（about:blank）时不要给出「已应用」的假象。
  if (!doc.URL || doc.URL === 'about:blank') {
    result.status = 'idle';
    result.reason = '页面尚未加载完成';
    return result;
  }
  // 同源但被 sandbox 去掉 allow-same-origin 时，contentDocument 会退化为空壳。
  if (doc.body === null && doc.readyState === 'loading') {
    result.status = 'idle';
    result.reason = '页面尚未加载完成';
    return result;
  }

  const prefs = loadWorkbenchPrefs();
  const workbench = plugin?.manifest?.ui?.workbench;
  const declared = workbench && typeof workbench === 'object' ? workbench : {};
  const patch = prefs.perPluginWorkbench[pluginId] || {};
  const globalProfile = prefs.workbenchProfiles.find((item) => item.id === prefs.activeGlobalWorkbenchProfileId)
    || prefs.workbenchProfiles.find((item) => matchProfile(item, pluginId))
    || null;
  const pluginProfile = prefs.workbenchProfiles.find((item) => item.id === patch.profileId) || null;

  // 守卫 2：上游自绘滚动条或显式退出。
  const upstreamOwnsScrollbar = hasOwnScrollbar(doc);

  // 四层合并：auto → plugin.json → 全局方案 → 单插件覆写。
  const url = String(iframeUrl || '');
  const autoScrollbar = url.includes(ASSET_PATH_MARK) ? 'lwt-dark' : 'native-dark';
  let scrollbar = 'auto';
  for (const layer of ['auto', declared.scrollbar, globalProfile?.scrollbar, pluginProfile?.scrollbar ?? patch.scrollbar]) {
    if (typeof layer === 'string' && SCROLLBAR_VALUES.has(layer)) scrollbar = layer;
  }
  const explicit = scrollbar !== 'auto';
  const effectiveScrollbar = explicit ? scrollbar : autoScrollbar;
  result.effectiveScrollbar = effectiveScrollbar;

  const enhancerIds = new Set();
  for (const layer of [declared.enhancers, globalProfile?.enhancers, patch.enhancers, pluginProfile?.enhancers]) {
    if (Array.isArray(layer)) for (const id of layer) if (ATOM_IDS.has(id)) enhancerIds.add(id);
  }
  const wantApply = effectiveScrollbar !== 'off' && prefs.activeGlobalWorkbenchProfileId !== 'off';
  // 上游自绘滚动条只应抑制「滚动条 CSS」，不能连带吞掉 L2 原子增强。
  const suppressScrollbar = upstreamOwnsScrollbar && !explicit;
  if (!wantApply && enhancerIds.size === 0) {
    result.status = 'skipped';
    result.reason = '已还原为原生样式';
    return result;
  }
  if (suppressScrollbar && enhancerIds.size === 0) {
    result.status = 'skipped';
    result.reason = '上游页面自绘滚动条，尊重其样式（如需覆盖请显式选择模板）';
    return result;
  }

  const scrollbarCss = wantApply && !suppressScrollbar ? SCROLLBAR_CSS[effectiveScrollbar] : '';
  if (scrollbarCss) upsertStyle(doc, 'scrollbar', scrollbarCss, created);
  const atomTargets = [doc];
  for (const frame of Array.from(doc.querySelectorAll('iframe'))) {
    let nested = null;
    try { nested = frame.contentDocument; } catch { nested = null; }
    // 仅同源子框架可注入；跨域子框架计数后交由 UI 提示。
    if (nested?.documentElement) atomTargets.push(nested);
    else result.nestedFrames += 1;
  }
  for (const id of enhancerIds) {
    // 行为型原子必须先于同名 CSS 分支判定，否则会被 CSS 兜底吞掉。
    if (id === 'behavior:hotkey-bridge') bindHotkeys(doc, pluginId, cleanups);
    else if (id === 'behavior:mobile-viewport') bindViewport(doc, cleanups);
    for (const target of atomTargets) {
      if (ATOM_CSS[id]) upsertStyle(target, id, ATOM_CSS[id], created);
    }
    result.activeEnhancers.push(id);
  }
  // 滚动条生效但原子为 0 时，顶部提示需要能说明「为什么是 0 项」。
  if (!result.activeEnhancers.length) {
    result.reason = scrollbarCss ? '仅应用滚动条模板，未选择增强原子' : '';
  }

  // 守卫 3/4/5：自定义资产来源与脚本信任。
  const trusted = patch.trustPluginCustomScripts === true;
  const [assetCssText, assetHtmlText, assetJsText] = await Promise.all([
    declared.customCssAsset
      ? loadAssetText(API.plugins.asset(pluginId, String(declared.customCssAsset))) : '',
    declared.customHtmlAsset
      ? loadAssetText(API.plugins.asset(pluginId, String(declared.customHtmlAsset))) : '',
    declared.customJsAsset
      ? loadAssetText(API.plugins.asset(pluginId, String(declared.customJsAsset))) : '',
  ]);
  const cssParts = [sanitizeAsset(globalProfile?.customCss, 'css'), sanitizeAsset(patch.customCss, 'css')]
    .filter(Boolean);
  if (declared.customCssAsset) {
    const assetCss = sanitizeAsset(assetCssText, 'css');
    if (assetCss) {
      cssParts.push(assetCss);
      result.activeEnhancers.push('custom:css');
    }
  }
  if (cssParts.length) {
    upsertStyle(doc, 'custom:css', cssParts.join('\n'), created);
    if (!result.activeEnhancers.includes('custom:css')) result.activeEnhancers.push('custom:css');
  }

  const htmlParts = [sanitizeAsset(globalProfile?.customHtml, 'html')].filter(Boolean);
  const assetHtml = declared.customHtmlAsset ? sanitizeAsset(assetHtmlText, 'html') : '';
  const assetJs = declared.customJsAsset ? sanitizeAsset(assetJsText, 'js') : '';
  if (assetHtml || assetJs) {
    if (!trusted) {
      if (assetHtml) result.blockedPluginScripts.push('customHtmlAsset');
      if (assetJs) result.blockedPluginScripts.push('customJsAsset');
    } else if (assetHtml) {
      htmlParts.push(assetHtml);
    }
  }
  if (htmlParts.length) {
    const host = doc.createElement('div');
    host.setAttribute('data-lwt-enhance-html', pluginId || 'global');
    host.innerHTML = htmlParts.join('\n');
    doc.body?.appendChild(host);
    created.push(host);
    if (!result.activeEnhancers.includes('custom:html')) result.activeEnhancers.push('custom:html');
  }

  const jsSources = [sanitizeAsset(globalProfile?.customJs, 'js'), trusted ? assetJs : ''].filter(Boolean);
  for (const source of jsSources) {
    try {
      const runner = new Function('ctx', `'use strict';\n${source}\n`);
      runner({
        plugin,
        window: doc.defaultView,
        document: doc,
        onCleanup: (fn) => { if (typeof fn === 'function') cleanups.push(fn); },
      });
      if (!result.activeEnhancers.includes('custom:js')) result.activeEnhancers.push('custom:js');
    } catch {
      // CSP 或脚本异常：静默降级，不影响页面本体。
    }
  }

  result.status = result.blockedPluginScripts.length ? 'blocked' : 'applied';
  return result;
}
