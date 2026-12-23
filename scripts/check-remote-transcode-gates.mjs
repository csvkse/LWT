#!/usr/bin/env node
/**
 * 远程转码与插件平台共性根因静态门禁（零外部依赖）
 *
 * 覆盖 12 类共性根因（非单点补丁）：
 *   1. RT-AOT-MINIMAL-BODY            — 禁止 Minimal API 路由委托参数使用 [FromBody] JsonObject/JsonNode/JsonElement（防 AOT 启动期崩溃回滚）
 *   2. RT-PLUGIN-MANIFEST-PLACEHOLDER — 全仓扫描 plugins/<id>/plugin.json 占位符白名单（防 {STERAGE} 类拼写错误）
 *   3. RT-PLUGIN-CONFIG-CONTRACT      — 校验 worker.py 读取 LWT_DATA_DIR/LWT_STORAGE_DIR config.json，且后端公开配置接口绝不回传明文 token
 *   4. RT-HW-FALLBACK-AND-SSRF        — 校验 worker.py 具备多平台硬编探测、libx264 自动回退与 allow_hosts 非空门禁
 *   5. RT-NO-REFLECTION-JSON          — 禁止 VideoHlsStreamService.cs / TranscodeQueueService.cs 使用无上下文反射版 JsonSerializer.Serialize（防 AOT 静默回退）
 *   6. RT-HLS-BROWSER-CAPABILITY      — 禁止 canPlayType()==='maybe' 绕过 MSE/hls.js，attachHlsSource 必须先校验 Hls.isSupported()
 *   7. RT-HLS-SESSION-LIFECYCLE       — HLS 会话重建/切轨/跳转前必须 teardown 旧加载器、清空旧 session 与上次跳转计时，并用 epoch 丢弃过期响应
 *   8. RT-HLS-START-POSITION          — HLS 客户端显式 startPosition:0 + liveSyncDurationCount/liveMaxLatencyDurationCount 约束，Worker 从请求起点切片
 *   9. RT-HLS-STATIC-ASSET-PATH       — HLS vendor 资源路径与 app base 一致，HotBundle 必须全量拷贝 wwwroot
 *  10. RT-MEDIA-DIAGNOSTIC-CONTRACT   — 远端转码失败原因与诊断字段在 Worker / WebHost / 前端之间保持完整契约
 *  11. RT-HLS-MANUAL-ONLY            — 禁止未经用户手动触发自动启动 HLS/转码会话，autoFallbackOnStall 默认与归一化恒为 false
 *  12. RT-VP-DIAG-HEIGHT-GUARD        — 播放器浮层诊断面板任意容器高度下不溢出（纵向 Flex + 相对父容器 max-height + 文本区滚动 + 矮屏适配）
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const failures = [];
const passed = [];

function pass(id, detail) {
  passed.push({ id, detail });
}

function fail(id, detail) {
  failures.push({ id, detail });
}

function readText(rel, errs) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) {
    errs.push(`缺少 ${rel}`);
    return null;
  }
  return fs.readFileSync(abs, 'utf8');
}

// Extract a brace-delimited function/method body starting after marker (skipping parameter list `(...)`).
function extractBlock(source, marker) {
  let idx = -1;
  if (marker instanceof RegExp) {
    const m = source.match(marker);
    if (!m || m.index == null) return null;
    idx = m.index;
  } else {
    idx = source.indexOf(marker);
    if (idx < 0) return null;
  }
  // Skip balanced parameter list (...) if present before the function body `{`
  let scanFrom = idx;
  const parenStart = source.indexOf('(', idx);
  const firstBrace = source.indexOf('{', idx);
  if (parenStart >= 0 && (firstBrace < 0 || parenStart < firstBrace)) {
    let pDepth = 0;
    let pQuote = null;
    let pEsc = false;
    for (let i = parenStart; i < source.length; i += 1) {
      const c = source[i];
      if (pQuote) {
        if (pEsc) { pEsc = false; continue; }
        if (c === '\\') { pEsc = true; continue; }
        if (c === pQuote) pQuote = null;
        continue;
      }
      if (c === '"' || c === "'" || c === '`') { pQuote = c; continue; }
      if (c === '(') pDepth += 1;
      else if (c === ')') {
        pDepth -= 1;
        if (pDepth === 0) { scanFrom = i + 1; break; }
      }
    }
  }
  const brace = source.indexOf('{', scanFrom);
  if (brace < 0) return null;
  let depth = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  let escaped = false;
  for (let i = brace; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') { blockComment = false; i += 1; }
      continue;
    }
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') { lineComment = true; i += 1; continue; }
    if (ch === '/' && next === '*') { blockComment = true; i += 1; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(brace, i + 1);
    }
  }
  return null;
}

function extractPythonFunction(source, name) {
  const re = new RegExp(`^([ \\t]*)def ${name}\\b[^\\n]*\\n`, 'm');
  const match = re.exec(source);
  if (!match) return null;
  const indent = match[1].length;
  const lines = source.slice(match.index + match[0].length).split(/\r?\n/);
  const out = [match[0]];
  for (const line of lines) {
    if (line.trim()) {
      const own = (line.match(/^[ \t]*/) || [''])[0].length;
      if (own <= indent) break;
    }
    out.push(line);
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Gate 1: RT-AOT-MINIMAL-BODY
// ---------------------------------------------------------------------------
{
  const mapperPath = path.join(ROOT, 'src/LinuxWebTool.WebHost/MinimalApi/EndpointsMapper.g.cs');
  if (!fs.existsSync(mapperPath)) {
    fail('RT-AOT-MINIMAL-BODY', '未找到 EndpointsMapper.g.cs');
  } else {
    const content = fs.readFileSync(mapperPath, 'utf8');
    const lines = content.split(/\r?\n/);
    const bad = [];
    const re = /\[FromBody\]\s*(?:System\.Text\.Json\.Nodes\.)?(?:JsonObject|JsonNode|JsonElement)\??/;
    lines.forEach((line, idx) => {
      if (re.test(line)) {
        bad.push(`EndpointsMapper.g.cs:${idx + 1}`);
      }
    });
    if (bad.length > 0) {
      fail('RT-AOT-MINIMAL-BODY', `Minimal API 路由参数禁止使用 [FromBody] JsonObject/JsonNode/JsonElement（请改用 HttpContext.Request.Body 流式解析）: ${bad.join(', ')}`);
    } else {
      pass('RT-AOT-MINIMAL-BODY', `已扫描 ${lines.length} 行，无 AOT 不安全的 [FromBody] JsonNode/JsonObject 参数`);
    }
  }
}

// ---------------------------------------------------------------------------
// Gate 2: RT-PLUGIN-MANIFEST-PLACEHOLDER
// ---------------------------------------------------------------------------
{
  const pluginsDir = path.join(ROOT, 'plugins');
  const ALLOWED_PLACEHOLDERS = new Set(['{STORAGE}', '{id}', '{port}', '{stateDir}', '{DATA_DIR}', '{PLUGIN_DIR}', '{RUN_DIR}']);
  const bad = [];
  let scanned = 0;

  if (fs.existsSync(pluginsDir)) {
    for (const entry of fs.readdirSync(pluginsDir)) {
      const manifestPath = path.join(pluginsDir, entry, 'plugin.json');
      if (!fs.existsSync(manifestPath)) continue;
      scanned += 1;
      const raw = fs.readFileSync(manifestPath, 'utf8');
      const matches = raw.match(/\{[A-Za-z0-9_]+\}/g) || [];
      for (const token of new Set(matches)) {
        if (!ALLOWED_PLACEHOLDERS.has(token)) {
          bad.push(`plugins/${entry}/plugin.json -> ${token}`);
        }
      }
    }
  }

  if (bad.length > 0) {
    fail('RT-PLUGIN-MANIFEST-PLACEHOLDER', `发现未注册/拼写错误的 manifest 占位符: ${bad.join('; ')}`);
  } else {
    pass('RT-PLUGIN-MANIFEST-PLACEHOLDER', `已扫描 ${scanned} 个 plugin.json，全部占位符均在合法白名单内`);
  }
}

// ---------------------------------------------------------------------------
// Gate 3: RT-PLUGIN-CONFIG-CONTRACT
// ---------------------------------------------------------------------------
{
  const workerPath = path.join(ROOT, 'plugins/remote-transcode/worker.py');
  const hlsPath = path.join(ROOT, 'src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs');
  const errs = [];

  if (!fs.existsSync(workerPath)) {
    errs.push('缺少 plugins/remote-transcode/worker.py');
  } else {
    const w = fs.readFileSync(workerPath, 'utf8');
    if (!w.includes('LWT_DATA_DIR') || !w.includes('LWT_STORAGE_DIR') || !w.includes('config.json')) {
      errs.push('worker.py 未实现 LWT_DATA_DIR / LWT_STORAGE_DIR 下 config.json 读取');
    }
  }

  if (!fs.existsSync(hlsPath)) {
    errs.push('缺少 VideoHlsStreamService.cs');
  } else {
    const h = fs.readFileSync(hlsPath, 'utf8');
    const pubMatch = h.match(/public\s+[\w.]*JsonObject\s+GetRemoteConfigPublic\s*\(\s*\)\s*\{([\s\S]*?)\n    \}/);
    if (!pubMatch) {
      errs.push('VideoHlsStreamService.cs 未找到 GetRemoteConfigPublic()');
    } else {
      const body = pubMatch[1];
      if (!body.includes('"hasToken"')) {
        errs.push('GetRemoteConfigPublic() 必须返回 hasToken 脱敏字段');
      }
      if (/\["token"\]\s*=/.test(body)) {
        errs.push('GetRemoteConfigPublic() 严禁回传明文 token');
      }
    }
  }

  if (errs.length > 0) {
    fail('RT-PLUGIN-CONFIG-CONTRACT', errs.join('; '));
  } else {
    pass('RT-PLUGIN-CONFIG-CONTRACT', '声明式 config.json 加载链与密钥脱敏契约校验通过');
  }
}

// ---------------------------------------------------------------------------
// Gate 4: RT-HW-FALLBACK-AND-SSRF
// ---------------------------------------------------------------------------
{
  const workerPath = path.join(ROOT, 'plugins/remote-transcode/worker.py');
  const errs = [];
  if (!fs.existsSync(workerPath)) {
    errs.push('缺少 plugins/remote-transcode/worker.py');
  } else {
    const w = fs.readFileSync(workerPath, 'utf8');
    for (const enc of ['h264_mediacodec', 'h264_vaapi', 'h264_qsv', 'h264_nvenc', 'libx264']) {
      if (!w.includes(enc)) errs.push(`worker.py 缺少编码器支持/回退: ${enc}`);
    }
    if (!w.includes('at least one --allow-host is required')) {
      errs.push('worker.py 缺少 allow_hosts 非空 SSRF 硬拦截');
    }
  }

  if (errs.length > 0) {
    fail('RT-HW-FALLBACK-AND-SSRF', errs.join('; '));
  } else {
    pass('RT-HW-FALLBACK-AND-SSRF', '多平台硬编试编（mediacodec/vaapi/qsv/nvenc）、libx264 回退与 SSRF 白名单拦截校验通过');
  }
}

// ---------------------------------------------------------------------------
// Gate 5: RT-NO-REFLECTION-JSON
// ---------------------------------------------------------------------------
{
  const targets = [
    'src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs',
    'src/LinuxWebTool.Infrastructure/Features/Transcode/Adapters/TranscodeQueueService.cs',
  ];
  const errs = [];
  const re = /JsonSerializer\.Serialize\s*\(/;
  for (const rel of targets) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      errs.push(`缺少 ${rel}`);
      continue;
    }
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (re.test(line)) {
        // 合法形式必须显式携带 JsonSerializerContext / JsonTypeInfo 上下文（AOT 源生成）
        const safe = /(JsonSerializerContext|JsonTypeInfo|JsonSourceGenerationOptions|\.Default\b)/.test(line);
        if (!safe) {
          errs.push(`${path.basename(rel)}:${idx + 1} 使用了无上下文反射版 JsonSerializer.Serialize`);
        }
      }
    });
  }
  if (errs.length > 0) {
    fail('RT-NO-REFLECTION-JSON', errs.join('; '));
  } else {
    pass('RT-NO-REFLECTION-JSON', 'VideoHlsStreamService.cs 与 TranscodeQueueService.cs 未使用无上下文反射版 JsonSerializer.Serialize');
  }
}

// ---------------------------------------------------------------------------
// Gate 6: RT-HLS-BROWSER-CAPABILITY
// ---------------------------------------------------------------------------
{
  const rel = 'src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoHlsClient.js';
  const errs = [];
  const src = readText(rel, errs);
  if (src) {
    const capability = extractBlock(src, 'function canPlayNativeHls');
    if (!capability) {
      errs.push('未找到 canPlayNativeHls()');
    } else {
      if (!/canPlayType\s*\(/.test(capability)) {
        errs.push('canPlayNativeHls() 必须通过 canPlayType() 探测原生支持');
      }
      if (!/(MediaSource|isTypeSupported|Hls\.isSupported)/.test(capability)) {
        errs.push('canPlayNativeHls() 必须结合 MediaSource/MSE 能力判断，禁止仅凭 canPlayType 结果返回');
      }
      const maybeReturns = capability.split(/\r?\n/).filter((line) => /return\b/.test(line) && /===\s*['"]maybe['"]/.test(line));
      for (const line of maybeReturns) {
        if (!/(!preferMse|!mse|MediaSource|isTypeSupported|Hls\.isSupported)/.test(line)) {
          errs.push(`canPlayNativeHls() 禁止将 canPlayType(...)==='maybe' 作为无条件原生直放依据: ${line.trim()}`);
        }
      }
      if (!/res\s*===\s*['"]probably['"]/.test(capability)) {
        errs.push("canPlayNativeHls() 仅应将 'probably' 视为确定原生支持");
      }
    }

    const attach = extractBlock(src, 'function attachHlsSource');
    if (!attach) {
      errs.push('未找到 attachHlsSource()');
    } else {
      const nativeIdx = attach.indexOf('canPlayNativeHls(');
      const isSupportedIdx = attach.indexOf('Hls.isSupported(');
      const newHlsIdx = attach.search(/new\s+Hls\s*\(/);
      if (nativeIdx < 0) errs.push('attachHlsSource() 必须调用 canPlayNativeHls()');
      if (isSupportedIdx < 0) errs.push('attachHlsSource() 必须调用 Hls.isSupported()');
      if (newHlsIdx < 0) errs.push('attachHlsSource() 未实例化 Hls');
      if (isSupportedIdx >= 0 && newHlsIdx >= 0 && isSupportedIdx > newHlsIdx) {
        errs.push('attachHlsSource() 必须在 new Hls() 之前校验 Hls.isSupported()');
      }
      if (nativeIdx >= 0 && newHlsIdx >= 0 && nativeIdx > newHlsIdx) {
        errs.push('attachHlsSource() 必须先判断原生/MSE 优先级再创建 Hls 实例');
      }
      if (!/if\s*\([^{]*Hls\.isSupported\s*\(\s*\)[^{]*\)\s*\{[^}]*throw/.test(attach)) {
        errs.push('attachHlsSource() 在 Hls.isSupported() 为 false 时必须抛错提示 MSE 不可用');
      }
    }
  }
  if (errs.length > 0) {
    fail('RT-HLS-BROWSER-CAPABILITY', errs.join('; '));
  } else {
    pass('RT-HLS-BROWSER-CAPABILITY', "原生探测不把 'maybe' 作为优先绕过 MSE/hls.js 的依据，attachHlsSource 先校验 Hls.isSupported() 并抛错");
  }
}

// ---------------------------------------------------------------------------
// Gate 7: RT-HLS-SESSION-LIFECYCLE
// ---------------------------------------------------------------------------
{
  const rel = 'src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoHlsClient.js';
  const errs = [];
  const src = readText(rel, errs);
  if (src) {
    const enter = extractBlock(src, 'function enterHlsMode');
    const exit = extractBlock(src, 'function exitHlsMode');
    const markStart = extractBlock(src, 'function markSeekStart');
    const progressUp = extractBlock(src, 'function onPaneProgressUp');
    const setAudio = extractBlock(src, 'function setAudioIndex');

    if (!enter) errs.push('未找到 enterHlsMode()');
    else {
      if (!/if\s*\(\s*prevSession\s*\)\s*\{[^}]*destroyHlsAttachment\s*\(\s*\)[^}]*hlsSessionId\.value\s*=\s*''[^}]*\}/.test(enter)) {
        errs.push('enterHlsMode() 重建前必须在 if (prevSession) 内 teardown 旧 HLS 加载器并清空旧 sessionId');
      }
      const startIdx = enter.indexOf('startHlsSession');
      const destroys = [...enter.matchAll(/destroyHlsAttachment\s*\(\s*\)/g)].map((m) => m.index);
      if (startIdx < 0) errs.push('enterHlsMode() 未调用 startHlsSession()');
      if (destroys.length === 0) errs.push('enterHlsMode() 缺少 destroyHlsAttachment() teardown');
      if (startIdx >= 0 && destroys.length > 0 && destroys.some((idx) => idx > startIdx)) {
        errs.push('enterHlsMode() 禁止在 startHlsSession() 之后才销毁旧 HLS 加载器（旧分片会继续请求并 404）');
      }
      if (!/if\s*\(\s*token\s*!==\s*hlsEpoch\s*\)\s*\{[^}]*stopHlsSession\s*\(\s*session\.sessionId\s*\)[^}]*return/.test(enter)) {
        errs.push('enterHlsMode() 必须在 epoch 失配时停止过期响应会话并放弃挂载');
      }
      if (!/if\s*\(\s*token\s*!==\s*hlsEpoch\s*\)\s*return/.test(enter)) {
        errs.push('enterHlsMode() 在 nextTick/挂载前必须再次校验 epoch');
      }
    }

    if (!markStart) errs.push('未找到 markSeekStart()');
    else if (!/hlsSeekMs\.value\s*=\s*null/.test(markStart)) {
      errs.push('markSeekStart() 必须清除上次跳转计时 hlsSeekMs，避免脏计时跨重建保留');
    }
    if (!markStart || !/hlsSeekStartedAt\s*=\s*Date\.now\s*\(\s*\)/.test(markStart)) {
      errs.push('markSeekStart() 必须记录跳转起点时间');
    }

    if (!exit) errs.push('未找到 exitHlsMode()');
    else {
      if (!/hlsSeekStartedAt\s*=\s*0/.test(exit)) errs.push('exitHlsMode() 必须复位 hlsSeekStartedAt');
      if (!/hlsSeekMs\.value\s*=\s*null/.test(exit)) errs.push('exitHlsMode() 必须清空 hlsSeekMs');
      if (!/destroyHlsAttachment\s*\(\s*\)/.test(exit)) errs.push('exitHlsMode() 必须销毁 HLS 附件');
    }

    if (!progressUp) errs.push('未找到 onPaneProgressUp()');
    else {
      const markIdx = progressUp.indexOf('markSeekStart(');
      const enterIdx = progressUp.indexOf('enterHlsMode(');
      if (markIdx < 0) errs.push('onPaneProgressUp() 跳转前必须调用 markSeekStart()');
      if (enterIdx >= 0 && markIdx >= 0 && markIdx > enterIdx) {
        errs.push('onPaneProgressUp() 必须先清零旧计时再 enterHlsMode() 重建会话');
      }
    }

    if (setAudio && !/enterHlsMode\s*\(\s*effectiveDisplayTime\.value\s*\)/.test(setAudio)) {
      errs.push('setAudioIndex() 切轨时必须按当前进度重建 HLS 会话');
    }
  }
  if (errs.length > 0) {
    fail('RT-HLS-SESSION-LIFECYCLE', errs.join('; '));
  } else {
    pass('RT-HLS-SESSION-LIFECYCLE', '重建/切轨/跳转前先 teardown 旧加载器并清空旧 session 与跳转计时，epoch 丢弃过期响应');
  }
}

// ---------------------------------------------------------------------------
// Gate 8: RT-HLS-START-POSITION
// ---------------------------------------------------------------------------
{
  const clientRel = 'src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoHlsClient.js';
  const errs = [];
  const src = readText(clientRel, errs);
  if (src) {
    const options = src.match(/new\s+Hls\s*\(\s*\{([\s\S]*?)\}\s*\)/);
    if (!options) {
      errs.push('未找到 new Hls({...}) 配置块');
    } else {
      const body = options[1];
      if (!/\bstartPosition\s*:\s*0\b/.test(body)) {
        errs.push('Hls 配置必须显式 startPosition: 0（从服务端请求的会话起点起播，避免落到直播边缘/分片尾部）');
      }
      const sync = body.match(/\bliveSyncDurationCount\s*:\s*(\d+(?:\.\d+)?)/);
      if (!sync) {
        errs.push('Hls 配置必须显式设置 liveSyncDurationCount');
      } else if (Number(sync[1]) < 3) {
        errs.push(`liveSyncDurationCount 不得低于 3（当前 ${sync[1]}），防止 EVENT 清单从尾部起播`);
      }
      if (!/\bliveMaxLatencyDurationCount\s*:\s*Infinity\b/.test(body)) {
        errs.push('liveMaxLatencyDurationCount 必须为 Infinity，避免有限最大延迟把播放头拉向尾部');
      }
      if (!/\blowLatencyMode\s*:\s*false\b/.test(body)) {
        errs.push('HLS EVENT 流必须关闭 lowLatencyMode');
      }
    }
  }

  const worker = readText('plugins/remote-transcode/worker.py', errs);
  if (worker) {
    if (!/"-hls_playlist_type",\s*"event"/.test(worker)) {
      errs.push('worker.py HLS 输出必须声明 -hls_playlist_type event');
    }
    if (!/if\s+sess\.start\s*>\s*0\s*:\s*\r?\n\s*cmd\s*\+=\s*\["-ss"/.test(worker)) {
      errs.push('worker.py 必须按请求 start 在输入前 -ss 切片，使清单 0s 对应请求起点');
    }
  }
  if (errs.length > 0) {
    fail('RT-HLS-START-POSITION', errs.join('; '));
  } else {
    pass('RT-HLS-START-POSITION', 'Hls 配置 startPosition:0 / liveSyncDurationCount>=3 / liveMaxLatencyDurationCount Infinity 与 Worker 起点切片一致');
  }
}

// ---------------------------------------------------------------------------
// Gate 9: RT-HLS-STATIC-ASSET-PATH
// ---------------------------------------------------------------------------
{
  const errs = [];
  const indexHtml = readText('src/LinuxWebTool.WebHost/wwwroot/app/index.html', errs);
  const client = readText('src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoHlsClient.js', errs);
  const config = readText('src/LinuxWebTool.WebHost/wwwroot/app/config.js', errs);
  const mapper = readText('src/LinuxWebTool.WebHost/MinimalApi/EndpointsMapper.g.cs', errs);
  const diag = readText('src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoMediaDiagnostics.js', errs);
  const hotUpdate = readText('scripts/hot-update-bundle.mjs', errs);
  const wwwrootSync = readText('scripts/check-wwwroot-sync.mjs', errs);

  const vendorRel = 'src/LinuxWebTool.WebHost/wwwroot/app/vendor/hls.min.js';
  const vendorAbs = path.join(ROOT, vendorRel);
  if (!fs.existsSync(vendorAbs) || fs.statSync(vendorAbs).size < 100000) {
    errs.push('缺少完整自托管 vendor/hls.min.js');
  }

  if (indexHtml && !/<base\s+href=["']\/app\/["']/i.test(indexHtml)) {
    errs.push('app/index.html 必须声明 <base href="/app/">，保证 ./vendor 相对路径解析一致');
  }
  if (client) {
    if (!/script\.src\s*=\s*['"]\.\/vendor\/hls\.min\.js['"]/.test(client)) {
      errs.push("videoHlsClient.js 必须使用与 base 一致的 './vendor/hls.min.js' 自托管路径");
    }
    if (/script\.src\s*=\s*['"]https?:\/\//.test(client)) {
      errs.push('videoHlsClient.js 禁止从外网 CDN 加载 HLS 库');
    }
  }
  if (config) {
    for (const key of ['hlsSession', 'hlsStream', 'hlsDiagnostics']) {
      if (!new RegExp(`${key}\\s*:\\s*'\\/Files\\/`).test(config)) {
        errs.push(`config.js 缺少规范 API 路径 ${key}`);
      }
    }
  }
  if (mapper) {
    for (const route of ['Hls/Session', 'Hls/Stream', 'Hls/Diagnostics']) {
      if (!mapper.includes(`"${route}"`)) errs.push(`EndpointsMapper.g.cs 缺少路由 ${route}`);
    }
  }
  if (diag && !/API\.files\.hlsDiagnostics/.test(diag)) {
    errs.push('videoMediaDiagnostics.js 必须通过 API.files.hlsDiagnostics 读取诊断');
  }
  if (hotUpdate) {
    if (!/const\s+WWWROOT_SRC\s*=\s*path\.join\([^)]*'wwwroot'\)/.test(hotUpdate)) {
      errs.push('hot-update-bundle.mjs 未声明完整 WWWROOT_SRC');
    }
    if (!/copyDirExcludingNodeModules\s*\(\s*WWWROOT_SRC\s*,\s*wwwOut\s*\)/.test(hotUpdate)) {
      errs.push('hot-update-bundle.mjs 必须全量拷贝 WWWROOT_SRC 到热更包 wwwroot');
    }
    if (!/function\s+copyDirExcludingNodeModules\([^)]*\)\s*\{[\s\S]*?entry\.isDirectory\(\)[\s\S]*?copyDirExcludingNodeModules\(s,\s*d\)/.test(hotUpdate)) {
      errs.push('hot-update-bundle.mjs copyDirExcludingNodeModules 必须递归拷贝所有前端子目录（含 vendor）');
    }
  }
  if (wwwrootSync) {
    if (!/if\s*\(entry\.isDirectory\(\)\)\s*walk\(full\)/.test(wwwrootSync)) {
      errs.push('check-wwwroot-sync.mjs collectHashes 必须递归遍历 wwwroot 防止 vendor/组件漏检');
    }
    if (!wwwrootSync.includes("'app/config.js'")) {
      errs.push('check-wwwroot-sync.mjs 远端默认清单必须校验 app/config.js');
    }
  }
  if (errs.length > 0) {
    fail('RT-HLS-STATIC-ASSET-PATH', errs.join('; '));
  } else {
    pass('RT-HLS-STATIC-ASSET-PATH', 'HLS vendor 相对路径与 <base href="/app/"> 一致，API/路由同源，HotBundle 全量递归拷贝 wwwroot');
  }
}

// ---------------------------------------------------------------------------
// Gate 10: RT-MEDIA-DIAGNOSTIC-CONTRACT
// ---------------------------------------------------------------------------
{
  const errs = [];
  const service = readText('src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs', errs);
  const worker = readText('plugins/remote-transcode/worker.py', errs);
  const diag = readText('src/LinuxWebTool.WebHost/wwwroot/app/components/preview/videoMediaDiagnostics.js', errs);

  const hostReasons = ['ready_timeout', 'create_timeout', 'poll_timeout', 'poll_error', 'worker_failed', 'create_http_error', 'hdr_filters_missing'];
  const workerReasons = ['no_progress', 'no_segment', 'ffmpeg_exit', 'path_cooldown'];
  const uiReasons = [...hostReasons, ...workerReasons];

  if (service) {
    for (const code of hostReasons) {
      if (!service.includes(`"${code}"`)) errs.push(`VideoHlsStreamService.cs 缺少远端失败原因 ${code}`);
    }
    const remoteDiag = extractBlock(service, /(?:private|public|internal)\s+(?:static\s+)?\S*JsonObject\s+BuildRemoteDiagnostics\s*\(/);
    if (!remoteDiag) {
      errs.push('未找到 BuildRemoteDiagnostics()');
    } else {
      for (const key of ['route', 'formatRoute', 'node', 'encoder', 'decoder', 'fallbackReason', 'paused', 'cooldownSeconds', 'audioEncoder', 'hdrTonemap', 'attempts', 'progress']) {
        if (!remoteDiag.includes(`["${key}"]`)) errs.push(`BuildRemoteDiagnostics() 缺字段 ${key}`);
      }
    }
    const localDiag = extractBlock(service, /(?:private|public|internal)\s+(?:static\s+)?async\s+Task<[^>]+>\s+GetHlsDiagnosticsAsync\s*\(/);
    if (!localDiag) {
      errs.push('未找到 GetHlsDiagnosticsAsync()');
    } else {
      for (const key of ['route', 'node', 'encoder', 'decoder', 'fallbackReason', 'attempts', 'progress', 'paused', 'cooldownSeconds', 'audioEncoder', 'hdrTonemap']) {
        if (!localDiag.includes(`["${key}"]`)) errs.push(`本机/回退诊断缺字段 ${key}`);
      }
      if (!/snapshot\["stale"\]\s*=\s*true/.test(localDiag)) {
        errs.push('远端快照失败时必须标记 stale=true');
      }
    }
    const parse = extractBlock(service, /(?:private|public|internal)\s+(?:static\s+)?\S+\s+ParseHlsSession\s*\(/);
    if (!parse) {
      errs.push('未找到 ParseHlsSession()');
    } else {
      for (const key of ['audioEncoder', 'paused', 'cooldownSeconds', 'hdrTonemap', 'fallbackReason', 'formatRoute', 'attempts', 'progress']) {
        if (!parse.includes(`TryGetProperty("${key}"`)) errs.push(`ParseHlsSession() 未解析 worker 字段 ${key}`);
      }
    }
  }

  if (worker) {
    for (const code of workerReasons) {
      if (!worker.includes(`"${code}"`)) errs.push(`worker.py 缺少转码失败原因 ${code}`);
    }
    const snapshot = extractPythonFunction(worker, '_hls_snapshot');
    if (!snapshot) {
      errs.push('未找到 _hls_snapshot()');
    } else {
      for (const key of ['state', 'encoder', 'decoder', 'audioEncoder', 'paused', 'cooldownSeconds', 'formatRoute', 'hdrTonemap', 'progress', 'attempts', 'fallbackReason', 'error']) {
        if (!snapshot.includes(`"${key}"`)) errs.push(`_hls_snapshot() 缺字段 ${key}`);
      }
    }
  }

  if (diag) {
    const reasonsBlock = diag.match(/const reasons\s*=\s*\{([\s\S]*?)\};/);
    if (!reasonsBlock) {
      errs.push('videoMediaDiagnostics.js 未找到 reasons 失败原因映射表');
    } else {
      for (const code of uiReasons) {
        if (!new RegExp(`\\b${code}\\s*:\\s*['"][^'"]+['"]`).test(reasonsBlock[1])) {
          errs.push(`诊断展示缺少失败原因映射 ${code}`);
        }
      }
    }
    if (!/d\.stale/.test(diag) || !/d\.route\s*===\s*'remote'/.test(diag) || !/extra\.seekMs/.test(diag) || !/extra\.bufferAhead/.test(diag)) {
      errs.push('formatHlsDiagnostics() 必须保留 stale/route/seekMs/bufferAhead 展示契约');
    }
    if (!/fallbackReason/.test(diag) || !/attempts/.test(diag)) {
      errs.push('formatHlsDiagnostics() 必须展示 fallbackReason 与 attempts');
    }
  }

  if (errs.length > 0) {
    fail('RT-MEDIA-DIAGNOSTIC-CONTRACT', errs.join('; '));
  } else {
    pass('RT-MEDIA-DIAGNOSTIC-CONTRACT', '远端失败原因、Worker/WebHost 诊断字段解析与本机/远端/陈旧快照展示契约完整');
  }
}

// ---------------------------------------------------------------------------
// Gate 11: RT-HLS-MANUAL-ONLY
// ---------------------------------------------------------------------------
{
  const errs = [];
  const pane = readText('src/LinuxWebTool.WebHost/wwwroot/app/components/preview/VideoPlayerPane.js', errs);
  const prefs = readText('src/LinuxWebTool.WebHost/wwwroot/app/components/settings/mediaTranscodePrefs.js', errs);
  const settings = readText('src/LinuxWebTool.WebHost/wwwroot/app/components/settings/SettingsMediaTab.js', errs);

  if (pane) {
    if (/autoHlsTried/.test(pane)) {
      errs.push('VideoPlayerPane.js 禁止出现 autoHlsTried 等自动触发 HLS 的标记');
    }
    // 每个 enterHlsMode( 调用必须位于用户手势/显式重载/切轨入口，禁止出现在 watch 回调中
    const allowedBlocks = ['function reloadFromStall', 'function selectAudio'];
    const allowedSpans = [];
    for (const marker of allowedBlocks) {
      const idx = pane.indexOf(marker);
      if (idx >= 0) {
        const blk = extractBlock(pane, marker);
        if (blk) allowedSpans.push([idx, idx + pane.slice(idx).indexOf(blk) + blk.length]);
      }
    }
    for (const m of pane.matchAll(/enterHlsMode\s*\(/g)) {
      const idx = m.index;
      const lineStart = pane.lastIndexOf('\n', idx) + 1;
      const lineEnd = pane.indexOf('\n', idx);
      const line = pane.slice(lineStart, lineEnd < 0 ? pane.length : lineEnd);
      const inHandler = /@click\s*=|@change\s*=/.test(line);
      const inAllowed = allowedSpans.some(([a, b]) => idx >= a && idx <= b);
      if (!inHandler && !inAllowed) {
        errs.push(`VideoPlayerPane.js:${pane.slice(0, idx).split(/\r?\n/).length} enterHlsMode() 仅允许由用户手动点击/显式入口触发`);
      }
    }
    // 禁止在 watch 回调体内自动调用 enterHlsMode
    for (const w of pane.matchAll(/\bwatch\s*\(/g)) {
      const blk = extractBlock(pane, pane.slice(w.index).match(/^watch\s*\(/)[0]);
      if (blk && /enterHlsMode\s*\(/.test(blk)) {
        errs.push('VideoPlayerPane.js 的 watch 回调禁止自动调用 enterHlsMode()');
      }
    }
    if (!/data-testid="video-hls-unsupported"[\s\S]*?enterHlsMode\s*\(\s*0\s*\)/.test(pane) && !/data-testid="video-hls-failed"[\s\S]*?enterHlsMode\s*\(\s*0\s*\)/.test(pane)) {
      errs.push('VideoPlayerPane.js 必须保留手动「流畅播放 (HLS)」入口');
    }
  }

  if (prefs) {
    if (!/DEFAULT_MEDIA_TRANSCODE_PREFS[\s\S]*?autoFallbackOnStall\s*:\s*false\b/.test(prefs)) {
      errs.push('mediaTranscodePrefs.js 中 autoFallbackOnStall 默认值必须为 false');
    }
    const norm = extractBlock(prefs, 'function normalizeMediaTranscodePrefs');
    if (!norm) {
      errs.push('未找到 normalizeMediaTranscodePrefs()');
    } else {
      if (!/const\s+autoFallbackOnStall\s*=\s*false\s*;/.test(norm)) {
        errs.push('normalizeMediaTranscodePrefs() 必须将 autoFallbackOnStall 恒归一化为 false（兼容历史持久化配置）');
      }
      if (/src\.autoFallbackOnStall/.test(norm)) {
        errs.push('normalizeMediaTranscodePrefs() 禁止读取历史 autoFallbackOnStall 恢复自动切换');
      }
    }
  }

  if (settings && /autoFallbackOnStall\s*:\s*true/.test(settings)) {
    errs.push('SettingsMediaTab.js 禁止将 autoFallbackOnStall 设为 true');
  }

  if (errs.length > 0) {
    fail('RT-HLS-MANUAL-ONLY', errs.join('; '));
  } else {
    pass('RT-HLS-MANUAL-ONLY', 'HLS/转码会话仅由用户手动触发（无 watch/unsupported 自动 enterHlsMode），autoFallbackOnStall 默认与归一化恒为 false，手动入口保留');
  }
}

// ---------------------------------------------------------------------------
// Gate 12: RT-VP-DIAG-HEIGHT-GUARD
// ---------------------------------------------------------------------------
{
  const errs = [];
  const css = readText('src/LinuxWebTool.WebHost/wwwroot/app/design-system/video-player.css', errs);
  if (css) {
    const panel = extractBlock(css, /\.lwt-vp-diag-panel\s*\{/);
    const text = extractBlock(css, /\.lwt-vp-diag-text\s*\{/);
    if (!panel) {
      errs.push('未找到 .lwt-vp-diag-panel 规则');
    } else {
      if (!/display\s*:\s*flex\b/.test(panel)) errs.push('.lwt-vp-diag-panel 必须 display: flex');
      if (!/flex-direction\s*:\s*column\b/.test(panel)) errs.push('.lwt-vp-diag-panel 必须 flex-direction: column');
      if (!/overflow\s*:\s*hidden\b/.test(panel)) errs.push('.lwt-vp-diag-panel 必须 overflow: hidden 防止内容溢出浮层');
      const mh = panel.match(/max-height\s*:\s*([^;]+);/);
      if (!mh) {
        errs.push('.lwt-vp-diag-panel 必须声明 max-height');
      } else if (!/100%/.test(mh[1])) {
        errs.push(`.lwt-vp-diag-panel max-height 必须含相对父容器的 100% 约束（当前 ${mh[1].trim()}）`);
      }
    }
    if (!text) {
      errs.push('未找到 .lwt-vp-diag-text 规则');
    } else {
      if (!/min-height\s*:\s*0\b/.test(text)) errs.push('.lwt-vp-diag-text 必须 min-height: 0（Flex 子项才能收缩滚动）');
      if (!/overflow-y\s*:\s*auto\b/.test(text)) errs.push('.lwt-vp-diag-text 必须 overflow-y: auto 内部滚动');
    }
    if (!/@media\s*\(\s*max-height\s*:\s*\d+px\s*\)\s*\{[\s\S]*?\.lwt-vp-diag-panel\s*\{[\s\S]*?max-height\s*:[^;]*100%/.test(css)) {
      errs.push('缺少 @media (max-height: ...) 矮屏紧凑适配（含 .lwt-vp-diag-panel 相对 100% 的 max-height）');
    }
  }
  if (errs.length > 0) {
    fail('RT-VP-DIAG-HEIGHT-GUARD', errs.join('; '));
  } else {
    pass('RT-VP-DIAG-HEIGHT-GUARD', '诊断面板纵向 Flex + 相对父容器 max-height + overflow hidden，文本区 min-height:0 内部滚动，含矮屏 @media 适配');
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
for (const p of passed) {
  console.log(`✅ ${p.id}: ${p.detail}`);
}
for (const f of failures) {
  console.error(`❌ ${f.id}: ${f.detail}`);
}

if (failures.length > 0) {
  console.error(`\n远程转码共性根因门禁失败：${failures.length} 项未通过。`);
  process.exit(1);
}
console.log(`\n✅ 远程转码共性根因门禁全部通过（${passed.length}/${passed.length}）。`);
