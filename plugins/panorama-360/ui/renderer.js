/**
 * 360 Panorama Rendering Strategies:
 * 1) WebGLSphereStrategy: WebGL2/WebGL1 ray-casting equirectangular/cylindrical fragment shader.
 * 2) Canvas2DFallbackStrategy: Seamless horizontal wrap-around 2D fallback when WebGL is unavailable.
 */

const VERT_SRC = `
attribute vec2 aPos;
varying vec2 vNdc;
void main() {
  vNdc = aPos;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAG_SRC = `
precision highp float;
varying vec2 vNdc;
uniform sampler2D uTex;
uniform float uYaw;
uniform float uPitch;
uniform float uFovRad;
uniform float uAspect;
uniform int uProjMode; // 0 = equirectangular, 1 = cylindrical

const float PI = 3.14159265358979323846;

void main() {
  float halfH = tan(uFovRad * 0.5);
  float halfW = halfH * uAspect;

  vec3 localDir = normalize(vec3(vNdc.x * halfW, vNdc.y * halfH, -1.0));

  // Pitch around X axis
  float cp = cos(uPitch);
  float sp = sin(uPitch);
  vec3 pitched = vec3(
    localDir.x,
    localDir.y * cp - localDir.z * sp,
    localDir.y * sp + localDir.z * cp
  );

  // Yaw around Y axis
  float cy = cos(uYaw);
  float sy = sin(uYaw);
  vec3 dir = normalize(vec3(
    pitched.x * cy - pitched.z * sy,
    pitched.y,
    pitched.x * sy + pitched.z * cy
  ));

  float u = atan(dir.x, -dir.z) / (2.0 * PI) + 0.5;
  float v;
  if (uProjMode == 1) {
    v = clamp(0.5 - dir.y * 0.65, 0.0, 1.0);
  } else {
    v = 0.5 - asin(clamp(dir.y, -1.0, 1.0)) / PI;
  }

  gl_FragColor = texture2D(uTex, vec2(u, v));
}
`;

function downsampleIfNeeded(bitmap, maxSize) {
  if (!maxSize || (bitmap.width <= maxSize && bitmap.height <= maxSize)) {
    return { source: bitmap, cleanup: null };
  }
  const scale = Math.min(maxSize / bitmap.width, maxSize / bitmap.height);
  const w = Math.max(1, Math.floor(bitmap.width * scale));
  const h = Math.max(1, Math.floor(bitmap.height * scale));
  const off = document.createElement('canvas');
  off.width = w;
  off.height = h;
  const ctx = off.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, w, h);
  return { source: off, cleanup: () => { off.width = 0; off.height = 0; } };
}

export class WebGLSphereStrategy {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext('webgl2', { antialias: true, preserveDrawingBuffer: true, powerPreference: 'high-performance' })
      || canvas.getContext('webgl', { antialias: true, preserveDrawingBuffer: true });
    if (!this.gl) {
      throw new Error('WebGL unavailable');
    }
    this.name = this.gl instanceof WebGL2RenderingContext ? 'WebGL2' : 'WebGL1';
    this.program = null;
    this.buffer = null;
    this.texture = null;
    this.hasTexture = false;
    this.projection = 'equirectangular';
    this.view = { yaw: 0, pitch: 0, fov: 75 };
    this.maxTexSize = this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) || 4096;
    this.initPipeline();
  }

  initPipeline() {
    const gl = this.gl;
    const vs = this.compileShader(gl.VERTEX_SHADER, VERT_SRC);
    const fs = this.compileShader(gl.FRAGMENT_SHADER, FRAG_SRC);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog) || 'WebGL program link failed');
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    this.program = prog;

    const quad = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);
    this.buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);

    const loc = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.uTex = gl.getUniformLocation(prog, 'uTex');
    this.uYaw = gl.getUniformLocation(prog, 'uYaw');
    this.uPitch = gl.getUniformLocation(prog, 'uPitch');
    this.uFovRad = gl.getUniformLocation(prog, 'uFovRad');
    this.uAspect = gl.getUniformLocation(prog, 'uAspect');
    this.uProjMode = gl.getUniformLocation(prog, 'uProjMode');
  }

  compileShader(type, src) {
    const gl = this.gl;
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(log || 'Shader compile error');
    }
    return shader;
  }

  setTexture(bitmap, projection = 'equirectangular') {
    const gl = this.gl;
    if (this.texture) {
      gl.deleteTexture(this.texture);
      this.texture = null;
    }

    const { source, cleanup } = downsampleIfNeeded(bitmap, this.maxTexSize);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    if (cleanup) cleanup();

    this.texture = tex;
    this.hasTexture = true;
    this.projection = projection;
    this.render();
  }

  setView(yaw, pitch, fov) {
    this.view = { yaw, pitch, fov };
  }

  resize(width, height) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(width * dpr));
    const h = Math.max(1, Math.floor(height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.gl.viewport(0, 0, w, h);
  }

  render() {
    if (!this.hasTexture || !this.texture) return;
    const gl = this.gl;
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.uniform1i(this.uTex, 0);

    const degToRad = Math.PI / 180;
    gl.uniform1f(this.uYaw, this.view.yaw * degToRad);
    gl.uniform1f(this.uPitch, this.view.pitch * degToRad);
    gl.uniform1f(this.uFovRad, this.view.fov * degToRad);
    gl.uniform1f(this.uAspect, this.canvas.width / Math.max(1, this.canvas.height));
    gl.uniform1i(this.uProjMode, this.projection === 'cylindrical' ? 1 : 0);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  dispose() {
    const gl = this.gl;
    if (this.texture) gl.deleteTexture(this.texture);
    if (this.buffer) gl.deleteBuffer(this.buffer);
    if (this.program) gl.deleteProgram(this.program);
    this.texture = null;
    this.hasTexture = false;
  }
}

export class Canvas2DFallbackStrategy {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.name = 'Canvas2D';
    this.bitmap = null;
    this.view = { yaw: 0, pitch: 0, fov: 75 };
  }

  setTexture(bitmap) {
    if (this.bitmap && typeof this.bitmap.close === 'function') {
      this.bitmap.close();
    }
    this.bitmap = bitmap;
    this.render();
  }

  setView(yaw, pitch, fov) {
    this.view = { yaw, pitch, fov };
  }

  resize(width, height) {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  render() {
    if (!this.bitmap || !this.ctx) return;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const bw = this.bitmap.width;
    const bh = this.bitmap.height;

    const zoom = 75 / Math.max(20, Math.min(115, this.view.fov));
    const drawW = Math.max(cw, bh * (bw / bh) * zoom);
    const drawH = drawW * (bh / bw);
    const normYaw = (((this.view.yaw % 360) + 360) % 360) / 360;
    const offsetX = -normYaw * drawW;
    const offsetY = (ch - drawH) * 0.5 + (this.view.pitch / 90) * (drawH * 0.35);

    this.ctx.fillStyle = '#030712';
    this.ctx.fillRect(0, 0, cw, ch);
    for (let x = offsetX; x < cw; x += drawW) {
      this.ctx.drawImage(this.bitmap, x, offsetY, drawW, drawH);
    }
  }

  dispose() {
    if (this.bitmap && typeof this.bitmap.close === 'function') {
      this.bitmap.close();
    }
    this.bitmap = null;
  }
}

export function createPanoramaRenderer(canvas) {
  try {
    return new WebGLSphereStrategy(canvas);
  } catch {
    return new Canvas2DFallbackStrategy(canvas);
  }
}
