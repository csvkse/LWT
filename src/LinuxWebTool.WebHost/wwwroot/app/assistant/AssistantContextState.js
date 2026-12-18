// 上下文用量、用量徽章与历史摘要的纯展示模型（零 Vue 依赖，可供面板与单测复用）。
import { formatDuration } from './AssistantCardState.js';

function toNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

export function formatTokenCount(value) {
  const num = toNumber(value, 0);
  if (num <= 0) return '0';
  if (num < 1000) return String(Math.round(num));
  if (num < 1000000) {
    const k = num / 1000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}k`;
  }
  return `${Number((num / 1000000).toFixed(1))}M`;
}

export function normalizeContextUsage(payload = {}) {
  const raw = payload && typeof payload === 'object' ? payload : {};
  const contextWindow = toNumber(raw.contextWindow, 0);
  const estimatedTokens = toNumber(raw.estimatedTokens ?? raw.tokensAfter, 0);
  const thresholdTokens = toNumber(raw.thresholdTokens, contextWindow > 0 ? Math.round(contextWindow * 0.8) : 0);
  let thresholdPct = toNumber(raw.autoCompactThresholdPct ?? raw.thresholdPct, 0);
  if (!thresholdPct && contextWindow > 0 && thresholdTokens > 0) thresholdPct = Math.round((thresholdTokens / contextWindow) * 100);
  if (!thresholdPct) thresholdPct = 80;
  const computedPct = contextWindow > 0 ? (estimatedTokens / contextWindow) * 100 : 0;
  return {
    estimatedTokens,
    promptTokens: toNumber(raw.promptTokens, 0),
    completionTokens: toNumber(raw.completionTokens, 0),
    contextWindow,
    thresholdTokens,
    thresholdPct,
    usagePct: toNumber(raw.usagePct, computedPct),
    autoCompactEnabled: raw.autoCompactEnabled === undefined ? null : Boolean(raw.autoCompactEnabled),
    compactStrategy: String(raw.compactStrategy || raw.strategy || ''),
    keepRecentTurns: toNumber(raw.keepRecentTurns, 0),
    lastCompactedAt: String(raw.lastCompactedAt || raw.compactedAt || ''),
    summaryId: String(raw.summaryId || ''),
    state: String(raw.state || ''),
  };
}

export function contextUsagePercent(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const window = toNumber(usage.contextWindow, 0);
  let pct = Number(usage.usagePct);
  if (!Number.isFinite(pct)) pct = window > 0 ? (toNumber(usage.estimatedTokens, 0) / window) * 100 : 0;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export function contextUsageLabel(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const window = toNumber(usage.contextWindow, 0);
  if (window <= 0) return '';
  return `${formatTokenCount(usage.estimatedTokens)} / ${formatTokenCount(window)} · ${contextUsagePercent(usage)}%`;
}

export function contextTone(usage) {
  if (!usage || typeof usage !== 'object') return 'ok';
  const threshold = toNumber(usage.thresholdPct, 80) || 80;
  const pct = contextUsagePercent(usage);
  if (pct >= threshold) return 'danger';
  if (pct >= Math.max(1, Math.round(threshold * 0.75))) return 'warning';
  return 'ok';
}

export function contextTooltip(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const parts = [`估算 ${formatTokenCount(usage.estimatedTokens)} / 窗口 ${formatTokenCount(usage.contextWindow)} tokens`];
  if (usage.thresholdTokens) parts.push(`自动压缩阈值 ${formatTokenCount(usage.thresholdTokens)} tokens（${usage.thresholdPct}%）`);
  if (usage.compactStrategy) parts.push(`策略 ${usage.compactStrategy}`);
  if (usage.keepRecentTurns) parts.push(`保留最近 ${usage.keepRecentTurns} 轮`);
  if (usage.promptTokens || usage.completionTokens) parts.push(`上轮 输入 ${usage.promptTokens} / 输出 ${usage.completionTokens}`);
  if (usage.lastCompactedAt) parts.push(`最近压缩 ${String(usage.lastCompactedAt).replace('T', ' ')}`);
  return parts.join(' · ');
}

export function usageSummaryText(usage, durationMs) {
  const parts = [];
  const duration = formatDuration(durationMs);
  if (duration) parts.push(`耗时 ${duration}`);
  if (usage && typeof usage === 'object') {
    const prompt = toNumber(usage.promptTokens, 0);
    const completion = toNumber(usage.completionTokens, 0);
    const total = toNumber(usage.totalTokens, 0);
    if (prompt || completion) parts.push(`输入 ${prompt} / 输出 ${completion} tokens`);
    else if (total) parts.push(`共 ${total} tokens`);
  }
  return parts.join(' · ');
}

export function normalizeSummary(payload = {}) {
  const raw = payload && typeof payload === 'object' ? payload : {};
  return {
    summaryId: String(raw.summaryId || ''),
    strategy: String(raw.strategy || ''),
    tokensBefore: toNumber(raw.tokensBefore, 0),
    tokensAfter: toNumber(raw.tokensAfter, 0),
    coveredTurns: toNumber(raw.coveredTurns, 0),
    coveredFromSeq: raw.coveredFromSeq ?? null,
    coveredToSeq: raw.coveredToSeq ?? null,
    createdAt: String(raw.createdAt || raw.ts || ''),
    instructions: String(raw.instructions || ''),
    fallbackFrom: String(raw.fallbackFrom || ''),
    fallbackReason: String(raw.fallbackReason || ''),
    content: String(raw.content ?? raw.summary ?? ''),
  };
}

export function summaryCardTitle(summary) {
  const item = normalizeSummary(summary);
  const strategy = item.strategy || 'trim';
  return `历史摘要 · ${strategy} · ${formatTokenCount(item.tokensBefore)} → ${formatTokenCount(item.tokensAfter)} tokens`;
}

export function summaryCardMeta(summary) {
  const item = normalizeSummary(summary);
  const parts = [];
  if (item.coveredTurns) parts.push(`覆盖 ${item.coveredTurns} 轮`);
  if (item.createdAt) parts.push(String(item.createdAt).replace('T', ' ').replace(/\.\d+Z$/, 'Z'));
  return parts.join(' · ');
}

export function summaryCardBody(summary) {
  const item = normalizeSummary(summary);
  const parts = [];
  if (item.content) parts.push(item.content);
  else parts.push('较早对话已压缩为摘要，最近轮次保留原文。');
  if (item.instructions) parts.push(`压缩指令：${item.instructions}`);
  if (item.fallbackFrom) parts.push(`摘要降级自：${item.fallbackFrom}${item.fallbackReason ? `（${item.fallbackReason}）` : ''}`);
  return parts.join('\n\n');
}
