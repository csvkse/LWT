import { resolvePluginCapabilities } from './pluginCapabilities.js';

const DEFAULT_CONCURRENCY = 6;

export const PLUGIN_BATCH_EXTRA_OPTIONS = Object.freeze([
  { key: 'enableAutoStart', label: '开启开机自启' },
  { key: 'disableAutoStart', label: '关闭开机自启' },
  { key: 'favorite', label: '加入收藏' },
  { key: 'unfavorite', label: '取消收藏' },
]);

export const BATCH_ACTION_SPECS = Object.freeze({
  start: {
    label: '批量启动',
    reloadPlugins: true,
    isApplicable: (p, caps) => p.profile === 0 && caps.canStart && p.state !== 2,
    run: (p, ctx) => ctx.http(ctx.API.plugins.start(p.id), { method: 'POST' }),
  },
  stop: {
    label: '批量停止',
    reloadPlugins: true,
    isApplicable: (p) => p.profile === 0 && (p.state === 2 || p.state === 1),
    run: (p, ctx) => ctx.http(ctx.API.plugins.stop(p.id), { method: 'POST' }),
  },
  restart: {
    label: '批量重启',
    reloadPlugins: true,
    isApplicable: (p, caps) => p.profile === 0 && caps.canRestart,
    run: (p, ctx) => ctx.http(ctx.API.plugins.restart(p.id), { method: 'POST' }),
  },
  enableAutoStart: {
    label: '开启自启',
    reloadPlugins: true,
    isApplicable: (p, caps) => p.profile === 0 && caps.canToggleAutoStart && p.autoStart === false,
    run: (p, ctx) => ctx.http(ctx.API.plugins.setAutoStart(p.id, true), { method: 'POST' }),
  },
  disableAutoStart: {
    label: '关闭自启',
    reloadPlugins: true,
    isApplicable: (p, caps) => p.profile === 0 && caps.canToggleAutoStart && p.autoStart !== false,
    run: (p, ctx) => ctx.http(ctx.API.plugins.setAutoStart(p.id, false), { method: 'POST' }),
  },
  favorite: {
    label: '加入收藏',
    reloadPlugins: false,
    isApplicable: (p, _caps, ctx) => !ctx.prefsMap?.[p.id]?.isFavorite,
    run: (p, ctx) => ctx.updatePluginPreference(p.id, { isFavorite: true }),
  },
  unfavorite: {
    label: '取消收藏',
    reloadPlugins: false,
    isApplicable: (p, _caps, ctx) => Boolean(ctx.prefsMap?.[p.id]?.isFavorite),
    run: (p, ctx) => ctx.updatePluginPreference(p.id, { isFavorite: false }),
  },
});

export async function executePluginBatchAction(actionKey, selectedPlugins, ctx = {}) {
  const spec = BATCH_ACTION_SPECS[actionKey];
  if (!spec) {
    return {
      ok: false,
      label: actionKey,
      succeeded: 0,
      skipped: 0,
      failed: 0,
      failedIds: [],
      reloadPlugins: false,
      error: '未知的批量操作',
    };
  }

  const list = Array.isArray(selectedPlugins) ? selectedPlugins.filter((p) => p && p.id) : [];
  const targets = [];
  let skipped = 0;

  for (const plugin of list) {
    const archived = typeof ctx.isArchived === 'function' ? Boolean(ctx.isArchived(plugin.id)) : false;
    const caps = resolvePluginCapabilities(plugin, { archived });
    if (spec.isApplicable(plugin, caps, ctx)) {
      targets.push(plugin);
    } else {
      skipped += 1;
    }
  }

  let succeeded = 0;
  const failedIds = [];
  const concurrency = Math.max(1, Math.min(ctx.concurrency || DEFAULT_CONCURRENCY, targets.length || 1));
  let cursor = 0;

  async function worker() {
    while (cursor < targets.length) {
      const plugin = targets[cursor++];
      try {
        const res = await spec.run(plugin, ctx);
        if (res && res.ok === false) {
          failedIds.push(plugin.id);
        } else {
          succeeded += 1;
        }
      } catch {
        failedIds.push(plugin.id);
      }
    }
  }

  if (targets.length > 0) {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }

  return {
    ok: failedIds.length === 0,
    label: spec.label,
    succeeded,
    skipped,
    failed: failedIds.length,
    failedIds,
    reloadPlugins: Boolean(spec.reloadPlugins && succeeded > 0),
  };
}
