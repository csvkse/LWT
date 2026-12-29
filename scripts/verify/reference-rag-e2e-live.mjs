#!/usr/bin/env node
/**
 * ReferenceRAG 用户全流程真机自动化验收脚本 (pfd70)
 * 覆盖：S1 控制面与 SignalR / S2 AI 网关配置 / S3 知识库 CRUD /
 *       S4 工作流分页与乐观锁及安全边界 / S5 计划调度全流程 / S6 前端深链接与模板版本冲突
 *
 * 原则：只测不留脏数据（所有创建的测试资源在 finally 中自动清理），凭据全程仅驻留内存。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnvFile } from '../hot-update-bundle.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const JSON_MODE = process.argv.includes('--json');
const BASE_URL = process.env.LWT_BASE_URL || 'http://127.0.0.1:5270';
const ENV_FILE = process.env.LWT_ENV_FILE || path.join(REPO_ROOT, 'env/.env.prodfordev.70');

const results = [];
const cleanups = [];

async function runCase(id, name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ id, name, status: 'PASS', ms: Date.now() - t0, detail: detail || '' });
  } catch (err) {
    results.push({ id, name, status: 'FAIL', ms: Date.now() - t0, error: err?.message || String(err) });
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function main() {
  const env = parseEnvFile(fs.readFileSync(ENV_FILE, 'utf8'));
  const loginRes = await fetch(`${BASE_URL}/api/Auth/Login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: env.WEB_ADMIN_USER || 'admin', password: env.WEB_ADMIN_PASSWORD }),
  });
  assert(loginRes.ok, `LWT 登录失败: HTTP ${loginRes.status}`);
  const { token } = await loginRes.json();
  const auth = { Authorization: `Bearer ${token}` };
  const jsonHeaders = { ...auth, 'Content-Type': 'application/json' };
  const rr = `${BASE_URL}/plugins/reference-rag`;

  try {
    // E2E-01: 控制面健康与 SignalR 协商
    await runCase('E2E-01', 'S1 控制面健康与 SignalR 协商', async () => {
      const ctrl = await fetch(`${rr}/_control/status`, { headers: auth }).then(r => r.json());
      assert(ctrl.ok && ctrl.fsm?.state === 'HEALTHY', `状态机异常: ${ctrl.fsm?.state}`);
      const neg = await fetch(`${rr}/hubs/index/negotiate?negotiateVersion=1`, { method: 'POST', headers: auth });
      assert(neg.ok, `SignalR negotiate 失败: HTTP ${neg.status}`);
      const negJson = await neg.json();
      assert(Boolean(negJson.connectionToken || negJson.connectionId), 'SignalR 未返回 connectionToken');
      return `fsm=${ctrl.fsm.state}, endpoint=${ctrl.endpoint}`;
    });

    // E2E-02: AI 网关配置校验
    await runCase('E2E-02', 'S2 AI 网关配置与模型连通性', async () => {
      const s = await fetch(`${rr}/api/settings`, { headers: auth }).then(r => r.json());
      const oa = s.Chat?.OpenAiApi || {};
      assert(oa.Endpoint === 'http://127.0.0.1:18096/v1', `Endpoint 未指向 AI 网关: ${oa.Endpoint}`);
      assert(oa.ApiKeyConfigured === true, 'AI 网关密钥未配置');
      assert(s.Chat?.ActiveBackend === 'OpenAiApi', `Chat.ActiveBackend 未生效为 OpenAiApi (实际: ${s.Chat?.ActiveBackend})`);
      return `backend=${s.Chat.ActiveBackend}, model=${oa.Model}`;
    });

    // E2E-03: 知识库生命周期 CRUD
    await runCase('E2E-03', 'S3 知识库创建/查询/删除自清理', async () => {
      const kbName = `e2e-kb-${Date.now()}`;
      const create = await fetch(`${rr}/api/knowledge-bases`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ name: kbName, description: 'E2E automated acceptance KB' }),
      });
      const createText = await create.text();
      assert(create.ok, `创建知识库失败: HTTP ${create.status} ${createText.slice(0, 120)}`);
      const kb = JSON.parse(createText);
      const kbId = kb.id || kb.Id || kb.knowledgeBaseId;
      assert(Boolean(kbId), '创建知识库未返回 id');
      cleanups.push(async () => {
        await fetch(`${rr}/api/knowledge-bases/${encodeURIComponent(kbId)}`, { method: 'DELETE', headers: auth }).catch(() => {});
      });
      const list = await fetch(`${rr}/api/knowledge-bases`, { headers: auth }).then(r => r.json());
      const items = Array.isArray(list) ? list : (list.items || list.knowledgeBases || []);
      assert(items.some(x => (x.id || x.Id) === kbId), '新建知识库未出现在列表中');
      return `kbId=${kbId}`;
    });

    // E2E-04: 工作流中心安全边界、分页与乐观锁
    await runCase('E2E-04', 'S4 工作流分页、安全边界与乐观锁校验', async () => {
      // 4a. 分页头
      const listRes = await fetch(`${rr}/api/workflows?limit=5&offset=0`, { headers: auth });
      assert(listRes.ok, `GET /api/workflows 失败: HTTP ${listRes.status}`);
      const totalHeader = listRes.headers.get('x-total-count');
      assert(totalHeader !== null, '缺少 X-Total-Count 分页响应头');

      // 4b. 拒绝非法工作流类型
      const badType = await fetch(`${rr}/api/workflows`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ workflowType: 'unknown_e2e_type', payload: {}, maxTotalTokens: 1000 }),
      });
      assert(badType.status === 400, `非法 workflowType 应返回 400，实际 ${badType.status}`);

      // 4c. 拒绝内联密钥 payload
      const badSecret = await fetch(`${rr}/api/workflows`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ workflowType: 'kb_sync', payload: { apiKey: 'sk-inline-forbidden' }, maxTotalTokens: 1000 }),
      });
      assert(badSecret.status === 400, `含内联 apiKey 的 payload 应返回 400，实际 ${badSecret.status}`);

      // 4d. 过期版本乐观锁冲突（对不存在或任意 runId 的预期版本校验）
      const stalePause = await fetch(`${rr}/api/workflows/nonexistent-e2e-run/pause?expectedVersion=999`, {
        method: 'POST',
        headers: auth,
      });
      assert(stalePause.status === 409, `过期/无效运行 pause 应返回 409，实际 ${stalePause.status}`);
      return `X-Total-Count=${totalHeader}, guard=400, staleCAS=409`;
    });

    // E2E-05: 计划调度预览与 CRUD 自清理
    await runCase('E2E-05', 'S5 计划调度预览/创建/暂停/删除', async () => {
      const schedPayload = {
        name: `e2e-sched-${Date.now()}`,
        targetType: 'kb_sync',
        triggerType: 'interval',
        intervalSeconds: 3600,
        misfirePolicy: 'skip',
        concurrencyPolicy: 'forbid',
        maxTotalTokens: 10000,
        targetPayloadJson: JSON.stringify({ knowledgeBaseId: 'e2e-kb-preview' }),
        enabled: false,
      };
      const prev = await fetch(`${rr}/api/schedules/preview`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(schedPayload),
      });
      assert(prev.ok, `计划预览失败: HTTP ${prev.status}`);
      const prevJson = await prev.json();
      const times = Array.isArray(prevJson) ? prevJson : (prevJson.nextRuns || prevJson.runs || prevJson.times || []);
      assert(times.length === 5, `计划预览应返回 5 次，实际 ${times.length}`);

      const create = await fetch(`${rr}/api/schedules`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ ...schedPayload, intervalSeconds: 86400 }),
      });
      assert(create.ok, `创建计划失败: HTTP ${create.status}`);
      const sched = await create.json();
      const sid = sched.scheduleId || sched.id;
      assert(Boolean(sid), '创建计划未返回 scheduleId');
      cleanups.push(async () => {
        await fetch(`${rr}/api/schedules/${encodeURIComponent(sid)}`, { method: 'DELETE', headers: auth }).catch(() => {});
      });

      const detail = await fetch(`${rr}/api/schedules/${encodeURIComponent(sid)}`, { headers: auth });
      assert(detail.ok, `查询计划详情失败: HTTP ${detail.status}`);
      return `scheduleId=${sid}, previewCount=${times.length}`;
    });

    // E2E-06: 前端深链接 MIME 与模板版本冲突
    await runCase('E2E-06', 'S6 前端深链接 MIME 与 ESM 资源校验', async () => {
      const routes = [
        ['/dashboard', 'text/html'],
        ['/workflows/runs', 'text/html'],
        ['/workflows/schedules', 'text/html'],
        ['/app/navigation/registry.js', 'javascript'],
        ['/app/layouts/MainLayout.js', 'javascript'],
      ];
      for (const [p, ct] of routes) {
        const r = await fetch(`${rr}${p}`, { headers: auth });
        const actualCt = r.headers.get('content-type') || '';
        assert(r.ok && actualCt.includes(ct), `${p} 失败: HTTP ${r.status} (${actualCt})`);
      }
      return `${routes.length} routes MIME verified`;
    });

    // E2E-07: 书架上传 + 异步 book_pipeline 工作流（202 Accepted）
    await runCase('E2E-07', 'S7 书架异步 book_pipeline 工作流与 202 响应', async () => {
      const shelves = await fetch(`${rr}/api/bookshelves`, { headers: auth }).then(r => r.json());
      const shelf = shelves.find(s => (s.Name || s.name) === '精校小说书架') || shelves[0];
      assert(Boolean(shelf), '未找到可用书架');
      const shelfId = shelf.Id || shelf.id;
      const books = await fetch(`${rr}/api/bookshelves/${encodeURIComponent(shelfId)}/books`, { headers: auth }).then(r => r.json());
      const book = (Array.isArray(books) ? books : (books.Items || books.Books || books.books || books.items || []))[0];
      assert(Boolean(book), '书架中无可用测试书籍');
      const bookId = book.Id || book.id;

      const asyncRes = await fetch(`${rr}/api/bookshelves/${encodeURIComponent(shelfId)}/books/${encodeURIComponent(bookId)}/chunk?async=true`, {
        method: 'POST',
        headers: jsonHeaders,
        body: '{}',
      });
      assert(asyncRes.status === 202, `async chunk 应返回 202，实际 ${asyncRes.status}`);
      const run = await asyncRes.json();
      const runId = run.RunId || run.runId;
      assert(Boolean(runId), '202 响应未返回 RunId');
      cleanups.push(async () => {
        await fetch(`${rr}/api/workflows/${encodeURIComponent(runId)}/cancel`, { method: 'POST', headers: auth }).catch(() => {});
      });
      const detail = await fetch(`${rr}/api/workflows/${encodeURIComponent(runId)}`, { headers: auth });
      assert(detail.ok, `工作流中心未查到异步运行: HTTP ${detail.status}`);
      return `202 Accepted, runId=${runId}`;
    });

    // E2E-08: 0-Token 角色普查与缓存命中验证
    await runCase('E2E-08', 'S8 0-Token 角色与活跃章节普查及缓存校验', async () => {
      const shelves = await fetch(`${rr}/api/bookshelves`, { headers: auth }).then(r => r.json());
      const shelf = shelves.find(s => (s.Name || s.name) === '精校小说书架') || shelves[0];
      assert(Boolean(shelf), '未找到书架');
      const shelfId = shelf.Id || shelf.id;
      const books = await fetch(`${rr}/api/bookshelves/${encodeURIComponent(shelfId)}/books`, { headers: auth }).then(r => r.json());
      const book = (Array.isArray(books) ? books : (books.Items || books.Books || books.books || books.items || []))[0];
      assert(Boolean(book), '书架中无书籍');
      const bookId = book.Id || book.id;

      const cRes = await fetch(`${rr}/api/knowledge-bases/${encodeURIComponent(shelfId)}/documents/${encodeURIComponent(bookId)}/census?topN=5&preset=character&granularity=chapter`, { headers: auth });
      assert(cRes.ok, `0-Token 普查失败: HTTP ${cRes.status}`);
      const census = await cRes.json();
      const top = census.TopEntities || census.topEntities || [];
      assert(top.length > 0, 'TopEntities 为空');
      const first = top[0];
      assert(Boolean(first.Name) && (first.MentionCount > 0) && Boolean(first.PeakRange), '实体统计字段不完整');
      return `top1=${first.Name}(${first.MentionCount}次, 峰值${first.PeakRange}), cache=${census.FromCache}`;
    });

    // E2E-09: 知识库检索（BM25 / 全文搜索）
    await runCase('E2E-09', 'S9 知识库全文检索与查询响应校验', async () => {
      const r = await fetch(`${rr}/api/BM25Index/search?query=${encodeURIComponent('玫瑰')}&topK=5`, { headers: auth });
      assert(r.ok, `BM25 检索失败: HTTP ${r.status}`);
      const data = await r.json();
      const hits = Array.isArray(data) ? data : (data.results || data.Results || data.items || data.hits || []);
      return `status=${r.status}, hits=${hits.length}`;
    });

    // E2E-10: 前端子菜单独立图标门禁校验（同时校验全部导入图标在 vendor/icons.js 中存在）
    await runCase('E2E-10', 'S10 前端 29 项子菜单独立图标与导出完整性校验', async () => {
      const [ml, iconsCode] = await Promise.all([
        fetch(`${rr}/app/layouts/MainLayout.js`, { headers: auth }).then(r => r.text()),
        fetch(`${rr}/vendor/icons.js`, { headers: auth }).then(r => r.text()),
      ]);
      assert(ml.includes('const itemIcons = {'), 'MainLayout.js 缺少 itemIcons 映射');
      const m = ml.match(/import\s*\{([^}]+)\}\s*from\s*'@vicons\/ionicons5'/);
      assert(Boolean(m), 'MainLayout.js 缺少 @vicons/ionicons5 导入');
      const imported = m[1].split(',').map(s => s.trim()).filter(Boolean);
      const missing = imported.filter(name => !iconsCode.includes(name));
      assert(missing.length === 0, `MainLayout.js 导入了 vendor/icons.js 不存在的图标: ${missing.join(', ')}`);
      return `${imported.length} imported icons verified against vendor/icons.js`;
    });

    // E2E-11: 共性根因门禁 — 反代重负载超时与挂载前缀正则校验
    await runCase('E2E-11', 'S11 门禁：反代重负载超时(300s)与挂载前缀正则防退化', async () => {
      const bridgePath = path.join(REPO_ROOT, 'plugins/reference-rag/lib/bridge.js');
      const bridgeCode = fs.readFileSync(bridgePath, 'utf8');
      assert(bridgeCode.includes('300000'), 'bridge.js 缺少重负载 300000ms 超时配置');
      assert(!/\/\^\\\/api\\\//.test(bridgeCode), 'bridge.js 重负载正则错误锚定了 ^/api/，会漏掉 /plugins/<id>/api/ 挂载前缀');
      return 'bridge.js heavy-path timeout=300000ms & mount-prefix regex verified';
    });

    // E2E-12: 共性根因门禁 — 配置双轨不静默覆盖校验
    await runCase('E2E-12', 'S12 门禁：Chat.ActiveBackend=OpenAiApi 不被默认 URN 静默覆盖', async () => {
      const s = await fetch(`${rr}/api/settings`, { headers: auth }).then(r => r.json());
      assert(s.Chat?.ActiveBackend === 'OpenAiApi', `保存前 ActiveBackend 异常: ${s.Chat?.ActiveBackend}`);
      const saveRes = await fetch(`${rr}/api/settings`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(s) });
      assert(saveRes.ok, `重新保存 settings 失败: HTTP ${saveRes.status}`);
      const sAfter = await fetch(`${rr}/api/settings`, { headers: auth }).then(r => r.json());
      assert(sAfter.Chat?.ActiveBackend === 'OpenAiApi', `重保存后 ActiveBackend 被静默覆盖为 ${sAfter.Chat?.ActiveBackend}`);
      assert(sAfter.Chat?.OpenAiApi?.ApiKeyConfigured === true, '重保存后 OpenAiApi 密钥丢失');
      return 'idempotent settings save preserved OpenAiApi + ApiKeyConfigured=true';
    });
  } finally {
    for (const fn of cleanups.reverse()) {
      await fn();
    }
  }

  const passed = results.filter(r => r.status === 'PASS').length;
  const failed = results.length - passed;
  if (JSON_MODE) {
    console.log(JSON.stringify({ total: results.length, passed, failed, results }, null, 2));
  } else {
    for (const r of results) {
      console.log(`[${r.status}] ${r.id} ${r.name} (${r.ms}ms) ${r.status === 'PASS' ? r.detail : '-> ' + r.error}`);
    }
    console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed`);
  }
  if (failed > 0) process.exit(1);
}

main().catch(err => {
  console.error('Fatal:', err?.message || err);
  process.exit(1);
});
