// The host port `browser` (`web.browser`): what a page asks of the browser itself. Load it before the runtime.
{
  // Read in the same browser task, before the screen is laid out without it: a `Response` takes one more.
  const text = (body, status = 200) => ({ status, arrayBuffer: async () => new TextEncoder().encode(body).buffer });
  const json = (body) => text(JSON.stringify(body));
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
  // A zone's changes take a hundred dates to find, and a page asks for the time often: found once for each span.
  const zones = new Map();
  function clock(asked, from, to) {
    const here = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", now = Date.now(), day = 86400000, today = Math.floor(now / day) * day;
    const key = [asked, here, from || today - 370 * day, to || today + 731 * day];
    let found = zones.get(`${key}`);
    if (!found) zones.set(`${key}`, (found = zoneOf(...key)));
    return { ...found, now, hidden: document.hidden };
  }
  function zoneOf(asked, here, at, end) {
    const day = 86400000;
    let zone = asked || here;
    try { offset(zone, 0); } catch { zone = here; }
    let last = offset(zone, at);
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
    return { zone, here, hour12: !!Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12, month_first: monthFirst(), shifts };
  }

  const DAYS = [undefined, "short", "long"], YEAR = 2023; // 1 January 2023 is a Sunday.
  // What stands between the digits, and how they are grouped.
  function digits(f, ten) {
    const parts = f.formatToParts(-123456789), of = (type) => parts.find((p) => p.type === type)?.value;
    const whole = parts.filter((p) => p.type === "integer").map((p) => [...p.value].length);
    const least = [4, 5, 6].find((n) => f.formatToParts(10 ** (n - 1)).some((p) => p.type === "group"));
    const tenth = f.formatToParts(0.5).find((p) => p.type === "decimal")?.value;
    return { ten, point: tenth ?? ".", comma: of("group") ?? "", minus: around(f, -1)[0], first: whole.at(-1), rest: whole.at(-2) ?? 3, least: least ?? 99 };
  }
  // What stands before the first digit of `n` and after the last.
  function around(f, n) {
    const parts = f.formatToParts(n), number = (p) => p.type === "integer" || p.type === "fraction";
    const text = (some) => some.map((p) => p.value).join("");
    return [text(parts.slice(0, parts.findIndex(number))), text(parts.slice(parts.findLastIndex(number) + 1))];
  }
  // How a time of day is written, and how it stands beside a date.
  function times(lang, plain, list) {
    const show = (o, h = 9) => new Intl.DateTimeFormat(lang, { calendar: "gregory", timeZone: "UTC", ...o }).formatToParts(Date.UTC(YEAR, 1, 3, h, 5, 7));
    const time = { hour: "numeric", minute: "2-digit" }, full = { hour: "numeric", minute: "numeric", second: "numeric" }, date = { year: "numeric", month: "numeric", day: "numeric" };
    const one = (n, name) => (v) => (plain.format(n) === v ? `{${name}}` : `{${name}${name}}`);
    const put = { year: () => "{y}", month: one(2, "n"), day: one(3, "d"), hour: () => "{h}", minute: () => "{i}", second: () => "{s}", dayPeriod: () => "{p}" };
    const text = (parts, by = put) => parts.map((p) => by[p.type]?.(p.value) ?? p.value).join("");
    const words = (o) => show(o).map((p) => p.value).join("");
    const beside = (month, weekday) => {
      const date = { weekday, month, day: "numeric" }, both = words({ ...date, ...time }).replace(words(date), "{D}").replace(words(time), "{T}");
      return both.includes("{D}") && both.includes("{T}") ? both : "{D}, {T}";
    };
    const day = [...Array(24).keys()], said = (type, o) => day.map((h) => show(o, h).find((p) => p.type === type)?.value ?? "");
    const medium = { dateStyle: "medium", timeStyle: "short" }, hours = said("hour", time);
    const beside_medium = { ...put, hour: (v) => (v === hours[9] ? "{h}" : "{hh}"), month: (v) => (/\p{L}/u.test(v) ? "{m}" : put.month(v)) };
    const months = [...Array(12).keys()].map((m) => new Intl.DateTimeFormat(lang, { calendar: "gregory", timeZone: "UTC", ...medium }).formatToParts(Date.UTC(YEAR, m, 3)).find((p) => p.type === "month")?.value ?? "");
    return { medium: text(show(medium), beside_medium), months: list(months), day: text(show(date)), minutes: text(show(time)), seconds: text(show(full)), stamp: text(show({ ...date, ...full })), beside: ["numeric", "short", "long"].flatMap((m) => [beside(m), beside(m, "long")]), hours, timed: said("hour", full), padded: said("hour", { ...time, hour: "2-digit" }), periods: said("dayPeriod", time) };
  }
  function locale(asked, currency) {
    let lang = asked || navigator.language || "en-US";
    try { new Intl.Locale(lang); } catch { lang = navigator.language || "en-US"; }
    const plain = new Intl.NumberFormat(lang, { useGrouping: false }), ten = [...Array(10).keys()].map((n) => plain.format(n));
    let money;
    try { money = new Intl.NumberFormat(lang, { style: "currency", currency }); } catch { money = new Intl.NumberFormat(lang, { style: "currency", currency: "USD" }); }
    const names = [], known = new Map();
    const list = (all) => {
      const key = all.join("\n");
      if (!known.has(key)) known.set(key, names.push(all) - 1);
      return known.get(key);
    };
    const days = [];
    for (const weekday of DAYS) for (const day of [undefined, "numeric"]) for (const month of DAYS) for (const year of [undefined, "numeric"]) {
      if (!weekday && !day && !month && !year) { days.push({ text: "", weekdays: -1, months: -1 }); continue; }
      const f = new Intl.DateTimeFormat(lang, { calendar: "gregory", timeZone: "UTC", weekday, day, month, year });
      const said = (m, d) => f.formatToParts(Date.UTC(YEAR, m, d)), one = (parts, type) => parts.find((p) => p.type === type)?.value ?? "";
      days.push({
        text: said(0, 1).map((p) => ({ weekday: "{w}", day: plain.format(1) === p.value ? "{d}" : "{dd}", month: "{m}", year: "{y}" })[p.type] ?? p.value).join(""),
        weekdays: weekday ? list([1, 2, 3, 4, 5, 6, 7].map((d) => one(said(0, d), "weekday"))) : -1,
        months: month ? list([...Array(12).keys()].map((m) => one(said(m, 1), "month"))) : -1,
      });
    }
    const [before, after] = around(money, 1), [minus_before, minus_after] = around(money, -1);
    const western = ten.join("") === "0123456789" ? [] : ten;
    return {
      lang, country: new Intl.Locale(lang).maximize().region ?? "", numbers: digits(new Intl.NumberFormat(lang), western),
      money: { digits: digits(money, western), places: money.resolvedOptions().maximumFractionDigits, before, after, minus_before, minus_after }, days, names, times: times(lang, plain, list),
    };
  }

  async function copy(value) {
    try { await navigator.clipboard.writeText(value); return true; } catch { /* the older way */ }
    // All but the open modal dialog is inert, so the text has to be in there to be selected.
    const had = document.activeElement, box = document.createElement("textarea");
    box.value = value;
    box.style.cssText = "position:fixed;opacity:0";
    ([...document.querySelectorAll("dialog:modal")].at(-1) ?? document.body).append(box);
    box.select();
    try { return document.activeElement === box && document.execCommand("copy"); } finally { box.remove(); had?.focus?.({ preventScroll: true }); }
  }
  /** An iPhone has no `vibrate`, but ticks when a switch is pressed by its label. */
  let tick;
  function buzz(ms) {
    if (navigator.vibrate) { navigator.vibrate(ms); return; }
    if (!tick) {
      tick = document.createElement("label");
      tick.ariaHidden = "true";
      tick.style.cssText = "position:fixed;left:-100px;top:0;opacity:0;pointer-events:none";
      tick.innerHTML = '<input type="checkbox" switch tabindex="-1">';
      document.body.append(tick);
    }
    tick.click();
  }
  function save(name, type, value) {
    const url = URL.createObjectURL(new Blob([value], { type })), link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // A browser opens a tab only at the press itself, so the page for it is here before, and the button names it.
  const pages = new Map(), openers = new Map(); // name -> its text; name -> the streams that hear how it went
  addEventListener("click", (e) => {
    const name = e.target.closest?.("[data-opens]")?.dataset.opens, page = pages.get(name);
    if (page === undefined || e.defaultPrevented) return;
    const tab = open("", "_blank");
    let ok = !!tab;
    try { if (tab) { tab.opener = null; tab.document.open(); tab.document.write(page); tab.document.close(); } } catch { ok = false; tab.close(); }
    for (const stream of openers.get(name) ?? []) stream.dispatchEvent(new MessageEvent("opened", { data: String(ok) }));
  });
  // A button that opens a file field: a browser lets a page do that only at the press itself.
  addEventListener("click", (e) => {
    const key = e.target.closest?.("[data-picks]");
    if (key && !e.defaultPrevented) document.getElementById(key.dataset.picks)?.click();
  });
  // What a person gave the page, by the address that shows it.
  const files = new Map();
  const keep = (f) => { const at = URL.createObjectURL(f); files.set(at, f); return { at, name: f.name, kind: f.type, bytes: f.size }; };
  const letGo = (at) => { if (files.delete(at)) URL.revokeObjectURL(at); };
  const given = (el, stream, q) => {
    const take = (e) => {
      const from = e.type === "change" ? e.target : e.clipboardData, all = [...(from?.files ?? [])].filter((f) => f.type.startsWith(q.get("kind")));
      if (e.type === "change" && e.target instanceof HTMLInputElement && e.target.type === "file") e.target.value = "";
      if (e.type === "paste" && all.length) e.preventDefault();
      if (all.length) stream.dispatchEvent(new MessageEvent("files", { data: JSON.stringify(all.map(keep)) }));
    };
    for (const type of ["change", "paste"]) el.addEventListener(type, take);
    return () => { for (const type of ["change", "paste"]) el.removeEventListener(type, take); };
  };
  async function shrink(at, side, most) {
    const f = files.get(at), pic = await createImageBitmap(f), long = Math.max(pic.width, pic.height);
    if (f.size <= most && long <= side && /^image\/(png|jpeg|webp|gif)$/.test(f.type)) { pic.close(); return { at, name: f.name, kind: f.type, bytes: f.size }; }
    const to = document.createElement("canvas");
    try {
      for (let edge = Math.min(long, Math.floor(side)); edge >= 1; edge = Math.floor(edge * 0.75)) {
        to.width = Math.max(1, Math.round(pic.width * edge / long));
        to.height = Math.max(1, Math.round(pic.height * edge / long));
        to.getContext("2d").drawImage(pic, 0, 0, to.width, to.height);
        const made = await new Promise((ok) => to.toBlob(ok, "image/jpeg", 0.86));
        if (!made) break;
        if (made.size > most) continue;
        const fitted = keep(new File([made], `${f.name.replace(/\.[^.]*$/, "")}.jpg`, { type: made.type }));
        letGo(at);
        return fitted;
      }
      throw new Error("Picture cannot fit");
    } finally { pic.close(); }
  }

  // What stands at each of these points of the window, from the front to the back.
  const under = (at) => at.split(";").flatMap((p, point) => document.elementsFromPoint(...p.split(",").map(Number)).map((el) => ({
    point, tag: el.localName, at: el.closest("[data-at]")?.dataset.at ?? "", text: (el.textContent ?? "").slice(0, 4000).replace(/\s+/g, " ").trim().slice(0, 400), leaf: !el.childElementCount,
  })));

  const box = measured("box", (el) => ({ width: el.clientWidth, height: el.clientHeight, full_width: el.scrollWidth, full_height: el.scrollHeight }));
  const places = measured("places", (el) => {
    const from = el.getBoundingClientRect();
    return [...el.querySelectorAll("[data-at]")].map((one) => {
      const r = one.getBoundingClientRect();
      return { name: one.dataset.at, x: r.left - from.left, y: r.top - from.top, width: r.width, height: r.height };
    });
  });
  function measured(name, measure) { return (el, stream) => {
    let last = "";
    const tell = () => {
      const now = JSON.stringify(measure(el));
      if (now !== last) stream.dispatchEvent(new MessageEvent(name, { data: (last = now) }));
    };
    // What is drawn from a size may change it again, which the browser calls an error in the same frame.
    let frame = 0;
    const size = new ResizeObserver(() => { frame ||= requestAnimationFrame(() => { frame = 0; tell(); }); }), inside = new MutationObserver(tell);
    size.observe(el);
    inside.observe(el, { childList: true, characterData: true, subtree: true, attributeFilter: ["data-at"] });
    // A typeface that comes late changes how wide the words are, and the element itself may stay as it is.
    document.fonts?.addEventListener("loadingdone", tell);
    tell();
    return () => { cancelAnimationFrame(frame); size.disconnect(); inside.disconnect(); document.fonts?.removeEventListener("loadingdone", tell); };
  }; }

  // A press belongs to the element until it ends, wherever the pointer goes. What can be pressed inside it keeps its own,
  // or with `keys` only until the pointer moves. With `hold` a finger must rest that long first, and until then it scrolls.
  function track(el, stream, q) {
    const held = new Map(), moved = new Map(), early = new Map(), pen = q.get("pen"), hold = +(q.get("hold") ?? 0), keys = q.get("keys"), near = 9;
    let frame = 0;
    const spot = (e, r) => ({ x: e.clientX - r.left, y: e.clientY - r.top, pressure: e.pressure }), place = (e) => ({ x: e.clientX, y: e.clientY });
    const tell = (step, id, points) => {
      const { kind, button, contact, from, at } = held.get(id), { width, height } = el.getBoundingClientRect();
      const on = document.elementsFromPoint(at.x, at.y).map((one) => one.closest("[data-drop]")).find(Boolean), r = on?.getBoundingClientRect();
      const over = on ? { over: on.dataset.drop, over_x: at.x - r.left, over_y: at.y - r.top } : {};
      stream.dispatchEvent(new MessageEvent("track", { data: JSON.stringify({ step, id, kind, button, contact, width, height, points, moved_x: at.x - from.x, moved_y: at.y - from.y, ...over }) }));
    };
    const flush = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      for (const [id, points] of moved) tell("Move", id, points);
      moved.clear();
    };
    const inside = (e) => { const inner = e.target.closest("a, button, input, label, select, textarea"); return inner && inner !== el && el.contains(inner); };
    const down = (e) => {
      const key = inside(e), rests = hold > 0 && e.pointerType !== "mouse";
      if ((key && !keys) || (pen && e.pointerType !== "pen")) return;
      if (pen) e.preventDefault();
      if (!key && !rests) { begin(e); return; }
      // Until the drag begins the button keeps its click, so release can land outside el.
      addEventListener("pointerup", released, true);
      addEventListener("pointercancel", released, true);
      early.set(e.pointerId, { e, key, rests, timer: rests ? setTimeout(() => { drop(e.pointerId); begin(e); }, hold) : 0 });
    };
    const released = (e) => drop(e.pointerId);
    const drop = (id) => {
      clearTimeout(early.get(id)?.timer);
      if (early.delete(id) && !early.size) {
        removeEventListener("pointerup", released, true);
        removeEventListener("pointercancel", released, true);
      }
    };
    const begin = (e, key) => {
      flush();
      held.set(e.pointerId, { key, kind: e.pointerType, button: e.button, contact: Math.max(e.width, e.height) || 0, from: place(e), at: place(e) });
      try { el.setPointerCapture(e.pointerId); } catch { /* it has ended already */ }
      tell("Down", e.pointerId, [spot(e, el.getBoundingClientRect())]);
    };
    // One message for each frame, with every point since the last.
    const move = (e) => {
      const one = early.get(e.pointerId);
      if (one && Math.hypot(e.clientX - one.e.clientX, e.clientY - one.e.clientY) > near) { drop(e.pointerId); if (!one.rests) begin(one.e, true); }
      if (!held.has(e.pointerId)) return;
      held.get(e.pointerId).at = place(e);
      const r = el.getBoundingClientRect(), all = e.getCoalescedEvents?.() ?? [], points = (all.length ? all : [e]).map((one) => spot(one, r));
      moved.set(e.pointerId, [...(moved.get(e.pointerId) ?? []), ...points]);
      frame ||= requestAnimationFrame(flush);
    };
    const hush = (e) => { e.stopPropagation(); e.preventDefault(); };
    const end = (step) => (e) => {
      // What was pressed inside loses a finger that the element takes over.
      if (e.type === "lostpointercapture" && e.target !== el) return;
      drop(e.pointerId);
      if (!held.has(e.pointerId)) return;
      flush();
      // The button that a drag began on is not pressed by it.
      if (held.get(e.pointerId).key) { addEventListener("click", hush, true); setTimeout(() => removeEventListener("click", hush, true)); }
      if (step === "Up") held.get(e.pointerId).at = place(e);
      tell(step, e.pointerId, step === "Up" ? [spot(e, el.getBoundingClientRect())] : []);
      held.delete(e.pointerId);
    };
    const on = { pointerdown: down, pointermove: move, pointerup: end("Up"), pointercancel: end("Cancel"), lostpointercapture: end("Cancel") };
    for (const type in on) el.addEventListener(type, on[type]);
    // Where a finger scrolls, a pen would too.
    const write = (e) => { if (e.touches[0]?.touchType === "stylus" && !inside(e)) e.preventDefault(); };
    if (pen) el.addEventListener("touchstart", write, { passive: false });
    const still = (e) => { if (held.size && e.cancelable) e.preventDefault(); };
    if (hold) el.addEventListener("touchmove", still, { passive: false });
    return () => {
      flush();
      for (const id of [...early.keys()]) drop(id);
      el.removeEventListener("touchmove", still);
      el.removeEventListener("touchstart", write);
      for (const id of held.keys()) tell("Cancel", id, []);
      for (const type in on) el.removeEventListener(type, on[type]);
    };
  }

  // While a pointer is down the selection is still being made.
  function selection(el, stream) {
    let pressed = false, last = "";
    const tell = () => {
      const s = getSelection(), range = s?.rangeCount && !s.isCollapsed ? s.getRangeAt(0) : null, top = range?.commonAncestorContainer;
      const on = top && el.contains(top) ? range.getBoundingClientRect() : null;
      const now = JSON.stringify(on ? { text: s.toString(), at: (top.closest ? top : top.parentElement).closest("[data-at]")?.dataset.at ?? "", x: on.left, y: on.top, width: on.width, height: on.height } : {});
      if (now !== last && (last || on)) stream.dispatchEvent(new MessageEvent("selection", { data: now }));
      last = now;
    };
    const down = () => { pressed = true; }, up = () => { pressed = false; tell(); }, change = () => { if (!pressed) tell(); };
    const on = { pointerdown: down, pointerup: up, pointercancel: up, selectionchange: change };
    for (const type in on) document.addEventListener(type, on[type], true);
    return () => { for (const type in on) document.removeEventListener(type, on[type], true); };
  }

  // A press takes the mouse, and then it turns the view and has no place; Escape gives it back.
  function look(el, stream, q) {
    let refused = false;
    const held = () => document.pointerLockElement === el, tell = (dx = 0, dy = 0) => stream.dispatchEvent(new MessageEvent("look", { data: JSON.stringify({ held: held(), refused, dx, dy }) }));
    const no = () => { refused = true; tell(); };
    const down = (e) => {
      if (e.pointerType !== "mouse" || held() || refused || e.target.closest("a, button, input, label, select, textarea")) return;
      try { el.requestPointerLock()?.catch?.(no); } catch { no(); }
    };
    const move = (e) => { if (held() && e.pointerType === "mouse") tell(e.movementX, e.movementY); };
    const change = () => tell();
    if (q.get("on") !== "true") { if (held()) document.exitPointerLock(); return () => {}; }
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    document.addEventListener("pointerlockchange", change);
    document.addEventListener("pointerlockerror", no);
    return () => {
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      document.removeEventListener("pointerlockchange", change);
      document.removeEventListener("pointerlockerror", no);
      if (held()) document.exitPointerLock();
    };
  }

  // A picture says its size once; sound and film say where they are, each frame while they play.
  function media(el, stream) {
    let last = "", frame = 0;
    const on = ["load", "error", "loadedmetadata", "durationchange", "play", "playing", "pause", "waiting", "seeking", "seeked", "ended", "volumechange", "ratechange"];
    const tell = () => {
      const now = JSON.stringify({
        width: el.naturalWidth || el.videoWidth || 0, height: el.naturalHeight || el.videoHeight || 0, at: el.currentTime ?? 0, long: Number.isFinite(el.duration) ? el.duration : 0,
        playing: el.paused === false, ended: !!el.ended, muted: !!el.muted, failed: !!el.error || (el.complete === true && !!el.currentSrc && !el.naturalWidth),
      });
      if (now !== last) stream.dispatchEvent(new MessageEvent("media", { data: (last = now) }));
      cancelAnimationFrame(frame);
      if (el.paused === false) frame = requestAnimationFrame(tell);
    };
    for (const type of on) el.addEventListener(type, tell);
    tell();
    return () => { cancelAnimationFrame(frame); for (const type of on) el.removeEventListener(type, tell); };
  }

  // The browser stops listening after a silence; the page goes on until it says so.
  function dictate(stream) {
    const Speech = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
    let wanted = true, ear;
    const tell = (step, text = "") => stream.dispatchEvent(new MessageEvent("dictation", { data: JSON.stringify({ step, text }) }));
    const fail = (step) => { wanted = false; tell(step); };
    const start = () => { try { ear.start(); } catch { fail("Blocked"); } };
    queueMicrotask(() => {
      if (!wanted) return;
      if (!Speech) return fail("Blocked");
      ear = Object.assign(new Speech(), { continuous: true, interimResults: true, lang: navigator.language || "en-US" });
      ear.onaudiostart = () => tell("Open");
      ear.onresult = (e) => {
        const coming = [];
        for (const one of [...e.results].slice(e.resultIndex)) {
          const said = one[0].transcript.trim();
          if (one.isFinal) tell("Said", said); else coming.push(said);
        }
        tell("Coming", coming.join(" ").trim());
      };
      ear.onerror = (e) => { if (wanted && e.error !== "no-speech" && e.error !== "aborted") fail(e.error === "network" ? "Offline" : "Blocked"); };
      ear.onend = () => { if (wanted) { tell("Coming"); start(); } };
      start();
    });
    return () => { wanted = false; ear?.abort(); };
  }

  // The browser may take a canvas's place on the graphics chip away, and gives an empty one back.
  function fresh(el, stream) {
    const tell = () => stream.dispatchEvent(new MessageEvent("fresh", { data: "" }));
    el.addEventListener("webglcontextrestored", tell);
    return () => el.removeEventListener("webglcontextrestored", tell);
  }

  function sight(el, stream, q) {
    const look = new IntersectionObserver((seen) => stream.dispatchEvent(new MessageEvent("sight", { data: String(seen.at(-1).isIntersecting) })), { threshold: +q.get("share") || 0 });
    look.observe(el);
    return () => look.disconnect();
  }

  // Where each thing stood after the last patch is where it slides from after this one, before the browser paints.
  function slide(el, _, q) {
    const ready = performance.now() + +q.get("after");
    let was = new Map();
    const look = () => {
      const base = el.getBoundingClientRect(), now = new Map();
      const still = performance.now() < ready || matchMedia("(prefers-reduced-motion: reduce)").matches;
      for (const one of el.querySelectorAll("[data-slide]")) {
        const r = one.getBoundingClientRect(), at = { x: r.left - base.left, y: r.top - base.top, lane: one.dataset.lane }, before = was.get(one.dataset.slide);
        now.set(one.dataset.slide, at);
        if (still) continue;
        if (!before) one.animate([{ opacity: 0, transform: "scale(.98)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: "ease-out" });
        else if (before.lane !== at.lane) one.animate([{ transform: `translate(${before.x - at.x}px, ${before.y - at.y}px)` }, { transform: "none" }], { duration: 400, easing: "cubic-bezier(.2,.7,.2,1)" });
      }
      was = now;
    };
    const inside = new MutationObserver(look);
    inside.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-slide", "data-lane"] });
    look();
    return () => inside.disconnect();
  }

  (globalThis.__bwPorts ??= {}).browser = {
    file: (at) => files.get(at),
    async fetch(path, { method, body }) {
      const { pathname, searchParams: q } = new URL(path, "port:/");
      const [, what, name] = pathname.split("/").map(decodeURIComponent);
      if (what === "clock") return json(clock(q.get("zone"), +q.get("from"), +q.get("to")));
      if (what === "locale") return json(locale(q.get("lang"), q.get("currency")));
      if (what === "zones") return json([...new Set([...(Intl.supportedValuesOf?.("timeZone") ?? []), "UTC"])].sort());
      if (what === "origin") return text(location.origin);
      if (what === "back") { globalThis.__bwRouter?.back ? __bwRouter.back() : history.back(); return text(""); }
      if (what === "top") { scrollTo({ top: 0, behavior: "instant" }); return text(""); }
      if (what === "into" || what === "along") {
        // The patch that brings the element may not be on the page yet.
        let el;
        for (let n = 0; n < 30 && !(el = document.getElementById(name)); n++) await new Promise(requestAnimationFrame);
        if (what === "along") {
          let row = el?.parentElement;
          while (row && !(row.scrollWidth > row.clientWidth && /auto|scroll|hidden/.test(getComputedStyle(row).overflowX))) row = row.parentElement;
          if (row && row !== document.documentElement && row !== document.body) row.scrollLeft += el.getBoundingClientRect().left - row.getBoundingClientRect().left - row.clientLeft - q.get("px");
          return text("", el ? 200 : 404);
        }
        const smooth = q.get("smooth") === "true" && !matchMedia("(prefers-reduced-motion: reduce)").matches;
        el?.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: q.get("block") });
        return text("", el ? 200 : 404);
      }
      if (what === "show" || what === "hide" || what === "select") {
        const el = document.getElementById(name);
        if (what === "select") el?.select?.();
        else if (el?.open === (what === "hide")) what === "show" ? el.showModal() : el.close();
        return text("", el ? 200 : 404);
      }
      if (what === "play") {
        try { await document.getElementById(name).play(); return text(""); } catch { return text("", 403); }
      }
      if (what === "pause" || what === "seek") {
        const el = document.getElementById(name);
        if (what === "pause") el?.pause?.(); else if (el) el.currentTime = +q.get("at");
        return text("", el ? 200 : 404);
      }
      if (what === "buzz") { buzz(q.get("ms").split(",").map(Number)); return text(""); }
      if (what === "graphics") {
        const gl = document.createElement("canvas").getContext("webgl2");
        gl?.getExtension("WEBGL_lose_context")?.loseContext();
        return text("", gl ? 200 : 404);
      }
      if (what === "aloud") { if (navigator.audioSession) navigator.audioSession.type = "playback"; return text(""); }
      if (what === "mark") {
        const value = words(body);
        if (value) document.documentElement.setAttribute(`data-${q.get("name")}`, value); else document.documentElement.removeAttribute(`data-${q.get("name")}`);
        return text("");
      }
      if (what === "unselect") { getSelection()?.removeAllRanges(); return text(""); }
      if (what === "under") return json(under(q.get("at")));
      if (what === "let-go") { letGo(words(body)); return text(""); }
      if (what === "shrink") {
        try { return json(await shrink(words(body), +q.get("side"), +q.get("most"))); } catch { return text("", 422); }
      }
      if (what === "height") {
        await new Promise(requestAnimationFrame); // the patch with its text
        const el = document.getElementById(name);
        if (el) { el.style.height = "auto"; el.style.height = `${Math.min(+q.get("most"), el.scrollHeight)}px`; }
        return text("", el ? 200 : 404);
      }
      if (what === "page") { pages.set(name, words(body)); return text(""); }
      if (what === "element") {
        const el = document.getElementById(name), r = el?.getBoundingClientRect();
        return el ? text(JSON.stringify({ x: r.left, y: r.top, width: r.width, height: r.height, text: el.textContent })) : text("", 404);
      }
      if (what === "widths") {
        const all = JSON.parse(words(body)), ctx = document.createElement("canvas").getContext("2d");
        await document.fonts.load(q.get("font"), all.join("")).catch(() => {});
        ctx.font = q.get("font");
        return text(JSON.stringify(all.map((one) => ctx.measureText(one).width)));
      }
      if (what === "pixels") {
        const el = document.getElementById(name), slot = q.get("slot"), from = slot === null ? el : globalThis.__bw_caps?.canvas2d?.slot(el, +slot);
        if (!from) return text("", 404);
        try { const px = from.getContext("2d").getImageData(...["x", "y", "w", "h"].map((k) => +q.get(k))).data; return { status: 200, arrayBuffer: async () => px.buffer }; } catch { return text("", 403); }
      }
      if (what === "picture") {
        const el = document.getElementById(name);
        try { return text(el.toDataURL(q.get("type"), +q.get("quality"))); } catch { return text("", el ? 403 : 404); }
      }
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
      const { pathname, searchParams: q } = new URL(path, "port:/");
      if (pathname.startsWith("/near/") || pathname === "/foot") {
        // The foot stands after all that the page draws.
        const foot = pathname === "/foot" && document.createElement("i");
        if (foot) { foot.ariaHidden = "true"; foot.style.cssText = "display:block;height:1px;margin-top:-1px;visibility:hidden"; document.body.append(foot); }
        const look = new IntersectionObserver((seen) => {
          if (seen.some((x) => x.isIntersecting)) stream.dispatchEvent(new MessageEvent("near", { data: "" }));
        }, { rootMargin: `${q.get("px") || 0}px 0px` });
        // The patch that brings the element may not be on the page yet.
        let wait;
        const find = () => {
          const el = foot || document.getElementById(decodeURIComponent(pathname.slice(6)));
          if (el) look.observe(el); else wait = requestAnimationFrame(find);
        };
        find();
        stream.close = () => { cancelAnimationFrame(wait); look.disconnect(); if (foot) foot.remove(); };
        return stream;
      }
      if (pathname === "/away") {
        const tell = () => stream.dispatchEvent(new MessageEvent("away", { data: "" }));
        addEventListener("blur", tell);
        stream.close = () => removeEventListener("blur", tell);
        return stream;
      }
      if (pathname === "/still") {
        const calm = matchMedia("(prefers-reduced-motion: reduce)"), root = document.documentElement;
        let last;
        const tell = () => { const now = calm.matches || root.hasAttribute("data-still"); if (now !== last) stream.dispatchEvent(new MessageEvent("still", { data: String((last = now)) })); };
        const set = new MutationObserver(tell);
        set.observe(root, { attributes: true, attributeFilter: ["data-still"] });
        calm.addEventListener("change", tell);
        queueMicrotask(tell);
        stream.close = () => { set.disconnect(); calm.removeEventListener("change", tell); };
        return stream;
      }
      if (pathname.startsWith("/opened/")) {
        const name = decodeURIComponent(pathname.slice(8)), all = openers.get(name) ?? new Set();
        openers.set(name, all.add(stream));
        stream.close = () => all.delete(stream);
        return stream;
      }
      if (pathname === "/scroll") {
        let last = "", frame = 0;
        const d = document.documentElement;
        const tell = () => {
          frame = 0;
          const now = JSON.stringify({ x: scrollX, y: scrollY, full_width: d.scrollWidth, full_height: d.scrollHeight });
          if (now !== last) stream.dispatchEvent(new MessageEvent("scroll", { data: (last = now) }));
        };
        const soon = () => { frame ||= requestAnimationFrame(tell); }, size = new ResizeObserver(soon);
        addEventListener("scroll", soon, { passive: true });
        size.observe(document.body);
        queueMicrotask(tell);
        stream.close = () => { cancelAnimationFrame(frame); removeEventListener("scroll", soon); size.disconnect(); };
        return stream;
      }
      if (pathname === "/sound") {
        const tell = () => stream.dispatchEvent(new MessageEvent("sound", { data: JSON.stringify(window.__bw_caps?.audio?.now?.() ?? {}) }));
        const timer = setInterval(tell, Math.max(16, +q.get("every") || 250));
        queueMicrotask(tell);
        stream.close = () => clearInterval(timer);
        return stream;
      }
      if (pathname === "/dictation") { stream.close = dictate(stream); return stream; }
      const watch = { box, files: given, places, selection, slide, track, look, media, sight, fresh }[pathname.split("/")[1]];
      if (watch) {
        const id = decodeURIComponent(pathname.slice(pathname.indexOf("/", 1) + 1));
        // The element comes with a later patch, and another one may take its place.
        let el, stop = () => {};
        const find = () => {
          const now = document.getElementById(id);
          if (now === el) return;
          stop();
          stop = (el = now) ? watch(el, stream, q) : () => {};
        };
        const page = new MutationObserver(find);
        page.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["id"] });
        queueMicrotask(find);
        stream.close = () => { page.disconnect(); stop(); };
        return stream;
      }
      if (path !== "/screen") { stream.close = () => {}; return stream; }
      let last = "", asked = false;
      const tell = () => {
        asked = false;
        const now = JSON.stringify({ width: document.documentElement.clientWidth, height: innerHeight, touch: matchMedia("(pointer: coarse)").matches, driven: !!navigator.webdriver });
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
