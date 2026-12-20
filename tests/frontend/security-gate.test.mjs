import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const gate = require('../../.githooks/security-gate.cjs');
const byId = Object.fromEntries(gate.RULES.map((r) => [r.id, r]));

test('SEC-MAC-ADDRESS blocks real MACs and allows RFC 7042 doc MACs', () => {
  const realMac = ['52', '54', '00', '98', '76', '54'].join(':');
  const realHyphen = ['52', '54', '00', '98', '76', '54'].join('-');
  assert.ok(byId['SEC-MAC-ADDRESS'].evaluate(`addr="${realMac}"`));
  assert.ok(byId['SEC-MAC-ADDRESS'].evaluate(`mac=${realHyphen}`));
  assert.equal(byId['SEC-MAC-ADDRESS'].evaluate('mac="02:00:5e:10:00:01"'), null);
  assert.equal(byId['SEC-MAC-ADDRESS'].evaluate('mac="00:53:00:00:00:01"'), null);
  assert.equal(byId['SEC-MAC-ADDRESS'].evaluate('mac="ff:ff:ff:ff:ff:ff"'), null);
  // PE header bytes without MAC context must not false-positive
  const peHeader = ['4D', '5A', '90', '00', '03', '00'].join('-');
  assert.equal(byId['SEC-MAC-ADDRESS'].evaluate(`header=${peHeader}`), null);
});

test('SEC-PUBLIC-IPV6 blocks global IPv6 and allows ULA/RFC 3849', () => {
  const pubV6 = ['2403', '2c81', '2000', '2040', '', 'a'].join(':');
  assert.ok(byId['SEC-PUBLIC-IPV6'].evaluate(`ip="${pubV6}"`));
  assert.equal(byId['SEC-PUBLIC-IPV6'].evaluate('ip="2001:db8::1"'), null);
  assert.equal(byId['SEC-PUBLIC-IPV6'].evaluate('ip="fd42:1d90:d9e1:2d84:1266:6aff:fecd:42ce"'), null);
  assert.equal(byId['SEC-PUBLIC-IPV6'].evaluate('ip="fe80::1"'), null);
});

test('SEC-UNMASKED-NETWORK-ADDRESS catches public IPv4 in value/proxyUrl/gateway context', () => {
  const pubV4 = ['198', '18', '0', '1'].join('.'); // benchmark safe
  assert.equal(byId['SEC-UNMASKED-NETWORK-ADDRESS'].evaluate(`value="${pubV4}"`), null);
  const nonDocPub = ['45', '33', '32', '156'].join('.');
  assert.ok(byId['SEC-UNMASKED-NETWORK-ADDRESS'].evaluate(`value="${nonDocPub}"`));
  assert.ok(byId['SEC-UNMASKED-NETWORK-ADDRESS'].evaluate(`proxyUrl="http://${nonDocPub}:8080"`));
  assert.equal(byId['SEC-UNMASKED-NETWORK-ADDRESS'].evaluate('dns="223.5.5.5"'), null);
  assert.equal(byId['SEC-UNMASKED-NETWORK-ADDRESS'].evaluate('value="192.0.2.10"'), null);
});

test('SEC-LAN-IPV4-STAGED enforces only on staged lines with allow-lan-ip opt-out', () => {
  const lanIP = ['10', '20', '30', '40'].join('.');
  // Disabled in full scan
  assert.equal(byId['SEC-LAN-IPV4-STAGED'].evaluate(`value="${lanIP}"`, { isStaged: false, filePath: 'plugins/foo/ui/index.html' }), null);
  // Blocked in staged diff
  assert.ok(byId['SEC-LAN-IPV4-STAGED'].evaluate(`value="${lanIP}"`, { isStaged: true, filePath: 'plugins/foo/ui/index.html' }));
  // Allowed when opted out or CIDR example
  assert.equal(byId['SEC-LAN-IPV4-STAGED'].evaluate(`value="${lanIP}" // security-gate: allow-lan-ip`, { isStaged: true, filePath: 'plugins/foo/a.go' }), null);
  assert.equal(byId['SEC-LAN-IPV4-STAGED'].evaluate('cidr="192.168.1.0/24"', { isStaged: true, filePath: 'plugins/foo/a.go' }), null);
  assert.equal(byId['SEC-LAN-IPV4-STAGED'].evaluate(`host="${lanIP}"`, { isStaged: true, filePath: 'scripts/deploy-remote.ps1' }), null);
});

test('hasInlineExemption requires exact rule id and non-empty reason, and never bypasses SEC-KNOWN-LEAKS', () => {
  assert.equal(gate.hasInlineExemption('x // security-gate:ignore SEC-PRIVATE-KEY reason=regex-pattern', 'SEC-PRIVATE-KEY'), true);
  assert.equal(gate.hasInlineExemption('x // security-gate:ignore SEC-PRIVATE-KEY reason=regex-pattern', 'SEC-OPENAI-KEY'), false);
  assert.equal(gate.hasInlineExemption('x // security-gate:ignore SEC-PRIVATE-KEY', 'SEC-PRIVATE-KEY'), false);
  assert.equal(gate.hasInlineExemption('x // security-gate:ignore SEC-KNOWN-LEAKS reason=nope', 'SEC-KNOWN-LEAKS'), false);
});
