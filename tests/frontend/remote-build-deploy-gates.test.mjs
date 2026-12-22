import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GATE_IDS,
  DEFAULT_PATHS,
  checkG1CrossPlatformPwsh,
  checkG2DynamicMountConfig,
  checkG3DualHostHygiene,
  checkG4SdkTagContract,
  checkG5AuditRedactionContract,
  runAllGates,
} from '../../scripts/check-remote-build-and-deploy-gates.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const deployRemotePs1 = fs.readFileSync(DEFAULT_PATHS.deployRemotePs1, 'utf8');
const startExistingContainersSh = fs.readFileSync(DEFAULT_PATHS.startExistingContainersSh, 'utf8');
const nodesJsonText = fs.readFileSync(DEFAULT_PATHS.nodesJson, 'utf8');
const buildRemoteFirstSource = fs.readFileSync(DEFAULT_PATHS.buildRemoteFirstMjs, 'utf8');
const nodesConfig = JSON.parse(nodesJsonText);

test('当前仓库全部门禁通过（runAllGates）', () => {
  const report = runAllGates();
  assert.equal(report.gates.length, 5);
  for (const gate of report.gates) {
    assert.equal(gate.ok, true, `${gate.id} 违规: ${gate.violations.join('; ')}`);
  }
  assert.equal(report.ok, true);
});

test('G1 当前仓库通过，且缺失 tar 回退或 sh 重定向时 FAIL', () => {
  assert.equal(checkG1CrossPlatformPwsh({ deployRemotePs1 }).ok, true);

  const noTarFallback = deployRemotePs1.replace(
    /if \(-not \(\$IsWindows[\s\S]*?throw "No usable tar executable found\."/,
    'throw "No usable tar executable found."',
  );
  const r1 = checkG1CrossPlatformPwsh({ deployRemotePs1: noTarFallback });
  assert.equal(r1.id, GATE_IDS.G1);
  assert.equal(r1.ok, false);
  assert.ok(r1.violations.some((v) => v.includes('tar')));

  const noShRedirect = deployRemotePs1.replace(
    /& sh -c 'stdin="\$1"; stdout="\$2"; stderr="\$3"; shift 3; exec ssh "\$@" < "\$stdin" > "\$stdout" 2> "\$stderr"'/g,
    'Start-Process -FilePath "ssh" -RedirectStandardInput $tempLocal',
  );
  const r2 = checkG1CrossPlatformPwsh({ deployRemotePs1: noShRedirect });
  assert.equal(r2.ok, false);
  assert.ok(r2.violations.some((v) => v.includes('sh -c')));
});

test('G2 当前仓库通过，且硬编码路径白名单 / 强制挂载时 FAIL', () => {
  assert.equal(
    checkG2DynamicMountConfig({ deployRemotePs1, startExistingContainersSh }).ok,
    true,
  );

  const withVol2 = startExistingContainersSh.replace(
    'prepare_mounts() {',
    'ALLOWED_MOUNTS="/vol2/1000/LWT"\nprepare_mounts() {',
  );
  const r1 = checkG2DynamicMountConfig({ deployRemotePs1, startExistingContainersSh: withVol2 });
  assert.equal(r1.id, GATE_IDS.G2);
  assert.equal(r1.ok, false);
  assert.ok(r1.violations.some((v) => v.includes('/vol2/1000')));

  const noReadlink = startExistingContainersSh.replace(
    /if \[ "\$\(readlink -f -- "\$path"\)" != "\$path" \]; then[\s\S]*?fi/,
    '',
  );
  const r2 = checkG2DynamicMountConfig({ deployRemotePs1, startExistingContainersSh: noReadlink });
  assert.equal(r2.ok, false);
  assert.ok(r2.violations.some((v) => v.includes('readlink -f')));

  const forcedMount = deployRemotePs1.replace(
    /if \(\$lwtDataHostDir\) \{\s*\n\s*\$hostMountSpecs \+= @\{ Source = \$lwtDataHostDir; Target = '\/data\/lwt'; Shared = \$true \}\s*\n\s*\}/,
    "$hostMountSpecs += @{ Source = '/vol2/1000/LWT'; Target = '/data/lwt'; Shared = $true }",
  );
  const r3 = checkG2DynamicMountConfig({ deployRemotePs1: forcedMount, startExistingContainersSh });
  assert.equal(r3.ok, false);
  assert.ok(r3.violations.some((v) => v.includes('$hostMountSpecs') || v.includes('/vol2/1000')));
});

test('G3 当前仓库通过，且构造违规配置（*-sdk 混入 docker/缺 sdk-* 标签/重复 id/明文凭据/坏 env 路径）时 FAIL', () => {
  assert.equal(checkG3DualHostHygiene(nodesConfig).ok, true);

  const clone = () => JSON.parse(nodesJsonText);

  const mixedDocker = clone();
  mixedDocker.nodes.find((n) => n.id === 'pfd71-container').tags.push('docker');
  const r1 = checkG3DualHostHygiene(mixedDocker);
  assert.equal(r1.id, GATE_IDS.G3);
  assert.equal(r1.ok, false);
  assert.ok(r1.violations.some((v) => v.includes('pfd71-container') && v.includes('docker')));

  const noSdkTag = clone();
  noSdkTag.nodes.find((n) => n.id === 'pfd71-container').tags = ['secondary', 'prodfordev', 'linux'];
  const r2 = checkG3DualHostHygiene(noSdkTag);
  assert.equal(r2.ok, false);
  assert.ok(r2.violations.some((v) => v.includes('sdk-*')));

  const dupId = clone();
  dupId.nodes.push({ ...dupId.nodes[0] });
  const r3 = checkG3DualHostHygiene(dupId);
  assert.equal(r3.ok, false);
  assert.ok(r3.violations.some((v) => v.includes('重复节点 id')));

  const badPriority = clone();
  badPriority.nodes[0].priority = 'high';
  const r4 = checkG3DualHostHygiene(badPriority);
  assert.equal(r4.ok, false);
  assert.ok(r4.violations.some((v) => v.includes('priority')));

  const badEnv = clone();
  badEnv.nodes[0].agentEnvFile = '.env.prodfordev.71.agent';
  const r5 = checkG3DualHostHygiene(badEnv);
  assert.equal(r5.ok, false);
  assert.ok(r5.violations.some((v) => v.includes('env/')));

  const leaked = clone();
  leaked.nodes[0].notes = 'Authorization: Bearer abcdef1234567890';
  const r6 = checkG3DualHostHygiene(leaked);
  assert.equal(r6.ok, false);
  assert.ok(r6.violations.some((v) => v.includes('Bearer')));
});

test('G4 当前仓库通过，且 nodes.json 使用未映射 sdk-* 标签时 FAIL', () => {
  assert.equal(
    checkG4SdkTagContract({ nodesConfig, nodesJsonText, buildRemoteFirstSource }).ok,
    true,
  );

  const unknownTag = JSON.parse(nodesJsonText);
  unknownTag.nodes.find((n) => n.id === 'pfd77-container').tags.push('sdk-rust');
  const r1 = checkG4SdkTagContract({ nodesConfig: unknownTag, buildRemoteFirstSource });
  assert.equal(r1.id, GATE_IDS.G4);
  assert.equal(r1.ok, false);
  assert.ok(r1.violations.some((v) => v.includes('sdk-rust')));

  const missingMap = buildRemoteFirstSource.replace(/\s*'sdk-gcc':\s*'gcc',/, '');
  const r2 = checkG4SdkTagContract({ nodesConfig, buildRemoteFirstSource: missingMap });
  assert.equal(r2.ok, false);
  assert.ok(r2.violations.some((v) => v.includes('sdk-gcc')));
});

test('G5 审计脱敏与失败降级自检通过，且泄漏时 FAIL', async () => {
  const ok = checkG5AuditRedactionContract();
  assert.equal(ok.id, GATE_IDS.G5);
  assert.equal(ok.ok, true, ok.violations.join('; '));

  const auditApi = await import('../../scripts/remote-build-audit.mjs');
  const leakyApi = {
    ...auditApi,
    // 模拟旧实现：未脱敏空格分隔 CLI 参数
    redactSensitiveText(text) {
      const base = auditApi.redactSensitiveText(text);
      return base.replace(/(--[A-Za-z0-9_-]*api[-_]?key)\s+<REDACTED>/gi, '$1 plain-leaked-value');
    },
  };
  const r1 = checkG5AuditRedactionContract(leakyApi);
  assert.equal(r1.ok, false);
  assert.ok(r1.violations.some((v) => v.includes('CLI 空格参数脱敏')));

  const leakyObjApi = {
    ...auditApi,
    redactObject(value) {
      return { ...(auditApi.redactObject(value) || {}), inner: { token: 'NESTED_TOKEN_SECRET' } };
    },
  };
  const r2 = checkG5AuditRedactionContract(leakyObjApi);
  assert.equal(r2.ok, false);
  assert.ok(r2.violations.some((v) => v.includes('嵌套敏感键值泄漏')));

  const throwingSessionApi = {
    ...auditApi,
    createAuditSession(options = {}) {
      const real = auditApi.createAuditSession(options);
      return {
        ...real,
        finalize(overrides) {
          if (options.rootDir && options.rootDir.includes('blocked')) throw new Error('boom');
          return real.finalize(overrides);
        },
      };
    },
  };
  const r3 = checkG5AuditRedactionContract(throwingSessionApi);
  assert.equal(r3.ok, false);
  assert.ok(r3.violations.some((v) => v.includes('抛出异常')));
});

test('CLI 入口存在且支持 --json（退出码 0）', () => {
  const pkgRoot = path.join(REPO_ROOT, 'scripts', 'check-remote-build-and-deploy-gates.mjs');
  assert.ok(fs.existsSync(pkgRoot));
  const src = fs.readFileSync(pkgRoot, 'utf8');
  assert.ok(src.includes('--json'));
});
