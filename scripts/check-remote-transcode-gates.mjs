#!/usr/bin/env node
/**
 * 远程转码与插件平台共性根因静态门禁（零外部依赖）
 *
 * 覆盖 4 类共性根因（非单点补丁）：
 *   1. RT-AOT-MINIMAL-BODY            — 禁止 Minimal API 路由委托参数使用 [FromBody] JsonObject/JsonNode/JsonElement（防 AOT 启动期崩溃回滚）
 *   2. RT-PLUGIN-MANIFEST-PLACEHOLDER — 全仓扫描 plugins/<id>/plugin.json 占位符白名单（防 {STERAGE} 类拼写错误）
 *   3. RT-PLUGIN-CONFIG-CONTRACT      — 校验 worker.py 读取 LWT_DATA_DIR/LWT_STORAGE_DIR config.json，且后端公开配置接口绝不回传明文 token
 *   4. RT-HW-FALLBACK-AND-SSRF        — 校验 worker.py 具备多平台硬编探测、libx264 自动回退与 allow_hosts 非空门禁
 *   5. RT-NO-REFLECTION-JSON          — 禁止 VideoHlsStreamService.cs / TranscodeQueueService.cs 使用无上下文反射版 JsonSerializer.Serialize（防 AOT 静默回退）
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
