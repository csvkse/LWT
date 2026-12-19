/**
 * InfiniWeb / MobileTool 统一端对端加密模块（无构建纯 ESM，零后端密钥依赖）
 *
 * 标准与兼容：
 *   1. RFC 7516 JWE（Compact 与多收件人 General JSON Serialization）
 *      - jwe-ecdh-p256: ECDH-ES+A256KW + A256GCM（P-256 非对称多设备，推荐）
 *      - jwe-pbes2:     PBES2-HS512+A256KW + A256GCM（自定义口令，p2c 默认 600,000）
 *      - jwe-a256kw:    A256KW + A256GCM（高熵预共享密钥 / HKDF-SHA256）
 *   2. 向后兼容 MobileTool 历史格式（MTE2E:v1:aes256gcm / MTE2E:v1:aes256gcm-key）
 *   3. 双引擎自动切换：
 *      - 安全上下文（HTTPS / localhost / Node 22）：原生 Web Crypto + jose.esm.js
 *      - 明文 HTTP 内网 IP（crypto.subtle 不可用）：纯 JS @noble/{ciphers,hashes,curves} 回退
 *   4. 可插拔 Codec Registry：未知未来方案（v2 / age / 自定义算法）优雅降级为 unsupported
 */

import * as jose from './vendor/crypto/jose.esm.js';
import { gcm, aeskw, sha256, sha512, pbkdf2, hkdf, p256, randomBytes } from './vendor/crypto/noble-crypto.esm.js';

export const A256KW_HKDF_INFO = 'infiniweb-notify-jwe-a256kw-v1';
export const DEFAULT_PBES2_ITERATIONS = 600_000;
export const MAX_PBES2_ITERATIONS = 1_000_000;
export const DEFAULT_ENCRYPTED_TITLE = '🔒 加密通知';
export const DEFAULT_ENCRYPTED_SUMMARY = '🔒 加密通知（请在本地解密查看）';
export const VAULT_STORAGE_KEY = 'lwt_notify_e2ee_vault_v1';

const MTE2E_PREFIX_RE = /^MTE2E:v(\d+):([a-z0-9._-]+):/i;
const MTE2E_V1_PBKDF2_PREFIX = 'MTE2E:v1:aes256gcm:';
const MTE2E_V1_HKDF_PREFIX = 'MTE2E:v1:aes256gcm-key:';
const MTE2E_V1_HKDF_INFO = new TextEncoder().encode('mobiletool-notify-e2ee-v1');
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function hasWebCrypto() {
  return Boolean(globalThis.crypto && globalThis.crypto.subtle);
}

export function getActiveEngine(forceEngine) {
  if (forceEngine === 'noble-js') return 'noble-js';
  if (forceEngine === 'webcrypto' && hasWebCrypto()) return 'webcrypto';
  return hasWebCrypto() ? 'webcrypto' : 'noble-js';
}

export function toBase64Url(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < arr.length; i++) {
    binary += String.fromCharCode(arr[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(str) {
  if (typeof str !== 'string') throw new Error('Invalid Base64URL input');
  let s = str.trim().replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4;
  if (pad === 2) s += '==';
  else if (pad === 3) s += '=';
  else if (pad === 1) throw new Error('Invalid Base64URL length');
  const binary = atob(s);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function concatBytes(...arrays) {
  let len = 0;
  for (const a of arrays) len += a.length;
  const out = new Uint8Array(len);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

function uint32BE(n) {
  const buf = new Uint8Array(4);
  buf[0] = (n >>> 24) & 0xff;
  buf[1] = (n >>> 16) & 0xff;
  buf[2] = (n >>> 8) & 0xff;
  buf[3] = n & 0xff;
  return buf;
}

function lengthPrefixed(bytes) {
  return concatBytes(uint32BE(bytes.length), bytes);
}

function getRandomBytes(len) {
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    const out = new Uint8Array(len);
    globalThis.crypto.getRandomValues(out);
    return out;
  }
  return randomBytes(len);
}

function parseJsonBytes(bytes) {
  return JSON.parse(decoder.decode(bytes));
}

function encodeJsonB64Url(obj) {
  return toBase64Url(encoder.encode(JSON.stringify(obj)));
}

function deriveA256KwKeyBytes(pskUtf8, salt = undefined) {
  const ikm = pskUtf8 instanceof Uint8Array ? pskUtf8 : encoder.encode(String(pskUtf8));
  return hkdf(sha256, ikm, salt, encoder.encode(A256KW_HKDF_INFO), 32);
}

/**
 * RFC 7518 §4.6.2 Concat KDF (SHA-256) for ECDH-ES+A256KW
 */
function concatKdfSha256(z, keyDataLenBits, algId, apu = new Uint8Array(0), apv = new Uint8Array(0)) {
  const algBytes = encoder.encode(algId);
  const otherInfo = concatBytes(
    lengthPrefixed(algBytes),
    lengthPrefixed(apu),
    lengthPrefixed(apv),
    uint32BE(keyDataLenBits)
  );
  const dkLen = Math.ceil(keyDataLenBits / 8);
  const hashLen = 32;
  const reps = Math.ceil(dkLen / hashLen);
  const out = new Uint8Array(reps * hashLen);
  for (let i = 1; i <= reps; i++) {
    out.set(sha256(concatBytes(uint32BE(i), z, otherInfo)), (i - 1) * hashLen);
  }
  return out.slice(0, dkLen);
}

/**
 * RFC 7638 JWK Thumbprint (P-256) -> 前 16 位 Base64URL
 */
export function computeP256Kid(jwk) {
  const canonical = JSON.stringify({
    crv: 'P-256',
    kty: 'EC',
    x: jwk.x,
    y: jwk.y,
  });
  return toBase64Url(sha256(encoder.encode(canonical))).slice(0, 16);
}

/**
 * 生成 P-256 设备密钥对（支持 Web Crypto 与纯 JS Noble 回退）
 */
export async function generateP256KeyPair(options = {}) {
  const engine = getActiveEngine(options.forceEngine);
  if (engine === 'webcrypto') {
    const pair = await jose.generateKeyPair('ECDH-ES+A256KW', { crv: 'P-256', extractable: true });
    const pubRaw = await jose.exportJWK(pair.publicKey);
    const privRaw = await jose.exportJWK(pair.privateKey);
    const kid = computeP256Kid(pubRaw);
    return {
      kid,
      engine: 'webcrypto',
      publicJwk: { kty: 'EC', crv: 'P-256', x: pubRaw.x, y: pubRaw.y, kid, use: 'enc' },
      privateJwk: { kty: 'EC', crv: 'P-256', x: privRaw.x, y: privRaw.y, d: privRaw.d, kid, use: 'enc' },
    };
  }

  // Pure JS Noble fallback (works over plain HTTP)
  const privBytes = p256.utils.randomSecretKey ? p256.utils.randomSecretKey() : p256.utils.randomPrivateKey();
  const pubUncompressed = p256.getPublicKey(privBytes, false); // 65 bytes: 0x04 || X(32) || Y(32)
  const x = toBase64Url(pubUncompressed.slice(1, 33));
  const y = toBase64Url(pubUncompressed.slice(33, 65));
  const d = toBase64Url(privBytes);
  const kid = computeP256Kid({ x, y });
  return {
    kid,
    engine: 'noble-js',
    publicJwk: { kty: 'EC', crv: 'P-256', x, y, kid, use: 'enc' },
    privateJwk: { kty: 'EC', crv: 'P-256', x, y, d, kid, use: 'enc' },
  };
}

/**
 * 解析 JWE Compact / General JSON 头部信息（不解密）
 */
export function inspectEnvelope(bodyText, meta = null) {
  if (meta && (meta.isEncrypted || meta.e2ee)) {
    const bodyInfo = inspectBodyOnly(bodyText);
    return {
      isEncrypted: true,
      format: bodyInfo.format || meta.format || 'meta',
      alg: bodyInfo.alg || meta.e2eeScheme || meta.scheme || 'unknown',
      enc: bodyInfo.enc || null,
      kid: bodyInfo.kid || meta.kid || null,
      recipients: bodyInfo.recipients || [],
    };
  }
  return inspectBodyOnly(bodyText);
}

function inspectBodyOnly(bodyText) {
  if (typeof bodyText !== 'string' || !bodyText.trim()) {
    return { isEncrypted: false, format: null, alg: null, enc: null, kid: null, recipients: [] };
  }
  const trimmed = bodyText.trim();

  // 1. MTE2E:v{n}:{scheme}:...
  const mt = MTE2E_PREFIX_RE.exec(trimmed);
  if (mt) {
    const ver = mt[1];
    const scheme = mt[2];
    return {
      isEncrypted: true,
      format: `mte2ee-v${ver}`,
      alg: `mte2ee-v${ver}:${scheme}`,
      enc: 'A256GCM',
      kid: null,
      recipients: [],
    };
  }

  // 2. age-encryption.org/v{n}
  if (/^age-encryption\.org\//i.test(trimmed)) {
    return { isEncrypted: true, format: 'age', alg: 'age', enc: null, kid: null, recipients: [] };
  }

  // 3. RFC 7516 JWE Compact Serialization
  if (trimmed.startsWith('eyJ') && !/\s/.test(trimmed)) {
    const parts = trimmed.split('.');
    if (parts.length === 5) {
      try {
        const hdr = parseJsonBytes(fromBase64Url(parts[0]));
        if (hdr && typeof hdr === 'object' && hdr.alg && hdr.enc) {
          return {
            isEncrypted: true,
            format: 'jwe-compact',
            alg: hdr.alg,
            enc: hdr.enc,
            kid: hdr.kid || null,
            recipients: [{ alg: hdr.alg, kid: hdr.kid || null }],
          };
        }
      } catch {
        // ignore invalid header
      }
    }
  }

  // 4. RFC 7516 JWE General JSON Serialization
  if (trimmed.startsWith('{') && trimmed.includes('"ciphertext"') && trimmed.includes('"protected"')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj.protected === 'string' && typeof obj.ciphertext === 'string') {
        const hdr = parseJsonBytes(fromBase64Url(obj.protected));
        if (hdr && hdr.enc) {
          const recs = Array.isArray(obj.recipients)
            ? obj.recipients.map((r) => ({
                alg: r?.header?.alg || hdr.alg || null,
                kid: r?.header?.kid || hdr.kid || null,
              }))
            : [{ alg: hdr.alg || null, kid: hdr.kid || null }];
          const primaryAlg = hdr.alg || recs[0]?.alg || 'jwe';
          const primaryKid = hdr.kid || recs[0]?.kid || null;
          return {
            isEncrypted: true,
            format: 'jwe-json',
            alg: recs.length > 1 ? `${primaryAlg}+multi` : primaryAlg,
            enc: hdr.enc,
            kid: primaryKid,
            recipients: recs,
          };
        }
      }
    } catch {
      // ignore invalid JSON
    }
  }

  return { isEncrypted: false, format: null, alg: null, enc: null, kid: null, recipients: [] };
}

export function looksLikeEncryptedPrefix(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const trimmed = text.trimStart();
  if (MTE2E_PREFIX_RE.test(trimmed)) return true;
  if (/^age-encryption\.org\//i.test(trimmed)) return true;
  if (trimmed.startsWith('eyJ')) {
    const first = trimmed.split('.')[0];
    try {
      const hdr = parseJsonBytes(fromBase64Url(first));
      if (hdr && (hdr.alg || hdr.enc)) return true;
    } catch {
      try {
        const safeLen = Math.floor(first.length / 4) * 4;
        if (safeLen >= 12) {
          const decodedPrefix = new TextDecoder('utf-8').decode(fromBase64Url(first.slice(0, safeLen)));
          if (decodedPrefix.startsWith('{"alg":') || decodedPrefix.startsWith('{"enc":')) return true;
        }
      } catch {
        return false;
      }
      return false;
    }
  }
  return /^\{\s*"protected"\s*:\s*"eyJ/.test(trimmed);
}

// ========================= Pure JS Noble JWE Primitives =========================

function nobleJweSealCompact(header, plaintextBytes, kekBytes) {
  const cek = getRandomBytes(32);
  const iv = getRandomBytes(12);
  const encryptedKey = aeskw(kekBytes).encrypt(cek);
  const protectedB64 = encodeJsonB64Url(header);
  const aad = encoder.encode(protectedB64);
  const sealed = gcm(cek, iv, aad).encrypt(plaintextBytes);
  const ciphertext = sealed.slice(0, sealed.length - 16);
  const tag = sealed.slice(sealed.length - 16);
  return `${protectedB64}.${toBase64Url(encryptedKey)}.${toBase64Url(iv)}.${toBase64Url(ciphertext)}.${toBase64Url(tag)}`;
}

function nobleJweOpenGcm(protectedB64, extraAadB64, cek, iv, ciphertext, tag) {
  const aadText = extraAadB64 ? `${protectedB64}.${extraAadB64}` : protectedB64;
  const aad = encoder.encode(aadText);
  const combined = concatBytes(ciphertext, tag);
  return gcm(cek, iv, aad).decrypt(combined);
}

function nobleJweDecryptA256Kw(envelope, pskUtf8) {
  const kek = deriveA256KwKeyBytes(pskUtf8);
  return nobleUnwrapAndOpen(envelope, () => kek);
}

function nobleJweDecryptPbes2(envelope, passphraseUtf8) {
  const pw = passphraseUtf8 instanceof Uint8Array ? passphraseUtf8 : encoder.encode(String(passphraseUtf8));
  return nobleUnwrapAndOpen(envelope, (hdr) => {
    const p2c = Number(hdr.p2c);
    if (!Number.isInteger(p2c) || p2c <= 0 || p2c > MAX_PBES2_ITERATIONS) {
      throw new Error(`PBES2 p2c=${p2c} 超出安全范围`);
    }
    const p2sBytes = fromBase64Url(hdr.p2s);
    const salt = concatBytes(encoder.encode('PBES2-HS512+A256KW\0'), p2sBytes);
    return pbkdf2(sha512, pw, salt, { c: p2c, dkLen: 32 });
  });
}

function nobleJweDecryptEcdhP256(envelope, privateJwk) {
  const privObj = typeof privateJwk === 'string' ? JSON.parse(privateJwk) : privateJwk;
  const privBytes = fromBase64Url(privObj.d);
  return nobleUnwrapAndOpen(envelope, (hdr) => {
    const epk = hdr.epk;
    if (!epk || epk.kty !== 'EC' || epk.crv !== 'P-256' || !epk.x || !epk.y) {
      throw new Error('JWE 缺少合法的 P-256 epk');
    }
    const epkUncompressed = concatBytes(new Uint8Array([4]), fromBase64Url(epk.x), fromBase64Url(epk.y));
    const sharedPoint = p256.getSharedSecret(privBytes, epkUncompressed, true);
    const z = sharedPoint.slice(1); // X coordinate (32B)
    const apu = hdr.apu ? fromBase64Url(hdr.apu) : new Uint8Array(0);
    const apv = hdr.apv ? fromBase64Url(hdr.apv) : new Uint8Array(0);
    return concatKdfSha256(z, 256, 'ECDH-ES+A256KW', apu, apv);
  }, privObj.kid || computeP256Kid(privObj));
}

function nobleUnwrapAndOpen(envelope, deriveKekFn, targetKid = null) {
  const trimmed = envelope.trim();
  if (trimmed.startsWith('eyJ')) {
    const parts = trimmed.split('.');
    if (parts.length !== 5) throw new Error('Invalid JWE Compact');
    const [protB64, ekB64, ivB64, ctB64, tagB64] = parts;
    const hdr = parseJsonBytes(fromBase64Url(protB64));
    const kek = deriveKekFn(hdr);
    const cek = aeskw(kek).decrypt(fromBase64Url(ekB64));
    return decoder.decode(nobleJweOpenGcm(protB64, null, cek, fromBase64Url(ivB64), fromBase64Url(ctB64), fromBase64Url(tagB64)));
  }

  const obj = JSON.parse(trimmed);
  const protB64 = obj.protected;
  const protHdr = parseJsonBytes(fromBase64Url(protB64));
  const recs = Array.isArray(obj.recipients) && obj.recipients.length > 0
    ? obj.recipients
    : [{ header: obj.header || {}, encrypted_key: obj.encrypted_key }];

  const iv = fromBase64Url(obj.iv);
  const ct = fromBase64Url(obj.ciphertext);
  const tag = fromBase64Url(obj.tag);

  // Prioritize matching kid
  const ordered = targetKid
    ? [...recs].sort((a, b) => ((b?.header?.kid === targetKid) ? 1 : 0) - ((a?.header?.kid === targetKid) ? 1 : 0))
    : recs;

  let lastErr = null;
  for (const r of ordered) {
    try {
      const mergedHdr = { ...protHdr, ...(obj.unprotected || {}), ...(r.header || {}) };
      const kek = deriveKekFn(mergedHdr);
      const cek = aeskw(kek).decrypt(fromBase64Url(r.encrypted_key));
      return decoder.decode(nobleJweOpenGcm(protB64, obj.aad || null, cek, iv, ct, tag));
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('没有匹配的收件人密钥');
}

function nobleJweEncryptEcdhP256(plainText, publicJwks) {
  const list = publicJwks.map((j) => (typeof j === 'string' ? JSON.parse(j) : j));
  const plainBytes = encoder.encode(plainText);

  if (list.length === 1) {
    const pub = list[0];
    const kid = pub.kid || computeP256Kid(pub);
    const ephPriv = p256.utils.randomSecretKey ? p256.utils.randomSecretKey() : p256.utils.randomPrivateKey();
    const ephPub = p256.getPublicKey(ephPriv, false);
    const epk = { kty: 'EC', crv: 'P-256', x: toBase64Url(ephPub.slice(1, 33)), y: toBase64Url(ephPub.slice(33, 65)) };
    const recipUncompressed = concatBytes(new Uint8Array([4]), fromBase64Url(pub.x), fromBase64Url(pub.y));
    const z = p256.getSharedSecret(ephPriv, recipUncompressed, true).slice(1);
    const kek = concatKdfSha256(z, 256, 'ECDH-ES+A256KW');
    return nobleJweSealCompact({ alg: 'ECDH-ES+A256KW', enc: 'A256GCM', kid, epk }, plainBytes, kek);
  }

  // Multi-recipient JWE General JSON Serialization
  const cek = getRandomBytes(32);
  const iv = getRandomBytes(12);
  const protB64 = encodeJsonB64Url({ enc: 'A256GCM' });
  const sealed = gcm(cek, iv, encoder.encode(protB64)).encrypt(plainBytes);
  const ciphertext = sealed.slice(0, sealed.length - 16);
  const tag = sealed.slice(sealed.length - 16);

  const recipients = list.map((pub) => {
    const kid = pub.kid || computeP256Kid(pub);
    const ephPriv = p256.utils.randomSecretKey ? p256.utils.randomSecretKey() : p256.utils.randomPrivateKey();
    const ephPub = p256.getPublicKey(ephPriv, false);
    const epk = { kty: 'EC', crv: 'P-256', x: toBase64Url(ephPub.slice(1, 33)), y: toBase64Url(ephPub.slice(33, 65)) };
    const recipUncompressed = concatBytes(new Uint8Array([4]), fromBase64Url(pub.x), fromBase64Url(pub.y));
    const z = p256.getSharedSecret(ephPriv, recipUncompressed, true).slice(1);
    const kek = concatKdfSha256(z, 256, 'ECDH-ES+A256KW');
    const encryptedKey = aeskw(kek).encrypt(cek);
    return {
      encrypted_key: toBase64Url(encryptedKey),
      header: { alg: 'ECDH-ES+A256KW', kid, epk },
    };
  });

  return JSON.stringify({
    protected: protB64,
    recipients,
    iv: toBase64Url(iv),
    ciphertext: toBase64Url(ciphertext),
    tag: toBase64Url(tag),
  });
}

// ========================= Codec Registry (Mirrors MobileTool) =========================

export class NotifyPayloadCodecRegistry {
  constructor() {
    this._codecs = new Map();
    this._ordered = [];
  }

  register(codec) {
    if (!codec || !codec.id) throw new Error('Codec must have an id');
    if (this._codecs.has(codec.id)) {
      this._ordered = this._ordered.filter((c) => c.id !== codec.id);
    }
    this._codecs.set(codec.id, codec);
    this._ordered.push(codec);
  }

  resolve(id) {
    return this._codecs.get(id) || null;
  }

  findForEnvelope(info) {
    if (!info || !info.isEncrypted) return null;
    for (const c of this._ordered) {
      if (typeof c.canDecode === 'function' && c.canDecode(info)) return c;
    }
    return null;
  }

  listSchemes() {
    return this._ordered.map((c) => ({
      id: c.id,
      displayName: c.displayName,
      standard: c.standard,
      asymmetric: Boolean(c.asymmetric),
      readOnlyLegacy: Boolean(c.readOnlyLegacy),
    }));
  }
}

export function createDefaultRegistry() {
  const reg = new NotifyPayloadCodecRegistry();

  // 1. RFC 7516 JWE: ECDH-ES+A256KW (P-256)
  reg.register({
    id: 'jwe-ecdh-p256',
    standard: 'RFC 7516 JWE',
    displayName: 'JWE ECDH-ES+A256KW（P-256 非对称多设备）',
    asymmetric: true,
    canDecode: (info) => typeof info.alg === 'string' && info.alg.startsWith('ECDH-ES+A256KW'),
    async encode(plainText, publicJwksOrSingle, opts = {}) {
      const list = Array.isArray(publicJwksOrSingle) ? publicJwksOrSingle : [publicJwksOrSingle];
      const engine = getActiveEngine(opts.forceEngine);
      if (engine === 'noble-js') {
        return nobleJweEncryptEcdhP256(plainText, list);
      }

      if (list.length === 1) {
        const pubObj = typeof list[0] === 'string' ? JSON.parse(list[0]) : list[0];
        const kid = pubObj.kid || computeP256Kid(pubObj);
        const key = await jose.importJWK(pubObj, 'ECDH-ES+A256KW');
        return await new jose.CompactEncrypt(encoder.encode(plainText))
          .setProtectedHeader({ alg: 'ECDH-ES+A256KW', enc: 'A256GCM', kid })
          .encrypt(key);
      }

      const builder = new jose.GeneralEncrypt(encoder.encode(plainText))
        .setProtectedHeader({ enc: 'A256GCM' });
      for (const item of list) {
        const pubObj = typeof item === 'string' ? JSON.parse(item) : item;
        const kid = pubObj.kid || computeP256Kid(pubObj);
        const key = await jose.importJWK(pubObj, 'ECDH-ES+A256KW');
        builder.addRecipient(key).setUnprotectedHeader({ alg: 'ECDH-ES+A256KW', kid });
      }
      return JSON.stringify(await builder.encrypt());
    },
    async decode(envelopeText, privateJwk, opts = {}) {
      const engine = getActiveEngine(opts.forceEngine);
      const privObj = typeof privateJwk === 'string' ? JSON.parse(privateJwk) : privateJwk;
      if (engine === 'noble-js') {
        return nobleJweDecryptEcdhP256(envelopeText, privObj);
      }
      const key = await jose.importJWK(privObj, 'ECDH-ES+A256KW');
      const trimmed = envelopeText.trim();
      if (trimmed.startsWith('eyJ')) {
        const { plaintext } = await jose.compactDecrypt(trimmed, key, {
          keyManagementAlgorithms: ['ECDH-ES+A256KW'],
          contentEncryptionAlgorithms: ['A256GCM'],
        });
        return decoder.decode(plaintext);
      }
      const { plaintext } = await jose.generalDecrypt(JSON.parse(trimmed), key, {
        keyManagementAlgorithms: ['ECDH-ES+A256KW'],
        contentEncryptionAlgorithms: ['A256GCM'],
      });
      return decoder.decode(plaintext);
    },
  });

  // 2. RFC 7516 JWE: PBES2-HS512+A256KW
  reg.register({
    id: 'jwe-pbes2',
    standard: 'RFC 7516 JWE',
    displayName: 'JWE PBES2-HS512+A256KW（自定义口令，p2c=600,000）',
    asymmetric: false,
    async encode(plainText, passphrase, opts = {}) {
      const engine = getActiveEngine(opts.forceEngine);
      const p2c = opts.p2c || DEFAULT_PBES2_ITERATIONS;
      const p2sBytes = getRandomBytes(16);
      const pwBytes = encoder.encode(String(passphrase));
      if (engine === 'noble-js') {
        const salt = concatBytes(encoder.encode('PBES2-HS512+A256KW\0'), p2sBytes);
        const kek = pbkdf2(sha512, pwBytes, salt, { c: p2c, dkLen: 32 });
        return nobleJweSealCompact(
          { alg: 'PBES2-HS512+A256KW', enc: 'A256GCM', p2c, p2s: toBase64Url(p2sBytes) },
          encoder.encode(plainText),
          kek
        );
      }
      return await new jose.CompactEncrypt(encoder.encode(plainText))
        .setProtectedHeader({ alg: 'PBES2-HS512+A256KW', enc: 'A256GCM', p2c, p2s: toBase64Url(p2sBytes) })
        .encrypt(pwBytes);
    },
    canDecode: (info) => typeof info.alg === 'string' && info.alg.startsWith('PBES2-HS512+A256KW'),
    async decode(envelopeText, passphrase, opts = {}) {
      const engine = getActiveEngine(opts.forceEngine);
      const pwBytes = encoder.encode(String(passphrase));
      if (engine === 'noble-js') {
        return nobleJweDecryptPbes2(envelopeText, pwBytes);
      }
      const trimmed = envelopeText.trim();
      if (trimmed.startsWith('eyJ')) {
        const hdr = parseJsonBytes(fromBase64Url(trimmed.split('.')[0]));
        if (hdr.p2c && (hdr.p2c <= 0 || hdr.p2c > MAX_PBES2_ITERATIONS)) {
          throw new Error(`PBES2 迭代次数超出安全上限 (${MAX_PBES2_ITERATIONS})`);
        }
        const { plaintext } = await jose.compactDecrypt(trimmed, pwBytes, {
          keyManagementAlgorithms: ['PBES2-HS512+A256KW'],
          contentEncryptionAlgorithms: ['A256GCM'],
          maxPBES2Count: MAX_PBES2_ITERATIONS,
        });
        return decoder.decode(plaintext);
      }
      const { plaintext } = await jose.generalDecrypt(JSON.parse(trimmed), pwBytes, {
        keyManagementAlgorithms: ['PBES2-HS512+A256KW'],
        contentEncryptionAlgorithms: ['A256GCM'],
        maxPBES2Count: MAX_PBES2_ITERATIONS,
      });
      return decoder.decode(plaintext);
    },
  });

  // 3. RFC 7516 JWE: A256KW (HKDF-SHA256 derived 32B KEK from PSK)
  reg.register({
    id: 'jwe-a256kw',
    standard: 'RFC 7516 JWE',
    displayName: 'JWE A256KW（高熵预共享密钥 / HKDF 快速模式）',
    asymmetric: false,
    canDecode: (info) => typeof info.alg === 'string' && info.alg.startsWith('A256KW'),
    async encode(plainText, psk, opts = {}) {
      const kek = deriveA256KwKeyBytes(encoder.encode(String(psk)));
      const engine = getActiveEngine(opts.forceEngine);
      if (engine === 'noble-js') {
        return nobleJweSealCompact({ alg: 'A256KW', enc: 'A256GCM' }, encoder.encode(plainText), kek);
      }
      return await new jose.CompactEncrypt(encoder.encode(plainText))
        .setProtectedHeader({ alg: 'A256KW', enc: 'A256GCM' })
        .encrypt(kek);
    },
    async decode(envelopeText, psk, opts = {}) {
      const kek = deriveA256KwKeyBytes(encoder.encode(String(psk)));
      const engine = getActiveEngine(opts.forceEngine);
      if (engine === 'noble-js') {
        return nobleJweDecryptA256Kw(envelopeText, encoder.encode(String(psk)));
      }
      const trimmed = envelopeText.trim();
      if (trimmed.startsWith('eyJ')) {
        const { plaintext } = await jose.compactDecrypt(trimmed, kek, {
          keyManagementAlgorithms: ['A256KW'],
          contentEncryptionAlgorithms: ['A256GCM'],
        });
        return decoder.decode(plaintext);
      }
      const { plaintext } = await jose.generalDecrypt(JSON.parse(trimmed), kek, {
        keyManagementAlgorithms: ['A256KW'],
        contentEncryptionAlgorithms: ['A256GCM'],
      });
      return decoder.decode(plaintext);
    },
  });

  // 4. Legacy MobileTool v1: PBKDF2-SHA256 (100k) + AES-256-GCM
  reg.register({
    id: 'aes-256-gcm-v1',
    standard: 'MTE2E v1',
    displayName: 'AES-256-GCM（MobileTool v1 口令兼容，只读）',
    asymmetric: false,
    readOnlyLegacy: true,
    canDecode: (info) => info.alg === 'mte2ee-v1:aes256gcm',
    async encode(plainText, passphrase) {
      const salt = getRandomBytes(16);
      const nonce = getRandomBytes(12);
      const key = pbkdf2(sha256, encoder.encode(String(passphrase)), salt, { c: 100_000, dkLen: 32 });
      const aad = encoder.encode('MTE2E:v1:aes256gcm');
      const sealed = gcm(key, nonce, aad).encrypt(encoder.encode(plainText));
      const ct = sealed.slice(0, sealed.length - 16);
      const tag = sealed.slice(sealed.length - 16);
      return `${MTE2E_V1_PBKDF2_PREFIX}${toBase64Url(salt)}:${toBase64Url(nonce)}:${toBase64Url(tag)}:${toBase64Url(ct)}`;
    },
    async decode(envelopeText, passphrase) {
      const trimmed = envelopeText.trim();
      const parts = trimmed.slice(MTE2E_V1_PBKDF2_PREFIX.length).split(':');
      if (parts.length !== 4) throw new Error('Invalid MTE2E v1 envelope');
      const [salt, nonce, tag, ct] = parts.map(fromBase64Url);
      const key = pbkdf2(sha256, encoder.encode(String(passphrase)), salt, { c: 100_000, dkLen: 32 });
      const aad = encoder.encode('MTE2E:v1:aes256gcm');
      const plain = gcm(key, nonce, aad).decrypt(concatBytes(ct, tag));
      return decoder.decode(plain);
    },
  });

  // 5. Legacy MobileTool v1: HKDF-SHA256 + AES-256-GCM
  reg.register({
    id: 'aes-256-gcm-key-v1',
    standard: 'MTE2E v1',
    displayName: 'AES-256-GCM（MobileTool v1 密钥兼容，只读）',
    asymmetric: false,
    readOnlyLegacy: true,
    canDecode: (info) => info.alg === 'mte2ee-v1:aes256gcm-key',
    async encode(plainText, psk) {
      const salt = getRandomBytes(16);
      const nonce = getRandomBytes(12);
      const key = hkdf(sha256, encoder.encode(String(psk)), salt, MTE2E_V1_HKDF_INFO, 32);
      const aad = encoder.encode('MTE2E:v1:aes256gcm-key');
      const sealed = gcm(key, nonce, aad).encrypt(encoder.encode(plainText));
      const ct = sealed.slice(0, sealed.length - 16);
      const tag = sealed.slice(sealed.length - 16);
      return `${MTE2E_V1_HKDF_PREFIX}${toBase64Url(salt)}:${toBase64Url(nonce)}:${toBase64Url(tag)}:${toBase64Url(ct)}`;
    },
    async decode(envelopeText, psk) {
      const trimmed = envelopeText.trim();
      const parts = trimmed.slice(MTE2E_V1_HKDF_PREFIX.length).split(':');
      if (parts.length !== 4) throw new Error('Invalid MTE2E v1 key envelope');
      const [salt, nonce, tag, ct] = parts.map(fromBase64Url);
      const key = hkdf(sha256, encoder.encode(String(psk)), salt, MTE2E_V1_HKDF_INFO, 32);
      const aad = encoder.encode('MTE2E:v1:aes256gcm-key');
      const plain = gcm(key, nonce, aad).decrypt(concatBytes(ct, tag));
      return decoder.decode(plain);
    },
  });

  return reg;
}

export const defaultRegistry = createDefaultRegistry();

export async function encryptNotificationPayload({
  scheme = 'jwe-pbes2',
  scope = 'body',
  title = '',
  body = '',
  keyMaterial,
  forceEngine,
  p2c,
}) {
  const codec = defaultRegistry.resolve(scheme);
  if (!codec) throw new Error(`不支持的加密方案: ${scheme}`);

  const innerPlain = scope === 'both'
    ? JSON.stringify({ jwe_scope: 'both', v: 2, title, body })
    : body;

  const cipherBody = await codec.encode(innerPlain, keyMaterial, { forceEngine, p2c });
  const envInfo = inspectEnvelope(cipherBody);

  return {
    title: scope === 'both' ? DEFAULT_ENCRYPTED_TITLE : title,
    summary: DEFAULT_ENCRYPTED_SUMMARY,
    body: cipherBody,
    bodyFormat: 'plain',
    payload: {
      e2ee: {
        v: 2,
        scheme: codec.id,
        alg: envInfo.alg,
        scope,
        format: envInfo.format,
        kid: envInfo.kid || undefined,
      },
    },
  };
}

function unwrapBothEnvelope(decryptedText, fallbackTitle) {
  const t = decryptedText.trimStart();
  if (t.startsWith('{') && (t.includes('"jwe_scope"') || t.includes('"mte2ee_scope"'))) {
    try {
      const obj = JSON.parse(decryptedText);
      if (obj && (obj.jwe_scope === 'both' || obj.mte2ee_scope === 'both')) {
        return {
          title: typeof obj.title === 'string' ? obj.title : fallbackTitle,
          body: typeof obj.body === 'string' ? obj.body : '',
          scope: 'both',
        };
      }
    } catch {
      // plain JSON text
    }
  }
  return { title: fallbackTitle, body: decryptedText, scope: 'body' };
}

/**
 * 尝试用本地钥匙串（或临时传入的密钥）解密一条通知。
 */
export async function decryptNotificationItem(item, vaultKeys = [], options = {}) {
  const rawTitle = item.rawTitle ?? item.title ?? '';
  const rawBody = item.rawBody ?? item.body ?? item.bodyText ?? '';
  let meta = null;
  if (item.payloadJson) {
    try {
      const parsed = typeof item.payloadJson === 'string' ? JSON.parse(item.payloadJson) : item.payloadJson;
      if (parsed && parsed.e2ee) meta = parsed.e2ee;
    } catch {
      // ignore malformed payloadJson
    }
  }
  if (!meta && item.isEncrypted) {
    meta = { isEncrypted: true, e2eeScheme: item.e2eeScheme || null };
  }

  const info = inspectEnvelope(rawBody, meta);
  if (!info.isEncrypted) {
    return {
      status: 'plain',
      isEncrypted: false,
      scheme: null,
      format: null,
      kid: null,
      engine: null,
      title: rawTitle,
      body: rawBody,
      error: null,
    };
  }

  const codec = defaultRegistry.findForEnvelope(info);
  if (!codec) {
    return {
      status: 'unsupported',
      isEncrypted: true,
      scheme: info.alg || 'unknown',
      format: info.format,
      kid: info.kid,
      engine: null,
      title: rawTitle,
      body: `🔒 加密通知（当前前端暂不支持方案 "${info.alg || 'unknown'}"，可展开查看原始密文）`,
      error: 'unsupported_scheme',
    };
  }

  // Filter candidate keys compatible with this codec
  const candidates = [];
  if (options.manualKey) {
    candidates.push({ kind: codec.asymmetric ? 'keypair' : 'manual', value: options.manualKey });
  }
  for (const k of vaultKeys) {
    if (!k) continue;
    if (codec.asymmetric) {
      if (k.kind === 'keypair' && k.privateJwk) {
        candidates.push({ kind: 'keypair', kid: k.kid, value: k.privateJwk });
      }
    } else if (k.kind === 'passphrase' || k.kind === 'psk') {
      candidates.push({ kind: k.kind, kid: k.kid, value: k.secret });
    }
  }

  if (candidates.length === 0) {
    return {
      status: 'locked',
      isEncrypted: true,
      scheme: codec.id,
      format: info.format,
      kid: info.kid,
      engine: null,
      title: rawTitle,
      body: codec.asymmetric
        ? '🔒 端对端加密通知（需要本机 P-256 设备私钥才能解密）'
        : '🔒 端对端加密通知（请在本地配置解密口令或密钥）',
      error: 'missing_key',
    };
  }

  // Prioritize kid match to avoid unnecessary PBKDF2 trials
  const targetKids = new Set(
    (info.recipients || []).map((r) => r.kid).filter(Boolean)
  );
  if (info.kid) targetKids.add(info.kid);

  candidates.sort((a, b) => {
    const am = a.kid && targetKids.has(a.kid) ? 1 : 0;
    const bm = b.kid && targetKids.has(b.kid) ? 1 : 0;
    return bm - am;
  });

  const engine = getActiveEngine(options.forceEngine);
  let lastErr = null;
  for (const cand of candidates) {
    try {
      const opened = await codec.decode(rawBody, cand.value, { forceEngine: engine });
      const unwrapped = unwrapBothEnvelope(opened, rawTitle);
      return {
        status: 'decrypted',
        isEncrypted: true,
        scheme: codec.id,
        format: info.format,
        kid: cand.kid || info.kid,
        engine,
        title: unwrapped.title,
        body: unwrapped.body,
        scope: unwrapped.scope,
        error: null,
      };
    } catch (err) {
      lastErr = err;
    }
  }

  return {
    status: 'failed',
    isEncrypted: true,
    scheme: codec.id,
    format: info.format,
    kid: info.kid,
    engine,
    title: rawTitle,
    body: '🔒 端对端密文解密失败（密钥不匹配或密文已损坏）',
    error: lastErr?.message || 'decrypt_failed',
  };
}

// ========================= Local Key Vault (NEVER uploaded to server) =========================

export function loadLocalVault() {
  try {
    if (typeof window === 'undefined') return { rememberDevice: false, keys: [] };
    const fromLocal = window.localStorage?.getItem(VAULT_STORAGE_KEY);
    if (fromLocal) {
      const parsed = JSON.parse(fromLocal);
      if (parsed && Array.isArray(parsed.keys)) {
        return { rememberDevice: true, keys: parsed.keys };
      }
    }
    const fromSession = window.sessionStorage?.getItem(VAULT_STORAGE_KEY);
    if (fromSession) {
      const parsed = JSON.parse(fromSession);
      if (parsed && Array.isArray(parsed.keys)) {
        return { rememberDevice: false, keys: parsed.keys };
      }
    }
  } catch {
    // ignore storage read errors
  }
  return { rememberDevice: false, keys: [] };
}

export function saveLocalVault(keys, rememberDevice = false) {
  if (typeof window === 'undefined') return;
  const payload = JSON.stringify({ v: 1, keys: Array.isArray(keys) ? keys : [] });
  try {
    if (rememberDevice) {
      window.localStorage?.setItem(VAULT_STORAGE_KEY, payload);
      window.sessionStorage?.removeItem(VAULT_STORAGE_KEY);
    } else {
      window.sessionStorage?.setItem(VAULT_STORAGE_KEY, payload);
      window.localStorage?.removeItem(VAULT_STORAGE_KEY);
    }
  } catch {
    // ignore quota errors
  }
}

export function clearLocalVault() {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.removeItem(VAULT_STORAGE_KEY);
    window.localStorage?.removeItem(VAULT_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}
