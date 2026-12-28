#!/usr/bin/env node
/**
 * 远程转码（WebToolForLinux + MobileTool Android）共性根因门禁（零外部依赖）
 *
 * 本脚本只做静态契约/红线校验，与 scripts/check-remote-transcode-gates.mjs（12 类运行时契约）
 * 互补，专门覆盖本轮远程转码沉淀出的三类共性根因：
 *
 *   G1 RT-CAPABILITY-PARSE-CONTRACT — 协议/能力解析契约
 *        /v1/capabilities 的 encoders 必须同时兼容 Object 与 Array；
 *        缺省 container 必须归一化为 fmp4（含 hevc 强制 fmp4）；
 *        422 unsupported_plan 必须走自动协商（PreferRemoteFmp4NegotiationStrategy）重试而非回退本机 CPU。
 *   G2 RT-DUAL-CONTAINER-CONTRACT  — 双容器与共享拒绝契约
 *        plugins/remote-transcode/tests/hls-rejections.json 结构完整（request + python + android 状态码），
 *        且 Android RemoteTranscodeHttpServer 的拒绝语义（400/403/422）与之对齐；
 *        accept-mobiletool-gpu-e2e.py / accept-mobiletool-gpu-browser.mjs 必须支持 LWT_CONTAINER。
 *   G3 RT-ANDROID-RED-LINE         — Android 端红线（Android 仓库可访问时校验）
 *        csproj 不得引入无硬编的 FFmpegKit AAR 或 glibc 静态二进制；
 *        MediaCodecEglZeroCopyAdapter.cs 必须具备 TranscodeDebugOptions 动态调试参数支持。
 *
 * 用法：node scripts/verify-remote-transcode-gates.mjs [--android-repo <path>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// Android 仓库默认位于 LWT 工作区之外（同级目录），允许参数或环境变量覆盖。
const androidArgIdx = process.argv.indexOf('--android-repo');
const ANDROID_REPO =
  (androidArgIdx > 0 ? process.argv[androidArgIdx + 1] : null) ||
  process.env.LWT_ANDROID_REPO ||
  path.resolve(ROOT, '..', '..', 'Android', 'MobileTool');

const passed = [];
const failures = [];
const skipped = [];

function pass(id, detail) {
  passed.push({ id, detail });
}
function fail(id, detail) {
  failures.push({ id, detail });
}
function skip(id, detail) {
  skipped.push({ id, detail });
}

function readText(rel, errs) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) {
    errs.push(`缺少 ${rel}`);
    return null;
  }
  return fs.readFileSync(abs, 'utf8');
}

function readAbs(abs, errs, label) {
  if (!fs.existsSync(abs)) {
    errs.push(`缺少 ${label}`);
    return null;
  }
  return fs.readFileSync(abs, 'utf8');
}

// ---------------------------------------------------------------------------
// G1：协议/能力解析契约
// ---------------------------------------------------------------------------
function gateG1() {
  const id = 'G1-RT-CAPABILITY-PARSE-CONTRACT';
  const errs = [];

  const service = readText(
    'src/LinuxWebTool.WebHost/Features/Files/Services/VideoHlsStreamService.cs',
    errs,
  );
  const routing = readText(
    'src/LinuxWebTool.WebHost/Features/Files/Services/RemotePlaybackRoutingStrategy.cs',
    errs,
  );

  if (service) {
    // encoders 兼容 Object（{hevc:[...]}）与 Array（["libx265"]）两种历史实现
    if (!/encs\.ValueKind == JsonValueKind\.Object/.test(service)) {
      errs.push('capabilities 解析必须同时处理 encoders 为 Object 的形态（encs.ValueKind == JsonValueKind.Object）');
    }
    if (!/encs\.ValueKind == JsonValueKind\.Array/.test(service)) {
      errs.push('capabilities 解析必须同时处理 encoders 为 Array 的形态（encs.ValueKind == JsonValueKind.Array）');
    }
    // 缺省 container 归一化后必须真正下发到 worker 请求体
    if (!/\["container"\]\s*=\s*tuning\.Container/.test(service)) {
      errs.push('会话创建请求必须下发归一化后的 tuning.Container');
    }
    // 422 自动协商：远端拒绝 mpegts 时以协商结果重试一次，而不是回退本机 CPU
    if (!/\(int\)createResp\.StatusCode == 422/.test(service)) {
      errs.push('必须显式识别远端 422 响应以触发容器自动协商');
    }
    if (!/PreferRemoteFmp4NegotiationStrategy\.Instance\.Negotiate\(/.test(service)) {
      errs.push('422 分支必须调用 PreferRemoteFmp4NegotiationStrategy.Instance.Negotiate(...)');
    }
    if (!/bodyObj\["container"\]\s*=\s*negotiated\.EffectiveContainer/.test(service)) {
      errs.push('协商成功后必须以 negotiated.EffectiveContainer 重写请求体 container');
    }
    if (!/negotiated\.Negotiated/.test(service)) {
      errs.push('必须以 negotiated.Negotiated 判定是否重试，避免无限重试');
    }
  }

  if (routing) {
    // 缺省 container 必须归一化为 fmp4（空串 / fmp4 / hevc 输出）
    if (!/string Container = "fmp4"/.test(routing)) {
      errs.push('HlsTranscodeTuning 的缺省 Container 必须为 "fmp4"');
    }
    if (!/string\.IsNullOrEmpty\(rawContainer\)[\s\S]{0,160}?\? "fmp4"/.test(routing)) {
      errs.push('HlsTranscodeTuning.Normalize 必须把空/缺省 container 归一化为 "fmp4"');
    }
    if (!/vcodec == "hevc"[\s\S]{0,260}?\? "fmp4"/.test(routing)) {
      errs.push('hevc 输出必须强制归一化为 fmp4（Android 侧无 HEVC 硬编 + TS 组合）');
    }
    if (!/== "mpegts"\)\s*\? "mpegts"/.test(routing) && !/:\s*"mpegts";/.test(routing)) {
      errs.push('Normalize 必须保留显式 mpegts 请求，不得静默改写为 fmp4');
    }
    if (!/StrictContainerStrategy/.test(routing) || !/PreferRemoteFmp4NegotiationStrategy/.test(routing)) {
      errs.push('必须同时保留 Strict 与 PreferRemoteFmp4 两种协商策略实现');
    }
  }

  if (errs.length) fail(id, errs.join('; '));
  else
    pass(
      id,
      'encoders Object/Array 双形态兼容 · 缺省 container 归一化 fmp4（hevc 强制 fmp4、显式 mpegts 保留）· 422 自动协商重试一次',
    );
}

// ---------------------------------------------------------------------------
// G2：双容器与共享拒绝契约
// ---------------------------------------------------------------------------
function gateG2() {
  const id = 'G2-RT-DUAL-CONTAINER-CONTRACT';
  const errs = [];

  // 1) 共享拒绝用例文件结构完整
  const rejectionsRel = 'plugins/remote-transcode/tests/hls-rejections.json';
  const raw = readText(rejectionsRel, errs);
  if (raw) {
    let cases = null;
    try {
      cases = JSON.parse(raw);
    } catch (e) {
      errs.push(`${rejectionsRel} 不是合法 JSON: ${e.message}`);
    }
    if (Array.isArray(cases)) {
      if (cases.length < 4) errs.push(`${rejectionsRel} 至少需要 4 条共享拒绝用例`);
      const shapes = [];
      cases.forEach((c, i) => {
        if (c === null || typeof c !== 'object' || Array.isArray(c)) {
          errs.push(`用例 #${i} 必须是对象`);
          return;
        }
        if (c.request === null || typeof c.request !== 'object' || Array.isArray(c.request)) {
          errs.push(`用例 #${i} 缺少 request 对象`);
          return;
        }
        if (!Number.isInteger(c.python)) errs.push(`用例 #${i} 缺少整型 python 期望状态码`);
        if (!Number.isInteger(c.android)) errs.push(`用例 #${i} 缺少整型 android 期望状态码`);
        shapes.push(JSON.stringify(c.request));
      });
      // 必须覆盖三类共性拒绝语义：start/start_time 冲突、非法 timing、策略不支持
      if (!shapes.some((s) => s.includes('"start"') && s.includes('"start_time"'))) {
        errs.push(`${rejectionsRel} 必须包含 start/start_time 冲突用例`);
      }
      if (!shapes.some((s) => s.includes('"segment_seconds"'))) {
        errs.push(`${rejectionsRel} 必须包含非法 segment_seconds 用例`);
      }
      if (!shapes.some((s) => s.includes('"allow_transcode"'))) {
        errs.push(`${rejectionsRel} 必须包含 allow_transcode=false 用例`);
      }
      // Android 侧 422 差异必须显式记录（python 403 vs android 422）
      if (!cases.some((c) => c && c.android === 422)) {
        errs.push(`${rejectionsRel} 必须保留 android=422 的差异用例（unsupported_plan 语义对齐依据）`);
      }
    } else if (cases !== null) {
      errs.push(`${rejectionsRel} 顶层必须是数组`);
    }
  }

  // 2) 共享 rejects 必须被 python 测试真实消费
  const tester = readText('plugins/remote-transcode/tests/test_worker.py', errs);
  if (tester && !/hls-rejections\.json/.test(tester)) {
    errs.push('test_worker.py 必须读取 hls-rejections.json 共享用例');
  }

  // 3) 两个验收脚本必须支持 LWT_CONTAINER 双容器切换
  const e2e = readText('scripts/accept-mobiletool-gpu-e2e.py', errs);
  if (e2e) {
    if (!/os\.environ\.get\("LWT_CONTAINER"/.test(e2e)) {
      errs.push('accept-mobiletool-gpu-e2e.py 必须支持 LWT_CONTAINER 环境变量');
    }
    if (!/"mpegts"/.test(e2e)) {
      errs.push('accept-mobiletool-gpu-e2e.py 必须支持 mpegts 分支断言');
    }
    if (!/LWT_ROUNDS/.test(e2e)) {
      errs.push('accept-mobiletool-gpu-e2e.py 必须支持 LWT_ROUNDS 回归轮数');
    }
  }
  const browser = readText('scripts/accept-mobiletool-gpu-browser.mjs', errs);
  if (browser) {
    if (!/process\.env\.LWT_CONTAINER/.test(browser)) {
      errs.push('accept-mobiletool-gpu-browser.mjs 必须支持 LWT_CONTAINER 环境变量');
    }
    if ((browser.match(/process\.env\.LWT_CONTAINER/g) || []).length < 2) {
      errs.push('accept-mobiletool-gpu-browser.mjs 的会话请求与播放器 UI 两条路径都必须透传 LWT_CONTAINER');
    }
  }

  // 4) 部署脚本存在（验收闭环入口）
  if (!fs.existsSync(path.join(ROOT, 'scripts/deploy-mobiletool-s8.sh'))) {
    errs.push('缺少 scripts/deploy-mobiletool-s8.sh（S8 部署回归入口）');
  }

  if (errs.length) fail(id, errs.join('; '));
  else
    pass(
      id,
      'hls-rejections.json 结构完整（start 冲突/非法 segment_seconds/allow_transcode=false/android 422 差异）· 双验收脚本支持 LWT_CONTAINER 双容器',
    );
}

// ---------------------------------------------------------------------------
// G3：Android 端红线
// ---------------------------------------------------------------------------
function gateG3() {
  const id = 'G3-RT-ANDROID-RED-LINE';
  if (!fs.existsSync(ANDROID_REPO)) {
    skip(id, `Android 仓库不可访问（${ANDROID_REPO}），跳过红线校验`);
    return;
  }
  const errs = [];

  const csprojRel = 'src/MobileTool.Host.Android/MobileTool.Host.Android.csproj';
  const csproj = readAbs(path.join(ANDROID_REPO, csprojRel), errs, `${ANDROID_REPO}/${csprojRel}`);
  if (csproj) {
    // 红线 1：不得引入 FFmpegKit（预编译包未开 --enable-mediacodec，实测仅 ~0.25x 软编，无实用意义）
    if (/ffmpeg[\s-]*kit/i.test(csproj) || /com\.arthenica|io\.github\.minorlai|dev\.ffmpegkit/i.test(csproj)) {
      errs.push('csproj 不得引入 FFmpegKit AAR（实测未开 --enable-mediacodec，只能软编）');
    }
    // 红线 2：不得引入 glibc 静态 FFmpeg 二进制（Android seccomp 下 SIGSYS，exit=159）
    if (/ffmpeg/i.test(csproj)) {
      errs.push('csproj 不得引用任何 ffmpeg 原生二进制/包（glibc 静态版在 App 沙箱内 SIGSYS exit=159）');
    }
  }
  // 红线 3：NativeLibs 下不得存在 ffmpeg 相关 .so
  const nativeDir = path.join(ANDROID_REPO, 'src/MobileTool.Host.Android/NativeLibs');
  if (fs.existsSync(nativeDir)) {
    const stack = [nativeDir];
    while (stack.length) {
      const cur = stack.pop();
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const abs = path.join(cur, entry.name);
        if (entry.isDirectory()) stack.push(abs);
        else if (/ffmpeg|libavcodec|libavformat|libswscale/i.test(entry.name)) {
          errs.push(`NativeLibs 下不得投放 FFmpeg 原生库：${path.relative(nativeDir, abs)}`);
        }
      }
    }
  }

  // 红线 4：MediaCodecEglZeroCopyAdapter 必须支持 debug 动态调试参数（免打包调参）
  const adapterRel = 'src/MobileTool.Host.Android/Transcode/MediaCodecEglZeroCopyAdapter.cs';
  const adapter = readAbs(path.join(ANDROID_REPO, adapterRel), errs, `${ANDROID_REPO}/${adapterRel}`);
  if (adapter) {
    if (!/_req\.Debug/.test(adapter)) {
      errs.push('MediaCodecEglZeroCopyAdapter 必须读取 _req.Debug（TranscodeDebugOptions 动态调试入口）');
    }
    if (!/dbg\?\.(UseRangeProxy|BitrateBps|DecoderName|EncoderName|TargetFps|StartupSegments)/.test(adapter)) {
      errs.push('MediaCodecEglZeroCopyAdapter 必须实际消费至少一个 TranscodeDebugOptions 字段');
    }
  }
  const contractsRel = 'src/Plugins/MobileTool.Plugin.RemoteTranscode/RemoteTranscodeContracts.cs';
  const contracts = readAbs(path.join(ANDROID_REPO, contractsRel), errs, `${ANDROID_REPO}/${contractsRel}`);
  if (contracts) {
    if (!/record TranscodeDebugOptions\(/.test(contracts)) {
      errs.push('RemoteTranscodeContracts.cs 必须定义 TranscodeDebugOptions record');
    }
    if (!/TranscodeDebugOptions\?\s+Debug/.test(contracts)) {
      errs.push('TranscodeSessionRequest 必须携带 TranscodeDebugOptions? Debug');
    }
  }
  // 红线 5：HTTP 层必须把请求体 debug 对象解析进 session 请求（否则参数无法下发）
  const httpRel = 'src/Plugins/MobileTool.Plugin.RemoteTranscode/RemoteTranscodeHttpServer.cs';
  const http = readAbs(path.join(ANDROID_REPO, httpRel), errs, `${ANDROID_REPO}/${httpRel}`);
  if (http) {
    if (!/TryGetProperty\("debug"/.test(http)) {
      errs.push('RemoteTranscodeHttpServer 必须解析请求体 debug 对象');
    }
    // 双容器协商能力声明：缺省 container 必须归一化 fmp4，并接受 mpegts/ts
    if (!/"mpegts" or "ts"/.test(http) && !/"mpegts"/.test(http)) {
      errs.push('RemoteTranscodeHttpServer 必须接受 mpegts 容器');
    }
  }

  if (errs.length) fail(id, errs.join('; '));
  else
    pass(
      id,
      'csproj 无 FFmpegKit/glibc 静态 FFmpeg · NativeLibs 无 ffmpeg .so · MediaCodecEglZeroCopyAdapter 通过 _req.Debug 支持免打包动态调参',
    );
}

gateG1();
gateG2();
gateG3();

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
for (const p of passed) console.log(`✅ ${p.id}: ${p.detail}`);
for (const s of skipped) console.log(`⏭️  ${s.id}: ${s.detail}`);
for (const f of failures) console.error(`❌ ${f.id}: ${f.detail}`);

if (failures.length) {
  console.error(`\n远程转码共性根因门禁失败：${failures.length} 项未通过。`);
  process.exit(1);
}
console.log(
  `\n✅ 远程转码共性根因门禁全部通过（${passed.length} 通过 / ${skipped.length} 跳过，Android 仓库：${ANDROID_REPO}）。`,
);
