import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  runAllChecks,
  scanGoPluginSource,
  scanManifestPortConflicts,
} from '../../scripts/check-plugin-security-gates.mjs';

test('PLG-GATE-01: 拦截长度绕过鉴权与未校验密钥的 AdminSession 伪造', () => {
  const badLen = `if len(tokenQuery) >= 16 { authorized = true }`;
  assert.ok(scanGoPluginSource('plugins/x/server.go', badLen).some((i) => i.rule === 'PLG-GATE-01'));

  const badMaskSafe = `if len(m.secrets) >= maxRegisteredSecrets { return }`;
  assert.equal(scanGoPluginSource('plugins/x/mask.go', badMaskSafe).length, 0);

  const badHeader = `
    authType := r.Header.Get("X-LWT-Auth-Type")
    if authType != "AdminSession" && subtle.ConstantTimeCompare([]byte(got), []byte(secret)) != 1 { return }
  `;
  assert.ok(scanGoPluginSource('plugins/x/server.go', badHeader).some((i) => i.rule === 'PLG-GATE-01'));

  const goodHeader = `
    got := r.Header.Get("X-LWT-Internal-Secret")
    if subtle.ConstantTimeCompare([]byte(got), []byte(secret)) != 1 { return }
    if r.Header.Get("X-LWT-Auth-Type") != "AdminSession" { return }
  `;
  assert.equal(scanGoPluginSource('plugins/x/server.go', goodHeader).length, 0);
});

test('PLG-GATE-02/03/05: 拦截无 ReadHeaderTimeout、无请求体限制与全网卡绑定', () => {
  const badSrv = `
    server := &http.Server{
      Addr: fmt.Sprintf(":%d", port),
      ReadTimeout: 5 * time.Second,
    }
    _ = json.NewDecoder(r.Body).Decode(&x)
  `;
  const rules = new Set(scanGoPluginSource('plugins/x/main.go', badSrv).map((i) => i.rule));
  assert.ok(rules.has('PLG-GATE-02'));
  assert.ok(rules.has('PLG-GATE-03'));
  assert.ok(rules.has('PLG-GATE-05'));

  const goodSrv = `
    server := &http.Server{
      Addr: fmt.Sprintf("127.0.0.1:%d", port),
      ReadHeaderTimeout: 10 * time.Second,
    }
    _ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&x)
  `;
  assert.equal(scanGoPluginSource('plugins/x/main.go', goodSrv).length, 0);
});

test('PLG-GATE-04: 检测常驻插件端口冲突，放行 OneShot 共享外部守护端口', () => {
  const bad = scanManifestPortConflicts([
    { id: 'a', profile: 'Resident', network: { port: 18098 } },
    { id: 'b', profile: 'Resident', network: { port: 18098 } },
  ]);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].rule, 'PLG-GATE-04');

  const okOneShot = scanManifestPortConflicts([
    { id: 'caddy-manager', profile: 'OneShot', network: { port: 2019 } },
    { id: 'caddy-server-manager', profile: 'OneShot', network: { port: 2019 } },
  ]);
  assert.equal(okOneShot.length, 0);
});

test('PLG-GATE-LIVE: 全仓 plugins/ 静态门禁零违规', () => {
  const res = runAllChecks();
  assert.deepEqual(res.issues, []);
});
