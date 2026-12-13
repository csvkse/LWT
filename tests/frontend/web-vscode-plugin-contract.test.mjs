import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

// Point the plugin's config store at a throwaway volume *before* importing it,
// so the contract tests never write into the repository (a real secrets.json
// would otherwise land under plugins/web-vscode/storage).
const tempVolume = fs.mkdtempSync(path.join(os.tmpdir(), 'wvs-contract-'));
process.env.WEBVSCODE_VOLUME_DIR = tempVolume;

const PLUGIN_DIR = 'plugins/web-vscode';
const configModule = await import('../../plugins/web-vscode/lib/config.js');
const { VscodeSupervisor } = await import('../../plugins/web-vscode/lib/vscode.js');
const { DEFAULT_CONFIG, loadConfig, publicConfig, saveConfig } = configModule;

before(() => {
  assert.ok(tempVolume.startsWith(os.tmpdir()), 'contract tests must run on a temp volume');
});

after(() => {
  fs.rmSync(tempVolume, { recursive: true, force: true });
});

test('WVS-01: 清单声明 Resident + 端口 + Ingress 控制台契约', () => {
  const manifest = JSON.parse(fs.readFileSync(`${PLUGIN_DIR}/plugin.json`, 'utf8'));
  assert.equal(manifest.id, 'web-vscode');
  assert.equal(manifest.profile, 'Resident');
  assert.equal(manifest.runtime, 'Bash');
  assert.equal(manifest.entrypoint, 'hooks/boot.sh');
  assert.equal(manifest.network.mode, 'port');
  assert.equal(manifest.network.port, 18083);
  assert.equal(manifest.ingress.routes[0].security.auth, 'platform_session');
  assert.equal(manifest.ingress.routes[0].transport.mode, 'http_reverse_proxy');
  assert.equal(manifest.ui.entry, 'ui/index.html');
});

test('WVS-02: 清单不含任何凭据字段', () => {
  const raw = fs.readFileSync(`${PLUGIN_DIR}/plugin.json`, 'utf8');
  for (const needle of ['bridgeToken', 'password', 'apiKey']) {
    assert.equal(raw.includes(needle), false, `manifest must not contain ${needle}`);
  }
});

test('WVS-03: 配置默认值不接收任意键，且密钥字段永远不回显', () => {
  const cfg = loadConfig();
  assert.deepEqual(Object.keys(cfg).sort(), Object.keys(DEFAULT_CONFIG).sort());

  const pub = publicConfig();
  assert.equal(pub.bridgeToken, undefined, 'bridge token must never be returned');
  assert.equal(typeof pub.bridgeTokenSet, 'boolean');
});

test('WVS-04: saveConfig 过滤未知键与非法端口', () => {
  const saved = saveConfig({ vscodePort: 70000, listenHost: '127.0.0.1', bogusKey: 'x', extraArgs: ['a', 1] });
  assert.notEqual(saved.vscodePort, 70000, 'out-of-range port must be rejected');
  assert.equal(saved.bogusKey, undefined, 'unknown keys must be dropped');
  assert.deepEqual(saved.extraArgs, ['a', '1']);
});

test('WVS-05: coderaft 启动参数关闭 URL token 且带数据目录', () => {
  const sup = new VscodeSupervisor(() => ({ ...DEFAULT_CONFIG, workspacesRoot: '/tempxyz/ws' }));
  const args = sup.buildArgs({ ...DEFAULT_CONFIG, workspacesRoot: '/tempxyz/ws' });
  assert.ok(args.includes('--without-connection-token'), 'URL tokens must stay disabled');
  assert.ok(args.includes('--default-folder'));
  assert.ok(args.includes('--server-data-dir'));
  assert.ok(args.includes('--extensions-dir'));
  assert.ok(args.includes('--disable-telemetry'));
  assert.equal(args.includes('--connection-token'), false, 'no plaintext token may appear in argv');
});

test('WVS-06: 未安装时 start 返回 stopped 并给出原因，不抛异常', async () => {
  const sup = new VscodeSupervisor(() => DEFAULT_CONFIG);
  sup.resolveCli = () => null;
  const snap = await sup.start();
  assert.equal(snap.state, 'stopped');
  assert.match(snap.lastError, /not installed/);
});

test('WVS-07: 快照与日志尾部有界，stop 在未运行时是幂等的', async () => {
  const sup = new VscodeSupervisor(() => DEFAULT_CONFIG);
  for (let i = 0; i < 500; i += 1) sup.log(`line-${i}`);
  assert.equal(sup.tail(10).length, 10, 'tail must be bounded by the requested count');
  assert.ok(sup.tail(100000).length <= 400, 'tail must respect the ring buffer cap');

  const snap = sup.snapshot();
  assert.equal(snap.state, 'stopped');
  assert.equal(snap.pid, null);

  const stopped = await sup.stop();
  assert.equal(stopped.state, 'stopped', 'stop on a stopped supervisor must not throw');
});

test('WVS-08: IDE 子进程 PATH 含 cloudcli 发布的 agent 目录', () => {
  // The plugin always runs inside the Linux container, where PATH is
  // colon-separated. The test host may be Windows (semicolons), so pin a
  // POSIX-shaped PATH with a deliberate duplicate instead of trusting the host.
  const original = process.env.PATH;
  process.env.PATH = '/usr/bin:/bin:/usr/bin';
  try {
    const sup = new VscodeSupervisor(() => DEFAULT_CONFIG);
    const env = sup.buildEnv();
    const parts = env.PATH.split(':');
    assert.ok(parts.includes('/root/.local/bin'), 'claude shim lives in /root/.local/bin');
    assert.ok(parts.includes('/usr/local/bin'));
    assert.ok(parts.includes('/usr/local/sbin'));
    for (const dir of ['/usr/bin', '/bin']) {
      assert.ok(parts.includes(dir), `inherited PATH entry ${dir} must be preserved`);
    }
    assert.equal(new Set(parts).size, parts.length, 'PATH must not contain duplicates');
  } finally {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
  }
});

test('WVS-09: IDE HOME 的 rc 文件幂等注入 agent PATH 块', () => {
  const sup = new VscodeSupervisor(() => DEFAULT_CONFIG);
  sup.ensureHomeAgentPath();
  sup.ensureHomeAgentPath();
  const home = path.join(tempVolume, 'home');
  for (const name of ['.bashrc', '.profile']) {
    const text = fs.readFileSync(path.join(home, name), 'utf8');
    const occurrences = text.split('# >>> web-vscode: agent bins >>>').length - 1;
    assert.equal(occurrences, 1, `${name} must contain exactly one marker block`);
    assert.ok(text.includes('/root/.local/bin'));
  }
});
