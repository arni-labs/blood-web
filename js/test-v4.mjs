// Fast zero-dependency unit tests for the blood-web v4 JS runtime (blood-net.js, blood-core.js).
import assert from "node:assert/strict";
import { createNet } from "./blood-net.js";
import { createMotion } from "./blood-motion.js";
import { emitTrace, isTracing, loadWasmInstance, mountIsland } from "./blood-core.js";

// 1. emitTrace is gated behind window.__bwTrace and skips lazy payload factories when off.
{
  const events = [];
  globalThis.window = {
    __bwTrace: false,
    dispatchEvent(ev) { events.push(ev); },
    addEventListener() {},
    removeEventListener() {},
  };
  let called = 0;
  assert.equal(isTracing(), false);
  emitTrace("sse", () => { called++; return { name: "delta" }; });
  assert.equal(called, 0);
  assert.equal(events.length, 0);

  globalThis.window.__bwTrace = true;
  assert.equal(isTracing(), true);
  emitTrace("sse", () => { called++; return { name: "delta" }; });
  assert.equal(called, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.kind, "sse");
  assert.equal(events[0].detail.name, "delta");
}

// 2. loadWasmInstance omits cache: "no-store" by default and passes it when opts.noStore is true.
{
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url, init });
    return { ok: false, status: 404 };
  };
  await assert.rejects(() => loadWasmInstance("/a.wasm"), /HTTP 404/);
  await assert.rejects(() => loadWasmInstance("/b.wasm", { noStore: true }), /HTTP 404/);
  assert.equal(seen[0].init, undefined);
  assert.deepEqual(seen[1].init, { cache: "no-store" });
}

// 3. blood-net: concurrent POSTs sharing a key do NOT abort each other; GETs are latest-wins.
{
  const calls = [];
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    const entry = { url, method: init.method, headers: init.headers, aborted: false, resolve };
    init.signal.addEventListener("abort", () => {
      entry.aborted = true;
      const err = new Error("aborted");
      err.name = "AbortError";
      reject(err);
    });
    calls.push(entry);
  });
  const replies = [];
  let times = 0;
  const net = createNet({
    isCurrentGen: () => true,
    sendFetches: (all) => { times += 1; for (const { key, ok, status } of all) replies.push({ key, ok, status }); },
    sendLoad: (key, ok, status) => replies.push({ key, ok, status }),
    sendSse() {},
    sendTimer() {},
    sendRoute() {},
  }, () => {});

  const p1 = net.runFetch(0, "create", "POST", "/api/todos", "", new Uint8Array(0), [["Content-Type", "application/json"], ["X-Req", "1"]], 1);
  const p2 = net.runFetch(0, "create", "POST", "/api/todos", "application/json", new Uint8Array([2]), [], 1);
  assert.equal(calls[0].aborted, false);
  assert.equal(calls[1].aborted, false);
  assert.equal(calls[0].headers["Content-Type"], "application/json");
  assert.equal(calls[0].headers["X-Req"], "1");
  calls[0].resolve({ status: 201, arrayBuffer: async () => new ArrayBuffer(0) });
  calls[1].resolve({ status: 201, arrayBuffer: async () => new ArrayBuffer(0) });
  await Promise.all([p1, p2]);
  await new Promise((r) => setTimeout(r));
  assert.equal(replies.length, 2);
  assert.equal(times, 1, "what came together is handed on at once");

  const g1 = net.runFetch(1, "meta", "GET", "/api/meta", "", new Uint8Array(0), [], 1);
  const g2 = net.runFetch(1, "meta", "GET", "/api/meta", "", new Uint8Array(0), [], 1);
  assert.equal(calls[2].aborted, true);
  assert.equal(calls[3].aborted, false);
  calls[3].resolve({ status: 200, arrayBuffer: async () => new ArrayBuffer(0) });
  await Promise.all([g1, g2]);
  assert.equal(replies.length, 3);

  // An answer that came and isn't handed on yet gives way to a newer question, or to none.
  const again = (key) => { const n = calls.length, done = net.runFetch(0, key, "GET", "/api/rows", "", new Uint8Array(0), [], 1); return [calls[n], done]; };
  const ok = (call, status) => call.resolve({ status, arrayBuffer: async () => new ArrayBuffer(0) });
  const [r1, w1] = again("rows"), [s1, x1] = again("gone");
  ok(r1, 200); ok(s1, 200);
  await Promise.all([w1, x1]);
  const [r2, w2] = again("rows");
  net.abortFetch("gone");
  ok(r2, 201);
  await w2;
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(replies.slice(3), [{ key: "rows", ok: 1, status: 201 }]);
}

// 4. blood-net: openSse subscribes only to requested event names (defaulting to ["message"]).
{
  const sources = [];
  globalThis.EventSource = class {
    constructor(url) { this.url = url; this.listeners = new Map(); sources.push(this); }
    addEventListener(name, fn) { this.listeners.set(name, fn); }
    close() { this.closed = true; }
  };
  const got = [];
  const net = createNet({
    isCurrentGen: () => true,
    sendSse: (key, tag, id, name, data) => got.push({ key, tag, id, name, data }),
  }, () => {});

  net.openSse("s1", "/e1", [], 1);
  assert.deepEqual([...sources[0].listeners.keys()].sort(), ["error", "message", "open"]);

  net.openSse("s2", "/e2", ["delta", "done", "delta"], 1);
  assert.deepEqual([...sources[1].listeners.keys()].sort(), ["delta", "done", "error", "open"]);
  assert.equal(sources[1].listeners.has("todo"), false);
  sources[1].listeners.get("delta")({ lastEventId: "7", data: "hi" });
  assert.deepEqual(got, [{ key: "s2", tag: 1, id: "7", name: "delta", data: "hi" }]);
  net.stopAll();
  assert.equal(sources[0].closed, true);
  assert.equal(sources[1].closed, true);
}

// 5. blood-net: setShortcuts filters synchronously, respects prevent/ignore_inputs/repeat/keyup/IME, and cleans up.
{
  const winListeners = new Map();
  globalThis.window = {
    __bwTrace: false,
    dispatchEvent() {},
    addEventListener(name, fn) { winListeners.set(name, fn); },
    removeEventListener(name, fn) { if (winListeners.get(name) === fn) winListeners.delete(name); },
  };
  const fired = [];
  const net = createNet({
    isCurrentGen: (g) => g === 1,
    sendShortcut: (id, e) => fired.push({ id, key: e.key }),
  }, () => {});

  // "/" -> prevent (16) | ignore_inputs (32) = 48
  // "k" -> meta (8) | prevent (16) = 24 (allowed inside inputs)
  // "Escape" -> keyup (128) = 128 (no prevent, allowed inside inputs)
  net.setShortcuts([
    { id: "find", key: "/", flags: 48 },
    { id: "pal", key: "k", flags: 24 },
    { id: "esc", key: "Escape", flags: 128 },
  ], 1);
  assert.equal(winListeners.has("keydown"), true);
  assert.equal(winListeners.has("keyup"), true);

  const mkEv = (over) => {
    let prevented = false;
    return {
      key: "", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false,
      repeat: false, isComposing: false, keyCode: 0,
      target: { nodeType: 1, tagName: "DIV", isContentEditable: false },
      preventDefault() { prevented = true; },
      get prevented() { return prevented; },
      ...over,
    };
  };

  // Ignored while typing in INPUT
  const eIn = mkEv({ key: "/", target: { nodeType: 1, tagName: "INPUT" } });
  winListeners.get("keydown")(eIn);
  assert.equal(eIn.prevented, false);
  assert.equal(fired.length, 0);

  // Ignored during IME composition (isComposing or keyCode 229)
  winListeners.get("keydown")(mkEv({ key: "/", isComposing: true }));
  winListeners.get("keydown")(mkEv({ key: "/", keyCode: 229 }));
  assert.equal(fired.length, 0);

  // Ignored on repeat when repeat flag is off
  winListeners.get("keydown")(mkEv({ key: "/", repeat: true }));
  assert.equal(fired.length, 0);

  // Fires and calls preventDefault synchronously outside inputs
  const eOk = mkEv({ key: "/" });
  winListeners.get("keydown")(eOk);
  assert.equal(eOk.prevented, true);
  assert.deepEqual(fired, [{ id: "find", key: "/" }]);

  // Cmd+K fires even inside INPUT, case-insensitive
  const ePal = mkEv({ key: "K", metaKey: true, target: { nodeType: 1, tagName: "INPUT" } });
  winListeners.get("keydown")(ePal);
  assert.equal(ePal.prevented, true);
  assert.equal(fired.length, 2);

  // keyup shortcut fires on keyup without preventDefault
  const eEsc = mkEv({ key: "Escape" });
  winListeners.get("keyup")(eEsc);
  assert.equal(eEsc.prevented, false);
  assert.equal(fired.length, 3);

  // By its place, and with any modifier
  net.setShortcuts([{ id: "left", key: "*@KeyA", flags: 16 }, { id: "star", key: "*", flags: 1 }, { id: "at", key: "@", flags: 16 }], 1);
  const was = fired.length, press = (over) => winListeners.get("keydown")(mkEv(over));
  press({ key: "q", code: "KeyA", ctrlKey: true });
  press({ key: "a", code: "KeyQ" });
  press({ key: "*", code: "Digit8", shiftKey: true });
  press({ key: "@", code: "KeyL" });
  assert.deepEqual(fired.slice(was).map((f) => f.id), ["left", "star", "at"]);

  // stopAll removes both listeners
  net.stopAll();
  assert.equal(winListeners.size, 0);
}

// 6. blood-core: delegated events (single/multi, stop/prevent, compositionend) and dropSubtree cleanup.
{
  const te = new TextEncoder();
  class FakeEl {
    constructor(tag, type = 1) {
      this.tagName = tag.toUpperCase();
      this.nodeType = type;
      this.className = "";
      this.childNodes = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.listeners = new Map();
      this.nodeValue = "";
      this.value = "";
    }
    get firstChild() { return this.childNodes[0] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? (this.parentNode.childNodes[i + 1] || null) : null;
    }
    appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; }
    removeChild(c) {
      const i = this.childNodes.indexOf(c);
      if (i >= 0) this.childNodes.splice(i, 1);
      c.parentNode = null;
    }
    setAttribute(k, v) { this.attrs.set(k, v); }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(n, fn) { this.listeners.set(n, fn); }
    removeEventListener(n, fn) { if (this.listeners.get(n) === fn) this.listeners.delete(n); }
    set textContent(v) { this.childNodes = []; this.nodeValue = v; }
  }
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement: (t) => new FakeEl(t, 1),
    createTextNode: (s) => { const n = new FakeEl("#text", 3); n.nodeValue = s; return n; },
  };
  function mkPatch(epoch, count, body, strArena = "", bins = new Uint8Array(0)) {
    const sb = te.encode(strArena);
    const out = new Uint8Array(24 + body.length + sb.length + bins.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, 1, true); // FLAG_UTF16_OFFSETS
    dv.setUint32(8, epoch, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, body.length, true);
    dv.setUint32(20, sb.length, true);
    out.set(body, 24);
    out.set(sb, 24 + body.length);
    out.set(bins, 24 + body.length + sb.length);
    return out;
  }
  const bytes = [];
  let arena = "";
  const u8 = (v) => bytes.push(v & 255);
  const u16 = (v) => { u8(v); u8(v >> 8); };
  const u32 = (v) => { u8(v); u8(v >> 8); u8(v >> 16); u8(v >> 24); };
  const u64 = (v) => { u32(v); u32(0); };
  const v32 = (v) => { while (v >= 128) { u8((v & 127) | 128); v >>>= 7; } u8(v); };
  const str = (s) => { const off = arena.length; arena += s; v32(off); v32(s.length); };
  // 1: div (h=1, click id=10), 2: button (h=2, click id=20, flags=3 prevent|stop), 3: input (h=3, input id=30)
  u8(1); u32(1); str("div"); u64(101);
  u8(8); u32(1); str("class"); str("box");
  u8(12); u32(1); u16(1); u8(1); u8(0); u64(10);
  u8(1); u32(2); str("button"); u64(0);
  u8(12); u32(2); u16(1); u8(1); u8(3); u64(20);
  u8(4); u32(1); u32(2);
  u8(1); u32(3); str("input"); u64(103);
  u8(12); u32(3); u16(2); u8(12); u8(0); u64(30); u8(10); u8(1); u64(40);
  u8(4); u32(1); u32(3);
  u8(4); u32(0); u32(1);
  const mountPatch = mkPatch(1, 10, new Uint8Array(bytes), arena);
  const rmPatch = mkPatch(2, 1, new Uint8Array([6, 1, 0, 0, 0]));

  const events = [];
  let nextReply = new Uint8Array(0);
  const rt = {
    wasmBytes: 0,
    call(op, _id, input) {
      if (op === 3) return mountPatch;
      if (op === 2) {
        const dv = new DataView(input.buffer, input.byteOffset, input.byteLength);
        events.push({ ev: input[5], hid: Number(dv.getBigUint64(6, true)) });
        const r = nextReply;
        nextReply = new Uint8Array(0);
        return r;
      }
      return new Uint8Array(0);
    },
  };
  try {
    const root = new FakeEl("div");
    const inst = mountIsland(root, rt, 1, "t");
    const div = root.childNodes[0];
    const btn = div.childNodes[0];
    const inp = div.childNodes[1];
    assert.equal(div.className, "box");
    // Only root holds listeners; children hold zero.
    assert.equal(btn.listeners.size, 0);
    assert.equal(inp.listeners.size, 0);

    // Click button with prevent|stop: does NOT bubble to div (id=10).
    let prev = false, stop = false;
    root.listeners.get("click")({ target: btn, preventDefault() { prev = true; }, stopPropagation() { stop = true; } });
    assert.equal(prev, true);
    assert.equal(stop, true);
    assert.deepEqual(events, [{ ev: 1, hid: 20 }]);

    // With a key held, a press on a link is the browser's: nothing on the page takes it.
    btn.href = "/a";
    prev = false;
    root.listeners.get("click")({ target: btn, metaKey: true, preventDefault() { prev = true; } });
    assert.equal(prev, false);
    assert.equal(events.length, 1);

    // Delegated compositionend flushes input handler.
    inp.value = "日本";
    root.listeners.get("compositionstart")({ target: inp });
    assert.equal(inp._bwComposing, true);
    root.listeners.get("compositionend")({ target: inp });
    assert.equal(inp._bwComposing, false);
    assert.equal(events.length, 2);
    assert.deepEqual(events[1], { ev: 12, hid: 30 });

    // `data-keys`: only these keys, with nothing else held, are kept from the browser. All of them are heard.
    inp.dataset = { keys: "Enter" };
    const kept = (e) => { let p = false; root.listeners.get("keydown")({ target: inp, preventDefault() { p = true; }, ...e }); return p; };
    assert.deepEqual([kept({ key: "Enter" }), kept({ key: "Enter", shiftKey: true }), kept({ key: "a" }), kept({ key: "Enter", isComposing: true })], [true, false, false, false]);
    assert.equal(events.splice(2).length, 4);

    // An event that the browser sends in the middle of a drawing is heard once the drawing is done.
    bytes.length = 0; arena = "";
    u8(8); u32(2); str("disabled"); str("");
    u8(8); u32(2); str("title"); str("Done");
    nextReply = mkPatch(2, 2, new Uint8Array(bytes), arena);
    let heardIn = null;
    btn.setAttribute = (k, v) => { FakeEl.prototype.setAttribute.call(btn, k, v); if (k === "disabled") root.listeners.get("input")({ target: inp }); };
    const told = events.push;
    events.push = (e) => { if (e.ev === 12) heardIn = [...btn.attrs.keys()]; return told.call(events, e); };
    root.listeners.get("click")({ target: btn });
    events.push = told;
    assert.deepEqual(heardIn, ["disabled", "title"]);
    assert.deepEqual(events.splice(2), [{ ev: 1, hid: 20 }, { ev: 12, hid: 30 }]);

    // Remove div: clears descendant __bh handles (no stale dispatch).
    nextReply = rmPatch;
    root.listeners.get("click")({ target: div });
    assert.equal(div.__bh, undefined);
    assert.equal(btn.__bh, undefined);
    assert.equal(inp.__bh, undefined);
    const before = events.length;
    root.listeners.get("click")({ target: btn });
    assert.equal(events.length, before);

    inst.unmount();
    assert.equal(root.listeners.size, 0);
  } finally {
    globalThis.document = origDoc;
  }
}

// 7. blood-core: UTF-16 arena (BMP + surrogate pair), OP_CLEAR_CHILDREN, OP_DEF_SLOTS/OP_SPAWN_SLOTS,
//    SET_PROP_STR detach, and OP_CMD_CAP.
{
  const te = new TextEncoder();
  class FakeNode {
    constructor(tag, type = 1, val = "") {
      this.tagName = tag.toUpperCase();
      this.nodeType = type;
      this.className = "";
      this.nodeValue = val;
      this.childNodes = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.listeners = new Map();
    }
    get firstChild() { return this.childNodes[0] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? (this.parentNode.childNodes[i + 1] || null) : null;
    }
    appendChild(c) {
      if (c.nodeType === 11) {
        const kids = c.childNodes.slice();
        c.childNodes = [];
        for (const k of kids) this.appendChild(k);
        return c;
      }
      c.parentNode = this;
      this.childNodes.push(c);
      return c;
    }
    removeChild(c) {
      const i = this.childNodes.indexOf(c);
      if (i >= 0) this.childNodes.splice(i, 1);
      c.parentNode = null;
    }
    cloneNode(deep) {
      const n = new FakeNode(this.tagName, this.nodeType, this.nodeValue);
      n.className = this.className;
      if (deep) for (const k of this.childNodes) n.appendChild(k.cloneNode(true));
      return n;
    }
    set innerHTML(html) {
      // Minimal stub for `<tr><td> </td><td><a> </a></td></tr>`
      if (html.startsWith("<tr>")) {
        const tr = new FakeNode("tr");
        const td1 = new FakeNode("td"); td1.appendChild(new FakeNode("#text", 3, " "));
        const td2 = new FakeNode("td"); const a = new FakeNode("a"); a.appendChild(new FakeNode("#text", 3, " ")); td2.appendChild(a);
        tr.appendChild(td1); tr.appendChild(td2);
        this.content = { firstChild: tr };
      }
    }
    setAttribute(k, v) { this.attrs.set(k, v); }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(n, fn) { this.listeners.set(n, fn); }
    removeEventListener(n, fn) { if (this.listeners.get(n) === fn) this.listeners.delete(n); }
    set textContent(v) { this.childNodes = []; this.nodeValue = v; }
  }
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement: (t) => new FakeNode(t, 1),
    createElementNS: (ns, t) => Object.assign(new FakeNode(t, 1), { ns }),
    createTextNode: (s) => new FakeNode("#text", 3, s),
    createDocumentFragment: () => new FakeNode("#frag", 11),
  };
  function makeEnc() {
    const ops = []; let arena = ""; const bins = []; let count = 0;
    const u8 = (v) => ops.push(v & 255);
    const u32 = (v) => { u8(v); u8(v >> 8); u8(v >> 16); u8(v >> 24); };
    const u64 = (v) => { u32(v); u32(0); };
    const v32 = (v) => { while (v >= 128) { u8((v & 127) | 128); v >>>= 7; } u8(v); };
    const str = (s) => { const off = arena.length; arena += s; v32(off); v32(s.length); };
    const bin = (arr) => { const off = bins.length; for (const b of arr) bins.push(b); v32(off); v32(arr.length); };
    return {
      u8, u32, u64, v32, str, bin, op(c) { count++; u8(c); },
      done(epoch = 1) {
        const sb = te.encode(arena);
        const out = new Uint8Array(24 + ops.length + sb.length + bins.length);
        const dv = new DataView(out.buffer);
        dv.setUint32(0, 0x504f5742, true);
        dv.setUint16(4, 4, true);
        dv.setUint16(6, 1, true);
        dv.setUint32(8, epoch, true);
        dv.setUint32(12, count, true);
        dv.setUint32(16, ops.length, true);
        dv.setUint32(20, sb.length, true);
        out.set(ops, 24);
        out.set(sb, 24 + ops.length);
        out.set(bins, 24 + ops.length + sb.length);
        return out;
      },
    };
  }
  const e = makeEnc();
  // tbody (h=1)
  e.op(1); e.u32(1); e.str("tbody"); e.u64(0);
  e.op(4); e.u32(0); e.u32(1);
  // DEF_TEMPLATE 7
  e.op(33); e.u32(7); e.str("<tr><td> </td><td><a> </a></td></tr>");
  // DEF_SLOTS 7 leaf=1, 3 paths: [0,0] (id text), [1,0] (a), [1,0,0] (lbl text, prefix of [1,0]!)
  e.op(35); e.u32(7); e.u8(1); e.u32(3);
  e.u8(2); e.v32(0); e.v32(0);
  e.u8(2); e.v32(1); e.v32(0);
  e.u8(3); e.v32(1); e.v32(0); e.v32(0);
  // SPAWN_SLOTS x2 attached to tbody (attach=2) with BMP + emoji surrogate pair!
  e.op(36); e.u32(7); e.u32(2); e.u32(10);
  e.u8(2); e.u8(1); e.str("1"); e.u8(3); e.str("a—b");
  e.u8(1); e.u8(2); e.u8(1); e.u32(77);
  e.op(36); e.u32(7); e.u32(2); e.u32(20);
  e.u8(2); e.u8(1); e.str("2"); e.u8(3); e.str("😀ok");
  e.u8(1); e.u8(2); e.u8(1); e.u32(88);
  // Large arena (>1 KiB) + SET_PROP_STR >= 13 chars on non-form element
  const pad = "x".repeat(1100);
  e.op(10); e.u32(1); e.str("customProp"); e.str("detached-value-12345");
  e.op(10); e.u32(1); e.str("padProp"); e.str(pad);
  // CMD_CAP audio with trailing binary payload
  e.op(38); e.u8(3); e.str(""); e.bin([0xde, 0xad, 0xbe, 0xef]);
  // A drawing is made in SVG's namespace.
  e.op(1); e.u32(2); e.str("svg"); e.u64(0);
  e.op(4); e.u32(0); e.u32(2);
  // The attribute alone leaves a film that is added later with its sound on.
  e.op(1); e.u32(3); e.str("video"); e.u64(0);
  e.op(8); e.u32(3); e.str("muted"); e.str("");
  e.op(4); e.u32(0); e.u32(3);
  const mountP = e.done(1);

  const clr = makeEnc();
  clr.op(32); clr.u32(1);
  const clrP = clr.done(2);

  const audioSeen = [];
  globalThis.window.__bw_caps = { audio: (d) => audioSeen.push([...d]) };
  const clicks = [];
  let reply = new Uint8Array(0);
  const rt = {
    wasmBytes: 0,
    call(op, _id, input) {
      if (op === 3) return mountP;
      if (op === 2) {
        const dv = new DataView(input.buffer, input.byteOffset, input.byteLength);
        clicks.push(Number(dv.getBigUint64(6, true)));
        const r = reply; reply = new Uint8Array(0); return r;
      }
      return new Uint8Array(0);
    },
  };
  try {
    const root = new FakeNode("div");
    const inst = mountIsland(root, rt, 1, "s");
    assert.equal(root.childNodes[2].muted, true);
    const tbody = root.childNodes[0];
    assert.equal(tbody.childNodes.length, 2);
    assert.equal(tbody.ns, undefined);
    assert.equal(root.childNodes[1].ns, "http://www.w3.org/2000/svg");
    const r1 = tbody.childNodes[0], r2 = tbody.childNodes[1];
    assert.equal(r1.childNodes[1].childNodes[0].childNodes[0].nodeValue, "a—b");
    assert.equal(r2.childNodes[1].childNodes[0].childNodes[0].nodeValue, "😀ok");
    assert.equal(r1.__bspan, 3);
    assert.equal(tbody.customProp, "detached-value-12345");
    assert.deepEqual(audioSeen, [[0xde, 0xad, 0xbe, 0xef]]);

    const a2 = r2.childNodes[1].childNodes[0];
    reply = clrP;
    root.listeners.get("click")({ target: a2 });
    assert.deepEqual(clicks, [88]);
    assert.equal(tbody.childNodes.length, 0);
    // Span-drop cleared nodes[20..23], so clicking detached a2 is ignored!
    root.listeners.get("click")({ target: a2 });
    assert.deepEqual(clicks, [88]);
    inst.unmount();
  } finally {
    delete globalThis.window.__bw_caps;
    globalThis.document = origDoc;
  }
}

// 8. blood-core: adoption gives each of two texts that touch, and an empty one, its own node; and what the island asked for
// while it was adopted is still done, once, when its HTML did not match and it is mounted afresh.
{
  const te = new TextEncoder();
  class Node {
    constructor(tag, type, value = "") { Object.assign(this, { tagName: tag.toUpperCase(), nodeType: type, nodeValue: value, childNodes: [], parentNode: null }); }
    get firstChild() { return this.childNodes[0] || null; }
    insertBefore(c, b) { c.parentNode = this; this.childNodes.splice(b ? this.childNodes.indexOf(b) : this.childNodes.length, 0, c); return c; }
    appendChild(c) { return this.insertBefore(c, null); }
    removeChild(c) { this.childNodes.splice(this.childNodes.indexOf(c), 1); c.parentNode = null; }
    splitText(at) { const rest = new Node("#text", 3, this.nodeValue.slice(at)); this.nodeValue = this.nodeValue.slice(0, at); this.parentNode.insertBefore(rest, this.parentNode.childNodes[this.parentNode.childNodes.indexOf(this) + 1]); return rest; }
    setAttribute() {}
    removeAttribute() {}
    addEventListener() {}
    removeEventListener() {}
    set textContent(v) { this.childNodes = []; this.nodeValue = v; }
  }
  const text = (value) => new Node("#text", 3, value);
  const origDoc = globalThis.document;
  globalThis.document = { createElement: (t) => new Node(t, 1), createTextNode: text };
  const frame = (epoch, ...all) => {
    const ops = []; let arena = "";
    const u32 = (v) => ops.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >> 24) & 255);
    const str = (s) => { ops.push(arena.length, s.length); arena += s; };
    const adoptEl = (h, p, i, tag) => { ops.push(13); u32(h); u32(p); u32(i); str(tag); u32(0); u32(0); };
    const adoptText = (h, p, i, s) => { ops.push(14); u32(h); u32(p); u32(i); str(s); };
    const setText = (h, s) => { ops.push(7); u32(h); str(s); };
    const cap = () => { ops.push(38, 3); str(""); ops.push(0, 0); };
    for (const [what, ...given] of all) ({ adoptEl, adoptText, setText, cap })[what](...given);
    const sb = te.encode(arena), out = new Uint8Array(24 + ops.length + sb.length), dv = new DataView(out.buffer);
    [0x504f5742, 4 | (1 << 16), epoch, all.length, ops.length, sb.length].forEach((v, i) => dv.setUint32(i * 4, v, true));
    out.set(ops, 24); out.set(sb, 24 + ops.length);
    return out;
  };
  let asked = 0;
  globalThis.window.__bw_caps = { audio: () => asked++ };
  const mount = (html, adopt) => {
    const root = new Node("div", 1), p = new Node("p", 1), calls = [];
    root.appendChild(p);
    for (const one of html) p.appendChild(one);
    const rt = { wasmBytes: 0, call(op) { calls.push(op); return calls.length === 2 ? adopt : new Uint8Array(0); } };
    return { inst: mountIsland(root, rt, 1, "t"), p };
  };
  const warn = console.warn; let warned = 0;
  console.warn = () => { warned++; };
  try {
    const { inst, p } = mount([text("GitHub key "), new Node("b", 1)],
      frame(1, ["adoptEl", 1, 0, 0, "p"], ["adoptText", 2, 1, 0, "GitHub"], ["adoptText", 3, 1, 1, " key "], ["adoptText", 4, 1, 2, ""], ["adoptEl", 5, 1, 3, "b"], ["cap"]));
    assert.deepEqual(p.childNodes.map((n) => n.nodeType === 3 ? n.nodeValue : n.tagName), ["GitHub", " key ", "", "B"]);
    assert.equal(warned, 0);
    assert.equal(asked, 1);
    inst.unmount();

    mount([new Node("i", 1)], frame(1, ["adoptEl", 1, 0, 0, "p"], ["adoptEl", 2, 1, 0, "b"], ["cap"])).inst.unmount();
    assert.equal(warned, 1);
    assert.equal(asked, 2);
  } finally {
    console.warn = warn;
    delete globalThis.window.__bw_caps;
    globalThis.document = origDoc;
  }
}

// 9. blood-net: in a page whose host keeps the screens and the files, links, navigation and reads go through that host.
{
  const went = [], routes = [], asked = [], clicks = [];
  let told;
  globalThis.__bwRouter = { path: () => "/a", go: (path, replace) => went.push([path, replace]), on: (fn) => { told = fn; return () => { told = null; }; } };
  globalThis.__bwAddress = (s) => s.replace("/_m/", "https://host.test/files/");
  globalThis.fetch = async (url) => { asked.push(url); return { status: 200, arrayBuffer: async () => new ArrayBuffer(0) }; };
  const parentNode = { addEventListener: (_, fn) => clicks.push(fn), removeEventListener: () => clicks.pop() };
  const net = createNet({ root: { parentNode, contains: () => true }, isCurrentGen: () => true, sendRoute: (p) => routes.push(p), sendFetches() {} }, () => {});
  net.setRouteSub(true);
  const press = (href) => {
    const a = { getAttribute: () => href, hasAttribute: () => false };
    let stopped = false;
    clicks[0]({ button: 0, target: { closest: () => a }, preventDefault: () => { stopped = true; } });
    return stopped;
  };
  assert.equal(press("/trips/5?x=1"), true);
  assert.equal(press("//evil.test/a"), false);
  assert.equal(press("/\\evil.test/a"), false);
  told("/back?y=1");
  net.navigate("/new", true);
  assert.equal(press("/a"), true);
  assert.equal(press("/a?q=2"), true);
  assert.equal(press("/a#part"), true);
  assert.deepEqual(went, [["/trips/5?x=1", false], ["/new", true], ["/a?q=2", false], ["/a#part", false]]);
  assert.deepEqual(routes, ["/trips/5?x=1", "/back?y=1", "/new", "/a?q=2", "/a#part"]);
  await net.runFetch(0, "rows", "GET", "/_m/rows.bin", "", new Uint8Array(0), [], 1);
  await net.runFetch(0, "rows", "GET", "/api/rows", "", new Uint8Array(0), [], 1);
  assert.deepEqual(asked, ["https://host.test/files/rows.bin", "/api/rows"]);
  net.setRouteSub(false);
  assert.equal(clicks.length, 0);
  delete globalThis.__bwRouter;
  delete globalThis.__bwAddress;
}

// 10. blood-motion: frames that start again after a rest begin with one ordinary frame, also when the page ended them in a frame.
// A frame after a long wait is a short step, and its clock tells the real time.
{
  const origRaf = globalThis.requestAnimationFrame;
  let next, more = true;
  const steps = [], clock = [];
  globalThis.requestAnimationFrame = (fn) => { next = fn; return 1; };
  const motion = createMotion({
    nodeByKey: () => null,
    sendFrame: (b) => { const at = new DataView(b.buffer); steps.push(Math.round(at.getFloat32(0, true) * 1000)); clock.push(at.getFloat64(16, true)); motion.setNeedFrame(more); return true; },
  });
  motion.setNeedFrame(true);
  next(1000);
  more = false;
  next(1010);
  more = true;
  motion.setNeedFrame(true);
  next(9000);
  next(70000);
  assert.deepEqual(steps, [16, 10, 16, 64]);
  assert.deepEqual(clock, [1, 1.01, 9, 70]);
  globalThis.requestAnimationFrame = origRaf;
}

console.log("ok: test-v4.mjs (10/10 groups passed)");
