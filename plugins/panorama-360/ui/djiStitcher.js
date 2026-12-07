/**
 * DJI HTML Panorama Extractor, XMP Pose Adapter & WebGL2 Spherical FBO Stitcher.
 * Supports:
 * 1) DJI 246-byte HTML stubs (<meta http-equiv="refresh" content="0;url=../PANORAMA/100_XXXX/">)
 *    paired with raw JPEG tiles via directory selection (webkitdirectory).
 * 2) Direct PANORAMA/100_XXXX tile folders containing DJI XMP telemetry.
 * 3) Self-contained single-file HTML panoramas with embedded data:image/*;base64 payloads.
 */

const TILE_VERT_SRC = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const TILE_FRAG_SRC = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTile;
uniform float uYaw;
uniform float uPitch;
uniform float uRoll;
uniform float uTanHalfH;
uniform float uTanHalfV;
uniform vec3 uGain;
uniform float uFeatherWidth;
uniform float uWeightPower;

const float PI = 3.14159265358979323846;

void main() {
  float lon = (vUv.x - 0.5) * 2.0 * PI;
  float lat = (vUv.y - 0.5) * PI; // vUv.y=0 is bottom (-90 deg), vUv.y=1 is top (+90 deg)

  vec3 w = vec3(cos(lat) * sin(lon), sin(lat), cos(lat) * cos(lon));

  // Rotate world ray into gimbal frame: Yaw (Y) -> Pitch (X) -> Roll (Z)
  float cy = cos(-uYaw);
  float sy = sin(-uYaw);
  vec3 r1 = vec3(w.x * cy + w.z * sy, w.y, -w.x * sy + w.z * cy);

  float cp = cos(uPitch);
  float sp = sin(uPitch);
  vec3 r2 = vec3(r1.x, r1.y * cp - r1.z * sp, r1.y * sp + r1.z * cp);

  float cr = cos(-uRoll);
  float sr = sin(-uRoll);
  vec3 cam = vec3(r2.x * cr - r2.y * sr, r2.x * sr + r2.y * cr, r2.z);

  if (cam.z <= 0.01) {
    discard;
  }

  float tx = (cam.x / cam.z) / uTanHalfH * 0.5 + 0.5;
  float ty = 0.5 - (cam.y / cam.z) / uTanHalfV * 0.5;

  if (tx < 0.0 || tx > 1.0 || ty < 0.0 || ty > 1.0) {
    discard;
  }

  float wx = smoothstep(0.0, uFeatherWidth, tx) * smoothstep(1.0, 1.0 - uFeatherWidth, tx);
  float wy = smoothstep(0.0, uFeatherWidth, ty) * smoothstep(1.0, 1.0 - uFeatherWidth, ty);
  float weight = pow(wx * wy, uWeightPower);
  if (weight <= 0.0001) {
    discard;
  }

  vec4 texel = texture2D(uTile, vec2(tx, ty));
  vec3 col = clamp(texel.rgb * uGain, 0.0, 1.0);
  gl_FragColor = vec4(col * weight, weight);
}
`;

const RESOLVE_FRAG_SRC = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uAccum;
uniform sampler2D uLowAccum;
uniform vec2 uTexelSize;

vec3 sampleNorm(sampler2D tex, vec2 uv) {
  vec4 c = texture2D(tex, uv);
  return c.a > 0.002 ? clamp(c.rgb / c.a, 0.0, 1.0) : vec3(0.0);
}

vec3 sampleSkyCapFill(sampler2D lowTex, vec2 uv) {
  vec3 fill = vec3(0.45, 0.56, 0.72);
  float foundV = -1.0;
  for (int i = 1; i <= 36; i++) {
    float stepV = float(i) * 0.010;
    float sy = uv.y > 0.5 ? clamp(uv.y - stepV, 0.0, 1.0) : clamp(uv.y + stepV, 0.0, 1.0);
    vec4 s = texture2D(lowTex, vec2(uv.x, sy));
    if (s.a > 0.06) {
      foundV = sy;
      break;
    }
  }
  if (foundV < 0.0) {
    return fill;
  }
  // Azimuthal Gaussian smoothing across longitude, widening as latitude approaches +/-90 deg
  float poleFactor = abs(uv.y - 0.5) * 2.0; // 0 at equator -> 1 at pole
  float ringStep = mix(0.005, 0.08, poleFactor * poleFactor);
  vec3 sumCol = vec3(0.0);
  float sumW = 0.0;
  for (int k = -10; k <= 10; k++) {
    float fk = float(k);
    float w = exp(-(fk * fk) / 36.0);
    float sx = fract(uv.x + fk * ringStep);
    vec4 s = texture2D(lowTex, vec2(sx, foundV));
    if (s.a > 0.03) {
      sumCol += clamp(s.rgb / s.a, 0.0, 1.0) * w;
      sumW += w;
    }
  }
  return sumW > 0.0 ? (sumCol / sumW) : fill;
}

void main() {
  vec4 acc = texture2D(uAccum, vUv);
  vec4 lowAcc = texture2D(uLowAccum, vUv);
  vec3 skyFill = sampleSkyCapFill(uLowAccum, vUv);

  if (acc.a > 0.004) {
    vec3 highCol = clamp(acc.rgb / acc.a, 0.0, 1.0);
    vec3 lowCol = lowAcc.a > 0.004 ? clamp(lowAcc.rgb / lowAcc.a, 0.0, 1.0) : highCol;

    // 2-Band Burt-Adelson Laplacian blend with synchronized high/low coverage
    vec2 stepUv = uTexelSize * 6.0;
    vec3 blurHigh = (
      sampleNorm(uAccum, vUv + vec2(-stepUv.x, 0.0)) +
      sampleNorm(uAccum, vUv + vec2(stepUv.x, 0.0)) +
      sampleNorm(uAccum, vUv + vec2(0.0, -stepUv.y)) +
      sampleNorm(uAccum, vUv + vec2(0.0, stepUv.y)) +
      highCol
    ) * 0.2;
    vec3 blended = clamp(lowCol + (highCol - blurHigh), 0.0, 1.0);
    float edgeAlpha = smoothstep(0.004, 0.08, acc.a);
    gl_FragColor = vec4(mix(skyFill, blended, edgeAlpha), 1.0);
    return;
  }

  gl_FragColor = vec4(skyFill, 1.0);
}
`;

function normPath(p) {
  return (p || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function dirName(p) {
  const idx = p.lastIndexOf('/');
  return idx >= 0 ? p.slice(0, idx) : '';
}

function resolveRelative(baseDir, rel) {
  const parts = baseDir ? baseDir.split('/').filter(Boolean) : [];
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

/**
 * Parses a selected FileList (from webkitdirectory or file input) into discoverable panorama tasks.
 */
export async function scanLocalHtmlPanoramas(fileList) {
  const files = Array.from(fileList || []);
  const byRelLower = new Map();
  const htmlFiles = [];
  const folderJpgs = new Map();

  for (const f of files) {
    const rel = normPath(f.webkitRelativePath || f.name);
    byRelLower.set(rel.toLowerCase(), f);
    const lower = rel.toLowerCase();
    if (lower.endsWith('.html') || lower.endsWith('.htm')) {
      htmlFiles.push({ file: f, rel });
    } else if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
      const d = dirName(rel);
      if (!folderJpgs.has(d.toLowerCase())) {
        folderJpgs.set(d.toLowerCase(), { dir: d, files: [] });
      }
      folderJpgs.get(d.toLowerCase()).files.push(f);
    }
  }

  const tasks = [];
  const matchedTileDirs = new Set();

  for (const { file, rel } of htmlFiles) {
    const text = await file.slice(0, 512 * 1024).text();
    const refreshMatch = text.match(/content\s*=\s*["']\s*\d+\s*;\s*url=([^"']+)["']/i);
    const modeMatch = text.match(/data-PANOMODE\s*=\s*["']([^"']+)["']/i);
    const baseName = file.name.replace(/\.(html?|HTML?)$/, '');

    if (refreshMatch) {
      const targetRel = resolveRelative(dirName(rel), refreshMatch[1].trim()).replace(/\/+$/, '');
      const modeRaw = (modeMatch?.[1] || 'BALL').trim().toUpperCase();
      const folderEntry = folderJpgs.get(targetRel.toLowerCase());
      const tiles = (folderEntry?.files || []).slice().sort((a, b) => a.name.localeCompare(b.name));
      if (folderEntry) matchedTileDirs.add(targetRel.toLowerCase());

      tasks.push({
        id: `${rel}::${tasks.length}`,
        kind: 'dji-stub',
        title: baseName,
        htmlName: file.name,
        mode: modeRaw,
        targetFolder: targetRel,
        tiles,
        needsParentDir: tiles.length === 0,
      });
      continue;
    }

    const base64Match = text.match(/data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)/i);
    if (base64Match) {
      tasks.push({
        id: `${rel}::${tasks.length}`,
        kind: 'inline-base64',
        title: baseName,
        htmlName: file.name,
        mode: 'INLINE',
        mimeType: base64Match[1].toLowerCase(),
        base64Data: base64Match[2],
        tiles: [file],
        needsParentDir: false,
      });
    }
  }

  // Fallback: if user directly picked a PANORAMA/100_XXXX folder without the .html stub
  for (const [lowerDir, entry] of folderJpgs.entries()) {
    if (matchedTileDirs.has(lowerDir) || entry.files.length < 3) continue;
    const samplePose = await parseDjiXmpAndExif(entry.files[0]);
    if (samplePose.hasGimbalXmp) {
      const folderName = entry.dir.split('/').pop() || 'DJI_Pano';
      tasks.push({
        id: `${entry.dir}::${tasks.length}`,
        kind: 'dji-folder',
        title: folderName,
        htmlName: `${folderName}/ (${entry.files.length} 张)`,
        mode: entry.files.length >= 20 ? 'BALL' : 'SECTOR',
        targetFolder: entry.dir,
        tiles: entry.files.slice().sort((a, b) => a.name.localeCompare(b.name)),
        needsParentDir: false,
      });
    }
  }

  return tasks;
}

/**
 * Extracts DJI XMP gimbal Euler angles and EXIF FocalLengthIn35mmFilm from the JPEG header.
 */
export async function parseDjiXmpAndExif(file) {
  const buf = await file.slice(0, 65536).arrayBuffer();
  const bytes = new Uint8Array(buf);
  const ascii = new TextDecoder('latin1').decode(bytes);

  const yawM = ascii.match(/GimbalYawDegree="([^"]+)"/);
  const pitchM = ascii.match(/GimbalPitchDegree="([^"]+)"/);
  const rollM = ascii.match(/GimbalRollDegree="([^"]+)"/);

  const yaw = yawM ? parseFloat(yawM[1]) : 0;
  const pitch = pitchM ? parseFloat(pitchM[1]) : 0;
  const roll = rollM ? parseFloat(rollM[1]) : 0;
  const focal35 = extractFocal35mmFromExif(bytes) || 24;

  return {
    hasGimbalXmp: Boolean(yawM || pitchM),
    yaw: Number.isFinite(yaw) ? yaw : 0,
    pitch: Number.isFinite(pitch) ? pitch : 0,
    roll: Number.isFinite(roll) ? roll : 0,
    focal35,
  };
}

function extractFocal35mmFromExif(bytes) {
  // Scan for APP1 EXIF marker (FF E1 ... "Exif\0\0")
  if (bytes.length < 20 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) return 0;
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xFF) break;
    const marker = bytes[offset + 1];
    const segLen = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (marker === 0xE1 && offset + 10 < bytes.length) {
      if (bytes[offset + 4] === 0x45 && bytes[offset + 5] === 0x78 && bytes[offset + 6] === 0x69 && bytes[offset + 7] === 0x66) {
        return readTiffFocal35(bytes, offset + 10);
      }
    }
    if (segLen < 2) break;
    offset += 2 + segLen;
  }
  return 0;
}

function readTiffFocal35(bytes, tiffStart) {
  if (tiffStart + 8 >= bytes.length) return 0;
  const little = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
  const u16 = (pos) => (little ? (bytes[pos] | (bytes[pos + 1] << 8)) : ((bytes[pos] << 8) | bytes[pos + 1]));
  const u32 = (pos) => (little
    ? (bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 24)) >>> 0
    : ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0);

  const ifd0 = tiffStart + u32(tiffStart + 4);
  const exifIfdOffset = findIfdTagOffset(bytes, tiffStart, ifd0, 0x8769, u16, u32);
  if (!exifIfdOffset) return 0;
  const val = findIfdTagValueShort(bytes, tiffStart, tiffStart + exifIfdOffset, 0xA405, u16);
  return val > 5 && val < 400 ? val : 0;
}

function findIfdTagOffset(bytes, tiffStart, ifdPos, targetTag, u16, u32) {
  if (ifdPos + 2 >= bytes.length) return 0;
  const count = u16(ifdPos);
  for (let i = 0; i < count; i++) {
    const entry = ifdPos + 2 + i * 12;
    if (entry + 12 > bytes.length) break;
    if (u16(entry) === targetTag) return u32(entry + 8);
  }
  return 0;
}

function findIfdTagValueShort(bytes, tiffStart, ifdPos, targetTag, u16) {
  if (ifdPos + 2 >= bytes.length) return 0;
  const count = u16(ifdPos);
  for (let i = 0; i < count; i++) {
    const entry = ifdPos + 2 + i * 12;
    if (entry + 12 > bytes.length) break;
    if (u16(entry) === targetTag) return u16(entry + 8);
  }
  return 0;
}

function compileProgram(gl, vsSrc, fsSrc) {
  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      const err = gl.getShaderInfoLog(s);
      gl.deleteShader(s);
      throw new Error(err || 'Shader compile error');
    }
    return s;
  };
  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(prog) || 'Program link error');
  }
  return prog;
}

/**
 * Computes exact 35mm-diagonal equivalent tangent half-FOVs for any sensor aspect ratio.
 */
function computeTanHalfFov(focal35, width, height) {
  const aspect = height / Math.max(1, width);
  const tanHalfDiag = 21.6333 / Math.max(8, focal35);
  const tanHalfH = tanHalfDiag / Math.sqrt(1 + aspect * aspect);
  const tanHalfV = tanHalfH * aspect;
  return { tanHalfH, tanHalfV };
}

/**
 * Downsamples a decoded ImageBitmap into a 64x48 grayscale luma + RGB arrays for alignment & gain compensation.
 */
function extractPatchFeatures(bitmap, pw = 64, ph = 48) {
  const c = document.createElement('canvas');
  c.width = pw;
  c.height = ph;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, pw, ph);
  const rgba = ctx.getImageData(0, 0, pw, ph).data;
  const n = pw * ph;
  const luma = new Uint8Array(n);
  const r = new Uint8Array(n);
  const g = new Uint8Array(n);
  const b = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    r[i] = rgba[j];
    g[i] = rgba[j + 1];
    b[i] = rgba[j + 2];
    luma[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  }
  c.width = 0;
  c.height = 0;
  return { luma, r, g, b };
}

/**
 * Projects a tile pixel (nx, ny in [-1, 1]) into equirectangular (u, v in [0, 1])
 * given yaw/pitch/roll in radians and tanHalfH/tanHalfV.
 */
function projectTilePixelToEquirect(nx, ny, yaw, pitch, roll, tanHalfH, tanHalfV) {
  const cx = nx * tanHalfH;
  const cy = -ny * tanHalfV;
  const cz = 1.0;

  // Inverse of world->cam: Roll(-roll) -> Pitch(-pitch) -> Yaw(-yaw)
  // Forward in TILE_FRAG_SRC: cam = Rz(-roll) * r2 => cam.x = r2.x*cos(roll) + r2.y*sin(roll)
  // Inverse (transpose): r2.x = cam.x*cos(roll) - cam.y*sin(roll), r2.y = cam.x*sin(roll) + cam.y*cos(roll)
  const cr = Math.cos(roll);
  const sr = Math.sin(roll);
  const r1x = cx * cr - cy * sr;
  const r1y = cx * sr + cy * cr;
  const r1z = cz;

  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const r2x = r1x;
  const r2y = r1y * cp + r1z * sp;
  const r2z = -r1y * sp + r1z * cp;

  const cyaw = Math.cos(yaw);
  const syaw = Math.sin(yaw);
  const wx = r2x * cyaw + r2z * syaw;
  const wy = r2y;
  const wz = -r2x * syaw + r2z * cyaw;

  const len = Math.hypot(wx, wy, wz) || 1;
  const lon = Math.atan2(wx / len, wz / len);
  const lat = Math.asin(Math.max(-1, Math.min(1, wy / len)));
  return {
    u: lon / (2 * Math.PI) + 0.5,
    v: 0.5 - lat / Math.PI,
  };
}

/**
 * Coarse-to-fine 2D angular alignment against a high-res equirectangular reference buffer.
 * Uses mean-subtracted (exposure-invariant) SAD with bilinear reference lookup so brightness
 * differences between tiles never pull alignment off true edges/structures.
 */
function alignTilePose(refLuma, refAlpha, refW, refH, tileLuma, pw, ph, pose, tanHalfH, tanHalfV) {
  if (Math.abs(pose.pitch) > 75) {
    // Near nadir/zenith gimbal lock: yaw is degenerate, preserve XMP pose directly
    return { dyaw: 0, dpitch: 0 };
  }

  const deg = Math.PI / 180;
  const roll = pose.roll * deg;

  function sampleRefBilinear(u, v) {
    const fx = (((u * (refW - 1)) % refW) + refW) % refW;
    const fy = Math.max(0, Math.min(refH - 1, v * (refH - 1)));
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = (x0 + 1) % refW;
    const y1 = Math.min(refH - 1, y0 + 1);
    const i00 = y0 * refW + x0;
    const i10 = y0 * refW + x1;
    const i01 = y1 * refW + x0;
    const i11 = y1 * refW + x1;
    if (refAlpha[i00] === 0 || refAlpha[i10] === 0 || refAlpha[i01] === 0 || refAlpha[i11] === 0) {
      return -1;
    }
    const tx = fx - x0;
    const ty = fy - y0;
    const top = refLuma[i00] * (1 - tx) + refLuma[i10] * tx;
    const bot = refLuma[i01] * (1 - tx) + refLuma[i11] * tx;
    return top * (1 - ty) + bot * ty;
  }

  const sampleTileVals = new Float32Array(900);
  const sampleRefVals = new Float32Array(900);

  function scoreOffset(dyawDeg, dpitchDeg) {
    const yaw = (pose.yaw + dyawDeg) * deg;
    const pitch = (pose.pitch + dpitchDeg) * deg;
    let sumT = 0;
    let sumR = 0;
    let hits = 0;
    for (let py = 6; py < ph - 6; py += 4) {
      const ny = (py / (ph - 1)) * 2 - 1;
      for (let px = 6; px < pw - 6; px += 4) {
        const nx = (px / (pw - 1)) * 2 - 1;
        const { u, v } = projectTilePixelToEquirect(nx, ny, yaw, pitch, roll, tanHalfH, tanHalfV);
        const rv = sampleRefBilinear(u, v);
        if (rv < 0) continue;
        const tv = tileLuma[py * pw + px];
        sampleTileVals[hits] = tv;
        sampleRefVals[hits] = rv;
        sumT += tv;
        sumR += rv;
        hits++;
        if (hits >= sampleTileVals.length) break;
      }
      if (hits >= sampleTileVals.length) break;
    }
    if (hits < 24) return Infinity;
    const meanT = sumT / hits;
    const meanR = sumR / hits;
    let err = 0;
    for (let k = 0; k < hits; k++) {
      err += Math.abs((sampleTileVals[k] - meanT) - (sampleRefVals[k] - meanR));
    }
    return err / hits;
  }

  let bestYaw = 0;
  let bestPitch = 0;
  let bestScore = scoreOffset(0, 0);
  if (!Number.isFinite(bestScore)) return { dyaw: 0, dpitch: 0 };

  for (let dy = -2.4; dy <= 2.41; dy += 0.6) {
    for (let dp = -2.4; dp <= 2.41; dp += 0.6) {
      const s = scoreOffset(dy, dp);
      if (s < bestScore) {
        bestScore = s;
        bestYaw = dy;
        bestPitch = dp;
      }
    }
  }

  for (const step of [0.15, 0.05]) {
    const cy = bestYaw;
    const cp = bestPitch;
    const span = step * 4 + 1e-4;
    for (let dy = cy - span; dy <= cy + span; dy += step) {
      for (let dp = cp - span; dp <= cp + span; dp += step) {
        const s = scoreOffset(dy, dp);
        if (s < bestScore) {
          bestScore = s;
          bestYaw = dy;
          bestPitch = dp;
        }
      }
    }
  }

  return { dyaw: bestYaw, dpitch: bestPitch };
}

function computeOverlapRgbGain(refRgb, refAlpha, refW, refH, patch, pw, ph, yawDeg, pitchDeg, rollDeg, tanHalfH, tanHalfV) {
  const deg = Math.PI / 180;
  const yaw = yawDeg * deg;
  const pitch = pitchDeg * deg;
  const roll = rollDeg * deg;
  let sumRefR = 0, sumRefG = 0, sumRefB = 0;
  let sumTileR = 0, sumTileG = 0, sumTileB = 0;
  let hits = 0;

  for (let py = 3; py < ph - 3; py += 2) {
    const ny = (py / (ph - 1)) * 2 - 1;
    for (let px = 3; px < pw - 3; px += 2) {
      const nx = (px / (pw - 1)) * 2 - 1;
      const { u, v } = projectTilePixelToEquirect(nx, ny, yaw, pitch, roll, tanHalfH, tanHalfV);
      const rx = ((Math.round(u * (refW - 1)) % refW) + refW) % refW;
      const ry = Math.max(0, Math.min(refH - 1, Math.round(v * (refH - 1))));
      const rIdx = ry * refW + rx;
      if (refAlpha[rIdx] === 0) continue;
      const pIdx = py * pw + px;
      sumRefR += refRgb.r[rIdx];
      sumRefG += refRgb.g[rIdx];
      sumRefB += refRgb.b[rIdx];
      sumTileR += patch.r[pIdx];
      sumTileG += patch.g[pIdx];
      sumTileB += patch.b[pIdx];
      hits++;
    }
  }
  if (hits < 20) return [1, 1, 1];
  const clampGain = (num, den) => Math.max(0.68, Math.min(1.42, (num + 16 * hits) / (den + 16 * hits)));
  return [
    clampGain(sumRefR, sumTileR),
    clampGain(sumRefG, sumTileG),
    clampGain(sumRefB, sumTileB),
  ];
}

function stampTileToRefBuffer(refLuma, refRgb, refAlpha, refW, refH, patch, pw, ph, yawDeg, pitchDeg, rollDeg, tanHalfH, tanHalfV, gain) {
  const deg = Math.PI / 180;
  const yaw = yawDeg * deg;
  const pitch = pitchDeg * deg;
  const roll = rollDeg * deg;
  for (let py = 0; py < ph; py++) {
    const ny = (py / (ph - 1)) * 2 - 1;
    for (let px = 0; px < pw; px++) {
      const nx = (px / (pw - 1)) * 2 - 1;
      const { u, v } = projectTilePixelToEquirect(nx, ny, yaw, pitch, roll, tanHalfH, tanHalfV);
      const rx = ((Math.round(u * (refW - 1)) % refW) + refW) % refW;
      const ry = Math.max(0, Math.min(refH - 1, Math.round(v * (refH - 1))));
      const rIdx = ry * refW + rx;
      if (refAlpha[rIdx] === 0) {
        const pIdx = py * pw + px;
        const gr = Math.min(255, Math.round(patch.r[pIdx] * gain[0]));
        const gg = Math.min(255, Math.round(patch.g[pIdx] * gain[1]));
        const gb = Math.min(255, Math.round(patch.b[pIdx] * gain[2]));
        refRgb.r[rIdx] = gr;
        refRgb.g[rIdx] = gg;
        refRgb.b[rIdx] = gb;
        refLuma[rIdx] = (gr * 77 + gg * 150 + gb * 29) >> 8;
        refAlpha[rIdx] = 1;
      }
    }
  }
}

/**
 * Merges a DJI panorama task into a single 2:1 Equirectangular JPEG File ready for POST /api/items.
 */
export async function mergeTaskToEquirectangularFile(task, { signal, onProgress, outWidth = 4096 } = {}) {
  if (task.kind === 'inline-base64') {
    const binStr = atob(task.base64Data);
    const arr = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) arr[i] = binStr.charCodeAt(i);
    const ext = task.mimeType === 'image/png' ? '.png' : (task.mimeType === 'image/webp' ? '.webp' : '.jpg');
    return {
      file: new File([arr], `${task.title}${ext}`, { type: task.mimeType }),
      initialView: { yaw: 0, pitch: 0, fov: 75 },
      skippedTiles: 0,
    };
  }

  const rawTiles = task.tiles || [];
  if (rawTiles.length === 0) {
    throw new Error(`未找到目录 ${task.targetFolder} 下的瓦片图片`);
  }

  // Pre-read XMP poses and sort horizon-first (smallest |pitch| first) for stable alignment anchor
  const posedTiles = await Promise.all(rawTiles.map(async (file) => ({
    file,
    pose: await parseDjiXmpAndExif(file),
  })));
  posedTiles.sort((a, b) => Math.abs(a.pose.pitch) - Math.abs(b.pose.pitch));

  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true })
    || canvas.getContext('webgl', { preserveDrawingBuffer: true });
  if (!gl) {
    throw new Error('当前浏览器不支持 WebGL，无法执行 GPU 全景合成');
  }

  const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
  const outW = Math.min(maxTex >= 8192 ? 8192 : maxTex >= 4096 ? 4096 : 2048, Math.max(2048, outWidth || 4096));
  const outH = outW / 2;
  canvas.width = outW;
  canvas.height = outH;

  const refW = 2048;
  const refH = 1024;
  const refLuma = new Uint8Array(refW * refH);
  const refRgb = {
    r: new Uint8Array(refW * refH),
    g: new Uint8Array(refW * refH),
    b: new Uint8Array(refW * refH),
  };
  const refAlpha = new Uint8Array(refW * refH);

  const tileProg = compileProgram(gl, TILE_VERT_SRC, TILE_FRAG_SRC);
  const resolveProg = compileProgram(gl, TILE_VERT_SRC, RESOLVE_FRAG_SRC);

  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

  const hasFloatFbo = Boolean(gl.getExtension('EXT_color_buffer_float'));

  function createFboPair(w, h) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    if (hasFloatFbo) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fbo };
  }

  const highBand = createFboPair(outW, outH);
  const lowW = Math.max(512, outW / 4);
  const lowH = lowW / 2;
  const lowBand = createFboPair(lowW, lowH);

  const tileTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tileTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  let sumYaw = 0;
  let sumPitch = 0;
  let validCount = 0;
  let skippedTiles = 0;

  try {
    for (const [band, bw, bh] of [[highBand, outW, outH], [lowBand, lowW, lowH]]) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, band.fbo);
      gl.viewport(0, 0, bw, bh);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.enable(gl.BLEND);
    if (hasFloatFbo) {
      // True symmetric weighted accumulation: dst += vec4(col * w, w)
      gl.blendFunc(gl.ONE, gl.ONE);
    } else {
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }

    gl.useProgram(tileProg);
    const aPosLoc = gl.getAttribLocation(tileProg, 'aPos');
    gl.enableVertexAttribArray(aPosLoc);
    gl.vertexAttribPointer(aPosLoc, 2, gl.FLOAT, false, 0, 0);

    const uTile = gl.getUniformLocation(tileProg, 'uTile');
    const uYaw = gl.getUniformLocation(tileProg, 'uYaw');
    const uPitch = gl.getUniformLocation(tileProg, 'uPitch');
    const uRoll = gl.getUniformLocation(tileProg, 'uRoll');
    const uTanHalfH = gl.getUniformLocation(tileProg, 'uTanHalfH');
    const uTanHalfV = gl.getUniformLocation(tileProg, 'uTanHalfV');
    const uGain = gl.getUniformLocation(tileProg, 'uGain');
    const uFeatherWidth = gl.getUniformLocation(tileProg, 'uFeatherWidth');
    const uWeightPower = gl.getUniformLocation(tileProg, 'uWeightPower');

    const degToRad = Math.PI / 180;

    for (let i = 0; i < posedTiles.length; i++) {
      if (signal?.aborted) throw new DOMException('已取消合成', 'AbortError');
      const { file, pose } = posedTiles[i];
      onProgress?.(i + 1, posedTiles.length, file.name);

      let bitmap = null;
      try {
        bitmap = await createImageBitmap(file);
      } catch {
        skippedTiles++;
        continue;
      }

      try {
        const { tanHalfH, tanHalfV } = computeTanHalfFov(pose.focal35, bitmap.width, bitmap.height);
        const patch = extractPatchFeatures(bitmap, 128, 96);
        const { dyaw, dpitch } = validCount > 0
          ? alignTilePose(refLuma, refAlpha, refW, refH, patch.luma, 128, 96, pose, tanHalfH, tanHalfV)
          : { dyaw: 0, dpitch: 0 };

        const finalYaw = pose.yaw + dyaw;
        const finalPitch = pose.pitch + dpitch;
        const gain = validCount > 0
          ? computeOverlapRgbGain(refRgb, refAlpha, refW, refH, patch, 128, 96, finalYaw, finalPitch, pose.roll, tanHalfH, tanHalfV)
          : [1, 1, 1];
        stampTileToRefBuffer(refLuma, refRgb, refAlpha, refW, refH, patch, 128, 96, finalYaw, finalPitch, pose.roll, tanHalfH, tanHalfV, gain);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tileTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);

        gl.uniform1i(uTile, 0);
        gl.uniform1f(uYaw, finalYaw * degToRad);
        gl.uniform1f(uPitch, finalPitch * degToRad);
        gl.uniform1f(uRoll, pose.roll * degToRad);
        gl.uniform1f(uTanHalfH, tanHalfH);
        gl.uniform1f(uTanHalfV, tanHalfV);
        gl.uniform3f(uGain, gain[0], gain[1], gain[2]);

        // High-frequency sharp center-dominant pass (high power shrinks overlap blend to ~2% to cut roof ghosting)
        gl.bindFramebuffer(gl.FRAMEBUFFER, highBand.fbo);
        gl.viewport(0, 0, outW, outH);
        gl.uniform1f(uFeatherWidth, 0.08);
        gl.uniform1f(uWeightPower, 16.0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        // Low-frequency wide-feather pass for smooth exposure transition
        gl.bindFramebuffer(gl.FRAMEBUFFER, lowBand.fbo);
        gl.viewport(0, 0, lowW, lowH);
        gl.uniform1f(uFeatherWidth, 0.26);
        gl.uniform1f(uWeightPower, 1.5);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        sumYaw += finalYaw;
        sumPitch += finalPitch;
        validCount++;
      } finally {
        bitmap.close();
      }
    }

    if (validCount === 0) {
      throw new Error('所有瓦片均无法解码，合成中止');
    }

    // Final 2-band Laplacian resolve + polar sky-cap fill pass onto default framebuffer
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, outW, outH);
    gl.disable(gl.BLEND);
    gl.useProgram(resolveProg);
    const resPos = gl.getAttribLocation(resolveProg, 'aPos');
    gl.enableVertexAttribArray(resPos);
    gl.vertexAttribPointer(resPos, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, highBand.tex);
    gl.uniform1i(gl.getUniformLocation(resolveProg, 'uAccum'), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, lowBand.tex);
    gl.uniform1i(gl.getUniformLocation(resolveProg, 'uLowAccum'), 1);
    gl.uniform2f(gl.getUniformLocation(resolveProg, 'uTexelSize'), 1.0 / outW, 1.0 / outH);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('导出 JPEG 失败'))), 'image/jpeg', 0.92);
    });

    const initialView = task.mode === 'BALL'
      ? { yaw: 0, pitch: 0, fov: 75 }
      : {
          yaw: Number((sumYaw / validCount).toFixed(1)),
          pitch: Number(Math.max(-60, Math.min(60, sumPitch / validCount)).toFixed(1)),
          fov: 75,
        };

    return {
      file: new File([blob], `${task.title}.jpg`, { type: 'image/jpeg' }),
      initialView,
      skippedTiles,
    };
  } finally {
    gl.deleteTexture(tileTex);
    gl.deleteTexture(highBand.tex);
    gl.deleteFramebuffer(highBand.fbo);
    gl.deleteTexture(lowBand.tex);
    gl.deleteFramebuffer(lowBand.fbo);
    gl.deleteBuffer(quad);
    gl.deleteProgram(tileProg);
    gl.deleteProgram(resolveProg);
    canvas.width = 0;
    canvas.height = 0;
  }
}
