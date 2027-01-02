// Real-browser tests for js/blood-dom.js: a Bun server plus headless Chrome over CDP, no npm packages.
// Usage: bun js/test-browser.mjs   (CHROME_BIN overrides the Chrome path)
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CHROME = process.env.CHROME_BIN || "/usr/bin/google-chrome-stable";
const COUNTER_WASM = [join(here, "../target/counter.wasm"), join(here, "counter.wasm")].find(existsSync);
if (!COUNTER_WASM) throw new Error("counter.wasm not found: build target/counter.wasm first");
const EMPTY_WASM = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ops: [opcode, ...operands]; numbers are varints, strings and byte arrays go to the arena.
function frame(ops) {
  const te = new TextEncoder();
  const out = [], arena = [];
  let bin = 0;
  const v = (n) => { do { let b = n & 127; n >>>= 7; out.push(n ? b | 128 : b); } while (n); };
  for (const [op, ...args] of ops) {
    out.push(op);
    for (const a of args) {
      if (typeof a === "number") v(a);
      else if (a.u8 !== undefined) out.push(a.u8);
      else {
        const raw = typeof a === "string" ? te.encode(a) : a;
        if (typeof a !== "string") bin = 1;
        v(arena.length); v(raw.length);
        arena.push(...raw);
      }
    }
  }
  const f = new Uint8Array(16 + out.length + arena.length), dv = new DataView(f.buffer);
  dv.setUint32(0, 0x504f5742, true); dv.setUint16(4, 1, true); dv.setUint16(6, bin, true);
  dv.setUint32(8, out.length, true); dv.setUint32(12, arena.length, true);
  f.set(out, 16); f.set(arena, 16 + out.length);
  return f;
}

// ── In-page harness: islands written in JS over a real WebAssembly.Memory ─────────────────

const HARNESS = String.raw`
const td = new TextDecoder();
export const u8 = (n) => ({ u8: n });
export const EL = 1, TEXT = 2, SET_TEXT = 3, ATTR = 4, APPEND = 6, REMOVE = 8, BIND = 9, UNBIND = 10, CLEAR = 12, ADOPT = 13, FOCUS = 20, BLUR = 21, CMD = 27;
export const bind = (id, kind, slot) => [BIND, id, u8(kind), slot];
export const cmd = (kind, req, payload = "") => [CMD, u8(kind), req, payload];

export ${frame};

// Every /fake.wasm instance dispatches to islands[entry]: { mount, resume, event, notify, close }, each returning ops.
// Each call also grows memory, which detaches any view of the previous buffer, as a real allocation can.
export const islands = {};
export const mod = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
const real = WebAssembly.instantiate;
WebAssembly.instantiate = async (m, imports) => {
  if (!(m instanceof WebAssembly.Module) || WebAssembly.Module.exports(m).length > 0) return real.call(WebAssembly, m, imports);
  const memory = new WebAssembly.Memory({ initial: 1 });
  const open = new Map();
  let top = 1024, last = new Uint8Array(0);
  const str = (p, n) => td.decode(new Uint8Array(memory.buffer, p, n));
  const put = (p, cap) => { if (last.length <= cap) new Uint8Array(memory.buffer, p, last.length).set(last); return last.length; };
  const emit = (ops, p, cap) => { memory.grow(1); last = ops ? frame(ops) : new Uint8Array(0); return put(p, cap); };
  return { exports: {
    memory,
    blood_alloc(n) { const p = (top + 15) & ~15; top = p + n; while (top > memory.buffer.byteLength) memory.grow(1); return p; },
    blood_free() {},
    bw_open_entry(p, n) { open.set(open.size + 1, islands[str(p, n)]); return open.size; },
    bw_mount: (h, p, c) => emit(open.get(h).mount?.(), p, c),
    bw_resume: (h, p, c) => emit(open.get(h).resume?.(), p, c),
    bw_event: (h, slot, ip, il, p, c) => emit(open.get(h).event?.(slot, str(ip, il)), p, c),
    bw_notify: (h, kind, req, ip, il, p, c) => emit(open.get(h).notify?.(kind, str(ip, il), req), p, c),
    bw_flush: (_h, p, c) => put(p, c),
    bw_close(h) { open.get(h).close?.(); },
  } };
};

export const errors = [];
addEventListener("error", (e) => errors.push(e.message));
addEventListener("unhandledrejection", (e) => errors.push(String(e.reason?.message || e.reason)));
export const warnings = [];
const warn = console.warn;
console.warn = (...a) => { warnings.push(a.join(" ")); warn(...a); };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const frameTick = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
export const div = (html = "", attrs = {}) => {
  const d = document.createElement("div");
  for (const k in attrs) d.setAttribute(k, attrs[k]);
  d.innerHTML = html;
  return d;
};
`;

// ── Server ────────────────────────────────────────────────────────────────────────────────────────────────────

const counterSsr = (count) => `<div class="counter" data-b="1"><button type="button" data-b="2"><!--b:3-->-</button><span data-b="4"><!--b:5-->${count}</span><button type="button" id="inc" data-b="6"><!--b:7-->+</button></div>`;
const page = (body, head = "") => `<!doctype html><html><head><meta charset="utf-8">${head}</head><body style="margin:0">${body}</body></html>`;
const RUNTIME = `<script type="module" src="/blood-dom.js"></script>`;
const html = (body, headers = {}) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });
const b64 = (f) => Buffer.from(f).toString("base64");
const liveLog = [];

function streamed(chunks, headers) {
  const enc = new TextEncoder();
  return html(new ReadableStream({
    async start(c) {
      for (const [text, wait] of chunks) { c.enqueue(enc.encode(text)); await sleep(wait); }
      c.close();
    },
  }), headers);
}

const routes = {
  "/blank": () => html(page("")),
  "/interact": () => html(page(
    `<div data-bw-island="counter" data-bw-src="/counter.wasm?delay=600" data-bw-on="interact" data-bw-state="7">${counterSsr(7)}</div>${RUNTIME}`)),
  "/slow-load": () => html(page(
    `<div data-bw-island="counter" data-bw-src="/counter.wasm?delay=600" data-bw-on="load" data-bw-state="7">${counterSsr(7)}<a id="nav" href="#changelog">changelog</a></div>${RUNTIME}`)),
  // Mirrors Document.render: the inline early-click queue, then a runtime that arrives late.
  "/early": () => html(page(
    `<div data-bw-island="early" data-bw-src="/fake.wasm?delay=500" data-bw-on="interact"><input id="a" type="checkbox" data-b="1"><svg id="b" width="40" height="40" data-b="2"><rect width="40" height="40"/></svg></div><script type="module" src="/early.js"></script><script type="module" src="/blood-dom.js?delay=400"></script>`,
    `<script>window.__bw_q=[];document.addEventListener('click',function(e){if(window.__bw_ready)return;var el=e.target&&e.target.closest&&e.target.closest('[data-bw-island]');if(el)window.__bw_q.push([el,e.target])},true)</script>`)),
  "/early.js": () => new Response(
    `import { islands, ADOPT, bind } from "/harness.js"; window.log = []; islands.early = { resume: () => [[ADOPT, 1], [ADOPT, 2], bind(1, 1, 0), bind(2, 1, 1)], event: (slot, value) => { log.push(slot + ":" + value); } };`,
    { headers: { "content-type": "text/javascript" } }),
  // Holes filled out of order by script-free templates; one template is split across network chunks.
  "/stream": (url) => {
    const async = url.searchParams.has("async") ? " async" : "";
    return streamed([
      [`<!doctype html><html><head><meta charset="utf-8"><script type="module"${async} src="/blood-dom.js"></script></head><body><div data-bw-hole="one">wait 1</div><div data-bw-hole='t"wo'>wait 2</div>\n`, 300],
      [`<template data-bw-fill="t&quot;wo"><p id="two-a">two a</p>`, 300],
      [`<p id="two-b">two b</p></template>\n`, 700],
      [`<template data-bw-fill="one"><div data-bw-hole="inner">nested</div><div data-bw-island="counter" data-bw-src="/counter.wasm" data-bw-on="load" data-bw-state="4">${counterSsr(4)}</div></template>\n<template data-bw-fill="inner"><p id="inner">inner</p></template>`, 0],
      [`</body></html>`, 0],
    ], { "content-security-policy": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'" });
  },
  // Drops the connection after id 3; on reconnect replays id 3 (inclusive resume) before sending id 4.
  "/live": (_url, req) => {
    const last = req.headers.get("last-event-id");
    const ev = (id, ops) => `id: ${id}\nevent: bw-op\ndata: ${b64(frame(ops))}\n\n`;
    const three = ev(3, [[2, 9, "x"], [6, 1, 9]]);
    const first = [ev(1, [[12], [1, 1, "p"], [6, 0, 1]]), ev(2, [[2, 2, "ab"], [6, 1, 2]]), three];
    const next = [three, ev(4, [[2, 10, "y"], [6, 1, 10]])];
    // Id 4 again as a full remount, then a restarted session counting from 1.
    const rest = [ev(4, [[12], [1, 1, "p"], [6, 0, 1], [2, 2, "new"], [6, 1, 2]]), ev(1, [[2, 3, "1"], [6, 1, 3]]), ev(2, [[2, 4, "2"], [6, 1, 4]])];
    liveLog.push(last);
    return new Response(`retry: 50\n\n${(last === null ? first : last === "3" ? next : last === "4" ? rest : []).join("")}`,
      { headers: { "content-type": "text/event-stream" }, status: last === "2" ? 204 : 200 });
  },
};

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 30,
  async fetch(req) {
    const url = new URL(req.url);
    await sleep(Number(url.searchParams.get("delay")) || 0);
    if (url.pathname === "/blood-dom.js") return new Response(Bun.file(join(here, "blood-dom.js")), { headers: { "content-type": "text/javascript" } });
    if (["/blood-browser.js", "/blood-canvas2d.js", "/blood-audio.js", "/blood-gpu.js"].includes(url.pathname)) return new Response(Bun.file(join(here, url.pathname)), { headers: { "content-type": "text/javascript" } });
    if (url.pathname === "/harness.js") return new Response(HARNESS, { headers: { "content-type": "text/javascript" } });
    if (url.pathname === "/counter.wasm") return new Response(Bun.file(COUNTER_WASM), { headers: { "content-type": "application/wasm" } });
    if (url.pathname === "/fake.wasm") return new Response(EMPTY_WASM, { headers: { "content-type": "application/wasm" } });
    return routes[url.pathname]?.(url, req) || new Response("not found", { status: 404 });
  },
});
const base = `http://127.0.0.1:${server.port}`;

// ── Chrome over CDP ───────────────────────────────────────────────────────────────────────────────────────────

const profile = mkdtempSync(join(tmpdir(), "cdp-blood-web-"));
const chrome = Bun.spawn([CHROME, "--headless=new", "--no-sandbox", "--no-first-run", "--remote-debugging-port=0",
  `--user-data-dir=${profile}`, "--window-size=800,600", "about:blank"], { stdout: "ignore", stderr: "ignore" });

async function connect() {
  const portFile = Bun.file(join(profile, "DevToolsActivePort"));
  let port, path;
  for (let i = 0; i < 150 && !path; i++) {
    await sleep(100);
    [port, path] = (await portFile.text().catch(() => "")).split("\n");
  }
  if (!path) throw new Error("Chrome did not start");
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("CDP connection failed")); });
  let nextId = 0;
  const waiting = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    if (msg.error) w.rej(new Error(msg.error.message)); else w.res(msg.result);
  };
  return (method, params = {}, sessionId) => new Promise((res, rej) => {
    const id = ++nextId;
    waiting.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
}

async function openPage(send, path) {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const cdp = (method, params) => send(method, params, sessionId);
  await cdp("Page.enable");
  await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
  await cdp("Page.navigate", { url: base + path });
  // `fn` runs in the page with the harness exports and blood-dom.js in scope as `h` and `dom`.
  const run = async (fn, ...args) => {
    const expression = `(async () => { const h = await import("/harness.js"); const dom = await import("/blood-dom.js"); return (${fn})({ h, dom }, ...${JSON.stringify(args)}); })()`;
    return evaluate(expression);
  };
  const evaluate = async (expression) => {
    const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const mouse = (type, x, y, extra = {}) => cdp("Input.dispatchMouseEvent", { type, x, y, ...extra });
  const touch = (type, touchPoints) => cdp("Input.dispatchTouchEvent", { type, touchPoints });
  const key = async (name) => { for (const type of ["keyDown", "keyUp"]) await cdp("Input.dispatchKeyEvent", { type, key: name, code: name, ...(name === "Enter" ? { text: "\r", windowsVirtualKeyCode: 13 } : {}) }); };
  const click = async (sel, modifiers = 0) => {
    const { x, y } = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await mouse("mousePressed", x, y, { button: "left", clickCount: 1, modifiers });
    await mouse("mouseReleased", x, y, { button: "left", clickCount: 1, modifiers });
  };
  const until = async (expression, what) => {
    for (let i = 0; i < 100; i++) {
      if (await evaluate(expression).catch(() => false)) return;
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  await until(`location.href !== "about:blank" && document.body !== null`, path);
  return { run, evaluate, mouse, touch, key, click, until, close: () => send("Target.closeTarget", { targetId }) };
}

function eq(got, want, what) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) throw new Error(`${what}: expected ${w}, got ${g}`);
}

// ── Tests ─────────────────────────────────────────────────────────────────────────────────────────────────────

const tests = [
  ["pointerenter/pointerleave fire once per bound element, not per child", "/blank", async (p) => {
    await p.run(async ({ h, dom }) => {
      const { EL, ATTR, APPEND, bind } = h;
      const names = ["card enter", "card leave", "kid enter", "kid leave"];
      window.log = [];
      h.islands.x = {
        mount: () => [
          [EL, 1, "div"], [ATTR, 1, "style", "padding:50px;width:200px"],
          [EL, 2, "div"], [ATTR, 2, "style", "height:50px"], [EL, 3, "div"], [ATTR, 3, "style", "height:50px"],
          bind(1, 13, 0), bind(1, 14, 1), bind(3, 13, 2), bind(3, 14, 3), [APPEND, 1, 2], [APPEND, 1, 3], [APPEND, 0, 1],
        ],
        event: (slot) => { log.push(names[slot]); },
      };
      await dom.mountWasm(h.mod, document.body.appendChild(h.div()), { entry: "x" });
    });
    for (const [x, y] of [[700, 500], [100, 75], [100, 125], [100, 75], [100, 20], [700, 500]]) await p.mouse("mouseMoved", x, y);
    eq(await p.evaluate("log"), ["card enter", "kid enter", "kid leave", "card leave"], "hover order");
  }],

  ["focus/blur reach the nearest bound ancestor exactly once per focus change", "/blank", async (p) => {
    const log = await p.run(async ({ h, dom }) => {
      const { EL, APPEND, bind } = h;
      const log = [];
      h.islands.x = {
        mount: () => [[EL, 1, "div"], [EL, 2, "input"], [EL, 3, "input"], [APPEND, 1, 2], [APPEND, 1, 3], [APPEND, 0, 1], bind(1, 6, 0), bind(1, 7, 1), bind(3, 6, 2)],
        event: (slot) => { log.push(["wrap focus", "wrap blur", "input 2 focus"][slot]); },
      };
      const root = document.body.appendChild(h.div());
      await dom.mountWasm(h.mod, root, { entry: "x" });
      const [a, b] = root.querySelectorAll("input");
      a.focus(); b.focus(); b.blur();
      return log;
    });
    eq(log, ["wrap focus", "wrap blur", "input 2 focus", "wrap blur"], "focus order");
  }],

  ["removing a focused <input> mid-patch keeps the patch intact and never misroutes its blur", "/blank", async (p) => {
    const r = await p.run(async ({ h, dom }) => {
      const { EL, TEXT, SET_TEXT, APPEND, REMOVE, BIND, u8, bind } = h;
      const out = {};
      for (const wrapped of [false, true]) {
        const log = [];
        let gone = false;
        h.islands.x = {
          mount: () => [[EL, 1, "div"], [EL, 2, "input"], [EL, 3, "button"], [EL, 4, "p"], [TEXT, 5, "editing"],
            bind(wrapped ? 1 : 2, 7, 0), bind(3, 1, 1), [APPEND, 1, 2], [APPEND, 1, 3], [APPEND, 4, 5], [APPEND, 1, 4], [APPEND, 0, 1]],
          event(slot) {
            log.push((gone ? "after" : "before") + " removal, slot " + slot);
            if (gone) return [[SET_TEXT, 5, "blurred"]];
            gone = true;
            // The save binding moves to slot 0, the slot the removed input's blur was using.
            return [[REMOVE, 2], ...(wrapped ? [[BIND, 1, u8(7), 1]] : []), [BIND, 3, u8(1), 0], [SET_TEXT, 5, "saved"]];
          },
        };
        const root = document.body.appendChild(h.div());
        const app = await dom.mountWasm(h.mod, root, { entry: "x" });
        root.querySelector("input").focus();
        root.querySelector("button").click();
        out[wrapped ? "wrapped" : "bare"] = { text: root.querySelector("p").textContent, inputs: root.querySelectorAll("input").length, log };
        app.close();
        root.remove();
      }
      return { ...out, errors: h.errors };
    });
    eq(r.errors, [], "page errors");
    eq(r.bare, { text: "saved", inputs: 0, log: ["before removal, slot 1"] }, "blur bound to the removed input");
    eq(r.wrapped, { text: "blurred", inputs: 0, log: ["before removal, slot 1", "after removal, slot 1"] }, "blur bound to a surviving wrapper");
  }],

  ["islands sharing one WASM instance never overwrite or detach each other's frame", "/blank", async (p) => {
    const r = await p.run(async ({ h, dom }) => {
      const { EL, TEXT, SET_TEXT, APPEND, FOCUS, bind, cmd } = h;
      const order = [];
      const bytes = (n) => Uint8Array.from({ length: 600 }, () => n);
      window.__bw_caps = { canvas2d: (_el, data) => order.push("draw " + (data.length === 600 && data.every((b) => b === data[0]) ? data[0] : "corrupt")) };
      const field = (event, notify) => ({
        mount: () => [[EL, 1, "input"], [EL, 2, "p"], [TEXT, 3, "-"], [APPEND, 2, 3], [APPEND, 0, 1], [APPEND, 0, 2], bind(1, 7, 0), bind(2, 1, 1)],
        event, notify,
      });
      const draw = (n) => cmd(17, 0, new Uint8Array([0, 0, ...bytes(n)]));
      h.islands.a = field(
        (slot) => slot === 1 ? [[FOCUS, 1], [SET_TEXT, 3, "focused a"], draw(7), cmd(16, 0, "hi\n" + "z".repeat(900)), draw(9)] : null,
        (_kind, msg) => { order.push("a got " + msg.slice(0, 2)); return [[SET_TEXT, 3, "a notified"], draw(5)]; });
      h.islands.b = field(() => { order.push("b blur"); return [[SET_TEXT, 3, "blurred b"]]; }, () => { order.push("b got hi"); });
      const ra = document.body.appendChild(h.div()), rb = document.body.appendChild(h.div());
      await dom.mountWasm("/fake.wasm", ra, { entry: "a" });
      await dom.mountWasm("/fake.wasm", rb, { entry: "b" });
      rb.querySelector("input").focus();
      ra.querySelector("p").click();
      return { a: ra.textContent, b: rb.textContent, order, errors: h.errors };
    });
    eq(r, { a: "a notified", b: "blurred b", order: ["draw 7", "draw 9", "b blur", "a got hi", "draw 5", "b got hi"], errors: [] }, "shared instance");
  }],

  ["3 rapid clicks on a delayed interact island all count (7 -> 10)", "/interact", async (p) => {
    await p.until(`window.__bw_ready === true`, "runtime");
    for (let i = 0; i < 3; i++) await p.click("#inc");
    eq(await p.evaluate(`document.querySelector("[data-bw-hydrated]") === null && document.querySelector("span").textContent`), "7", "count while booting");
    await p.until(`document.querySelector("[data-bw-hydrated]") !== null`, "hydration");
    eq(await p.evaluate(`document.querySelector("span").textContent`), "10", "count after replay");
    await p.click("#inc");
    eq(await p.evaluate(`document.querySelector("span").textContent`), "11", "live click after replay");
  }],

  ["clicks before and after the runtime loads replay in order, with modifiers and SVG targets", "/early", async (p) => {
    await p.until(`window.log !== undefined`, "early.js");
    await p.click("#b");
    eq(await p.evaluate(`[window.__bw_ready === undefined, window.__bw_q.length]`), [true, 1], "queued by the inline script");
    await p.until(`window.__bw_ready === true`, "runtime");
    await p.click("#a", 8);
    await p.click("#b");
    eq(await p.evaluate(`[document.querySelector("#a").checked, log.length]`), [false, 0], "default action held while booting");
    await p.until(`document.querySelector("[data-bw-hydrated]") !== null`, "hydration");
    eq(await p.evaluate(`log`), ["1:0,0", "0:1,0", "1:0,0"], "replay order");
  }],

  ["islands added later boot, and removed ones stop their loops and free their handles", "/blank", async (p) => {
    const r = await p.run(async ({ h }) => {
      const { EL, TEXT, SET_TEXT, APPEND, CLEAR, cmd } = h;
      const out = {};
      let ticks = 0, closes = 0;
      h.islands.loop = {
        mount: () => [[CLEAR], [EL, 1, "p"], [TEXT, 2, "0"], [APPEND, 1, 2], [APPEND, 0, 1], cmd(1, 1)],
        resume: () => [cmd(1, 1)],
        notify: () => [...(ticks++ < 0 ? [] : [[SET_TEXT, 2, String(ticks)]]), cmd(1, 1)],
        close: () => { closes++; },
      };
      const make = (attrs = {}) => h.div("ssr", { "data-bw-island": "loop", "data-bw-src": "/fake.wasm", "data-bw-on": "load", ...attrs });
      const settle = async () => { await h.sleep(150); };
      const stopped = async () => { const n = ticks; await h.sleep(150); return ticks === n; };

      const el = make(), outer = h.div();
      outer.append(h.div(), el);
      document.body.append(outer);
      await settle();
      out.booted = el.getAttribute("data-bw-hydrated") === "true" && ticks > 1;

      const other = document.body.appendChild(h.div());
      other.append(el);
      await settle();
      out.moveKeepsIt = closes === 0 && !(await stopped());

      other.remove();
      await h.sleep(20);
      out.removed = { closes, stopped: await stopped(), hydrated: el.hasAttribute("data-bw-hydrated") };

      document.body.append(el);
      await settle();
      out.putBack = { fresh: el.querySelectorAll("p").length === 1 && el.textContent !== "ssr", running: !(await stopped()) };
      el.remove();
      await h.sleep(20);
      out.closedAgain = closes;

      const slow = make({ "data-bw-src": "/fake.wasm?delay=200" });
      document.body.append(slow);
      await h.sleep(50);
      slow.remove();
      await h.sleep(300);
      out.removedWhileBooting = { stopped: await stopped(), hydrated: slow.hasAttribute("data-bw-hydrated"), untouched: slow.textContent };

      const below = make({ "data-bw-on": "visible" });
      below.style.marginTop = "5000px";
      document.body.append(below);
      await settle();
      const waited = !below.hasAttribute("data-bw-hydrated");
      below.style.marginTop = "0";
      await settle();
      out.visibleTrigger = waited && below.hasAttribute("data-bw-hydrated");
      below.remove();
      await h.sleep(20);
      out.closes = closes;
      out.errors = h.errors;
      return out;
    });
    eq(r, {
      booted: true, moveKeepsIt: true,
      removed: { closes: 1, stopped: true, hydrated: false },
      putBack: { fresh: true, running: true }, closedAgain: 2,
      removedWhileBooting: { stopped: true, hydrated: false, untouched: "ssr" },
      visibleTrigger: true, closes: 3, errors: [],
    }, "lifecycle");
  }],

  ["initIslands returns a dispose function that closes every island", "/blank", async (p) => {
    const r = await p.run(async ({ h, dom }) => {
      let closes = 0;
      h.islands.x = { resume: () => [h.cmd(1, 1)], notify: () => [h.cmd(1, 1)], close: () => { closes++; } };
      const doc = document.implementation.createHTMLDocument("");
      const attrs = { "data-bw-island": "x", "data-bw-src": "/fake.wasm", "data-bw-on": "load" };
      doc.body.append(h.div("", attrs), h.div("", attrs));
      const dispose = dom.initIslands(doc, window);
      await h.sleep(100);
      const live = doc.querySelectorAll("[data-bw-hydrated]").length;
      dispose();
      doc.body.append(h.div("", attrs));
      await h.sleep(100);
      return { live, closes, after: doc.querySelectorAll("[data-bw-hydrated]").length };
    });
    eq(r, { live: 2, closes: 2, after: 0 }, "dispose");
  }],

  ["click payload carries modifiers and button, and the handler can cancel the click", "/blank", async (p) => {
    await p.run(async ({ h, dom }) => {
      const { EL, TEXT, ATTR, APPEND, bind } = h;
      window.log = [];
      h.islands.x = {
        mount: () => [[EL, 1, "a"], [ATTR, 1, "href", "#next"], [TEXT, 2, "link"], [APPEND, 1, 2], [APPEND, 0, 1], bind(1, 1, 0)],
        event: (_slot, value) => { log.push(value); return [[25]]; },
      };
      await dom.mountWasm(h.mod, document.body.appendChild(h.div()), { entry: "x" });
    });
    // CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. Payload bits: Shift 1, Ctrl 2, Alt 4, Meta 8.
    for (const m of [0, 8, 2, 1, 4, 2 | 8]) await p.click("a", m);
    eq(await p.evaluate("log"), ["0,0", "1,0", "2,0", "4,0", "8,0", "3,0"], "click payloads");
    eq(await p.evaluate("location.hash"), "", "prevented navigation");
  }],

  ["a hydration mismatch warns once and names the island; matching markup stays silent", "/blank", async (p) => {
    const r = await p.run(async ({ h, dom }) => {
      const { ADOPT, SET_TEXT } = h;
      h.islands.bad = { resume: () => [1, 2, 3, 4, 5, 6, 7, 8].map((id) => [ADOPT, id]) };
      await dom.mountWasm(h.mod, document.body.appendChild(h.div('<p data-b="1"></p>', { "data-bw-island": "cart" })), { entry: "bad", resume: true });
      const bad = h.warnings.splice(0);
      // Text in raw-text elements cannot carry a marker but is still adopted.
      h.islands.good = { resume: () => [[ADOPT, 1], [ADOPT, 2], [ADOPT, 3], [ADOPT, 4], [ADOPT, 5], [ADOPT, 6], [SET_TEXT, 3, "Uno"], [SET_TEXT, 6, "typed"]] };
      const root = document.body.appendChild(h.div('<select data-b="1"><option data-b="2">One</option></select><b data-b="4"></b><textarea data-b="5"></textarea>'));
      await dom.mountWasm(h.mod, root, { entry: "good", resume: true });
      return { bad, good: h.warnings, option: root.querySelector("option").text, area: root.querySelector("textarea").value };
    });
    eq(r.bad.length, 1, "number of warnings");
    for (const part of ['"cart"', "7 id(s)", "2, 3, 4, 5, 6, …"]) if (!r.bad[0].includes(part)) throw new Error(`warning lacks ${part}: ${r.bad[0]}`);
    eq([r.good, r.option, r.area], [[], "Uno", "typed"], "matching markup");
  }],

  ["a replaced GPU <canvas> reports context lost then restored, and the old canvas goes quiet", "/blank", async (p) => {
    const r = await p.run(async ({ h, dom }) => {
      const { EL, ATTR, APPEND, REMOVE, bind, cmd } = h;
      const log = [], hooks = [];
      window.__bw_caps = { gpu: (el, _data, onContext) => { hooks.push(onContext); log.push("draw " + el.dataset.n); } };
      const canvas = (id) => [[EL, id, "canvas"], [ATTR, id, "id", "cv"], [ATTR, id, "data-n", String(id)], [APPEND, 0, id]];
      const draw = cmd(18, 0, new Uint8Array([3, 0, 35, 99, 118, 1, 2, 3]));
      let step = 0;
      h.islands.x = {
        mount: () => [[EL, 1, "button"], bind(1, 1, 0), [APPEND, 0, 1], ...canvas(2), draw],
        event: () => ++step === 1 ? [draw] : [[REMOVE, 2], ...canvas(3), draw],
        notify: (kind, value) => { log.push(kind + "=" + value); return value === "0" ? [draw] : null; },
      };
      const root = document.body.appendChild(h.div());
      await dom.mountWasm(h.mod, root, { entry: "x" });
      root.querySelector("button").click();
      root.querySelector("button").click();
      hooks[0](true);
      hooks.at(-1)(true);
      return { log, errors: h.errors };
    });
    eq(r, { log: ["draw 2", "draw 2", "draw 3", "16=1", "16=0", "draw 3", "16=1"], errors: [] }, "canvas remount");
  }],

  ...["", "?async"].map((q) => [`strict-CSP streaming fills holes with no inline script${q ? " while the page is still loading" : ""}`, `/stream${q}`, async (p) => {
    if (q) {
      await p.until(`document.querySelector("#two-b") !== null`, "first fill");
      eq(await p.evaluate(`[document.readyState, document.querySelector("#two-a") !== null, document.querySelector("#inner")]`), ["loading", true, null], "progressive fill");
    }
    await p.until(`document.readyState === "complete" && document.querySelector("[data-bw-hydrated]") !== null`, "stream end");
    const r = await p.evaluate(`({
      inline: [...document.scripts].filter((s) => !s.src).length,
      left: document.querySelectorAll("[data-bw-hole],template").length,
      text: ["#two-a", "#two-b", "#inner", "[data-bw-island] span"].map((s) => document.querySelector(s)?.textContent),
      early: document.querySelector("#two-a").closest("template") === null,
    })`);
    eq(r, { inline: 0, left: 0, text: ["two a", "two b", "inner", "4"], early: true }, "streamed page");
  }]),

  ["comment-marker SSR text is adopted: SVG, adjacent and empty text", "/blank", async (p) => {
    const r = await p.run(async ({ h, dom }) => {
      const { ADOPT, SET_TEXT } = h;
      const root = document.body.appendChild(h.div(
        '<p data-b="1"><!--b:2-->ab<!--b:3-->cd<!--b:4--><b data-b="5"><!--b:6--></b></p>' +
        '<svg data-b="7" viewBox="0 0 9 9"><text data-b="8"><!--b:9-->svg<!--b:10--></text></svg>'));
      const t = root.querySelector("text"), kept = [root.querySelector("p").childNodes[1], t.childNodes[1]];
      h.islands.x = { resume: () => Array.from({ length: 10 }, (_, i) => [ADOPT, i + 1]) };
      const app = await dom.mountWasm(h.mod, root, { entry: "x", resume: true });
      const node = (id) => app.host.nodes.get(id);
      const same = node(2) === kept[0] && node(9) === kept[1];
      const before = root.textContent;
      app.host.apply(h.frame([2, 3, 4, 6, 9, 10].map((id) => [SET_TEXT, id, "[" + id + "]"])));
      return { same, before, p: root.querySelector("p").innerHTML, svg: t.innerHTML, ns: t.namespaceURI, warnings: h.warnings };
    });
    eq(r, {
      same: true, before: "abcdsvg", p: '[2][3][4]<b data-b="5">[6]</b>', svg: "[9][10]",
      ns: "http://www.w3.org/2000/svg", warnings: [],
    }, "adoption");
  }],

  ["connectLive skips replayed patches but accepts remounts and restarted sessions", "/blank", async (p) => {
    await p.run(async ({ h, dom }) => {
      window.root = document.body.appendChild(h.div());
      window.seen = [];
      new MutationObserver(() => { if (seen.at(-1) !== root.textContent) seen.push(root.textContent); }).observe(root, { childList: true, subtree: true });
      window.live = dom.connectLive("/live", "/live-event", root);
    });
    await p.until(`root.textContent === "new12"`, "live frames").catch(async () => { throw new Error(`live text: ${JSON.stringify(await p.evaluate("seen"))}`); });
    eq(await p.evaluate(`seen.includes("abxy") && !seen.some((s) => s.includes("xx"))`), true, "replayed id 3 applied once");
    eq(liveLog.slice(0, 3), [null, "3", "4"], "Last-Event-ID");
    await p.evaluate("live.close()");
  }],

  ["slow-loading data-bw-on=load island replays button clicks and lets plain links navigate", "/slow-load", async (p) => {
    await p.until(`window.__bw_ready === true`, "runtime");
    await p.click("#inc");
    await p.click("#nav");
    eq(await p.evaluate(`[document.querySelector("[data-bw-hydrated]") === null, document.querySelector("span").textContent, location.hash]`), [true, "7", "#changelog"], "while loading");
    await p.until(`document.querySelector("[data-bw-hydrated]") !== null`, "hydration");
    eq(await p.evaluate(`document.querySelector("span").textContent`), "8", "replayed click after hydration");
  }],

  ["OP_DEF_TEMPLATE, OP_DEF_SLOTS, and OP_SPAWN_SLOTS clone subtrees, bind slot paths, and survive CLEAR_ROOT", "/blank", async (p) => {
    const r = await p.run(async ({ h, dom }) => {
      const { SET_TEXT, APPEND, CLEAR, u8 } = h;
      const root = document.body.appendChild(h.div());
      const host = dom.createHost(root, () => {});
      host.apply(h.frame([
        [28, 1, '<li class="row"><span>a</span><b><i>x</i></b></li>'],
        [32, 1, u8(1), 2, u8(1), 0, u8(2), 1, 0],
        [34, 1, 0, 10, u8(0), u8(0)],
        [SET_TEXT, 11, "one"],
        [SET_TEXT, 12, "1"],
        [APPEND, 0, 10],
        [34, 1, 0, 20, u8(0), u8(0)],
        [SET_TEXT, 21, "two"],
        [APPEND, 0, 20],
      ]));
      const first = root.innerHTML;
      const distinct = host.nodes.get(10) !== host.nodes.get(20);
      host.apply(h.frame([
        [CLEAR],
        [34, 1, 0, 30, u8(0), u8(0)],
        [SET_TEXT, 31, "three"],
        [APPEND, 0, 30],
      ]));
      const afterClear = root.innerHTML;
      return { first, distinct, afterClear, errors: h.errors };
    });
    eq(r, {
      first: '<li class="row"><span>one</span><b><i>1</i></b></li><li class="row"><span>two</span><b><i>x</i></b></li>',
      distinct: true,
      afterClear: '<li class="row"><span>three</span><b><i>x</i></b></li>',
      errors: [],
    }, "template cloning");
  }],

  ["data-bw-hook lifecycle, CMD_PORT (onPort + bw-port CustomEvent), and HOST_PORT push", "/blank", async (p) => {
    const r = await p.run(async ({ h, dom }) => {
      const { EL, ATTR, APPEND, REMOVE, cmd } = h;
      const log = [];
      window.__bw_hooks = {
        widget: {
          mounted(el, ctx) {
            el.addEventListener("bw-port", (e) => log.push("ev:" + e.detail));
            log.push("mount:" + el.dataset.v);
            ctx.push("hi", "42");
          },
          updated(el) { log.push("update:" + el.dataset.v); },
          onPort(_el, data) { log.push("port:" + data); },
          destroyed() { log.push("destroy"); },
        },
      };
      h.islands.x = {
        mount: () => [
          [EL, 1, "div"], [ATTR, 1, "id", "w1"], [ATTR, 1, "data-v", "1"], [ATTR, 1, "data-bw-hook", "widget"],
          [APPEND, 0, 1],
          cmd(30, 0, "w1\nhello"),
        ],
        notify: (kind, payload) => {
          log.push(`notify:${kind}:${payload.replace(/\n/g, "|")}`);
          return [[ATTR, 1, "data-v", "2"]];
        },
      };
      const root = document.body.appendChild(h.div());
      const app = await dom.mountWasm(h.mod, root, { entry: "x" });
      app.host.apply(h.frame([[REMOVE, 1]]));
      app.close();
      return { log, errors: h.errors };
    });
    eq(r, {
      log: ["mount:1", "port:hello", "ev:hello", "notify:20:w1|hi|42", "update:2", "destroy"],
      errors: [],
    }, "hook + port");
  }],

  ["OP_CLONE_SEQ assigns pre-order dids, updates text, fires click, and OP_CLEAR_CHILDREN clears rows", "/blank", async (p) => {
    const r = await p.run(async ({ h, dom }) => {
      const { EL, SET_TEXT, APPEND, bind } = h;
      const root = document.body.appendChild(h.div());
      const clicks = [];
      const host = dom.createHost(root, (slot, kind) => clicks.push([slot, kind]));
      // Template: <tr>(0) <td class="a">(1) " "(2) <td>(3) <a>(4) " "(5)
      host.apply(h.frame([
        [EL, 1, "table"],
        [EL, 2, "tbody"],
        [APPEND, 1, 2],
        [APPEND, 0, 1],
        [28, 1, '<tr><td class="a"> </td><td><a> </a></td></tr>'],
        [31, 1, 10],
        [SET_TEXT, 12, "1"],
        [SET_TEXT, 15, "alpha"],
        bind(14, 1, 101),
        [APPEND, 2, 10],
        [31, 1, 20],
        [SET_TEXT, 22, "2"],
        [SET_TEXT, 25, "beta"],
        bind(24, 1, 102),
        [APPEND, 2, 20],
      ]));
      const tbody = host.nodes.get(2);
      const a1 = host.nodes.get(14);
      const a2 = host.nodes.get(24);
      const tags = [10, 11, 12, 13, 14, 15].map((id) => host.nodes.get(id)?.nodeName);
      const beforeHtml = tbody.innerHTML;
      a1.click();
      a2.click();
      host.apply(h.frame([[30, 2]]));
      const afterHtml = tbody.innerHTML;
      const leaked = [10, 11, 12, 13, 14, 15, 20, 21, 22, 23, 24, 25].filter((id) => host.nodes.has(id));
      return {
        tags,
        beforeHtml,
        clicks,
        afterHtml,
        leaked,
        keptTbody: host.nodes.get(2) === tbody,
        staleSlot: host.slotOf(a1, 1) === undefined,
        errors: h.errors,
      };
    });
    eq(r, {
      tags: ["TR", "TD", "#text", "TD", "A", "#text"],
      beforeHtml: '<tr><td class="a">1</td><td><a>alpha</a></td></tr><tr><td class="a">2</td><td><a>beta</a></td></tr>',
      clicks: [[101, 1], [102, 1]],
      afterHtml: "",
      leaked: [],
      keptTbody: true,
      staleSlot: true,
      errors: [],
    }, "OP_CLONE_SEQ + OP_CLEAR_CHILDREN");
  }],

  ["OP_DEF_SLOTS and OP_SPAWN_SLOTS spawn 3 tr rows in 3 ops, register only dynamic slots, and fast-drop via __bspan", "/blank", async (p) => {
    const r = await p.run(async ({ h, dom }) => {
      const { EL, APPEND, u8 } = h;
      const root = document.body.appendChild(h.div());
      const clicks = [];
      const host = dom.createHost(root, (slot, kind) => clicks.push([slot, kind]));
      const tpl = '<tr><td class="col-id"> </td><td class="col-lbl"><a class="lbl"> </a></td><td class="col-rm"><a class="rm"><span class="icon"></span></a></td><td class="col-pad"></td></tr>';
      host.apply(h.frame([
        [EL, 1, "table"],
        [EL, 2, "tbody"],
        [APPEND, 1, 2],
        [APPEND, 0, 1],
        [28, 1, tpl],
        // flags=1 (leaf), 4 descendant slots: [0,0], [1,0], [1,0,0], [2,0]
        [32, 1, u8(1), 4, u8(2), 0, 0, u8(2), 1, 0, u8(3), 1, 0, 0, u8(2), 2, 0],
      ]));
      const spawnRow = (base, idText, label, selSlot, rmSlot) => [
        34, 1, 3, base,
        u8(2), u8(1), idText, u8(3), label,
        u8(2), u8(2), u8(1), selSlot, u8(4), u8(1), rmSlot,
      ];
      const ops = host.apply(h.frame([
        spawnRow(10, "1", "one", 101, 201),
        spawnRow(15, "2", "two", 102, 202),
        spawnRow(20, "3", "three", 103, 203),
      ]));
      const tbody = host.nodes.get(2);
      const beforeHtml = tbody.innerHTML;
      const bspans = [10, 15, 20].map((id) => host.nodes.get(id).__bspan);
      const registeredIds = [...host.nodes.keys()].sort((a, b) => a - b);
      const tags = [10, 11, 12, 13, 14].map((id) => host.nodes.get(id)?.nodeName);
      const staticBids = [...tbody.querySelectorAll("td, span")].map((el) => el.__bid);
      const noBlAlloc = [12, 14, 17, 19, 22, 24].every((id) => {
        const el = host.nodes.get(id);
        return el.__bk === 1 && el.__bl === undefined;
      });
      for (const base of [10, 15, 20]) {
        host.nodes.get(base + 2).click();
        host.nodes.get(base + 4).querySelector("span.icon").click();
      }
      const clicksBefore = clicks.slice();
      const firstLbl = host.nodes.get(12);
      const firstRm = host.nodes.get(14);
      host.apply(h.frame([[30, 2]]));
      const afterHtml = tbody.innerHTML;
      const leaked = [];
      for (let id = 10; id <= 24; id++) if (host.nodes.has(id)) leaked.push(id);
      // Even if a detached node is clicked (or re-inserted manually), stale bindings must not fire.
      firstLbl.click();
      root.appendChild(firstLbl);
      firstLbl.click();
      firstLbl.remove();
      return {
        ops,
        bspans,
        registeredIds,
        tags,
        beforeHtml,
        staticUnregistered: staticBids.length === 15 && staticBids.every((v) => v === undefined),
        noBlAlloc,
        clicksBefore,
        clicksAfter: clicks,
        afterHtml,
        leaked,
        keptTbody: host.nodes.get(2) === tbody,
        staleSlots: host.slotOf(firstLbl, 1) === undefined && host.slotOf(firstRm, 1) === undefined,
        errors: h.errors,
      };
    });
    const row = (id, lbl) => `<tr><td class="col-id">${id}</td><td class="col-lbl"><a class="lbl">${lbl}</a></td><td class="col-rm"><a class="rm"><span class="icon"></span></a></td><td class="col-pad"></td></tr>`;
    eq(r, {
      ops: 3,
      bspans: [4, 4, 4],
      registeredIds: [0, 1, 2, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24],
      tags: ["TR", "#text", "A", "#text", "A"],
      beforeHtml: row("1", "one") + row("2", "two") + row("3", "three"),
      staticUnregistered: true,
      noBlAlloc: true,
      clicksBefore: [[101, 1], [201, 1], [102, 1], [202, 1], [103, 1], [203, 1]],
      clicksAfter: [[101, 1], [201, 1], [102, 1], [202, 1], [103, 1], [203, 1]],
      afterHtml: "",
      leaked: [],
      keptTbody: true,
      staleSlots: true,
      errors: [],
    }, "OP_DEF_SLOTS + OP_SPAWN_SLOTS + __bspan");
  }],

  ["MutationObserver skips normal blood-dom rows and still wires nested data-bw-island", "/blank", async (p) => {
    const r = await p.run(async ({ h, dom }) => {
      const { EL, ATTR, APPEND, TEXT } = h;
      let mounted = 0;
      h.islands.nested = {
        mount: () => { mounted++; return [[EL, 1, "span"], [TEXT, 2, "ok"], [APPEND, 1, 2], [APPEND, 0, 1]]; },
        resume: () => { mounted++; return []; },
      };
      const root = document.body.appendChild(h.div());
      const host = dom.createHost(root, () => {});
      await h.sleep(10);

      const origQsa = Element.prototype.querySelectorAll;
      let rowScans = 0;
      Element.prototype.querySelectorAll = function (sel) {
        if (sel === "[data-bw-island]" && this.__bid !== undefined) rowScans++;
        return origQsa.call(this, sel);
      };
      try {
        host.apply(h.frame([
          [EL, 1, "div"], [ATTR, 1, "class", "row"], [APPEND, 0, 1],
          [EL, 2, "div"], [ATTR, 2, "class", "row"], [APPEND, 0, 2],
        ]));
        await h.sleep(20);
        const scansBefore = rowScans;

        host.apply(h.frame([
          [EL, 3, "div"],
          [ATTR, 3, "data-bw-island", "nested"],
          [ATTR, 3, "data-bw-src", "/fake.wasm"],
          [ATTR, 3, "data-bw-on", "load"],
          [APPEND, 0, 3],
        ]));
        await h.sleep(150);
        const nested = host.nodes.get(3);
        return {
          scansBefore,
          hydrated: nested.getAttribute("data-bw-hydrated") === "true",
          mounted,
          errors: h.errors,
        };
      } finally {
        Element.prototype.querySelectorAll = origQsa;
      }
    });
    eq(r, { scansBefore: 0, hydrated: true, mounted: 1, errors: [] }, "MutationObserver nested island");
  }],

  ["on_scroll fires only for the scrolling element, not an ancestor scroller", "/blank", async (p) => {
    const r = await p.run(async ({ h, dom }) => {
      const { ADOPT, bind } = h;
      const root = document.body.appendChild(h.div(
        '<div id="outer" data-b="1" style="height:60px;overflow:auto"><div id="inner" data-b="2" style="height:40px;overflow:auto"><div style="height:200px"></div></div><div style="height:200px"></div></div>'));
      const got = [];
      const host = dom.createHost(root, (slot, kind) => got.push([slot, kind]));
      host.apply(h.frame([[ADOPT, 1], [ADOPT, 2], bind(1, 17, 0)]));
      root.querySelector("#inner").scrollTop = 30;
      await h.frameTick();
      const afterInner = got.slice();
      root.querySelector("#outer").scrollTop = 20;
      await h.frameTick();
      return { afterInner, afterOuter: got, errors: h.errors };
    });
    eq(r, { afterInner: [], afterOuter: [[0, 17]], errors: [] }, "scroll target-only");
  }],
  ["a page that draws by its size isn't an error, and it hears what comes into sight and that the keyboard went away", "/blank", async (p) => {
    const r = await p.run(async ({ h }) => {
      await import("/blood-browser.js");
      const port = globalThis.__bwPorts.browser, loops = [];
      window.addEventListener("error", (e) => loops.push(e.message));
      const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
      document.body.append(h.div(`<div id="b" style="width:200px"><i style="display:block;height:10px"></i></div><div style="height:3000px"></div><p id="far">far</p>`));
      const bar = document.querySelector("#b i"), box = port.events("/box/b"), far = port.events("/sight/far?share=0.5"), away = port.events("/away"), sizes = [], seen = [];
      let gone = 0;
      box.addEventListener("box", (e) => { const { width } = JSON.parse(e.data); sizes.push(width); bar.style.height = `${width / 2}px`; });
      far.addEventListener("sight", (e) => seen.push(e.data));
      away.addEventListener("away", () => { gone += 1; });
      await wait(100);
      document.getElementById("b").style.width = "300px";
      await wait(100);
      document.getElementById("far").scrollIntoView();
      await wait(100);
      scrollTo(0, 0);
      await wait(100);
      dispatchEvent(new Event("blur"));
      for (const s of [box, far, away]) s.close();
      dispatchEvent(new Event("blur"));
      return { last: sizes.at(-1), high: bar.style.height, seen, gone, loops };
    });
    eq(r, { last: 300, high: "150px", seen: ["false", "true", "false"], gone: 1, loops: [] }, "size, sight, away");
  }],
  ["asking for the time again finds the zone's changes no second time", "/blank", async (p) => {
    const r = await p.run(async () => {
      await import("/blood-browser.js");
      const real = Intl.DateTimeFormat.prototype.formatToParts;
      let dates = 0;
      Intl.DateTimeFormat.prototype.formatToParts = function (...a) { dates += 1; return real.apply(this, a); };
      const ask = async (q) => JSON.parse(new TextDecoder().decode(await (await globalThis.__bwPorts.browser.fetch(`/clock?${q}`, { headers: {} })).arrayBuffer()));
      const one = await ask("zone=America/New_York&from=1704067200000&to=1735689600000"), first = dates;
      const two = await ask("zone=America/New_York&from=1704067200000&to=1735689600000"), again = dates - first;
      const other = await ask("zone=Asia/Tokyo&from=1704067200000&to=1735689600000");
      Intl.DateTimeFormat.prototype.formatToParts = real;
      return { shifts: one.shifts.map((s) => [new Date(s.from).toISOString(), s.minutes]), same: JSON.stringify(two.shifts) === JSON.stringify(one.shifts), worked: first > 20, again, later: two.now >= one.now, tokyo: other.shifts.map((s) => s.minutes) };
    });
    eq(r, { shifts: [["2024-01-01T00:00:00.000Z", -300], ["2024-03-10T07:00:00.000Z", -240], ["2024-11-03T06:00:00.000Z", -300]], same: true, worked: true, again: 0, later: true, tokyo: [540] }, "clock");
  }],
  ["a page that is kept opens at the press, and a browser that opens none is told of", "/blank", async (p) => {
    const r = await p.run(async ({ h }) => {
      await import("/blood-browser.js");
      const port = globalThis.__bwPorts.browser, heard = [], real = globalThis.open, opened = port.events("/opened/a%20b");
      const at = h.div(`<button data-opens="a b"><i>Open</i></button><button data-opens="none">No</button>`);
      document.body.append(at);
      opened.addEventListener("opened", (e) => heard.push(e.data));
      let asked = 0, tab = null;
      globalThis.open = (...a) => { asked += 1; return (tab = real.call(window, ...a)); };
      const press = (sel) => at.querySelector(sel).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      press("i");
      const early = asked;
      await port.fetch("/page/a%20b", { method: "POST", headers: {}, body: new TextEncoder().encode("<title>Kept</title><p>Hallo ü</p>") });
      globalThis.open = () => { asked += 1; return null; };
      press("i");
      const frame = document.createElement("iframe");
      document.body.append(frame);
      globalThis.open = () => { asked += 1; return frame.contentWindow; };
      press("i");
      press("[data-opens=none]");
      globalThis.open = real;
      opened.close();
      return { early, asked, heard, title: frame.contentDocument.title, words: frame.contentDocument.body.textContent };
    });
    eq(r, { early: 0, asked: 2, heard: ["false", "true"], title: "Kept", words: "Hallo ü" }, "kept page");
  }],
  ["files that are chosen or pasted are kept, shown and made to fit", "/blank", async (p) => {
    const r = await p.run(async ({ h }) => {
      await import("/blood-browser.js");
      const port = globalThis.__bwPorts.browser, got = [], wait = () => new Promise((ok) => setTimeout(ok, 60));
      const ask = async (path, at) => { const a = await port.fetch(path, { method: "POST", headers: {}, body: new TextEncoder().encode(at ?? "") }); return a.status === 200 ? JSON.parse(new TextDecoder().decode(await a.arrayBuffer()) || "null") : a.status; };
      document.body.append(h.div(`<input type="file" id="pick" multiple><textarea id="say" rows="1" style="width:200px;height:20px;padding:0;border:0;font:16px/20px monospace">1\n2\n3</textarea>`));
      const canvas = document.createElement("canvas"); canvas.width = 400; canvas.height = 100; canvas.getContext("2d").fillRect(0, 0, 400, 100);
      const blob = await new Promise((ok) => canvas.toBlob(ok, "image/png")), give = new DataTransfer();
      give.items.add(new File([blob], "a wide.png", { type: "image/png" }));
      give.items.add(new File(["x"], "notes.txt", { type: "text/plain" }));
      give.items.add(new File(["not one"], "broken.png", { type: "image/png" }));
      const streams = [port.events("/files/pick?kind=image%2F"), port.events("/files/say?kind=image%2F")];
      for (const s of streams) s.addEventListener("files", (e) => got.push(...JSON.parse(e.data)));
      await wait();
      const input = document.getElementById("pick"), say = document.getElementById("say");
      input.files = give.files;
      input.dispatchEvent(new Event("change"));
      const emptied = input.files.length, chosen = got.map((f) => f.name);
      const words = new DataTransfer(); words.setData("text/plain", "words");
      const paste = (d) => { const e = new ClipboardEvent("paste", { clipboardData: d, cancelable: true }); say.dispatchEvent(e); return e.defaultPrevented; };
      const more = new DataTransfer(); more.items.add(new File([blob], "pasted.png", { type: "image/png" }));
      const pasted = [paste(words), paste(more)], before = say.value;
      say.value = "a draft"; say.dispatchEvent(new Event("change"));
      const draft = say.value;
      say.value = before;
      const same = await ask("/shrink?side=800&most=1000000", got[0].at), small = await ask("/shrink?side=200&most=1000000", got[0].at), broken = await ask("/shrink?side=200&most=1000000", got[1].at);
      const pic = new Image(); pic.src = small.at; await pic.decode();
      const pen = canvas.getContext("2d");
      for (let n = 0; n < 2500; n += 1) { pen.fillStyle = `hsl(${n * 47} 90% ${n % 90}%)`; pen.fillRect(n % 100 * 4, Math.floor(n / 100) * 4, 4, 4); }
      const busy = new DataTransfer(); busy.items.add(new File([await new Promise((ok) => canvas.toBlob(ok, "image/png"))], "busy.png", { type: "image/png" }));
      paste(busy);
      const tight = await ask("/shrink?side=400&most=5000", got.pop().at);
      const old = port.file(got[0].at) === undefined, held = port.file(small.at).type;
      await port.fetch("/let-go", { method: "POST", headers: {}, body: new TextEncoder().encode(small.at) });
      await port.fetch("/height/say?most=50", { headers: {} });
      const high = say.style.height;
      say.value = "1";
      await port.fetch("/height/say?most=50", { headers: {} });
      for (const s of streams) s.close();
      return { emptied, chosen, pasted, draft, tight: tight.bytes > 0 && tight.bytes <= 5000, count: got.length, same: same.at === got[0].at, small: [small.name, small.kind, pic.naturalWidth, pic.naturalHeight], broken, old, held, gone: port.file(small.at) === undefined, high, low: say.style.height };
    });
    eq(r, { emptied: 0, chosen: ["a wide.png", "broken.png"], pasted: [false, true], draft: "a draft", tight: true, count: 3, same: true, small: ["a wide.jpg", "image/jpeg", 200, 50], broken: 422, old: true, held: "image/jpeg", gone: true, high: "50px", low: "20px" }, "files");
  }],
  ["how far the page is scrolled and what stands at a point are told", "/blank", async (p) => {
    const r = await p.run(async ({ h }) => {
      await import("/blood-browser.js");
      const port = globalThis.__bwPorts.browser, got = [], wait = () => new Promise((ok) => setTimeout(ok, 80));
      document.body.append(h.div(`<section data-at="one" style="position:absolute;left:0;top:0;width:300px;height:100px"><h2 style="margin:0;height:40px">A   boat</h2></section><div style="height:3000px"></div>`));
      const s = port.events("/scroll");
      s.addEventListener("scroll", (e) => got.push(JSON.parse(e.data).y));
      await wait();
      const at = JSON.parse(new TextDecoder().decode(await (await port.fetch("/under?at=10,10;10,70", { headers: {} })).arrayBuffer()));
      scrollTo(0, 500);
      await wait();
      s.close();
      scrollTo(0, 0);
      await wait();
      return { got, one: at.filter((x) => x.point === 0).slice(0, 2), two: at.find((x) => x.point === 1) };
    });
    eq(r, { got: [0, 500], one: [{ point: 0, tag: "h2", at: "one", text: "A boat", leaf: true }, { point: 0, tag: "section", at: "one", text: "A boat", leaf: false }], two: { point: 1, tag: "section", at: "one", text: "A boat", leaf: false } }, "scroll and under");
  }],
  ["where the marked elements stand in a board is told, and again when they move", "/blank", async (p) => {
    const r = await p.run(async ({ h }) => {
      await import("/blood-browser.js");
      document.body.append(h.div(`<div id="board" style="position:absolute;left:50px;top:20px;width:200px"><p data-at="a" style="margin:0;height:10px"></p><p data-at="b" style="margin:0 0 0 5px;height:10px"></p><p>no</p></div>`));
      const s = globalThis.__bwPorts.browser.events("/places/board"), got = [], wait = () => new Promise((ok) => setTimeout(ok, 80));
      s.addEventListener("places", (e) => got.push(JSON.parse(e.data).map((x) => [x.name, x.x, x.y, x.width, x.height])));
      await wait();
      document.querySelector("[data-at=a]").style.height = "30px";
      await wait();
      document.querySelector("#board").append(h.div("<svg></svg>"));
      await wait();
      s.close();
      return got;
    });
    eq(r.slice(0, 2), [[["a", 0, 0, 200, 10], ["b", 5, 10, 195, 10]], [["a", 0, 0, 200, 30], ["b", 5, 30, 195, 10]]], "places");
    eq(r.length, 2, "told only when something moved");
  }],
  ["what is selected is told once the mouse is let go, a button keeps it, and a pen alone draws", "/blank", async (p) => {
    await p.run(async ({ h }) => {
      await import("/blood-browser.js");
      document.body.style.margin = 0;
      document.body.append(h.div(`<main id="m"><p data-at="one" style="margin:0;font:20px/40px monospace">some words here</p><button id="k" style="position:absolute;left:0;top:100px;width:80px;height:20px">Mark</button></main><p style="margin:100px 0 0;height:40px">far</p>`));
      const port = globalThis.__bwPorts.browser;
      window.told = []; window.pen = [];
      port.events("/selection/m").addEventListener("selection", (e) => told.push(JSON.parse(e.data)));
      port.events("/track/m?pen=true").addEventListener("track", (e) => pen.push(JSON.parse(e.data).kind));
      await new Promise((ok) => setTimeout(ok, 50));
    });
    await p.mouse("mousePressed", 1, 20, { button: "left", clickCount: 1 });
    await p.mouse("mouseMoved", 30, 20, { button: "left" });
    await p.mouse("mouseMoved", 122, 20, { button: "left" });
    const before = await p.run(() => told.length);
    await p.mouse("mouseReleased", 122, 20, { button: "left", clickCount: 1 });
    for (const type of ["mousePressed", "mouseReleased"]) await p.mouse(type, 10, 110, { button: "left", clickCount: 1 });
    const r = await p.run(async () => {
      await new Promise((ok) => setTimeout(ok, 50));
      const kept = told.length, { text, at, x, y } = told[0], port = globalThis.__bwPorts.browser, ask = async (path) => { const a = await port.fetch(path, { method: "POST" }); return a.status === 200 ? new TextDecoder().decode(await a.arrayBuffer()) : a.status; };
      const el = JSON.parse(await ask("/element/k")), none = await ask("/element/none");
      await ask("/unselect");
      await new Promise((ok) => setTimeout(ok, 50));
      document.querySelector("#m p").dispatchEvent(new PointerEvent("pointerdown", { pointerId: 9, pointerType: "pen", bubbles: true, cancelable: true }));
      return { kept, text, at, x, y: y < 20, el, none, last: told.at(-1), pen };
    });
    eq(before, 0, "nothing is told while the mouse is down");
    eq(r, { kept: 1, text: "some words", at: "one", x: 0, y: true, el: { x: 0, y: 100, width: 80, height: 20, text: "Mark" }, none: 404, last: {}, pen: ["pen"] }, "selection, element, pen");
  }],
  ["a phone buzzes by its own way, sound is let through, the page is marked, and a driven browser says so", "/blank", async (p) => {
    const r = await p.run(async () => {
      await import("/blood-browser.js");
      const port = globalThis.__bwPorts.browser, ask = (path) => port.fetch(path, { method: "POST" }), told = [];
      let shook = null, ticks = 0;
      Object.defineProperty(navigator, "vibrate", { configurable: true, value: (ms) => { shook = ms; } });
      Object.defineProperty(navigator, "audioSession", { configurable: true, value: { type: "auto" } });
      await ask("/buzz?ms=18,70,28");
      const boxes = document.querySelectorAll("input[switch]").length;
      Object.defineProperty(navigator, "vibrate", { configurable: true, value: undefined });
      document.addEventListener("change", () => { ticks += 1; });
      await ask("/buzz?ms=8"); await ask("/buzz?ms=8");
      await ask("/aloud");
      const html = document.documentElement, mark = async (body) => { await port.fetch("/mark?name=app-look", { method: "POST", body: new TextEncoder().encode(body) }); return html.getAttribute("data-app-look"); };
      const marks = [await mark("night"), await mark("")];
      port.events("/screen").addEventListener("screen", (e) => told.push(JSON.parse(e.data).driven));
      await new Promise((ok) => setTimeout(ok, 50));
      return { shook, boxes, ticks, left: document.querySelectorAll("input[switch]").length, type: navigator.audioSession.type, marks, told, driven: !!navigator.webdriver };
    });
    eq({ ...r, told: undefined, driven: undefined }, { shook: [18, 70, 28], boxes: 0, ticks: 2, left: 1, type: "playback", marks: ["night", null] }, "buzz and sound");
    eq(r.told, [r.driven], "driven");
  }],
  ["sound made live goes through its filter, its room and its loop, and the page hears the clock", "/blank", async (p) => {
    const r = await p.run(async () => {
      const rate = 48000;
      let heard;
      window.AudioContext = class extends OfflineAudioContext { constructor() { super(2, rate * 2, rate); heard = this; } };
      const { applyAudio } = await import("/blood-audio.js");
      await import("/blood-browser.js");
      const ops = [], f32 = (v) => [...new Uint8Array(new Float32Array([v]).buffer)];
      const u = (v) => { const out = []; do { out.push((v & 127) | (v > 127 ? 128 : 0)); v >>>= 7; } while (v); return out; };
      const node = (id, kind, form, sample, ...v) => ops.push(13, ...u(id), kind, form, ...u(sample), v.length, ...v.flatMap(f32));
      const join = (a, b, knob = 255) => ops.push(14, ...u(a), ...u(b), knob);
      const start = (id, ...v) => ops.push(16, ...u(id), ...v.flatMap(f32));
      const end = (id, at) => ops.push(17, ...u(id), ...f32(at));
      const once = 1 << 24, clap = new Float32Array(rate / 10), step = new Float32Array(rate);
      clap[0] = 1; clap[clap.length - 1] = 1; // a room that says it again a tenth of a second later
      step.fill(0.25, rate * 0.4, rate * 0.6);
      const data = new Uint8Array(new Float32Array([...clap, ...step]).buffer);
      ops.push(4, 1, ...u(rate), 1, ...u(clap.length), 0, 4, 2, ...u(rate), 1, ...u(step.length), ...u(clap.length * 4));
      // On the left a high tone through a low filter, from 0 to 0.5; on the right the middle of a sample, going round, from 1 on.
      node(1, 2, 0, 0, 200, 0.7, 0); node(2, 3, 0, 0, -1); join(1, 2); join(2, 0);
      node(once, 1, 0, 0, 4000); join(once, 1); start(once, 0, 0, 0); end(once, 0.5);
      node(3, 3, 0, 0, 1); join(3, 0);
      node(once + 1, 7, 1, 2, 1, -1, 0.2); join(once + 1, 3); start(once + 1, 1, 0, 0);
      // A blip into the room at 0.6.
      node(4, 6, 0, 1); join(4, 0); node(once + 2, 1, 1, 0, 100); join(once + 2, 4); start(once + 2, 0.6, 0, 0); end(once + 2, 0.605);
      const frame = new Uint8Array(16 + ops.length + data.length), dv = new DataView(frame.buffer);
      frame.set([66, 87, 65, 85, 1]); dv.setUint32(8, ops.length, true); dv.setUint32(12, data.length, true); frame.set(ops, 16); frame.set(data, 16 + ops.length);
      applyAudio(frame);
      const sound = new Promise((ok) => { const s = globalThis.__bwPorts.browser.events("/sound?every=20"); s.addEventListener("sound", (e) => { s.close(); ok(JSON.parse(e.data)); }); });
      const now = await sound, out = await heard.startRendering();
      const loud = (ch, from, to) => { let most = 0; const d = out.getChannelData(ch); for (let i = from * rate | 0; i < to * rate; i++) most = Math.max(most, Math.abs(d[i])); return most; };
      const graphics = (await globalThis.__bwPorts.browser.fetch("/graphics", { method: "GET" })).status;
      return { now, low: loud(0, 0.1, 0.5), rest: loud(0, 0.52, 0.59), again: loud(0, 0.7, 0.71), between: loud(0, 0.62, 0.69), loop: [loud(1, 1.01, 1.2), loud(1, 1.5, 1.9)], graphics };
    });
    eq(r.now, { at: 0, running: false, samples: [{ id: 1, seconds: 0.1 }, { id: 2, seconds: 1 }] }, "the clock and the samples");
    eq(r.low > 0.0005 && r.low < 0.01, true, `filtered ${r.low}`);
    eq(r.rest < 1e-4 && r.again > 20 * r.between && r.again > 0.01, true, `the room ${r.rest} ${r.again} ${r.between}`);
    eq(r.loop.every((v) => Math.abs(v - 0.25) < 0.01), true, `the loop ${r.loop}`);
    eq(r.graphics, 200, "graphics");
  }],
  ["a smoothed scene leaves its depths for the next pass, and a canvas says how wide words are", "/blank", async (p) => {
    const r = await p.run(async (_, sent) => {
      await import("/blood-gpu.js");
      await import("/blood-browser.js");
      // From GpuBuf: a red triangle over a 64 x 32 scene, 0.25 deep on the left and 0.75 on the right, smoothed and resolved
      // with its depths; then a pass over the canvas that shows the depth as red and the scene as green.
      const canvas = document.createElement("canvas");
      document.body.append(canvas);
      window.__bw_caps.gpu(canvas, Uint8Array.from(atob(sent), (c) => c.charCodeAt(0)));
      const gl = canvas.getContext("webgl2"), at = (x) => { const px = new Uint8Array(4); gl.readPixels(x, 16, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); return [...px]; };
      const colours = [at(0), at(32), at(63)], error = gl.getError();
      const reply = await globalThis.__bwPorts.browser.fetch(`/widths?font=${encodeURIComponent("bold 20px monospace")}`, { method: "POST", body: new TextEncoder().encode(JSON.stringify(["a", "abcd", ""])) });
      return { colours, error, widths: JSON.parse(new TextDecoder().decode(await reply.arrayBuffer())) };
    }, "QldHTAEAAABaAAAAZAEAAAEAAIBCAAAAQgAAgD8CAQB9fVIDAs8BkwEyAQJAIAQCAwoBCwAAQCAMAAAAAAAAAAAAAAAAAACAPyEBAQEEARYAAAMzAQoAIQAAAAQCFAAC4gIBFAED4wIBFyN2ZXJzaW9uIDMwMCBlcwp2b2lkIG1haW4oKXt2ZWMyIHA9dmVjMihmbG9hdCgoZ2xfVmVydGV4SUQ8PDEpJjIpLGZsb2F0KGdsX1ZlcnRleElEJjIpKSoyLi0xLjtnbF9Qb3NpdGlvbj12ZWM0KHAscC54Ki41LDEuKTt9I3ZlcnNpb24gMzAwIGVzCnByZWNpc2lvbiBoaWdocCBmbG9hdDtvdXQgdmVjNCBvO3ZvaWQgbWFpbigpe289dmVjNCgxLiwwLiwwLiwxLik7fSN2ZXJzaW9uIDMwMCBlcwpwcmVjaXNpb24gaGlnaHAgZmxvYXQ7dW5pZm9ybSBzYW1wbGVyMkQgYyxkO2luIHZlYzIgdl91djtvdXQgdmVjNCBvO3ZvaWQgbWFpbigpe289dmVjNCh0ZXh0dXJlKGQsdl91dikucix0ZXh0dXJlKGMsdl91dikuciwwLiwxLik7fWNk");
    eq(r.error, 0, "no error");
    eq(r.colours.map(([red, green]) => [Math.round(red / 255 * 100), green]), [[25, 255], [50, 255], [75, 255]], "depths");
    eq(r.widths.map((w) => Math.round(w / r.widths[0])), [1, 4, 0], "widths");
  }],
  ["a volume of four values at each point is read as a colour", "/blank", async (p) => {
    const r = await p.run(async () => {
      await import("/blood-gpu.js");
      // From GpuBuf: one point of a 1 x 1 x 2 volume on the left half of a 64 x 32 canvas, the other on the right.
      const text = new TextEncoder(), points = [255, 0, 51, 255, 0, 255, 102, 255];
      const vertex = text.encode("#version 300 es\nvoid main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2))*2.-1.;gl_Position=vec4(p,0.,1.);}");
      const fragment = text.encode("#version 300 es\nprecision highp float;precision highp sampler3D;uniform sampler3D v;out vec4 o;void main(){o=texture(v,vec3(.5,.5,gl_FragCoord.x<32.?.25:.75));}");
      const far = (n) => [(n & 127) | 128, n >> 7], ends = vertex.length + fragment.length;
      const ops = [2, 1, 0, vertex.length, vertex.length, ...far(fragment.length), 31, 2, 1, 1, 2, ...far(ends), 8, 0, 11, 0, 0, 64, 32, 4, 1, 32, 0, 2, ...far(ends + 8), 1, 22, 4, 0, 3];
      const blob = [...vertex, ...fragment, ...points, 118], long = (n) => [n & 255, n >> 8, 0, 0];
      const canvas = document.createElement("canvas");
      document.body.append(canvas);
      window.__bw_caps.gpu(canvas, Uint8Array.from([66, 87, 71, 76, 1, 0, 0, 0, ...long(ops.length), ...long(blob.length), ...ops, ...blob]));
      const gl = canvas.getContext("webgl2"), at = (x) => { const px = new Uint8Array(4); gl.readPixels(x, 16, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); return [...px]; };
      return { left: at(8), right: at(56), error: gl.getError() };
    });
    eq(r, { left: [255, 0, 51, 255], right: [0, 255, 102, 255], error: 0 }, "volume");
  }],
  ["a canvas drawn again keeps its texture, empty at first, and colours may turn around a point", "/blank", async (p) => {
    const r = await p.run(async () => {
      await import("/blood-canvas2d.js");
      await import("/blood-gpu.js");
      const text = new TextEncoder(), floats = (...list) => [...new Uint8Array(new Float32Array(list).buffer)], long = (n) => [n & 255, n >> 8, 0, 0], far = (n) => [(n & 127) | 128, n >> 7];
      const framed = (magic, ops, blob) => [...text.encode(magic), 1, 0, 0, 0, ...long(ops.length), ...long(blob.length), ...ops, ...blob];
      // From Canvas2d: four by four, filled with colours that turn from red to blue; then the same size with one dot only.
      const turned = [0, 255, 0, 0, 1, 1, 0, 0, 255, 1], angle = 0.5;
      const first = framed("BWC2", [1, ...floats(4, 4, 1), 57, ...floats(angle, 2, 2), 2, ...floats(...turned), 3, ...floats(0, 0, 4, 4)], []);
      const second = framed("BWC2", [1, ...floats(4, 4, 1), 3, ...floats(0, 0, 1, 1)], []);
      const canvas = document.createElement("canvas"), plain = Object.assign(document.createElement("canvas"), { width: 4, height: 4 }).getContext("2d");
      const turning = plain.createConicGradient(angle, 2, 2);
      turning.addColorStop(0, "rgb(255,0,0)"); turning.addColorStop(1, "rgb(0,0,255)");
      plain.fillStyle = turning; plain.fillRect(0, 0, 4, 4);
      document.body.append(canvas);
      const gl = canvas.getContext("webgl2"), slant = gl.getExtension("EXT_texture_filter_anisotropic")?.TEXTURE_MAX_ANISOTROPY_EXT;
      // From GpuBuf: create_drawn(3), and the first time texture_slant(3, 2).
      const send = (drawn, more) => window.__bw_caps.gpu(canvas, Uint8Array.from(framed("BWGL", [55, 3, 0, ...far(drawn.length), 0, ...more], drawn)));
      const seen = () => {
        const tex = gl.getParameter(gl.TEXTURE_BINDING_2D), px = new Uint8Array(64), fb = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        gl.readPixels(0, 0, 4, 4, gl.RGBA, gl.UNSIGNED_BYTE, px);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return { tex, sharp: slant ? gl.getTexParameter(gl.TEXTURE_2D, slant) : 2, px: [...Array(4).keys()].reverse().flatMap((y) => [...px.slice(y * 16, y * 16 + 16)]) };
      };
      send(first, [56, 3, 2]);
      const one = seen();
      send(second, []);
      const two = seen();
      const last = second.length && (send(second, []), seen());
      return { turned: one.px.every((n, i) => n === plain.getImageData(0, 0, 4, 4).data[i]), dot: two.px.slice(0, 8), dark: last.px.filter((n) => n).length, same: one.tex === two.tex && two.tex === last.tex, sharp: [one.sharp, last.sharp], error: gl.getError() };
    });
    eq(r, { turned: true, dot: [0, 0, 0, 255, 0, 0, 0, 0], dark: 1, same: true, sharp: [2, 2], error: 0 }, "drawn again");
  }],
  ["a finger that rests carries, one that moves scrolls, and a drag may begin on a button", "/blank", async (p) => {
    await p.run(async ({ h }) => {
      await import("/blood-browser.js");
      document.body.style.margin = 0;
      document.body.append(h.div(`<div id="card" style="height:200px;touch-action:manipulation"><i id="leaf" style="display:block;height:60px">leaf</i></div><div id="book" style="height:200px;touch-action:none"><button id="key" style="display:block;width:120px;height:60px">Key</button></div><button id="choose" data-picks="file">Choose</button><input id="file" type="file" hidden><div style="height:3000px"></div>`));
      const port = globalThis.__bwPorts.browser;
      window.card = []; window.book = []; window.pressed = 0; window.picks = 0;
      const short = (into) => (e) => { const t = JSON.parse(e.data); if (into.at(-1) !== t.step) into.push(t.step); into.far = [t.moved_x, t.moved_y]; };
      port.events("/track/card?hold=300").addEventListener("track", short(card));
      port.events("/track/book?hold=0&keys=true").addEventListener("track", short(book));
      document.getElementById("key").addEventListener("click", () => { pressed += 1; });
      document.getElementById("file").addEventListener("click", (e) => { e.preventDefault(); picks += 1; });
      await new Promise((ok) => setTimeout(ok, 50));
    });
    const rest = (ms) => p.run((_, t) => new Promise((ok) => setTimeout(ok, t)), ms), touch = (type, x, y) => p.touch(type, type === "touchEnd" ? [] : [{ x, y }]);
    const seen = () => p.run(() => { const r = { card: [...card], book: [...book], far: [card.far ?? null, book.far ?? null], pressed, y: Math.round(scrollY) }; card.length = book.length = 0; return r; });
    await touch("touchStart", 50, 150); for (let y = 140; y > 40; y -= 10) await touch("touchMove", 50, y); await touch("touchEnd"); await rest(300);
    const swept = await seen();
    await rest(900); await p.run(() => scrollTo(0, 0)); await rest(100);
    await touch("touchStart", 50, 150); await rest(450);
    for (let y = 140; y >= 50; y -= 10) await touch("touchMove", 50, y);
    await rest(50); await touch("touchEnd"); await rest(50);
    const carried = await seen();
    await touch("touchStart", 50, 230); for (let x = 60; x <= 150; x += 10) await touch("touchMove", x, 230); await rest(50); await touch("touchEnd"); await rest(400);
    const turned = await seen();
    await p.mouse("mousePressed", 50, 230, { button: "left", clickCount: 1 }); for (const x of [55, 70, 90]) await p.mouse("mouseMoved", x, 230, { button: "left", buttons: 1 });
    await rest(50); await p.mouse("mouseReleased", 90, 230, { button: "left", clickCount: 1 }); await rest(50);
    const pulled = await seen();
    await p.mouse("mousePressed", 50, 203, { button: "left", clickCount: 1 });
    await p.mouse("mouseMoved", 50, 198, { button: "left", buttons: 1 });
    await p.mouse("mouseReleased", 50, 198, { button: "left", clickCount: 1 });
    await p.mouse("mouseMoved", 50, 230);
    eq((await seen()).book, [], "hover after release outside the book");
    await p.run(() => {
      const key = document.getElementById("key");
      const send = (el, type, y) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 77, pointerType: "mouse", clientX: 50, clientY: y, buttons: type === "pointerdown" ? 1 : 0 }));
      send(key, "pointerdown", 203);
      send(document.body, "pointercancel", 198);
      send(key, "pointermove", 230);
    });
    eq((await seen()).book, [], "hover after cancellation outside the book");
    await p.click("#key"); await p.click("#choose");
    await p.run(() => document.getElementById("choose").focus()); await p.key("Enter");
    const r = { ...(await seen()), picks: await p.run(() => picks) };
    eq({ steps: swept.card, scrolled: swept.y > 50 }, { steps: [], scrolled: true }, "a finger that moves at once scrolls");
    eq(carried, { card: ["Down", "Move", "Up"], book: [], far: [[0, -100], null], pressed: 0, y: 0 }, "a finger that rests carries");
    eq([turned.book, turned.far[1], turned.pressed], [["Down", "Move", "Up"], [100, 0], 0], "a finger from a button");
    eq([pulled.book, pulled.far[1], pulled.pressed], [["Down", "Move", "Up"], [40, 0], 0], "a mouse from a button");
    eq([r.book, r.pressed, r.picks], [[], 1, 2], "a press on the button, and the file field opened by press and key");
  }],
  ["a mouse press takes the mouse to turn the view, and a canvas that was emptied says so", "/blank", async (p) => {
    await p.run(async ({ h }) => {
      await import("/blood-browser.js");
      document.body.append(h.div(`<div id="room" style="position:fixed;inset:0"><button id="pad">Jump</button></div><canvas id="sky"></canvas>`));
      const port = globalThis.__bwPorts.browser, told = (window.told = { looks: [], fresh: 0 });
      window.look = port.events("/look/room?on=true");
      look.addEventListener("look", (e) => told.looks.push(JSON.parse(e.data)));
      const fresh = port.events("/fresh/sky");
      fresh.addEventListener("fresh", () => { told.fresh += 1; });
      await new Promise((ok) => setTimeout(ok, 50));
      const gl = document.querySelector("#sky").getContext("webgl2"), lose = gl?.getExtension("WEBGL_lose_context");
      document.querySelector("#sky").addEventListener("webglcontextlost", (e) => e.preventDefault());
      if (!lose) { told.fresh = 1; return; }
      lose.loseContext();
      await new Promise((ok) => setTimeout(ok, 50));
      lose.restoreContext();
      await new Promise((ok) => setTimeout(ok, 50));
      fresh.close();
    });
    await p.click("#pad");
    const before = await p.run(() => window.told.looks.length);
    await p.click("#room");
    const r = await p.run(async () => {
      await new Promise((ok) => setTimeout(ok, 200));
      const { looks, fresh } = window.told, last = looks.at(-1);
      window.look.close();
      await new Promise((ok) => setTimeout(ok, 100));
      return { answered: looks.length > 0 && last.held !== last.refused, fresh, after: document.pointerLockElement === null };
    });
    eq({ before, ...r }, { before: 0, answered: true, fresh: 1, after: true }, "look, fresh");
  }],
  ["a drag says how far it is and what it is over, and a page hears that little movement is wanted", "/blank", async (p) => {
    await p.run(async ({ h }) => {
      await import("/blood-browser.js");
      const port = globalThis.__bwPorts.browser;
      document.body.style.margin = 0;
      document.body.append(h.div(`<div style="position:absolute;left:0;top:100px;width:100px;height:100px" data-drop="sheet"><i>in</i></div><p id="chip" style="position:absolute;margin:0;left:0;top:0;width:50px;height:20px">chip</p>`));
      window.told = []; window.still = [];
      const track = port.events("/track/chip"), calm = port.events("/still");
      track.addEventListener("track", (e) => { const t = JSON.parse(e.data); told.push(t); document.getElementById("chip").style.transform = `translate(${t.moved_x}px, ${t.moved_y}px)`; });
      calm.addEventListener("still", (e) => still.push(e.data));
      await new Promise((ok) => setTimeout(ok, 50));
      document.documentElement.setAttribute("data-still", "");
    });
    await p.mouse("mousePressed", 10, 10, { button: "left", clickCount: 1 });
    await p.mouse("mouseMoved", 20, 60, { button: "left" });
    await p.mouse("mouseMoved", 30, 130, { button: "left" });
    await p.mouse("mouseReleased", 30, 130, { button: "left", clickCount: 1 });
    const r = await p.run(async () => { await new Promise((ok) => setTimeout(ok, 50)); const { step, moved_x, moved_y, over, over_x, over_y } = told.at(-1); return { first: told[0].over ?? "", last: { step, moved_x, moved_y, over, over_x, over_y }, still }; });
    eq(r, { first: "", last: { step: "Up", moved_x: 20, moved_y: 120, over: "sheet", over_x: 30, over_y: 30 }, still: ["false", "true"] }, "drag, still");
  }],
  ["a picture on the page is drawn on a canvas, its colours are read, and a sound says where it is", "/blank", async (p) => {
    for (const type of ["mousePressed", "mouseReleased"]) await p.mouse(type, 5, 5, { button: "left", clickCount: 1 });
    const r = await p.run(async ({ h }) => {
      await import("/blood-browser.js");
      const { applyCanvas2d } = await import("/blood-canvas2d.js"), port = globalThis.__bwPorts.browser;
      (window.__bw_caps ||= {}).canvas2d = applyCanvas2d;
      const red = Object.assign(document.createElement("canvas"), { width: 4, height: 2 }), g = red.getContext("2d");
      g.fillStyle = "#f00"; g.fillRect(0, 0, 2, 2); g.fillStyle = "#00f"; g.fillRect(2, 0, 2, 2);
      const wav = new DataView(new ArrayBuffer(44 + 4000)), put = (at, s) => [...s].forEach((c, i) => wav.setUint8(at + i, c.charCodeAt(0)));
      put(0, "RIFF"); wav.setUint32(4, 4036, true); put(8, "WAVEfmt "); wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 1, true);
      wav.setUint32(24, 8000, true); wav.setUint32(28, 8000, true); wav.setUint16(32, 1, true); wav.setUint16(34, 8, true); put(36, "data"); wav.setUint32(40, 4000, true);
      for (let i = 44; i < 4044; i++) wav.setUint8(i, 128);
      const sound = URL.createObjectURL(new Blob([wav], { type: "audio/wav" }));
      document.body.append(h.div(`<img id="pic" src="${red.toDataURL()}"><canvas id="c" width="4" height="4"></canvas><audio id="a" src="${sound}" muted></audio>`));
      const said = { pic: [], a: [] }, all = ["pic", "a"].map((id) => { const s = port.events(`/media/${id}`); s.addEventListener("media", (e) => said[id].push(JSON.parse(e.data))); return s; });
      const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((ok) => setTimeout(ok, 20)); };
      await until(() => said.pic.at(-1)?.width && said.a.at(-1)?.long);
      const f4 = (...all) => all.flatMap((v) => [...new Uint8Array(new Float32Array([v]).buffer)]);
      const ops = [55, 0, 3, ...f4(2, 0, 2, 2, 0, 0, 4, 4), 44, 1, 2, 1, 25, 0, 255, 0, ...f4(1), 3, ...f4(0, 0, 2, 1), 45], frame = new Uint8Array(16 + ops.length + 3), dv = new DataView(frame.buffer);
      dv.setUint32(0, 0x32435742, true); dv.setUint16(4, 1, true); dv.setUint32(8, ops.length, true); dv.setUint32(12, 3, true); frame.set(ops, 16); frame.set([112, 105, 99], 16 + ops.length);
      applyCanvas2d(document.getElementById("c"), frame);
      const px = async (q) => { const a = await port.fetch(`/pixels/c?${q}`, {}); return [a.status, ...new Uint8Array(await a.arrayBuffer())]; };
      const shown = await px("x=1&y=1&w=1&h=1"), kept = await px("x=0&y=0&w=2&h=1&slot=1"), none = (await px("x=0&y=0&w=1&h=1&slot=9"))[0];
      const played = (await port.fetch("/play/a", {})).status;
      await until(() => said.a.at(-1).ended);
      await port.fetch("/seek/a?at=0.2", {});
      await until(() => said.a.at(-1).at === 0.2);
      const a = said.a, last = a.at(-1);
      all.forEach((s) => s.close());
      return { pic: [said.pic.at(-1).width, said.pic.at(-1).height], shown, kept, none, played, long: last.long, at: last.at, middle: a.filter((m) => m.playing && m.at > 0 && m.at < 0.5).length > 3, ended: a.some((m) => m.ended && !m.playing), errors: h.errors };
    });
    eq(r, { pic: [4, 2], shown: [200, 0, 0, 255, 255], kept: [200, 0, 255, 0, 255, 0, 255, 0, 255], none: 404, played: 200, long: 0.5, at: 0.2, middle: true, ended: true, errors: [] }, "media and pixels");
  }],
];

let failed = 0;
try {
  const send = await connect();
  console.log(`=== ${(await send("Browser.getVersion")).product} ===`);
  for (const [name, path, fn] of tests) {
    const p = await openPage(send, path);
    try {
      await fn(p);
      console.log(`PASS ${name}`);
    } catch (err) {
      failed++;
      console.log(`FAIL ${name}\n     ${err.message}`);
    } finally {
      await p.close();
    }
  }
  await send("Browser.close").catch(() => {});
} finally {
  chrome.kill();
  await chrome.exited;
  server.stop(true);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(failed ? `${failed} of ${tests.length} browser tests failed` : `All ${tests.length} browser tests passed`);
process.exit(failed ? 1 : 0);