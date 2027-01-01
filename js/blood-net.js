// blood-net.js — fetch, SSE (EventSource), timers, and client-side routing for blood-web v4.
const te = new TextEncoder();

// A `port:<name>/<path>` URL is answered by the page's host instead of the network:
// `globalThis.__bwPorts[name] = { fetch(path, init) -> Promise<Response>, events?(path) -> EventTarget & { close() } }`.
const PORT_RE = /^port:([\w-]+)(\/.*)$/;
function portOf(url) {
  const m = PORT_RE.exec(url);
  if (!m) return null;
  const port = globalThis.__bwPorts?.[m[1]];
  if (!port) throw new Error(`blood-net: no host port "${m[1]}"`);
  return { port, path: m[2] };
}

// The page's own address, or the host's where the page is a frame inside it: `globalThis.__bwRouter`, of the same shape.
const own = {
  path: () => location.pathname + location.search + location.hash,
  go(url, replace) { if (replace) history.replaceState(null, "", url); else history.pushState(null, "", url); },
  on(moved) {
    const heard = () => moved(location.pathname + location.search + location.hash);
    window.addEventListener("popstate", heard);
    return () => window.removeEventListener("popstate", heard);
  },
};
const router = () => globalThis.__bwRouter ?? own;
// A frame's document has no address to read another one against.
const HERE = "https://here.invalid";
const read = (url) => new URL(url, HERE);
const whole = (url) => url.pathname + url.search + url.hash;

// `bw:uuid` in a URL or header value becomes one fresh UUID per request (WASM has no randomness of its own).
const UUID_RE = /bw:uuid/g;

export function createNet(host, emitTrace) {
  const fetches = new Map(); // `${kind}:${key}` -> Set<AbortController>
  const streams = new Map(); // key -> EventSource
  const timers = new Map();  // key -> timeoutId
  let came = null;           // the answers to `c.fetch` that are not handed on yet
  let routeOff = null;
  let clicks = null;
  let shortcuts = [];
  let shortcutGen = 0;
  let keyDownOn = false;
  let keyUpOn = false;

  function isEditableTarget(t) {
    if (!t || t.nodeType !== 1) return false;
    const tag = t.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    return !!t.isContentEditable;
  }

  function matchShortcuts(e, isUp) {
    if (!shortcuts.length || !host.isCurrentGen(shortcutGen)) return;
    if (e.isComposing || e.keyCode === 229) return;
    const rawKey = typeof e.key === "string" ? e.key : "";
    const ek = rawKey.length === 1 ? rawKey.toLowerCase() : rawKey;
    const editable = isEditableTarget(e.target);
    for (const s of shortcuts) {
      const f = s.flags;
      if (!!(f & 128) !== isUp) continue;
      if (e.repeat && !(f & 64)) continue;
      if ((f & 32) && editable) continue;
      // `*` before the key: with any modifier. `@`: the key by its place.
      const [, free, place, key] = s.key.match(/^(\*(?=.))?(@(?=.))?(.*)$/s);
      if (!free && (!!e.shiftKey !== !!(f & 1) || !!e.ctrlKey !== !!(f & 2) || !!e.altKey !== !!(f & 4) || !!e.metaKey !== !!(f & 8))) continue;
      if (place ? e.code !== key : ek !== (key.length === 1 ? key.toLowerCase() : key)) continue;
      if (f & 16) e.preventDefault?.();
      host.sendShortcut(s.id, e);
      return;
    }
  }

  const onKeyDown = (e) => matchShortcuts(e, false);
  const onKeyUp = (e) => matchShortcuts(e, true);

  function setShortcuts(list, gen) {
    shortcuts = Array.isArray(list) ? list : [];
    shortcutGen = gen;
    const wantDown = shortcuts.some((s) => !(s.flags & 128));
    const wantUp = shortcuts.some((s) => !!(s.flags & 128));
    if (typeof window === "undefined") return;
    if (wantDown !== keyDownOn) {
      keyDownOn = wantDown;
      if (wantDown) window.addEventListener("keydown", onKeyDown);
      else window.removeEventListener("keydown", onKeyDown);
    }
    if (wantUp !== keyUpOn) {
      keyUpOn = wantUp;
      if (wantUp) window.addEventListener("keyup", onKeyUp);
      else window.removeEventListener("keyup", onKeyUp);
    }
  }

  function onDocClick(e) {
    if (e.defaultPrevented || e.button !== 0) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target?.closest?.("a[href]");
    if (!a || !host.root.contains(a)) return;
    if (a.hasAttribute("data-native") || a.hasAttribute("download") || a.target) return;
    const href = a.getAttribute("href") || "";
    if (!href.startsWith("/") || href.startsWith("//")) return;
    const url = read(href);
    if (url.origin !== HERE) return;
    if (url.searchParams.get("nojs") === "1") return;
    e.preventDefault();
    if (whole(url) !== whole(read(router().path()))) {
      router().go(whole(url), false);
      host.sendRoute(whole(url));
    }
  }

  function setRouteSub(on) {
    if (on === !!routeOff) return;
    if (on) {
      routeOff = router().on((path) => host.sendRoute(whole(read(path))));
      // Before whatever else on the page takes a press on a link, as UniKon's kit does.
      clicks = host.root.parentNode ?? document;
      clicks.addEventListener("click", onDocClick);
    } else {
      routeOff();
      routeOff = null;
      clicks.removeEventListener("click", onDocClick);
    }
  }

  // Lists that are asked for together come together. All that came by the end of this task is handed on at once.
  // A message channel, as the browser holds timers back where the page is out of sight.
  function hand(answer) {
    if (came) { came.push(answer); return; }
    came = [answer];
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      const all = came.filter((a) => !a.signal.aborted && host.isCurrentGen(a.gen));
      came = null;
      for (const a of all) a.release();
      if (all.length) host.sendFetches(all);
    };
    port2.postMessage(0);
  }

  async function runFetch(kind, key, method, url, contentType, bodyBytes, extraHeaders, gen) {
    const mapKey = `${kind}:${key}`;
    // Reads (v.load and GET/HEAD) are latest-wins; concurrent mutations (POST/PATCH/DELETE)
    // must not cancel an earlier in-flight write sharing the same handler key.
    const isRead = kind === 1 || method === "GET" || method === "HEAD";
    let set = fetches.get(mapKey);
    if (isRead && set) {
      for (const prev of set) prev.abort();
      set.clear();
    }
    if (!set) { set = new Set(); fetches.set(mapKey, set); }
    const ac = new AbortController();
    set.add(ac);
    const release = () => {
      set.delete(ac);
      if (set.size === 0 && fetches.get(mapKey) === set) fetches.delete(mapKey);
    };
    const t0 = performance.now();
    const headers = {};
    let uuid = "";
    const fill = (s) => (s.includes("bw:uuid") ? s.replace(UUID_RE, (uuid ||= crypto.randomUUID())) : s);
    url = fill(url);
    if (Array.isArray(extraHeaders)) {
      for (const [k, v] of extraHeaders) headers[k] = fill(v);
    }
    // `Body.File(id)`: the bytes stay in the browser; the body carries only the `<input type="file">` element's id.
    const isFile = contentType === "bw/file";
    if (contentType && !isFile) headers["Content-Type"] = contentType;
    const init = { method, headers, signal: ac.signal, cache: "no-store" };
    if (bodyBytes && bodyBytes.byteLength > 0 && method !== "GET" && method !== "HEAD") {
      init.body = bodyBytes;
    }
    try {
      if (isFile) {
        const file = document.getElementById(new TextDecoder().decode(bodyBytes))?.files?.[0];
        if (!file) throw new Error("blood-net: no file is chosen");
        init.body = file;
        if (file.type) headers["Content-Type"] = file.type;
      }
      if (url.startsWith("/_m/") && globalThis.__bwAddress) url = globalThis.__bwAddress(url);
      const to = portOf(url);
      const resp = await (to ? to.port.fetch(to.path, init) : fetch(url, init));
      const buf = new Uint8Array(await resp.arrayBuffer());
      const ms = Math.round(performance.now() - t0);
      if (kind === 1) release();
      if (!host.isCurrentGen(gen)) { release(); return; }
      emitTrace("http", () => ({
        method, url, status: resp.status, bytes: buf.byteLength, ms,
        kind: kind === 1 ? "v.load" : "c.fetch",
        preview: new TextDecoder().decode(buf.subarray(0, 180)),
      }));
      if (kind === 1) host.sendLoad(key, 1, resp.status, buf);
      else hand({ key, ok: 1, status: resp.status, body: buf, signal: ac.signal, gen, release });
    } catch (err) {
      if (kind === 1 || !host.isCurrentGen(gen)) release();
      if (!host.isCurrentGen(gen)) return;
      const aborted = err?.name === "AbortError";
      if (aborted) { release(); return; }
      const ms = Math.round(performance.now() - t0);
      emitTrace("http", { method, url, status: 0, bytes: 0, ms, kind: "error", preview: String(err) });
      if (kind === 1) host.sendLoad(key, 0, 0, new Uint8Array(0));
      else hand({ key, ok: 0, status: 0, body: new Uint8Array(0), signal: ac.signal, gen, release });
    }
  }

  function abortFetch(key) {
    for (const prefix of ["0:", "1:"]) {
      const set = fetches.get(prefix + key);
      if (set) {
        for (const ac of set) ac.abort();
        fetches.delete(prefix + key);
      }
    }
  }

  function openSse(key, url, events, gen) {
    closeSse(key);
    const to = portOf(url);
    const es = to ? to.port.events(to.path) : new EventSource(url);
    let retries = 0;
    const onOpen = () => {
      if (!host.isCurrentGen(gen)) return;
      retries = 0;
      emitTrace("sse", { name: "open", url, data: "connected" });
      host.sendSse(key, 0, "", "", "");
    };
    const onMsg = (name) => (ev) => {
      if (!host.isCurrentGen(gen)) return;
      const id = ev.lastEventId || "";
      const data = typeof ev.data === "string" ? ev.data : "";
      emitTrace("sse", () => ({ name, id, data: data.slice(0, 200) }));
      host.sendSse(key, 1, id, name, data);
    };
    es.addEventListener("open", onOpen);
    const names = Array.isArray(events) && events.length > 0 ? events : ["message"];
    for (const name of new Set(names)) {
      es.addEventListener(name, onMsg(name));
    }
    es.addEventListener("error", () => {
      if (!host.isCurrentGen(gen)) return;
      retries += 1;
      host.sendSse(key, 2, "", "", "", retries);
    });
    streams.set(key, es);
  }

  function closeSse(key) {
    const es = streams.get(key);
    if (es) { es.close(); streams.delete(key); }
  }

  function setTimer(key, ms, gen) {
    cancelTimer(key);
    const id = setTimeout(() => {
      timers.delete(key);
      if (host.isCurrentGen(gen)) host.sendTimer(key);
    }, ms);
    timers.set(key, id);
  }

  function cancelTimer(key) {
    const id = timers.get(key);
    if (id !== undefined) { clearTimeout(id); timers.delete(key); }
  }

  function navigate(url, replace) {
    router().go(url, replace);
    host.sendRoute(whole(read(url)));
  }

  function stopAll() {
    for (const set of fetches.values()) {
      for (const ac of set) ac.abort();
    }
    fetches.clear();
    for (const es of streams.values()) es.close();
    streams.clear();
    for (const id of timers.values()) clearTimeout(id);
    timers.clear();
    setRouteSub(false);
    setShortcuts([], 0);
  }

  return { runFetch, abortFetch, openSse, closeSse, setTimer, cancelTimer, navigate, setRouteSub, setShortcuts, stopAll, te };
}