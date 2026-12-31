// The host port `browser` (`web.browser`): what a page asks of the browser itself. Load it before the runtime.
{
  const text = (body, status = 200) => new Response(body, { status });
  const json = (body) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  const words = (body) => (body ? new TextDecoder().decode(body) : "");

  // A frame without an origin has no storage: there, what is kept lasts as long as the page.
  let store;
  try { store = window.localStorage; } catch { /* no origin */ }
  if (!store) {
    const held = new Map();
    store = { getItem: (k) => held.get(k) ?? null, setItem: (k, v) => held.set(k, v), removeItem: (k) => held.delete(k) };
  }

  const formats = new Map();
  // How far `zone` is ahead of UTC at `at`, in minutes.
  function offset(zone, at) {
    let f = formats.get(zone);
    if (!f) formats.set(zone, (f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })));
    const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, +x.value]));
    return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - at) / 60000);
  }
  function monthFirst() {
    const order = new Intl.DateTimeFormat(undefined, { month: "long", day: "numeric" }).formatToParts(0).map((p) => p.type);
    return order.indexOf("month") < order.indexOf("day");
  }
  function clock(asked, from, to) {
    const here = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    let zone = asked || here;
    try { offset(zone, 0); } catch { zone = here; }
    const now = Date.now(), day = 86400000, end = to || now + 730 * day;
    let at = from || now - 370 * day, last = offset(zone, at);
    const shifts = [{ from: at, minutes: last }];
    // No zone changes twice within ten days.
    while (at < end) {
      const next = at + 10 * day, then = offset(zone, next);
      if (then !== last) {
        let lo = at, hi = next;
        while (hi - lo > 60000) { const mid = Math.floor((lo + hi) / 120000) * 60000; if (offset(zone, mid) === last) lo = mid; else hi = mid; }
        shifts.push({ from: hi, minutes: then });
        last = then;
      }
      at = next;
    }
    return { zone, here, now, hour12: !!Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12, month_first: monthFirst(), shifts };
  }

  async function copy(value) {
    try { await navigator.clipboard.writeText(value); return true; } catch { /* the older way */ }
    const box = document.createElement("textarea");
    box.value = value;
    box.style.cssText = "position:fixed;opacity:0";
    document.body.append(box);
    box.select();
    try { return document.execCommand("copy"); } finally { box.remove(); }
  }
  function save(name, type, value) {
    const url = URL.createObjectURL(new Blob([value], { type })), link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  (globalThis.__bwPorts ??= {}).browser = {
    async fetch(path, { method, body }) {
      const { pathname, searchParams: q } = new URL(path, "port:/");
      const [, what, name] = pathname.split("/").map(decodeURIComponent);
      if (what === "clock") return json(clock(q.get("zone"), +q.get("from"), +q.get("to")));
      if (what === "zones") return json([...new Set([...(Intl.supportedValuesOf?.("timeZone") ?? []), "UTC"])].sort());
      if (what === "origin") return text(location.origin);
      if (what === "top") { scrollTo({ top: 0, behavior: "instant" }); return text(""); }
      if (what === "copy") return text("", (await copy(words(body))) ? 200 : 403);
      if (what === "save") { save(name, q.get("type"), words(body)); return text(""); }
      if (what === "kept") {
        if (method === "PUT") store.setItem(name, words(body));
        else if (method === "DELETE") store.removeItem(name);
        else { const value = store.getItem(name); return text(value ?? "", value === null ? 404 : 200); }
        return text("");
      }
      return text("", 404);
    },
    events(path) {
      const stream = new EventTarget();
      if (path !== "/screen") { stream.close = () => {}; return stream; }
      let last = "", asked = false;
      const tell = () => {
        asked = false;
        const now = JSON.stringify({ width: document.documentElement.clientWidth, height: innerHeight });
        if (now !== last) stream.dispatchEvent(new MessageEvent("screen", { data: (last = now) }));
      };
      const soon = () => { if (!asked) { asked = true; requestAnimationFrame(tell); } };
      addEventListener("resize", soon);
      queueMicrotask(tell);
      stream.close = () => removeEventListener("resize", soon);
      return stream;
    },
  };
}
