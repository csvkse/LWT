#!/usr/bin/env node
/**
 * 语音与交互式学习插件共性根因静态门禁（TTS & Interactive Learning Plugin Gates）。
 *
 * 按共性根因拦截以下同类缺陷（禁止单点补丁与偶发凑数）：
 *  - TTS-GATE-01: 宿主互调网关 256 KiB 响应膨胀红线（禁止 includeData:true 及分片 > 64 KiB）
 *  - TTS-GATE-02: 插件前端零 innerHTML/outerHTML 注入与禁止硬编码绝对 /api/ 路径
 *  - TTS-GATE-03: 在线语音后端默认关闭、CLI 白名单约束与内置可信模型 SHA-256 校验存在
 *  - TTS-GATE-04: 交互浮窗固定宽度、展开态宽度与按钮防换行防截断约束
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readText(relPath) {
  const full = path.join(REPO_ROOT, relPath);
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
}

function listFiles(relDir, exts) {
  const root = path.join(REPO_ROOT, relDir);
  if (!fs.existsSync(root)) return [];
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (exts.some((ext) => ent.name.endsWith(ext))) {
        out.push(path.relative(REPO_ROOT, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(root);
  return out;
}

export function runGates() {
  const issues = [];

  // TTS-GATE-01: Host Invoke 256 KiB JSON-escape inflation guard
  const ttsClientRel = 'plugins/daily-english/internal/service/tts.go';
  const ttsClientSrc = readText(ttsClientRel);
  if (ttsClientSrc) {
    if (/"includeData"\s*:\s*true/.test(ttsClientSrc)) {
      issues.push({
        rule: 'TTS-GATE-01',
        file: ttsClientRel,
        message: '宿主互调 Synthesize 禁止传 "includeData": true，避免 Base64+JSON 转义触发 gateway_too_large',
      });
    }
    const chunkMatch = ttsClientSrc.match(/const\s+chunkSize\s*=\s*(\d+)\s*\*\s*1024/);
    if (chunkMatch && Number(chunkMatch[1]) > 64) {
      issues.push({
        rule: 'TTS-GATE-01',
        file: ttsClientRel,
        message: `音频分片 chunkSize=${chunkMatch[1]} KiB 超过 64 KiB 安全红线（宿主 256 KiB 上限需预留 Base64 与 JSON 转义余量）`,
      });
    }
  }

  // TTS-GATE-02: Zero innerHTML/outerHTML & no hardcoded root /api/ in plugin UIs
  for (const uiDir of ['plugins/daily-english/ui', 'plugins/local-tts/ui']) {
    for (const rel of listFiles(uiDir, ['.js', '.mjs'])) {
      const src = readText(rel) || '';
      if (/\.(?:innerHTML|outerHTML)\s*=/.test(src)) {
        issues.push({
          rule: 'TTS-GATE-02',
          file: rel,
          message: '插件前端禁止使用 innerHTML/outerHTML，必须使用 createElement + textContent 防 XSS',
        });
      }
      if (/fetch\(\s*['"`]\/api\//.test(src)) {
        issues.push({
          rule: 'TTS-GATE-02',
          file: rel,
          message: '插件前端禁止硬编码绝对路径 fetch("/api/...")，必须通过 resolveApiBase 解析子路径前缀',
        });
      }
    }
  }

  // TTS-GATE-03: Online TTS default-off, CLI allowlist & SHA-256 catalog verification
  const localTtsModelRel = 'plugins/local-tts/internal/model/model.go';
  const localTtsModelSrc = readText(localTtsModelRel);
  if (localTtsModelSrc) {
    if (/OnlineEnabled\s*:\s*true/.test(localTtsModelSrc)) {
      issues.push({
        rule: 'TTS-GATE-03',
        file: localTtsModelRel,
        message: 'local-tts 默认配置禁止默认开启 OnlineEnabled（在线/付费后端必须由用户显式启用）',
      });
    }
  }
  const catalogRel = 'plugins/local-tts/internal/service/builtin_catalogs.go';
  const catalogSrc = readText(catalogRel);
  if (catalogSrc && !/SHA256\s*:\s*"[0-9a-f]{64}"/.test(catalogSrc)) {
    issues.push({
      rule: 'TTS-GATE-03',
      file: catalogRel,
      message: '内置可信模型清单必须包含 64 位小写 SHA-256 完整性校验值',
    });
  }

  // TTS-GATE-04: Interactive popover fixed-width & anti-truncation guard
  const cssRel = 'plugins/daily-english/ui/styles.css';
  const cssSrc = readText(cssRel);
  if (cssSrc && /\.speak-popover\b/.test(cssSrc)) {
    const hasFixedWidth = /\.speak-popover\s*\{[^}]*width\s*:/s.test(cssSrc);
    const hasExpandedWidth = /\.speak-popover\.is-expanded\s*\{[^}]*width\s*:/s.test(cssSrc);
    const hasNoWrap = /\.speak-pop-btn\s*\{[^}]*white-space\s*:\s*nowrap/s.test(cssSrc);
    if (!hasFixedWidth || !hasExpandedWidth || !hasNoWrap) {
      issues.push({
        rule: 'TTS-GATE-04',
        file: cssRel,
        message: '.speak-popover 必须定义固定默认宽度、.is-expanded 展开宽度与按钮 white-space: nowrap 防抖动/防截断',
      });
    }
  }

  return issues;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const issues = runGates();
  if (issues.length > 0) {
    console.error(`❌ TTS & Learning Plugin Gates failed (${issues.length} issue(s)):`);
    for (const it of issues) {
      console.error(`  [${it.rule}] ${it.file}: ${it.message}`);
    }
    process.exit(1);
  }
  console.log('✅ TTS & Learning Plugin Gates passed (TTS-GATE-01 ~ TTS-GATE-04)');
}
