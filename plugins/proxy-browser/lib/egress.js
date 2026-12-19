'use strict';

/**
 * EgressGuard — whitelist + post-DNS IP validation for proxy-browser.
 *
 * Responsibility chain:
 *   scheme (http/https only) -> reject embedded credentials ->
 *   site whitelist / resource hosts -> DNS resolution -> validate every
 *   resolved IPv4/IPv6/IPv4-mapped address -> block LWT self-loop admin and
 *   plugin ports -> caller connects to the validated address.
 *
 * A custom `resolve` function can be injected for unit tests.
 *
 * @module proxy-browser/egress
 */

const net = require('node:net');
const dns = require('node:dns');
const os = require('node:os');

const DEFAULT_ADMIN_PORTS = [5270, 5271, 5272];
const DEFAULT_PLUGIN_PORTS = [18091, 18098, 18099];

class EgressError extends Error {
  constructor(code, status, message, details) {
    super(message || code);
    this.name = 'EgressError';
    this.code = code;
    this.status = status || 403;
    this.details = details || {};
  }
}

function normalizeHost(hostname) {
  let host = String(hostname || '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

function hostMatchesPattern(host, pattern) {
  const target = normalizeHost(host);
  const raw = String(pattern || '').trim().toLowerCase();
  if (!target || !raw || raw === '*') return false;
  if (raw.startsWith('*.')) {
    const suffix = normalizeHost(raw.slice(2));
    if (!suffix) return false;
    return target.length > suffix.length + 1 && target.endsWith(`.${suffix}`);
  }
  return target === normalizeHost(raw);
}

function hostMatchesSite(site, host) {
  if (!site) return false;
  // Prefer the declared authority; resource hosts are also part of the same
  // website's whitelist policy.
  if (hostMatchesPattern(host, site.authority)) return true;
  const resources = Array.isArray(site.allowedResourceHosts) ? site.allowedResourceHosts : [];
  return resources.some((pattern) => hostMatchesPattern(host, pattern));
}

function parseIPv4(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function parseIPv6(ip) {
  let value = String(ip).trim().toLowerCase();
  if (!value) return null;
  const zoneIndex = value.indexOf('%');
  if (zoneIndex >= 0) value = value.slice(0, zoneIndex);

  // Embedded dotted-quad tail (e.g. ::ffff:127.0.0.1).
  if (value.includes('.')) {
    const lastColon = value.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4 = parseIPv4(value.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    value = `${value.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => (part === '' ? [] : part.split(':'));
  let left = parse(halves[0]);
  let right = halves.length === 2 ? parse(halves[1]) : [];
  const total = left.length + right.length;
  if (halves.length === 1) {
    if (total !== 8) return null;
  } else {
    if (total > 7) return null;
    const zeros = new Array(8 - total).fill('0');
    left = left.concat(zeros);
  }
  const groups = left.concat(right);
  if (groups.length !== 8) return null;
  const out = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    out.push(Number.parseInt(group, 16));
  }
  return out;
}

function ipv6ToIPv4(groups) {
  // IPv4-mapped ::ffff:a.b.c.d
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
    && groups[4] === 0 && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff];
  }
  // IPv4-compatible ::a.b.c.d (deprecated but still parsed)
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
    && groups[4] === 0 && groups[5] === 0 && (groups[6] !== 0 || groups[7] > 1)) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff];
  }
  return null;
}

function inIPv4Range(octets, base, prefix) {
  const b = parseIPv4(base);
  if (!b) return false;
  const addr = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  const network = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  const mask = prefix === 0 ? 0 : (~((1 << (32 - prefix)) - 1)) >>> 0;
  return (addr & mask) === (network & mask);
}

const PUBLIC_BLOCKED_V4 = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
  ['255.255.255.255', 32]
];

function isBlockedPublicIPv4(octets) {
  if (octets[0] === 0) return true;
  return PUBLIC_BLOCKED_V4.some(([base, prefix]) => inIPv4Range(octets, base, prefix));
}

function isBlockedPublicIPv6(groups) {
  if (groups.every((g) => g === 0)) return true;
  // ::1
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
  // fc00::/7 unique local
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link local
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  // ff00::/8 multicast
  if ((groups[0] & 0xff00) === 0xff00) return true;
  // 2001:db8::/32 documentation
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
  // 2002::/16 6to4 (can embed private IPv4)
  if (groups[0] === 0x2002) return true;
  // 2001:0000::/32 Teredo (can embed private IPv4)
  if (groups[0] === 0x2001 && groups[1] === 0x0000) return true;
  // 64:ff9b::/96 NAT64 well-known prefix (can embed private IPv4)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) return true;
  // 64:ff9b:1::/48 NAT64 local-use prefix
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) return true;
  // 100::/64 discard-only
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;
  // 2001:2::/48 benchmarking
  if (groups[0] === 0x2001 && groups[1] === 0x0002 && groups[2] === 0) return true;
  return false;
}

function isMetadataIp(address) {
  const raw = normalizeHost(address);
  if (net.isIPv4(raw)) return raw === '169.254.169.254';
  if (net.isIPv6(raw)) {
    const groups = parseIPv6(raw);
    if (!groups) return false;
    const mapped = ipv6ToIPv4(groups);
    if (mapped) {
      return mapped[0] === 169 && mapped[1] === 254 && mapped[2] === 169 && mapped[3] === 254;
    }
    // AWS EC2 IPv6 IMDS fd00:ec2::254
    return groups[0] === 0xfd00 && groups[1] === 0x0ec2
      && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 && groups[6] === 0
      && groups[7] === 0x0254;
  }
  return false;
}

function collectLocalAddresses() {
  const set = new Set();
  try {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces || {})) {
      for (const info of interfaces[name] || []) {
        if (!info || !info.address) continue;
        const addr = normalizeHost(info.address);
        if (addr) set.add(addr);
      }
    }
  } catch { /* best effort */ }
  return set;
}

/**
 * Classify one IP address.
 * @returns {{ version: number|null, loopback: boolean, blockedPublic: boolean }}
 */
function classifyIp(address) {
  const raw = normalizeHost(address);
  if (net.isIPv4(raw)) {
    const octets = parseIPv4(raw);
    if (!octets) return { version: null, loopback: false, blockedPublic: true };
    return {
      version: 4,
      loopback: octets[0] === 127,
      blockedPublic: isBlockedPublicIPv4(octets)
    };
  }
  if (net.isIPv6(raw)) {
    const groups = parseIPv6(raw);
    if (!groups) return { version: null, loopback: false, blockedPublic: true };
    const mapped = ipv6ToIPv4(groups);
    if (mapped) {
      return {
        version: 4,
        loopback: mapped[0] === 127,
        blockedPublic: isBlockedPublicIPv4(mapped)
      };
    }
    const loopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    return {
      version: 6,
      loopback,
      blockedPublic: isBlockedPublicIPv6(groups)
    };
  }
  return { version: null, loopback: false, blockedPublic: true };
}

function isPrivateIp(address) {
  const info = classifyIp(address);
  if (info.version === null) return false;
  const raw = normalizeHost(address);
  if (info.version === 4) {
    const v4 = net.isIPv4(raw) ? parseIPv4(raw) : (() => {
      const groups = parseIPv6(raw);
      return groups ? ipv6ToIPv4(groups) : null;
    })();
    if (!v4) return false;
    return v4[0] === 127 || v4[0] === 10
      || (v4[0] === 172 && v4[1] >= 16 && v4[1] <= 31)
      || (v4[0] === 192 && v4[1] === 168)
      || (v4[0] === 169 && v4[1] === 254)
      || (v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127);
  }
  return info.blockedPublic;
}

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'metadata.azure.com'
]);

function isMetadataHost(host) {
  const normalized = normalizeHost(host);
  if (!normalized) return false;
  if (METADATA_HOSTS.has(normalized)) return true;
  return normalized.endsWith('.metadata.google.internal');
}

function normalizeResolvedEntries(result) {
  const list = Array.isArray(result) ? result : (result ? [result] : []);
  const out = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const addr = normalizeHost(item);
      if (addr) out.push({ address: addr, family: net.isIP(addr) || 0 });
    } else if (item && typeof item.address === 'string') {
      const addr = normalizeHost(item.address);
      if (addr) out.push({ address: addr, family: item.family || net.isIP(addr) || 0 });
    }
  }
  return out;
}

class EgressGuard {
  /**
   * @param {object} [opts]
   * @param {(hostname: string) => Promise<Array<string|{address: string, family?: number}>>|Array<string|{address: string}>} [opts.resolve]
   * @param {Array|Function} [opts.sites]  Whitelist site list or provider.
   * @param {number[]} [opts.adminPorts]
   * @param {number[]} [opts.pluginPorts]
   */
  constructor(opts) {
    const options = opts || {};
    this.resolve = typeof options.resolve === 'function' ? options.resolve : defaultResolve;
    this.dnsCacheTtlMs = Number.isFinite(options.dnsCacheTtlMs)
      ? Math.max(0, options.dnsCacheTtlMs)
      : (typeof options.resolve === 'function' ? 0 : 30000);
    this.dnsCacheMax = Number.isFinite(options.dnsCacheMax) && options.dnsCacheMax > 0
      ? Math.floor(options.dnsCacheMax)
      : 512;
    this.dnsCache = new Map();
    this.sites = options.sites || [];
    const adminPorts = Array.isArray(options.adminPorts) ? options.adminPorts : DEFAULT_ADMIN_PORTS;
    const pluginPorts = Array.isArray(options.pluginPorts) ? options.pluginPorts : DEFAULT_PLUGIN_PORTS;
    this.blockedLoopbackPorts = new Set(
      [...adminPorts, ...pluginPorts].map((port) => Number(port)).filter((port) => Number.isInteger(port) && port > 0)
    );
    this.localAddresses = options.localAddresses || null;
    this._customAllowAllPublic = typeof options.allowAllPublicHosts === 'function';
    this.allowAllPublicHosts = this._customAllowAllPublic
      ? options.allowAllPublicHosts
      : () => false;
  }

  getLocalAddresses() {
    if (typeof this.localAddresses === 'function') {
      const value = this.localAddresses();
      return value instanceof Set ? value : new Set(Array.isArray(value) ? value.map(normalizeHost) : []);
    }
    if (Array.isArray(this.localAddresses)) {
      return new Set(this.localAddresses.map(normalizeHost));
    }
    return collectLocalAddresses();
  }

  isSelfAddress(address, host) {
    const normalizedAddr = normalizeHost(address);
    const normalizedHost = normalizeHost(host);
    if (normalizedHost === 'localhost' || normalizedHost.endsWith('.localhost')
      || normalizedHost === '0.0.0.0' || normalizedHost === '::') {
      return true;
    }
    const info = classifyIp(normalizedAddr);
    if (info.loopback) return true;
    if (normalizedAddr === '0.0.0.0' || normalizedAddr === '::') return true;
    const locals = this.getLocalAddresses();
    if (locals.has(normalizedAddr)) return true;
    // Handle IPv4-mapped IPv6 matching a local IPv4 address.
    if (net.isIPv6(normalizedAddr)) {
      const groups = parseIPv6(normalizedAddr);
      const mapped = groups ? ipv6ToIPv4(groups) : null;
      if (mapped && locals.has(mapped.join('.'))) return true;
    }
    return false;
  }

  /**
   * Synchronous validation for operator-configured upstreamProxyUrl.
   * Rejects metadata hosts/IPs and self-loop/host-NIC admin or plugin ports
   * without requiring external DNS resolution.
   */
  checkUpstreamProxySync(proxyUrl) {
    if (!proxyUrl || typeof proxyUrl !== 'string' || !proxyUrl.trim()) return { ok: true };
    let parsed;
    try {
      parsed = new URL(proxyUrl.trim());
    } catch {
      throw new EgressError('invalid_proxy', 400, 'upstreamProxyUrl must be a valid URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new EgressError('invalid_proxy', 400, 'upstreamProxyUrl must use http or https');
    }
    if (parsed.username || parsed.password) {
      throw new EgressError('invalid_proxy', 400, 'upstreamProxyUrl must not contain credentials');
    }
    const host = normalizeHost(parsed.hostname);
    const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
    if (isMetadataHost(host) || isMetadataIp(host)) {
      throw new EgressError('upstream_proxy_blocked', 400, 'upstreamProxyUrl must not target cloud metadata endpoints', { host, port });
    }
    const isLoopbackName = host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || host === '::';
    if ((isLoopbackName || (net.isIP(host) && this.isSelfAddress(host, host))) && this.blockedLoopbackPorts.has(port)) {
      throw new EgressError('upstream_proxy_blocked', 400, 'upstreamProxyUrl must not target LWT management or plugin ports', { host, port });
    }
    return { ok: true, host, port, url: parsed };
  }

  /**
   * Post-DNS validation for upstreamProxyUrl before opening a tunnel/request.
   */
  async checkUpstreamProxy(proxyUrl) {
    const sync = this.checkUpstreamProxySync(proxyUrl);
    if (!sync.url) return sync;
    const entries = await this.resolveHost(sync.host);
    for (const entry of entries) {
      if (isMetadataIp(entry.address)) {
        throw new EgressError('upstream_proxy_blocked', 403, 'upstreamProxyUrl resolves to a cloud metadata endpoint', {
          host: sync.host,
          address: entry.address,
          port: sync.port
        });
      }
      if (this.isSelfAddress(entry.address, sync.host) && this.blockedLoopbackPorts.has(sync.port)) {
        throw new EgressError('upstream_proxy_blocked', 403, 'upstreamProxyUrl resolves to a blocked LWT management or plugin port', {
          host: sync.host,
          address: entry.address,
          port: sync.port
        });
      }
    }
    return { ...sync, entries, address: entries[0].address, family: entries[0].family };
  }

  getSites() {
    if (typeof this.sites === 'function') {
      const value = this.sites();
      return Array.isArray(value) ? value : [];
    }
    return Array.isArray(this.sites) ? this.sites : [];
  }

  /** Validate URL syntax and credentials. */
  parseTarget(input) {
    let url;
    try {
      url = input instanceof URL ? new URL(input.toString()) : new URL(String(input));
    } catch {
      throw new EgressError('invalid_url', 400, 'target URL is invalid');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new EgressError('scheme_not_allowed', 400, 'only http and https schemes are allowed');
    }
    if (url.username || url.password) {
      throw new EgressError('userinfo_not_allowed', 400, 'embedded credentials are not allowed in target URL');
    }
    url.hash = '';
    return url;
  }

  isAllowedForSite(site, hostname) {
    return hostMatchesSite(site, hostname);
  }

  async resolveHost(hostname) {
    const host = normalizeHost(hostname);
    const literalFamily = net.isIP(host);
    if (literalFamily) {
      return [{ address: host, family: literalFamily }];
    }
    if (this.dnsCacheTtlMs > 0) {
      const cached = this.dnsCache.get(host);
      if (cached && cached.expiresAtMs > Date.now()) {
        return cached.entries;
      }
      if (cached) this.dnsCache.delete(host);
    }
    let result;
    try {
      result = await Promise.resolve(this.resolve(host));
    } catch (err) {
      throw new EgressError('dns_failed', 502, `DNS resolution failed for ${host}`, {
        host,
        reason: err && err.code ? String(err.code) : 'resolve_error'
      });
    }
    const entries = normalizeResolvedEntries(result);
    if (entries.length === 0) {
      throw new EgressError('dns_failed', 502, `DNS resolution returned no addresses for ${host}`, { host });
    }
    if (this.dnsCacheTtlMs > 0) {
      if (this.dnsCache.size >= this.dnsCacheMax) {
        const oldest = this.dnsCache.keys().next().value;
        if (oldest !== undefined) this.dnsCache.delete(oldest);
      }
      this.dnsCache.set(host, { entries, expiresAtMs: Date.now() + this.dnsCacheTtlMs });
    }
    return entries;
  }

  /**
   * Run the full egress validation chain.
   *
   * @param {string|URL} input
   * @param {object} [context]
   * @param {object} context.site        Current SITE_POLICY.
   * @param {object[]} [context.sites]   All whitelisted sites (defaults to guard sites).
   * @param {string} [context.egressMode] Override current site egressMode.
   */
  async check(input, context) {
    const ctx = context || {};
    const url = this.parseTarget(input);
    const host = normalizeHost(url.hostname);

    // Accept either `{ site }` or a bare SITE_POLICY as the second argument.
    const site = ctx.site || (ctx.authority || ctx.entryUrl ? ctx : null);
    if (!site) {
      throw new EgressError('site_not_allowed', 403, 'target host is not in the site whitelist', { host });
    }

    let debugPublicOverride = false;
    if (!this.isAllowedForSite(site, host)) {
      if (this.allowAllPublicHosts()) {
        // Unrestricted debug mode ONLY relaxes domain matching for strictly
        // public IPs; private/loopback/metadata/self-loop checks below STILL apply.
        debugPublicOverride = true;
      } else {
        const sites = Array.isArray(ctx.sites) ? ctx.sites : this.getSites();
        const candidate = sites.find((item) => item
          && item.enabled !== false
          && item.siteId !== site.siteId
          && hostMatchesSite(item, host));
        if (candidate) {
          throw new EgressError('target_switch_required', 409, 'target belongs to another whitelisted site', {
            host,
            targetSiteId: candidate.siteId,
            targetSiteName: candidate.name || candidate.siteId
          });
        }
        throw new EgressError('site_not_allowed', 403, 'target host is not in the site whitelist', { host });
      }
    }

    const egressMode = ctx.egressMode || site.egressMode || 'public-only';
    if (isMetadataHost(host)) {
      throw new EgressError('blocked_ip', 403, 'cloud metadata host is blocked', { host });
    }

    const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);

    // When a validated upstream HTTP(S) proxy is active, let the proxy resolve
    // domain names remotely so local DNS pollution (e.g. 2001::1) does not block
    // legitimate public sites. Literal IPs and metadata hosts are STILL checked here.
    if (ctx.useUpstreamProxy === true && !net.isIP(host)) {
      return {
        ok: true,
        url,
        hostname: host,
        host,
        port,
        protocol: url.protocol,
        egressMode,
        debugPublicOverride,
        remoteDns: true,
        addresses: [],
        entries: [],
        address: '',
        family: 0
      };
    }

    const entries = await this.resolveHost(host);

    for (const entry of entries) {
      const info = classifyIp(entry.address);
      if (info.version === null) {
        throw new EgressError('blocked_ip', 403, 'resolved address is not a valid IP', { host, address: entry.address });
      }
      if (isMetadataIp(entry.address)) {
        throw new EgressError('blocked_ip', 403, 'cloud metadata address is blocked', { host, address: entry.address });
      }
      if (egressMode === 'public-only' || debugPublicOverride) {
        if (info.blockedPublic) {
          throw new EgressError('blocked_ip', 403, 'resolved address is not a public IP', {
            host,
            address: entry.address
          });
        }
      } else {
        // internal-allow: private/loopback is permitted, but LWT's own admin
        // and plugin ports must never be reachable through the proxy (neither
        // on loopback nor on the host's own network interface addresses).
        if (this.isSelfAddress(entry.address, host) && this.blockedLoopbackPorts.has(port)) {
          throw new EgressError('self_loop_blocked', 403, 'LWT self-loop management port is blocked', {
            host,
            address: entry.address,
            port
          });
        }
      }
    }

    return {
      ok: true,
      url,
      hostname: host,
      host,
      port,
      protocol: url.protocol,
      egressMode,
      debugPublicOverride,
      addresses: entries.map((entry) => entry.address),
      entries,
      address: entries[0].address,
      family: entries[0].family
    };
  }
}

function defaultResolve(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

module.exports = {
  EgressGuard,
  EgressError,
  hostMatchesPattern,
  hostMatchesSite,
  normalizeHost,
  classifyIp,
  isPrivateIp,
  isMetadataHost,
  isMetadataIp,
  collectLocalAddresses,
  parseIPv4,
  parseIPv6,
  DEFAULT_ADMIN_PORTS,
  DEFAULT_PLUGIN_PORTS
};
