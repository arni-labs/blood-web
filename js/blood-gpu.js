// blood-gpu.js — dependency-free BWGL v1 WebGL2 command-buffer runner.
// Mirrors pkg/web/gpu.blood byte-for-byte. Registers window.__bw_caps.gpu.

const MAGIC = 0x4c475742; // "BWGL" LE
const OP_RESIZE = 1;
const OP_CREATE_PROGRAM = 2;
const OP_CREATE_FRAG_PROGRAM = 3;
const OP_USE_PROGRAM = 4;
const OP_CREATE_BUFFER = 5;
const OP_UPDATE_BUFFER = 6;
const OP_CREATE_TEXTURE_RGBA = 7;
const OP_UPDATE_TEXTURE_RGBA = 8;
const OP_CREATE_FBO = 9;
const OP_BIND_FBO = 10;
const OP_VIEWPORT = 11;
const OP_CLEAR = 12;
const OP_SET_BLEND = 13;
const OP_UNIFORM_1F = 14;
const OP_UNIFORM_2F = 15;
const OP_UNIFORM_3F = 16;
const OP_UNIFORM_4F = 17;
const OP_UNIFORM_1I = 18;
const OP_UNIFORM_MAT4 = 19;
const OP_BIND_TEXTURE = 20;
const OP_BIND_ATTRIB = 21;
const OP_DRAW_ARRAYS = 22;
const OP_DRAW_FULLSCREEN = 23;
const OP_DELETE_PROGRAM = 24;
const OP_DELETE_BUFFER = 25;
const OP_DELETE_TEXTURE = 26;
const OP_UNIFORM_1FV = 27;
const OP_UNIFORM_4FV = 28;
const OP_BIND_ATTRIB_INSTANCED = 29;
const OP_DRAW_ARRAYS_INSTANCED = 30;
const OP_CREATE_TEXTURE_3D_R8 = 31;
const OP_BIND_TEXTURE_3D = 32;
const OP_SET_DEPTH = 33;
const OP_SET_CULL = 34;
const OP_CREATE_INDEX_BUFFER = 35;
const OP_DRAW_ELEMENTS = 36;
const OP_DRAW_ELEMENTS_INSTANCED = 37;
const OP_UNIFORM_MAT4V = 38;
const OP_CREATE_DEPTH_FBO = 39;
const OP_POLYGON_OFFSET = 40;
const OP_CREATE_SCENE_FBO = 41;
const OP_BIND_ATTRIB_TYPED = 42;
const OP_TEXTURE_MIPS = 43;
const OP_DISABLE_ATTRIB = 44;
const OP_BIND_VAO = 45;
const OP_CREATE_TEXTURE_R8 = 46;
const OP_CREATE_TEXTURE_F32 = 47;
const OP_UNIFORM_3FV = 48;
const OP_DELETE_VAO = 49;
const OP_CREATE_SCENE_FBO_MS = 50;
const OP_RESOLVE_FBO = 51;
const OP_CREATE_TEXTURE_ENCODED = 52;
const OP_CREATE_PICTURE = 53;
const OP_DEPTH_COMPARE = 54;
const OP_CREATE_DRAWN = 55;
const OP_TEXTURE_SLANT = 56;

const ATTRIB_TYPES = [0x1406, 0x1401, 0x1400, 0x1403, 0x1402]; // FLOAT, UNSIGNED_BYTE, BYTE, UNSIGNED_SHORT, SHORT

const BLEND_NONE = 0;
const BLEND_ALPHA = 1;
const BLEND_ADD = 2;
const BLEND_PREMUL = 3;

const MODES = [0x0004, 0x0005, 0x0000, 0x0001]; // TRIANGLES, TRIANGLE_STRIP, POINTS, LINES

const FULLSCREEN_VERT = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const td = new TextDecoder("utf-8");
const CONTEXT_OPTS = { antialias: true, depth: true, premultipliedAlpha: true };
const states = new WeakMap();

function createGpuState(canvas, gl, onContextEvent) {
  const st = {
    canvas,
    gl,
    onContextEvent,
    programs: new Map(),
    buffers: new Map(),
    indexBuffers: new Map(),
    textures: new Map(),
    textures3d: new Map(),
    fbos: new Map(),
    vaos: new Map(),
    currentProgram: null,
    currentFbo: 0,
    currentVao: 0,
    depthEnabled: false,
    emptyVAO: null,
  };
  resetObjects(st);
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    st.programs.clear();
    st.buffers.clear();
    st.indexBuffers.clear();
    st.textures.clear();
    st.textures3d.clear();
    st.fbos.clear();
    st.vaos.clear();
    st.currentProgram = null;
    st.currentFbo = 0;
    st.currentVao = 0;
    st.depthEnabled = false;
    st.emptyVAO = null;
    st.onContextEvent?.(true);
  });
  canvas.addEventListener("webglcontextrestored", () => {
    const next = canvas.getContext("webgl2", CONTEXT_OPTS) || st.gl;
    st.gl = next;
    resetObjects(st);
    st.onContextEvent?.(false);
  });
  return st;
}

function resetObjects(st) {
  st.programs.clear();
  st.buffers.clear();
  st.indexBuffers.clear();
  st.textures.clear();
  st.textures3d.clear();
  st.fbos.clear();
  st.vaos.clear();
  st.currentProgram = null;
  st.currentFbo = 0;
  st.currentVao = 0;
  st.depthEnabled = false;
  st.emptyVAO = st.gl ? st.gl.createVertexArray() : null;
}

function formatShaderSource(src, log) {
  const lines = src.split("\n");
  const m = /ERROR:\s*\d+:(\d+)/i.exec(log || "");
  if (m) {
    const ln = Math.max(1, parseInt(m[1], 10));
    const lo = Math.max(1, ln - 3), hi = Math.min(lines.length, ln + 3);
    return lines.slice(lo - 1, hi).map((l, idx) => `${lo + idx === ln ? ">" : " "} ${lo + idx}: ${l}`).join("\n");
  }
  return lines.slice(0, 12).map((l, idx) => `  ${idx + 1}: ${l}`).join("\n");
}

function compileShader(gl, type, src, progId) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || "unknown shader compile error";
    const stage = type === gl.VERTEX_SHADER ? "VERTEX" : "FRAGMENT";
    console.error(`blood-gpu: ${stage} shader compile failed (program ${progId}):\n${log}\n${formatShaderSource(src, log)}`);
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

function linkProgram(gl, vertSrc, fragSrc, progId) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc, progId);
  if (!vs) return null;
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc, progId);
  if (!fs) { gl.deleteShader(vs); return null; }
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || "unknown program link error";
    console.error(`blood-gpu: program ${progId} link failed:\n${log}`);
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

function ensureProgram(st, id) {
  const entry = st.programs.get(id);
  return entry ? entry.prog : null;
}

function uniformLoc(progEntry, name) {
  let loc = progEntry.uniforms.get(name);
  if (loc === undefined) {
    loc = progEntry.gl.getUniformLocation(progEntry.prog, name);
    progEntry.uniforms.set(name, loc);
  }
  return loc;
}

function currentEntry(st) {
  return st.currentProgram ? st.programs.get(st.currentProgram) || null : null;
}

function deleteFboEntry(gl, entry) {
  if (!entry) return;
  if (entry.fbo) gl.deleteFramebuffer(entry.fbo);
  if (entry.resolveFbo) gl.deleteFramebuffer(entry.resolveFbo);
  if (entry.colorRb) gl.deleteRenderbuffer(entry.colorRb);
  if (entry.depthRb) gl.deleteRenderbuffer(entry.depthRb);
}

/** An empty texture of depths in the place of the one with that id. */
function depthTexture(gl, st, id, w, h) {
  const old = st.textures.get(id);
  if (old) gl.deleteTexture(old.tex);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, w, h, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
  for (const [how, value] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, how, value);
  st.textures.set(id, { tex, w, h });
  return tex;
}

/** Keeps the texture that is bound sharp when seen at a slant, with `most` samples. The card is asked for its limit once: each asking waits for all it still has to draw. */
function sharpen(gl, st, most = 8) {
  const aniso = gl.getExtension("EXT_texture_filter_anisotropic");
  if (!aniso) return;
  st.slant ??= gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
  gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(most, st.slant));
}

function setBlend(gl, mode) {
  if (mode === BLEND_NONE) { gl.disable(gl.BLEND); return; }
  gl.enable(gl.BLEND);
  if (mode === BLEND_ALPHA) {
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  } else if (mode === BLEND_ADD) {
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE);
  } else if (mode === BLEND_PREMUL) {
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }
}

export function applyGpu(canvas, bytes, onContextEvent) {
  if (!canvas || !bytes) return 0;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 16 || dv.getUint32(0, true) !== MAGIC) {
    throw new Error("blood-gpu: bad BWGL header");
  }
  const ver = dv.getUint16(4, true);
  if (ver !== 1) throw new Error("blood-gpu: unsupported BWGL v" + ver);

  let st = states.get(canvas);
  if (st) {
    st.onContextEvent = onContextEvent;
  } else {
    const gl = canvas.getContext("webgl2", CONTEXT_OPTS);
    if (!gl) {
      if (canvas.dataset) canvas.dataset.bwGpu = "none";
      return 0;
    }
    st = createGpuState(canvas, gl, onContextEvent);
    states.set(canvas, st);
  }
  const gl = st.gl;
  if (!gl || gl.isContextLost()) return 0;

  const opsLen = dv.getUint32(8, true);
  const dataLen = dv.getUint32(12, true);
  const opsEnd = 16 + opsLen;
  if (opsEnd + dataLen > bytes.byteLength) throw new Error("blood-gpu: truncated frame");
  const data = bytes.subarray(opsEnd, opsEnd + dataLen);
  const str = (off, len) => (len === 0 ? "" : td.decode(data.subarray(off, off + len)));
  const blob = (off, len) => data.subarray(off, off + len);

  let p = 16;
  const u = () => {
    let v = 0, s = 0, b;
    do { b = bytes[p++]; v |= (b & 127) << s; s += 7; } while (b & 128);
    return v >>> 0;
  };
  const f = () => { const v = dv.getFloat32(p, true); p += 4; return v; };
  const i = () => { const v = dv.getInt32(p, true); p += 4; return v; };
  const strRef = () => { const off = u(); const len = u(); return str(off, len); };
  const blobRef = () => { const off = u(); const len = u(); return blob(off, len); };

  let count = 0;
  while (p < opsEnd) {
    const op = bytes[p++];
    if (op === OP_RESIZE) {
      const cssW = f(), cssH = f(), dpr = f();
      const w = Math.max(1, Math.round(cssW * dpr));
      const h = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      gl.viewport(0, 0, w, h);
    } else if (op === OP_CREATE_PROGRAM || op === OP_CREATE_FRAG_PROGRAM) {
      const id = u();
      const vert = op === OP_CREATE_FRAG_PROGRAM ? FULLSCREEN_VERT : strRef();
      const frag = strRef();
      const old = st.programs.get(id);
      if (old) gl.deleteProgram(old.prog);
      const prog = linkProgram(gl, vert, frag, id);
      if (prog) {
        st.programs.set(id, { gl, prog, uniforms: new Map() });
        if (st.currentProgram === id) gl.useProgram(prog);
      } else {
        st.programs.delete(id);
        if (st.currentProgram === id) st.currentProgram = null;
      }
    } else if (op === OP_USE_PROGRAM) {
      const id = u();
      const entry = st.programs.get(id);
      if (entry) {
        st.currentProgram = id;
        gl.useProgram(entry.prog);
      } else {
        st.currentProgram = null;
      }
    } else if (op === OP_CREATE_BUFFER) {
      const id = u();
      const dataBytes = blobRef();
      const dynamic = bytes[p++] === 1;
      const old = st.buffers.get(id);
      // Refilled in place: attributes that point at this buffer stay bound.
      const buf = old ? old.buf : gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, dataBytes, dynamic ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
      st.buffers.set(id, { buf, dynamic, size: dataBytes.byteLength });
    } else if (op === OP_UPDATE_BUFFER) {
      const id = u();
      const offset = u();
      const dataBytes = blobRef();
      const entry = st.buffers.get(id);
      if (entry) {
        gl.bindBuffer(gl.ARRAY_BUFFER, entry.buf);
        gl.bufferSubData(gl.ARRAY_BUFFER, offset, dataBytes);
      }
    } else if (op === OP_CREATE_TEXTURE_RGBA) {
      const id = u(), w = u(), h = u();
      const rgba = blobRef();
      const linear = bytes[p++] === 1;
      const repeat = bytes[p++] === 1;
      const old = st.textures.get(id);
      if (old) gl.deleteTexture(old.tex);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba.byteLength === 0 ? null : rgba);
      const filt = linear ? gl.LINEAR : gl.NEAREST;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt);
      const wrap = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      st.textures.set(id, { tex, w, h });
    } else if (op === OP_CREATE_TEXTURE_3D_R8) {
      const id = u(), w = u(), h = u(), d = u();
      const dataBytes = blobRef();
      const linear = bytes[p++] === 1;
      const old = st.textures3d.get(id);
      if (old) gl.deleteTexture(old.tex);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, tex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      const filt = linear ? gl.LINEAR : gl.NEAREST;
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, filt);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, filt);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.REPEAT);
      // Four bytes for each point are colours, one is a single value.
      const four = dataBytes.byteLength === w * h * d * 4;
      gl.texImage3D(gl.TEXTURE_3D, 0, four ? gl.RGBA8 : gl.R8, w, h, d, 0, four ? gl.RGBA : gl.RED, gl.UNSIGNED_BYTE, dataBytes.byteLength === 0 ? null : dataBytes);
      st.textures3d.set(id, { tex, w, h, d });
    } else if (op === OP_BIND_TEXTURE_3D) {
      const unit = u(), texId = u();
      const name = strRef();
      gl.activeTexture(gl.TEXTURE0 + unit);
      const entry = st.textures3d.get(texId);
      gl.bindTexture(gl.TEXTURE_3D, entry ? entry.tex : null);
      if (name) {
        const e = currentEntry(st);
        if (e) gl.uniform1i(uniformLoc(e, name), unit);
      }
    } else if (op === OP_UPDATE_TEXTURE_RGBA) {
      const id = u(), w = u(), h = u();
      const rgba = blobRef();
      const entry = st.textures.get(id);
      if (entry) {
        gl.bindTexture(gl.TEXTURE_2D, entry.tex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      }
    } else if (op === OP_CREATE_FBO) {
      const id = u(), texId = u();
      const old = st.fbos.get(id);
      if (old) gl.deleteFramebuffer(old.fbo);
      const texEntry = st.textures.get(texId);
      const fbo = gl.createFramebuffer();
      const prev = st.currentFbo ? (st.fbos.get(st.currentFbo)?.fbo ?? null) : null;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      if (texEntry) {
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texEntry.tex, 0);
      }
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        console.error("blood-gpu: framebuffer " + id + " incomplete");
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, prev);
      st.fbos.set(id, { fbo, texId });
    } else if (op === OP_BIND_FBO) {
      const id = u();
      if (id === 0) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        st.currentFbo = 0;
      } else {
        const entry = st.fbos.get(id);
        if (entry) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, entry.fbo);
          st.currentFbo = id;
        }
      }
    } else if (op === OP_VIEWPORT) {
      gl.viewport(u(), u(), u(), u());
    } else if (op === OP_CLEAR) {
      gl.clearColor(f(), f(), f(), f());
      gl.clear(st.depthEnabled ? (gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT) : gl.COLOR_BUFFER_BIT);
    } else if (op === OP_SET_BLEND) {
      setBlend(gl, bytes[p++]);
    } else if (op === OP_UNIFORM_1F) {
      const name = strRef(); const x = f();
      const e = currentEntry(st);
      if (e) gl.uniform1f(uniformLoc(e, name), x);
    } else if (op === OP_UNIFORM_2F) {
      const name = strRef(); const x = f(), y = f();
      const e = currentEntry(st);
      if (e) gl.uniform2f(uniformLoc(e, name), x, y);
    } else if (op === OP_UNIFORM_3F) {
      const name = strRef(); const x = f(), y = f(), z = f();
      const e = currentEntry(st);
      if (e) gl.uniform3f(uniformLoc(e, name), x, y, z);
    } else if (op === OP_UNIFORM_4F) {
      const name = strRef(); const x = f(), y = f(), z = f(), w = f();
      const e = currentEntry(st);
      if (e) gl.uniform4f(uniformLoc(e, name), x, y, z, w);
    } else if (op === OP_UNIFORM_1I) {
      const name = strRef(); const v = i();
      const e = currentEntry(st);
      if (e) gl.uniform1i(uniformLoc(e, name), v);
    } else if (op === OP_UNIFORM_MAT4) {
      const name = strRef();
      const vals = new Float32Array(16);
      for (let k = 0; k < 16; k++) vals[k] = f();
      const e = currentEntry(st);
      if (e) gl.uniformMatrix4fv(uniformLoc(e, name), false, vals);
    } else if (op === OP_BIND_TEXTURE) {
      const unit = u(), texId = u();
      const name = strRef();
      gl.activeTexture(gl.TEXTURE0 + unit);
      const entry = st.textures.get(texId);
      gl.bindTexture(gl.TEXTURE_2D, entry ? entry.tex : null);
      if (name) {
        const e = currentEntry(st);
        if (e) gl.uniform1i(uniformLoc(e, name), unit);
      }
    } else if (op === OP_BIND_ATTRIB) {
      const bufId = u(), loc = u(), size = u(), stride = u(), offset = u();
      const entry = st.buffers.get(bufId);
      if (entry) {
        if (!st.currentVao) gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, entry.buf);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offset);
        gl.vertexAttribDivisor(loc, 0);
      }
    } else if (op === OP_BIND_ATTRIB_INSTANCED) {
      const bufId = u(), loc = u(), size = u(), stride = u(), offset = u(), divisor = u();
      const entry = st.buffers.get(bufId);
      if (entry) {
        if (!st.currentVao) gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, entry.buf);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offset);
        gl.vertexAttribDivisor(loc, divisor);
      }
    } else if (op === OP_BIND_ATTRIB_TYPED) {
      const bufId = u(), loc = u(), size = u();
      const type = ATTRIB_TYPES[bytes[p++]] ?? gl.FLOAT, normalized = bytes[p++] === 1;
      const stride = u(), offset = u(), divisor = u();
      const entry = st.buffers.get(bufId);
      if (entry) {
        if (!st.currentVao) gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, entry.buf);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, type, normalized, stride, offset);
        gl.vertexAttribDivisor(loc, divisor);
      }
    } else if (op === OP_DISABLE_ATTRIB) {
      const loc = u();
      if (!st.currentVao) gl.bindVertexArray(null);
      gl.disableVertexAttribArray(loc);
      gl.vertexAttribDivisor(loc, 0);
    } else if (op === OP_BIND_VAO) {
      const id = u();
      if (id === 0) {
        gl.bindVertexArray(null);
        st.currentVao = 0;
      } else {
        let vao = st.vaos.get(id);
        if (!vao) {
          vao = gl.createVertexArray();
          st.vaos.set(id, vao);
        }
        gl.bindVertexArray(vao);
        st.currentVao = id;
      }
    } else if (op === OP_DELETE_VAO) {
      const id = u();
      const vao = st.vaos.get(id);
      if (vao) {
        if (st.currentVao === id) { gl.bindVertexArray(null); st.currentVao = 0; }
        gl.deleteVertexArray(vao);
        st.vaos.delete(id);
      }
    } else if (op === OP_CREATE_PICTURE || op === OP_CREATE_DRAWN) {
      // What is drawn a second time keeps its canvas and, at the same size, its texture.
      const id = u(), old = st.textures.get(id), drawn = op === OP_CREATE_DRAWN ? old?.drawn ?? document.createElement("canvas") : null;
      let w = drawn ? 0 : u(), h = drawn ? 0 : u();
      const raw = blobRef();
      const flags = bytes[p++], linear = (flags & 2) !== 0, mips = (flags & 8) !== 0;
      if (drawn) {
        if (old?.drawn) drawn.width = drawn.width; // empty again, with nothing set
        window.__bw_caps.canvas2d(drawn, raw);
        w = drawn.width;
        h = drawn.height;
      }
      const again = drawn && old?.w === w && old.h === h, inner = flags & 1 ? gl.SRGB8_ALPHA8 : gl.RGBA8;
      if (old && !again) gl.deleteTexture(old.tex);
      const tex = again ? old.tex : gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      if (drawn) {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, inner, gl.RGBA, gl.UNSIGNED_BYTE, drawn);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      } else gl.texImage2D(gl.TEXTURE_2D, 0, inner, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, raw);
      if (mips) gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, linear ? gl.LINEAR : gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? (linear ? gl.LINEAR_MIPMAP_LINEAR : gl.NEAREST_MIPMAP_LINEAR) : (linear ? gl.LINEAR : gl.NEAREST));
      const wrap = flags & 4 ? gl.REPEAT : gl.CLAMP_TO_EDGE;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      st.textures.set(id, { tex, w, h, drawn: old && drawn });
    } else if (op === OP_DEPTH_COMPARE) {
      const entry = st.textures.get(u());
      if (entry) {
        gl.bindTexture(gl.TEXTURE_2D, entry.tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      }
    } else if (op === OP_TEXTURE_SLANT) {
      const entry = st.textures.get(u()), most = u();
      if (entry) {
        gl.bindTexture(gl.TEXTURE_2D, entry.tex);
        sharpen(gl, st, most);
      }
    } else if (op === OP_TEXTURE_MIPS) {
      const entry = st.textures.get(u());
      if (entry) {
        gl.bindTexture(gl.TEXTURE_2D, entry.tex);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        sharpen(gl, st);
      }
    } else if (op === OP_CREATE_TEXTURE_R8) {
      const id = u(), w = u(), h = u();
      const raw = blobRef();
      const linear = bytes[p++] === 1;
      const repeat = bytes[p++] === 1;
      const old = st.textures.get(id);
      if (old) gl.deleteTexture(old.tex);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, raw.byteLength === 0 ? null : raw);
      const filt = linear ? gl.LINEAR : gl.NEAREST;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt);
      const wrap = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      st.textures.set(id, { tex, w, h });
    } else if (op === OP_CREATE_TEXTURE_F32) {
      const id = u(), w = u(), h = u();
      const ch = bytes[p++];
      const raw = blobRef();
      const linear = bytes[p++] === 1;
      const repeat = bytes[p++] === 1;
      const old = st.textures.get(id);
      if (old) gl.deleteTexture(old.tex);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      const canLinear = linear && !!gl.getExtension("OES_texture_float_linear");
      const ifmt = ch === 4 ? gl.RGBA32F : ch === 2 ? gl.RG32F : gl.R32F;
      const fmt = ch === 4 ? gl.RGBA : ch === 2 ? gl.RG : gl.RED;
      let f32 = null;
      if (raw.byteLength > 0) {
        const aligned = (raw.byteOffset & 3) === 0 ? raw : raw.slice();
        f32 = new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >> 2);
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, w, h, 0, fmt, gl.FLOAT, f32);
      const filt = canLinear ? gl.LINEAR : gl.NEAREST;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt);
      const wrap = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      st.textures.set(id, { tex, w, h });
    } else if (op === OP_UNIFORM_3FV) {
      const name = strRef(), n = u(), vals = new Float32Array(n);
      for (let k = 0; k < n; k++) vals[k] = f();
      const e = currentEntry(st);
      if (e) gl.uniform3fv(uniformLoc(e, name), vals);
    } else if (op === OP_DRAW_ARRAYS) {
      const mode = MODES[bytes[p++]] ?? gl.TRIANGLES;
      const first = u(), cnt = u();
      if (!st.currentVao) gl.bindVertexArray(null);
      gl.drawArrays(mode, first, cnt);
    } else if (op === OP_DRAW_ARRAYS_INSTANCED) {
      const mode = MODES[bytes[p++]] ?? gl.TRIANGLES;
      const first = u(), cnt = u(), instances = u();
      if (!st.currentVao) gl.bindVertexArray(null);
      gl.drawArraysInstanced(mode, first, cnt, instances);
    } else if (op === OP_DRAW_FULLSCREEN) {
      gl.bindVertexArray(st.emptyVAO);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(st.currentVao ? (st.vaos.get(st.currentVao) ?? null) : null);
    } else if (op === OP_DELETE_PROGRAM) {
      const id = u();
      const entry = st.programs.get(id);
      if (entry) {
        if (st.currentProgram === id) { st.currentProgram = null; gl.useProgram(null); }
        gl.deleteProgram(entry.prog);
        st.programs.delete(id);
      }
    } else if (op === OP_DELETE_BUFFER) {
      const id = u();
      const entry = st.buffers.get(id);
      if (entry) { gl.deleteBuffer(entry.buf); st.buffers.delete(id); }
      const ientry = st.indexBuffers.get(id);
      if (ientry) { gl.deleteBuffer(ientry.buf); st.indexBuffers.delete(id); }
    } else if (op === OP_DELETE_TEXTURE) {
      const id = u();
      const entry = st.textures.get(id);
      if (entry) { gl.deleteTexture(entry.tex); st.textures.delete(id); }
      const entry3d = st.textures3d.get(id);
      if (entry3d) { gl.deleteTexture(entry3d.tex); st.textures3d.delete(id); }
    } else if (op === OP_UNIFORM_1FV) {
      const name = strRef(), n = u(), vals = new Float32Array(n);
      for (let k = 0; k < n; k++) vals[k] = f();
      const e = currentEntry(st);
      if (e) gl.uniform1fv(uniformLoc(e, name), vals);
    } else if (op === OP_UNIFORM_4FV) {
      const name = strRef(), n = u(), vals = new Float32Array(n);
      for (let k = 0; k < n; k++) vals[k] = f();
      const e = currentEntry(st);
      if (e) gl.uniform4fv(uniformLoc(e, name), vals);
    } else if (op === OP_SET_DEPTH) {
      const test = bytes[p++] === 1, write = bytes[p++] === 1, clr = bytes[p++] === 1;
      st.depthEnabled = test;
      if (test) { gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); } else { gl.disable(gl.DEPTH_TEST); }
      gl.depthMask(write);
      if (clr) gl.clear(gl.DEPTH_BUFFER_BIT);
    } else if (op === OP_SET_CULL) {
      const mode = bytes[p++];
      if (mode === 0) { gl.disable(gl.CULL_FACE); }
      else { gl.enable(gl.CULL_FACE); gl.cullFace(mode === 2 ? gl.FRONT : gl.BACK); }
    } else if (op === OP_CREATE_INDEX_BUFFER) {
      const id = u();
      const dataBytes = blobRef();
      const dynamic = bytes[p++] === 1;
      const old = st.indexBuffers.get(id);
      const buf = old ? old.buf : gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buf);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, dataBytes, dynamic ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
      st.indexBuffers.set(id, { buf, dynamic, size: dataBytes.byteLength });
    } else if (op === OP_DRAW_ELEMENTS) {
      const mode = MODES[bytes[p++]] ?? gl.TRIANGLES;
      const idxId = u(), cnt = u(), isU32 = bytes[p++] === 1, off = u();
      const ientry = st.indexBuffers.get(idxId);
      if (ientry) {
        if (!st.currentVao) gl.bindVertexArray(null);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ientry.buf);
        gl.drawElements(mode, cnt, isU32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, off);
      }
    } else if (op === OP_DRAW_ELEMENTS_INSTANCED) {
      const mode = MODES[bytes[p++]] ?? gl.TRIANGLES;
      const idxId = u(), cnt = u(), isU32 = bytes[p++] === 1, off = u(), instances = u();
      const ientry = st.indexBuffers.get(idxId);
      if (ientry) {
        if (!st.currentVao) gl.bindVertexArray(null);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ientry.buf);
        gl.drawElementsInstanced(mode, cnt, isU32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, off, instances);
      }
    } else if (op === OP_UNIFORM_MAT4V) {
      const name = strRef(), matCount = u();
      const vals = new Float32Array(matCount * 16);
      for (let k = 0; k < vals.length; k++) vals[k] = f();
      const e = currentEntry(st);
      if (e) gl.uniformMatrix4fv(uniformLoc(e, name), false, vals);
    } else if (op === OP_CREATE_DEPTH_FBO) {
      const fboId = u(), texId = u(), w = Math.max(1, u()), h = Math.max(1, u());
      const existing = st.fbos.get(fboId);
      if (existing && existing.depthOnly && existing.texId === texId && existing.w === w && existing.h === h) {
        count++;
        continue;
      }
      if (existing) deleteFboEntry(gl, existing);
      const tex = depthTexture(gl, st, texId, w, h);
      const fbo = gl.createFramebuffer();
      const prev = st.currentFbo ? (st.fbos.get(st.currentFbo)?.fbo ?? null) : null;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, tex, 0);
      gl.drawBuffers([gl.NONE]);
      gl.readBuffer(gl.NONE);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        console.error("blood-gpu: depth framebuffer " + fboId + " incomplete");
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, prev);
      st.fbos.set(fboId, { fbo, texId, w, h, depthOnly: true });
    } else if (op === OP_POLYGON_OFFSET) {
      const factor = f(), units = f();
      if (factor === 0 && units === 0) { gl.disable(gl.POLYGON_OFFSET_FILL); }
      else { gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(factor, units); }
    } else if (op === OP_CREATE_SCENE_FBO) {
      const fboId = u(), colTexId = u(), depthTexId = u(), w = Math.max(1, u()), h = Math.max(1, u()), wantHdr = bytes[p++] === 1;
      const existing = st.fbos.get(fboId);
      if (existing && existing.w === w && existing.h === h && existing.hdr === wantHdr && existing.depthTexId === depthTexId) {
        count++;
        continue;
      }
      if (existing) deleteFboEntry(gl, existing);
      const oldCol = st.textures.get(colTexId);
      if (oldCol) gl.deleteTexture(oldCol.tex);
      const canHdr = wantHdr && !!(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"));
      if (canHdr) gl.getExtension("OES_texture_float_linear");
      const ctex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, ctex);
      gl.texImage2D(gl.TEXTURE_2D, 0, canHdr ? gl.RGBA16F : gl.RGBA, w, h, 0, gl.RGBA, canHdr ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      st.textures.set(colTexId, { tex: ctex, w, h });
      const dtex = depthTexId ? depthTexture(gl, st, depthTexId, w, h) : null;
      const fbo = gl.createFramebuffer();
      const prev = st.currentFbo ? (st.fbos.get(st.currentFbo)?.fbo ?? null) : null;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, ctex, 0);
      if (dtex) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, dtex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        console.error("blood-gpu: scene framebuffer " + fboId + " incomplete");
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, prev);
      st.fbos.set(fboId, { fbo, texId: colTexId, depthTexId, w, h, hdr: wantHdr });
    } else if (op === OP_CREATE_SCENE_FBO_MS) {
      const fboId = u(), colTexId = u(), w = Math.max(1, u()), h = Math.max(1, u()), wantSamples = u(), how = bytes[p++], wantHdr = (how & 1) === 1, depthTexId = how & 2 ? u() : 0;
      // Compared with what was asked for, before anything is asked of the GPU: those questions stall the frame.
      const existing = st.fbos.get(fboId);
      if (existing && existing.ms && existing.texId === colTexId && existing.w === w && existing.h === h && existing.wantSamples === wantSamples && existing.wantHdr === wantHdr && existing.depthTexId === depthTexId) {
        count++;
        continue;
      }
      const canHdr = wantHdr && !!(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"));
      if (canHdr) gl.getExtension("OES_texture_float_linear");
      const colorFmt = canHdr ? gl.RGBA16F : gl.RGBA8;
      let maxSamples = gl.getParameter(gl.MAX_SAMPLES) || 0;
      if (gl.getInternalformatParameter) {
        try {
          const supported = gl.getInternalformatParameter(gl.RENDERBUFFER, colorFmt, gl.SAMPLES);
          if (supported && supported.length > 0) {
            let hi = 0;
            for (let k = 0; k < supported.length; k++) if (supported[k] > hi) hi = supported[k];
            maxSamples = Math.min(maxSamples, hi);
          } else if (supported) {
            maxSamples = 0;
          }
        } catch {}
      }
      const samples = Math.min(wantSamples, maxSamples);
      if (existing) deleteFboEntry(gl, existing);
      const oldCol = st.textures.get(colTexId);
      if (oldCol) gl.deleteTexture(oldCol.tex);
      const ctex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, ctex);
      gl.texImage2D(gl.TEXTURE_2D, 0, colorFmt, w, h, 0, gl.RGBA, canHdr ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      st.textures.set(colTexId, { tex: ctex, w, h });
      const prev = st.currentFbo ? (st.fbos.get(st.currentFbo)?.fbo ?? null) : null;
      const dtex = depthTexId ? depthTexture(gl, st, depthTexId, w, h) : null;
      const resolveFbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, resolveFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, ctex, 0);
      if (dtex) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, dtex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        console.error("blood-gpu: msaa resolve framebuffer " + fboId + " incomplete");
      }
      const colorRb = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, colorRb);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, colorFmt, w, h);
      const depthRb = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, depthRb);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT24, w, h);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colorRb);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRb);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        console.error("blood-gpu: msaa scene framebuffer " + fboId + " incomplete");
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, prev);
      st.fbos.set(fboId, { fbo, resolveFbo, colorRb, depthRb, texId: colTexId, depthTexId, w, h, hdr: canHdr, samples, wantSamples, wantHdr, ms: true });
    } else if (op === OP_RESOLVE_FBO) {
      const fboId = u();
      const entry = st.fbos.get(fboId);
      if (entry && entry.ms && entry.resolveFbo) {
        const prev = st.currentFbo ? (st.fbos.get(st.currentFbo)?.fbo ?? null) : null;
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, entry.fbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, entry.resolveFbo);
        gl.blitFramebuffer(0, 0, entry.w, entry.h, 0, 0, entry.w, entry.h, gl.COLOR_BUFFER_BIT | (entry.depthTexId ? gl.DEPTH_BUFFER_BIT : 0), gl.NEAREST);
        if (gl.invalidateFramebuffer) {
          gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0, gl.DEPTH_ATTACHMENT]);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, prev);
      }
    } else if (op === OP_CREATE_TEXTURE_ENCODED) {
      const id = u();
      const mime = strRef() || "image/png";
      const raw = blobRef();
      const flags = bytes[p++];
      const srgb = (flags & 1) !== 0;
      const linear = (flags & 2) !== 0;
      const repeat = (flags & 4) !== 0;
      const mips = (flags & 8) !== 0;
      const old = st.textures.get(id);
      if (old) gl.deleteTexture(old.tex);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      const fallback = new Uint8Array([255, 255, 255, 255]);
      gl.texImage2D(gl.TEXTURE_2D, 0, srgb ? gl.SRGB8_ALPHA8 : gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, fallback);
      const filt = linear ? gl.LINEAR : gl.NEAREST;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt);
      const wrap = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      const gen = (st.texGen = (st.texGen || 0) + 1);
      st.textures.set(id, { tex, w: 1, h: 1, gen });
      if (raw.byteLength > 0 && typeof createImageBitmap === "function") {
        const blob = new Blob([raw.slice()], { type: mime });
        const decode = () => createImageBitmap(blob, { colorSpaceConversion: "none" }).catch(() => createImageBitmap(blob));
        decode().then((bmp) => {
          const cur = st.textures.get(id);
          if (!cur || cur.gen !== gen || !st.gl || st.gl.isContextLost()) { bmp.close?.(); return; }
          const g2 = st.gl;
          g2.bindTexture(g2.TEXTURE_2D, cur.tex);
          g2.pixelStorei(g2.UNPACK_ALIGNMENT, 4);
          g2.texImage2D(g2.TEXTURE_2D, 0, srgb ? g2.SRGB8_ALPHA8 : g2.RGBA, g2.RGBA, g2.UNSIGNED_BYTE, bmp);
          g2.texParameteri(g2.TEXTURE_2D, g2.TEXTURE_WRAP_S, wrap);
          g2.texParameteri(g2.TEXTURE_2D, g2.TEXTURE_WRAP_T, wrap);
          g2.texParameteri(g2.TEXTURE_2D, g2.TEXTURE_MAG_FILTER, filt);
          if (mips) {
            g2.generateMipmap(g2.TEXTURE_2D);
            g2.texParameteri(g2.TEXTURE_2D, g2.TEXTURE_MIN_FILTER, linear ? g2.LINEAR_MIPMAP_LINEAR : g2.NEAREST_MIPMAP_NEAREST);
            sharpen(g2, st);
          } else {
            g2.texParameteri(g2.TEXTURE_2D, g2.TEXTURE_MIN_FILTER, filt);
          }
          cur.w = bmp.width;
          cur.h = bmp.height;
          bmp.close?.();
        }).catch((err) => {
          console.error("blood-gpu: encoded texture " + id + " decode failed:", err);
        });
      }
    } else {
      throw new Error("blood-gpu: unknown BWGL op " + op);
    }
    count++;
  }
  return count;
}

if (typeof window !== "undefined") {
  window.__bw_caps = window.__bw_caps || {};
  window.__bw_caps.gpu = applyGpu;
}
