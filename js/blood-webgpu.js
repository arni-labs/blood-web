// blood-webgpu.js — dependency-free BWG2 v1 WebGPU command-buffer runner.
// Mirrors pkg/web/wgpu.blood byte-for-byte. Registers window.__bw_caps.wgpu.
// Zero JSPI required: works in Chrome, Edge, macOS Safari, and iOS Safari WebGPU.

const MAGIC = 0x32475742; // "BWG2" LE
const OP_RESIZE = 1;
const OP_CREATE_SHADER = 2;
const OP_CREATE_BUFFER = 3;
const OP_WRITE_BUFFER = 4;
const OP_CREATE_TEXTURE = 5;
const OP_CREATE_TEXTURE_ENCODED = 6;
const OP_CREATE_SAMPLER = 7;
const OP_CREATE_RENDER_PIPELINE = 8;
const OP_CREATE_COMPUTE_PIPELINE = 9;
const OP_CREATE_BIND_GROUP = 10;
const OP_BEGIN_COMPUTE_PASS = 11;
const OP_SET_COMPUTE_PIPELINE = 12;
const OP_SET_COMPUTE_BIND_GROUP = 13;
const OP_DISPATCH = 14;
const OP_END_COMPUTE_PASS = 15;
const OP_BEGIN_RENDER_PASS = 16;
const OP_SET_PIPELINE = 17;
const OP_SET_BIND_GROUP = 18;
const OP_SET_VERTEX_BUFFER = 19;
const OP_SET_INDEX_BUFFER = 20;
const OP_SET_VIEWPORT = 21;
const OP_DRAW = 22;
const OP_DRAW_INDEXED = 23;
const OP_END_RENDER_PASS = 24;
const OP_DESTROY_RESOURCE = 25;

const NONE_ID = 0xffffffff;
const td = new TextDecoder("utf-8");
const states = new WeakMap();

const DEBUG_VIEW_MAP = { beauty: 0, lighting: 1, "lighting-only": 1, normals: 2, depth: 3, wireframe: 4, bounce: 5, albedo: 6 };
function parseDebugView(v) {
  if (typeof v === "number" && Number.isFinite(v)) return Math.max(0, Math.min(6, v | 0));
  if (typeof v === "string") {
    const k = v.trim().toLowerCase();
    if (k in DEBUG_VIEW_MAP) return DEBUG_VIEW_MAP[k];
    const n = Number(k);
    if (Number.isFinite(n)) return Math.max(0, Math.min(6, n | 0));
  }
  return 0;
}
let globalDebugView = (() => {
  try {
    if (typeof window !== "undefined" && window.location?.search) {
      const v = new URLSearchParams(window.location.search).get("view");
      if (v) return parseDebugView(v);
    }
  } catch {}
  return 0;
})();
if (typeof window !== "undefined") {
  window.__bwSetDebugView = (mode) => { globalDebugView = parseDebugView(mode); return globalDebugView; };
  window.__bwGetDebugView = () => globalDebugView;
}

const VERT_FORMATS = [
  "float32", "float32x2", "float32x3", "float32x4",
  "uint32", "uint32x2", "uint32x3", "uint32x4",
  "unorm8x4", "uint8x4", "uint16x4", "sint32",
];

function texFormat(id, preferred) {
  switch (id) {
    case 0: return "rgba8unorm";
    case 1: return "rgba8unorm-srgb";
    case 2: return "rgba16float";
    case 3: return "depth32float";
    case 4: return "depth24plus";
    case 5: return "r8unorm";
    case 6: return preferred;
    default: return preferred;
  }
}

function bufferUsage(flags) {
  let u = 0;
  if (flags & 1) u |= GPUBufferUsage.VERTEX;
  if (flags & 2) u |= GPUBufferUsage.INDEX;
  if (flags & 4) u |= GPUBufferUsage.UNIFORM;
  if (flags & 8) u |= GPUBufferUsage.STORAGE;
  if (flags & 16) u |= GPUBufferUsage.INDIRECT;
  if (flags & 32) u |= GPUBufferUsage.COPY_SRC;
  if (flags & 64) u |= GPUBufferUsage.COPY_DST;
  return u || (GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
}

function texUsage(flags) {
  let u = 0;
  if (flags & 1) u |= GPUTextureUsage.TEXTURE_BINDING;
  if (flags & 2) u |= GPUTextureUsage.RENDER_ATTACHMENT;
  if (flags & 4) u |= GPUTextureUsage.STORAGE_BINDING;
  if (flags & 8) u |= GPUTextureUsage.COPY_DST;
  if (flags & 16) u |= GPUTextureUsage.COPY_SRC;
  return u || (GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
}

function vertexBuffersForPreset(preset) {
  if (preset === 0) return [];
  if (preset === 1) {
    // PBR_SKINNED_80: pos3(0), nrm3(12), uv2(24), tan4(32), joints4(48), weights4(64)
    return [{
      arrayStride: 80,
      stepMode: "vertex",
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" },
        { shaderLocation: 1, offset: 12, format: "float32x3" },
        { shaderLocation: 2, offset: 24, format: "float32x2" },
        { shaderLocation: 3, offset: 32, format: "float32x4" },
        { shaderLocation: 4, offset: 48, format: "float32x4" },
        { shaderLocation: 5, offset: 64, format: "float32x4" },
      ],
    }];
  }
  if (preset === 2) {
    // MESH_64: pos3(0), nrm3(12), col4(24), joints4(40), weights2(56)
    return [{
      arrayStride: 64,
      stepMode: "vertex",
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" },
        { shaderLocation: 1, offset: 12, format: "float32x3" },
        { shaderLocation: 2, offset: 24, format: "float32x4" },
        { shaderLocation: 3, offset: 40, format: "float32x4" },
        { shaderLocation: 4, offset: 56, format: "float32x2" },
      ],
    }];
  }
  if (preset === 3) {
    // POS2_UV2_16: quad / screen / particles
    return [{
      arrayStride: 16,
      stepMode: "vertex",
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x2" },
        { shaderLocation: 1, offset: 8, format: "float32x2" },
      ],
    }];
  }
  if (preset === 4) {
    // POS3_NRM3_COL4_40
    return [{
      arrayStride: 40,
      stepMode: "vertex",
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" },
        { shaderLocation: 1, offset: 12, format: "float32x3" },
        { shaderLocation: 2, offset: 24, format: "float32x4" },
      ],
    }];
  }
  return [];
}

function blendFor(mode) {
  if (mode === 1) {
    return {
      color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
      alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
    };
  }
  if (mode === 2) {
    return {
      color: { srcFactor: "src-alpha", dstFactor: "one", operation: "add" },
      alpha: { srcFactor: "one", dstFactor: "one", operation: "add" },
    };
  }
  if (mode === 3) {
    return {
      color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
      alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
    };
  }
  return undefined;
}

function createState(canvas) {
  const st = {
    canvas,
    status: "init", // "init" | "ready" | "unavailable"
    device: null,
    ctx: null,
    preferred: "bgra8unorm",
    width: 1,
    height: 1,
    sampleCount: 1,
    depthTex: null,
    msaaTex: null,
    pending: [],
    shaders: new Map(),
    buffers: new Map(),
    textures: new Map(), // id -> { tex, view, w, h, gen }
    samplers: new Map(),
    renderPipelines: new Map(),
    computePipelines: new Map(),
    bindGroups: new Map(), // id -> { bg, desc, dirty }
    texGen: 0,
  };
  canvas.dataset.bwWgpu = "init";
  if (typeof navigator === "undefined" || !navigator.gpu) {
    st.status = "unavailable";
    canvas.dataset.bwWgpu = "unavailable";
    window.dispatchEvent(new CustomEvent("bw-wgpu", { detail: { ok: false, reason: "no navigator.gpu" } }));
    return st;
  }
  navigator.gpu.requestAdapter({ powerPreference: "high-performance" })
    .then((adapter) => {
      if (!adapter) throw new Error("no WebGPU adapter");
      return adapter.requestDevice().then((device) => ({ adapter, device }));
    })
    .then(({ adapter, device }) => {
      const ctx = canvas.getContext("webgpu");
      if (!ctx) throw new Error("canvas.getContext('webgpu') returned null");
      st.device = device;
      st.ctx = ctx;
      st.preferred = navigator.gpu.getPreferredCanvasFormat ? navigator.gpu.getPreferredCanvasFormat() : "bgra8unorm";
      st.status = "ready";
      canvas.dataset.bwWgpu = "ready";
      device.lost.then((info) => {
        console.error("blood-webgpu: device lost:", info?.message || info);
        st.status = "unavailable";
        canvas.dataset.bwWgpu = "lost";
      });
      device.addEventListener?.("uncapturederror", (ev) => {
        console.error("blood-webgpu: uncaptured error:", ev.error?.message || ev.error);
      });
      const queued = st.pending;
      st.pending = [];
      for (const batch of queued) execBatch(st, batch);
      window.dispatchEvent(new CustomEvent("bw-wgpu", { detail: { ok: true, adapter: adapter.info?.description || "WebGPU" } }));
    })
    .catch((err) => {
      console.error("blood-webgpu: init failed:", err);
      st.status = "unavailable";
      canvas.dataset.bwWgpu = "unavailable";
      st.pending.length = 0;
      window.dispatchEvent(new CustomEvent("bw-wgpu", { detail: { ok: false, reason: String(err) } }));
    });
  return st;
}

function ensureCanvasTargets(st, w, h, samples) {
  const nw = Math.max(1, w | 0);
  const nh = Math.max(1, h | 0);
  const ns = samples >= 4 ? 4 : 1;
  if (st.width === nw && st.height === nh && st.sampleCount === ns && st.depthTex) return;
  st.width = nw;
  st.height = nh;
  st.sampleCount = ns;
  if (st.canvas.width !== nw) st.canvas.width = nw;
  if (st.canvas.height !== nh) st.canvas.height = nh;
  st.ctx.configure({ device: st.device, format: st.preferred, alphaMode: "premultiplied" });
  st.depthTex?.destroy();
  st.depthTex = st.device.createTexture({
    size: [nw, nh, 1],
    format: "depth24plus",
    sampleCount: ns,
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });
  st.msaaTex?.destroy();
  st.msaaTex = ns > 1 ? st.device.createTexture({
    size: [nw, nh, 1],
    format: st.preferred,
    sampleCount: ns,
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  }) : null;
}

function buildBindGroup(st, desc) {
  const pipe = desc.isCompute ? st.computePipelines.get(desc.pipeId) : st.renderPipelines.get(desc.pipeId);
  if (!pipe) return null;
  const entries = [];
  for (const e of desc.entries) {
    if (e.kind === 0) {
      const buf = st.buffers.get(e.resId);
      if (!buf) return null;
      entries.push({ binding: e.binding, resource: { buffer: buf } });
    } else if (e.kind === 1) {
      const tex = st.textures.get(e.resId);
      if (!tex) return null;
      entries.push({ binding: e.binding, resource: tex.view });
    } else if (e.kind === 2) {
      const samp = st.samplers.get(e.resId);
      if (!samp) return null;
      entries.push({ binding: e.binding, resource: samp });
    }
  }
  return st.device.createBindGroup({ layout: pipe.getBindGroupLayout(desc.groupIdx), entries });
}

function getBindGroup(st, id) {
  const entry = st.bindGroups.get(id);
  if (!entry) return null;
  if (entry.dirty || !entry.bg) {
    entry.bg = buildBindGroup(st, entry.desc);
    entry.dirty = false;
  }
  return entry.bg;
}

function markTexBindGroupsDirty(st, texId) {
  for (const entry of st.bindGroups.values()) {
    for (const e of entry.desc.entries) {
      if (e.kind === 1 && e.resId === texId) { entry.dirty = true; break; }
    }
  }
}

function execBatch(st, bytes) {
  if (!bytes || bytes.byteLength < 16) return 0;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== MAGIC) return 0;
  const opsLen = dv.getUint32(8, true);
  const dataLen = dv.getUint32(12, true);
  const opsEnd = 16 + opsLen;
  const dataStart = opsEnd;
  if (dataStart + dataLen > bytes.byteLength) return 0;

  let p = 16;
  const u = () => {
    let val = 0, shift = 0;
    while (p < opsEnd) {
      const b = bytes[p++];
      val |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return val >>> 0;
  };
  const f = () => { const v = dv.getFloat32(p, true); p += 4; return v; };
  const i32 = () => { const v = dv.getInt32(p, true); p += 4; return v; };
  const strRef = () => {
    const off = u(), len = u();
    return td.decode(bytes.subarray(dataStart + off, dataStart + off + len));
  };
  const blobRef = () => {
    const off = u(), len = u();
    return bytes.subarray(dataStart + off, dataStart + off + len);
  };

  const dev = st.device;
  let encoder = null;
  let rpass = null;
  let cpass = null;
  const ensureEncoder = () => { if (!encoder) encoder = dev.createCommandEncoder(); return encoder; };
  let count = 0;

  while (p < opsEnd) {
    const op = bytes[p++];
    if (op === OP_RESIZE) {
      const w = u(), h = u(), samples = bytes[p++];
      ensureCanvasTargets(st, w, h, samples);
    } else if (op === OP_CREATE_SHADER) {
      const id = u(), code = strRef();
      const mod = dev.createShaderModule({ code });
      mod.getCompilationInfo?.().then((info) => {
        for (const m of info.messages) {
          if (m.type === "error") console.error(`blood-webgpu: WGSL error (shader ${id} line ${m.lineNum}): ${m.message}`);
        }
      });
      st.shaders.set(id, mod);
    } else if (op === OP_CREATE_BUFFER) {
      const id = u(), reqSize = u(), usageFlags = u(), raw = blobRef();
      const size = Math.max(4, ((Math.max(reqSize, raw.byteLength) + 3) & ~3));
      st.buffers.get(id)?.destroy();
      const buf = dev.createBuffer({ size, usage: bufferUsage(usageFlags) | GPUBufferUsage.COPY_DST });
      if (raw.byteLength > 0) {
        if ((raw.byteLength & 3) === 0) {
          dev.queue.writeBuffer(buf, 0, raw.buffer, raw.byteOffset, raw.byteLength);
        } else {
          const padded = new Uint8Array((raw.byteLength + 3) & ~3);
          padded.set(raw);
          dev.queue.writeBuffer(buf, 0, padded);
        }
      }
      st.buffers.set(id, buf);
    } else if (op === OP_WRITE_BUFFER) {
      const id = u(), offset = u(), raw = blobRef();
      const buf = st.buffers.get(id);
      if (buf && raw.byteLength > 0) {
        if (id === 1 && offset === 0 && globalDebugView > 0 && raw.byteLength >= 216) {
          const copy = new Uint8Array((raw.byteLength + 3) & ~3);
          copy.set(raw);
          new DataView(copy.buffer).setFloat32(212, globalDebugView, true);
          dev.queue.writeBuffer(buf, 0, copy);
        } else if ((raw.byteLength & 3) === 0) {
          dev.queue.writeBuffer(buf, offset, raw.buffer, raw.byteOffset, raw.byteLength);
        } else {
          const padded = new Uint8Array((raw.byteLength + 3) & ~3);
          padded.set(raw);
          dev.queue.writeBuffer(buf, offset, padded);
        }
      }
    } else if (op === OP_CREATE_TEXTURE) {
      const id = u(), w = Math.max(1, u()), h = Math.max(1, u());
      const fmtId = bytes[p++], usageFlags = bytes[p++], mips = Math.max(1, bytes[p++]);
      const raw = blobRef();
      const fmt = texFormat(fmtId, st.preferred);
      st.textures.get(id)?.tex?.destroy();
      const tex = dev.createTexture({
        size: [w, h, 1],
        mipLevelCount: mips,
        format: fmt,
        usage: texUsage(usageFlags) | (raw.byteLength > 0 ? GPUTextureUsage.COPY_DST : 0),
      });
      if (raw.byteLength > 0) {
        const bpp = fmt === "r8unorm" ? 1 : (fmt === "rgba16float" ? 8 : 4);
        dev.queue.writeTexture({ texture: tex }, raw, { bytesPerRow: w * bpp, rowsPerImage: h }, [w, h, 1]);
      }
      const gen = ++st.texGen;
      st.textures.set(id, { tex, view: tex.createView(), w, h, gen, fmt });
      markTexBindGroupsDirty(st, id);
    } else if (op === OP_CREATE_TEXTURE_ENCODED) {
      const id = u(), mime = strRef() || "image/png", raw = blobRef(), flags = bytes[p++];
      const srgb = (flags & 1) !== 0;
      const fmt = srgb ? "rgba8unorm-srgb" : "rgba8unorm";
      st.textures.get(id)?.tex?.destroy();
      const fb = dev.createTexture({
        size: [1, 1, 1],
        format: fmt,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      dev.queue.writeTexture({ texture: fb }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1, 1]);
      const gen = ++st.texGen;
      st.textures.set(id, { tex: fb, view: fb.createView(), w: 1, h: 1, gen, fmt });
      markTexBindGroupsDirty(st, id);
      if (raw.byteLength > 0 && typeof createImageBitmap === "function") {
        const blob = new Blob([raw.slice()], { type: mime });
        createImageBitmap(blob, { colorSpaceConversion: "none" })
          .catch(() => createImageBitmap(blob))
          .then((bmp) => {
            const cur = st.textures.get(id);
            if (!cur || cur.gen !== gen || st.status !== "ready") { bmp.close?.(); return; }
            const full = dev.createTexture({
              size: [bmp.width, bmp.height, 1],
              format: fmt,
              usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
            });
            dev.queue.copyExternalImageToTexture({ source: bmp }, { texture: full }, [bmp.width, bmp.height]);
            cur.tex.destroy();
            cur.tex = full;
            cur.view = full.createView();
            cur.w = bmp.width;
            cur.h = bmp.height;
            markTexBindGroupsDirty(st, id);
            bmp.close?.();
          })
          .catch((err) => console.error("blood-webgpu: encoded texture decode failed:", id, err));
      }
    } else if (op === OP_CREATE_SAMPLER) {
      const id = u(), flags = bytes[p++];
      const linear = (flags & 1) !== 0;
      const repeat = (flags & 2) !== 0;
      const compare = (flags & 4) !== 0;
      const aniso = (flags & 8) !== 0;
      const desc = {
        magFilter: linear ? "linear" : "nearest",
        minFilter: linear ? "linear" : "nearest",
        mipmapFilter: linear ? "linear" : "nearest",
        addressModeU: repeat ? "repeat" : "clamp-to-edge",
        addressModeV: repeat ? "repeat" : "clamp-to-edge",
      };
      if (compare) desc.compare = "less";
      if (aniso && linear && !compare) desc.maxAnisotropy = 4;
      st.samplers.set(id, dev.createSampler(desc));
    } else if (op === OP_CREATE_RENDER_PIPELINE) {
      const id = u(), shaderId = u(), vsEntry = strRef(), fsEntry = strRef();
      const layoutPreset = bytes[p++], colorFmtId = bytes[p++], depthFlags = bytes[p++];
      const cullId = bytes[p++], blendId = bytes[p++], samples = Math.max(1, bytes[p++]), topoId = bytes[p++];
      let buffers = vertexBuffersForPreset(layoutPreset);
      if (layoutPreset === 5) {
        const nBuf = bytes[p++];
        buffers = [];
        for (let bi = 0; bi < nBuf; bi++) {
          const stride = u(), stepId = bytes[p++], nAttr = bytes[p++];
          const attrs = [];
          for (let ai = 0; ai < nAttr; ai++) {
            const loc = bytes[p++], fmtIdx = bytes[p++], off = u();
            attrs.push({ shaderLocation: loc, offset: off, format: VERT_FORMATS[fmtIdx] || "float32x3" });
          }
          buffers.push({ arrayStride: stride, stepMode: stepId === 1 ? "instance" : "vertex", attributes: attrs });
        }
      }
      const mod = st.shaders.get(shaderId);
      if (!mod) continue;
      const topos = ["triangle-list", "triangle-strip", "line-list", "point-list"];
      const culls = ["none", "back", "front"];
      const desc = {
        layout: "auto",
        vertex: { module: mod, entryPoint: vsEntry || "vs_main", buffers },
        primitive: { topology: topos[topoId] || "triangle-list", cullMode: culls[cullId] || "none" },
        multisample: { count: samples >= 4 ? 4 : 1 },
      };
      if (colorFmtId !== 255) {
        const target = { format: texFormat(colorFmtId, st.preferred) };
        const bl = blendFor(blendId);
        if (bl) target.blend = bl;
        desc.fragment = { module: mod, entryPoint: fsEntry || "fs_main", targets: [target] };
      }
      if (depthFlags !== 0) {
        const isDepth32 = depthFlags === 3;
        desc.depthStencil = {
          format: isDepth32 ? "depth32float" : "depth24plus",
          depthWriteEnabled: depthFlags === 1 || depthFlags === 3,
          depthCompare: "less",
        };
        if (isDepth32) {
          desc.depthStencil.depthBias = 2;
          desc.depthStencil.depthBiasSlopeScale = 2.0;
        }
      }
      st.renderPipelines.set(id, dev.createRenderPipeline(desc));
    } else if (op === OP_CREATE_COMPUTE_PIPELINE) {
      const id = u(), shaderId = u(), entry = strRef();
      const mod = st.shaders.get(shaderId);
      if (mod) {
        st.computePipelines.set(id, dev.createComputePipeline({
          layout: "auto",
          compute: { module: mod, entryPoint: entry || "cs_main" },
        }));
      }
    } else if (op === OP_CREATE_BIND_GROUP) {
      const id = u(), pipeId = u(), isCompute = bytes[p++] !== 0, groupIdx = bytes[p++], n = bytes[p++];
      const entries = [];
      for (let i = 0; i < n; i++) {
        entries.push({ binding: bytes[p++], kind: bytes[p++], resId: u() });
      }
      const desc = { pipeId, isCompute, groupIdx, entries };
      st.bindGroups.set(id, { bg: buildBindGroup(st, desc), desc, dirty: false });
    } else if (op === OP_BEGIN_COMPUTE_PASS) {
      if (rpass) { rpass.end(); rpass = null; }
      if (cpass) { cpass.end(); cpass = null; }
      cpass = ensureEncoder().beginComputePass();
    } else if (op === OP_SET_COMPUTE_PIPELINE) {
      const pipe = st.computePipelines.get(u());
      if (cpass && pipe) cpass.setPipeline(pipe);
    } else if (op === OP_SET_COMPUTE_BIND_GROUP) {
      const g = bytes[p++], bg = getBindGroup(st, u());
      if (cpass && bg) cpass.setBindGroup(g, bg);
    } else if (op === OP_DISPATCH) {
      const x = u(), y = u(), z = u();
      if (cpass) cpass.dispatchWorkgroups(x, y, z);
    } else if (op === OP_END_COMPUTE_PASS) {
      if (cpass) { cpass.end(); cpass = null; }
    } else if (op === OP_BEGIN_RENDER_PASS) {
      if (cpass) { cpass.end(); cpass = null; }
      if (rpass) { rpass.end(); rpass = null; }
      const colorId = u(), depthId = u(), clearFlags = bytes[p++];
      const r = f(), g = f(), b = f(), a = f(), depthClear = f();
      const desc = { colorAttachments: [] };
      if (colorId !== NONE_ID) {
        const clearColor = (clearFlags & 1) !== 0;
        if (colorId === 0) {
          ensureCanvasTargets(st, st.canvas.width || 640, st.canvas.height || 360, st.sampleCount);
          const swapView = st.ctx.getCurrentTexture().createView();
          const useMsaa = st.msaaTex && ((clearFlags & 4) !== 0 || st.sampleCount > 1);
          desc.colorAttachments.push({
            view: useMsaa ? st.msaaTex.createView() : swapView,
            resolveTarget: useMsaa ? swapView : undefined,
            clearValue: { r, g, b, a },
            loadOp: clearColor ? "clear" : "load",
            storeOp: "store",
          });
        } else {
          const ct = st.textures.get(colorId);
          if (ct) {
            desc.colorAttachments.push({
              view: ct.view,
              clearValue: { r, g, b, a },
              loadOp: clearColor ? "clear" : "load",
              storeOp: "store",
            });
          }
        }
      }
      if (depthId !== NONE_ID) {
        const clearDepth = (clearFlags & 2) !== 0;
        let dvView = null;
        if (depthId === 0) {
          ensureCanvasTargets(st, st.canvas.width || 640, st.canvas.height || 360, st.sampleCount);
          dvView = st.depthTex.createView();
        } else {
          dvView = st.textures.get(depthId)?.view || null;
        }
        if (dvView) {
          desc.depthStencilAttachment = {
            view: dvView,
            depthClearValue: depthClear,
            depthLoadOp: clearDepth ? "clear" : "load",
            depthStoreOp: "store",
          };
        }
      }
      rpass = ensureEncoder().beginRenderPass(desc);
    } else if (op === OP_SET_PIPELINE) {
      const pipe = st.renderPipelines.get(u());
      if (rpass && pipe) rpass.setPipeline(pipe);
    } else if (op === OP_SET_BIND_GROUP) {
      const g = bytes[p++], bg = getBindGroup(st, u());
      if (rpass && bg) rpass.setBindGroup(g, bg);
    } else if (op === OP_SET_VERTEX_BUFFER) {
      const slot = bytes[p++], buf = st.buffers.get(u()), off = u();
      if (rpass && buf) rpass.setVertexBuffer(slot, buf, off);
    } else if (op === OP_SET_INDEX_BUFFER) {
      const buf = st.buffers.get(u()), isU32 = bytes[p++] !== 0, off = u();
      if (rpass && buf) rpass.setIndexBuffer(buf, isU32 ? "uint32" : "uint16", off);
    } else if (op === OP_SET_VIEWPORT) {
      const x = f(), y = f(), w = f(), h = f(), mn = f(), mx = f();
      if (rpass) rpass.setViewport(x, y, w, h, mn, mx);
    } else if (op === OP_DRAW) {
      const verts = u(), inst = u(), fv = u(), fi = u();
      if (rpass) rpass.draw(verts, inst, fv, fi);
    } else if (op === OP_DRAW_INDEXED) {
      const idx = u(), inst = u(), fi = u(), bv = i32(), finst = u();
      if (rpass) rpass.drawIndexed(idx, inst, fi, bv, finst);
    } else if (op === OP_END_RENDER_PASS) {
      if (rpass) { rpass.end(); rpass = null; }
    } else if (op === OP_DESTROY_RESOURCE) {
      const kind = bytes[p++], id = u();
      if (kind === 0) { st.buffers.get(id)?.destroy(); st.buffers.delete(id); }
      else if (kind === 1) { st.textures.get(id)?.tex?.destroy(); st.textures.delete(id); }
      else if (kind === 2) { st.bindGroups.delete(id); }
      else if (kind === 3) { st.renderPipelines.delete(id); st.computePipelines.delete(id); }
    } else {
      throw new Error("blood-webgpu: unknown BWG2 op " + op);
    }
    count++;
  }
  if (rpass) rpass.end();
  if (cpass) cpass.end();
  if (encoder) dev.queue.submit([encoder.finish()]);
  return count;
}

export function applyWgpu(canvas, payload) {
  if (!canvas || !payload || payload.byteLength < 16) return 0;
  let st = states.get(canvas);
  if (!st) {
    st = createState(canvas);
    states.set(canvas, st);
  }
  if (st.status === "unavailable") return 0;
  if (st.status === "init") {
    // Queue setup batches (bounded so long waits never leak memory) while requestDevice resolves.
    if (st.pending.length < 32) st.pending.push(payload.slice());
    return 0;
  }
  return execBatch(st, payload);
}

if (typeof window !== "undefined") {
  window.__bw_caps = window.__bw_caps || {};
  window.__bw_caps.wgpu = applyWgpu;
}
