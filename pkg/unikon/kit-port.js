// The host port `unikon`: answers `port:unikon/…` (host.blood, `Host.Kit`) from the kit that UniKon puts on an app's
// page. Inline it before the runtime: `web_build.solo(html, css, [kit_port, runtime], wasm)`.
{
  const kit = window.katagami;
  const changed = ["init", "change", "grew", "people", "me", "waiting", "look", "runs"];
  // Read in the same browser task, before the screen is laid out without it: a `Response` takes one more.
  const json = (body, status = 200) => ({ status, arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(body)).buffer });
  const answer = (a) => json({ ok: a.ok, id: a.record?.id, reason: a.reason, would_pass: a.wouldPass, file: a.file_id }, a.ok ? 200 : 422);

  // Resolves when `done()` is true. The kit says when anything it holds has changed.
  const until = (done) => new Promise((ok) => {
    if (done()) return ok();
    const offs = changed.map((name) => kit.on(name, () => { if (done()) { offs.forEach((off) => off()); ok(); } }));
  });

  // The kit hands out the values every look has, as they were when it last read them. An app's own sheet adds more
  // (`--k-magenta`) and may change them all with the look someone picks, and a canvas needs those too.
  function declared() {
    const out = {}, now = getComputedStyle(document.documentElement);
    const walk = (rules) => {
      for (const rule of rules) {
        for (const name of rule.style ?? []) if (name.startsWith("--k-")) out[name.slice(4)] ??= now.getPropertyValue(name).trim();
        if (rule.cssRules) walk(rule.cssRules);
      }
    };
    for (const sheet of document.styleSheets) try { walk(sheet.cssRules); } catch { /* another site's sheet cannot be read */ }
    return Object.fromEntries(Object.entries(out).filter(([, value]) => value));
  }

  // Moves of one kind sent in one go, as when many times are opened with one press, go to the host as one call.
  const waiting = new Map(); // `thing/move` -> [{ row, ok }]
  function move(thing, name, row) {
    const key = `${thing}/${name}`;
    return new Promise((ok) => {
      if (waiting.has(key)) return waiting.get(key).push({ row, ok });
      waiting.set(key, [{ row, ok }]);
      queueMicrotask(async () => {
        let asks = waiting.get(key);
        waiting.delete(key);
        // A move on its own is asked for as such: the kit then says a refusal in the words it has for it.
        const alone = asks.length > 1 ? null : row.id ? () => kit.move(thing, row.id, name, row.values) : name === "add" ? () => kit.add(thing, row.values) : null;
        if (alone) return asks[0].ok(answer(await alone().catch((e) => ({ ok: false, reason: String(e?.message ?? e) }))));
        while (asks.length) {
          const all = await kit.moveMany(thing, name, asks.map((a) => a.row)).catch((e) => ({ ok: false, reason: String(e?.message ?? e), results: [], notSent: [] }));
          const late = new Set(all.notSent);
          // Rows the call had no time to reach go again, unless it reached none.
          const again = late.size < asks.length ? asks.filter((_, i) => late.has(i)) : [];
          asks.forEach((a, i) => { if (!again.includes(a)) a.ok(answer(all.results[i] ?? { ok: false, reason: all.reason })); });
          asks = again;
        }
      });
    });
  }

  // The page starts inside `kit.ready`: the kit then knows the app, who looks and where they are, and covers the page until
  // the lists that its first drawing asks for have come and been drawn.
  let begun, near = 0; // `near`: questions on their way that the kit answers itself
  const inited = new Promise((ok) => { begun = ok; });
  const turn = () => new Promise((ok) => setTimeout(ok));
  if (kit) globalThis.__bwStart = (mount) => kit.ready(async () => {
    begun();
    await mount();
    do await turn(); while (near);
  });

  const at = (iso) => Date.parse(iso) || 0;
  const who = (p) => (p ? { id: p.id ?? "", name: kit.who(p) } : undefined);
  // A field without a value is left out, so that the page's struct has its own default there.
  const set = (fields) => Object.fromEntries(Object.entries(fields ?? {}).filter(([, value]) => value != null));
  const row = (thing) => (r) => ({
    id: r.id, place: r.place, fields: set(r.fields), can: r.can, moved: at(r.moved_at),
    title: r.title ?? "", created: at(r.created_at), by: who(r.made_by), moved_by: who(r.moved_by), via: r.moved_via ?? "", fresh: !!r.fresh,
    asked: !!r.asked, waiting: kit.waiting(thing, r.id),
  });
  // The kit asks UniKon for the moves of a record once `can` is asked about it, and tells of a change when they come. It
  // leaves out a record whose element is out of sight, and looks again only when it is asked again: here, when the page drew.
  // Growing a list changes its room, not its identity. Equal feeds share the same pending rows until the last closes.
  const active = new Map();
  const listKey = (thing, params) => JSON.stringify([thing, params.get("q"), params.get("id")]);
  const askFor = (r) => kit.can(r, "");
  const rowsOf = (thing, all, params) => {
    if (params.get("can")) {
      const pending = all.filter((r) => !r.asked);
      const list = active.get(listKey(thing, params));
      if (list) list.pending = pending;
      pending.forEach(askFor);
    }
    return all.map(row(thing));
  };
  new MutationObserver(() => {
    const retry = new Set();
    for (const list of active.values()) for (const r of list.pending) if (!r.asked) retry.add(r);
    retry.forEach(askFor);
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden", "open"] });
  const asked = (params) => JSON.parse(params.get("q") || "{}");

  // What the app calls its things, and all that is theirs: [["slot", "Slot"], ["slot/place/open", "Open"]].
  const labels = () => Object.entries(kit.things).flatMap(([thing, t]) => [
    [thing, kit.label(thing, "thing")], [`${thing}/things`, kit.label(thing, "things")], [`${thing}/add`, kit.label(thing, "add")],
    ...[["place", t.states], ["move", t.moves], ["field", t.fields]].flatMap(([kind, all]) => (all ?? []).map(({ name }) => [`${thing}/${kind}/${name}`, kit.label(thing, kind, name)])),
  ]);

  // An element with `data-reach="slot"` and `data-record` (and `data-near`, a short note on where it is) opens that record's moves on a long press, a right click or the
  // menu key, as the kit's own do. The window hears a press before the kit does.
  const reach = (e) => {
    const el = e.target.closest?.("[data-reach]");
    if (el) kit.reach(el, { thing: el.dataset.reach, record: el.dataset.record, near: el.dataset.near });
  };
  for (const type of ["pointerdown", "contextmenu", "keydown"]) window.addEventListener(type, reach, true);

  // How much of what one `<input type="file">` gave has gone: its id -> the streams that hear it.
  const hearing = new Map();
  const chosen = (id) => [...(document.getElementById(id)?.files ?? [])];
  async function put(id, files) {
    const all = files.reduce((n, f) => n + f.size, 0) || 1, answers = [];
    let before = 0;
    const tell = (n) => hearing.get(id)?.forEach((s) => s.dispatchEvent(new MessageEvent("sent", { data: String(Math.floor((100 * n) / all)) })));
    for (const file of files) {
      const a = await kit.upload(file, { onProgress: (sent) => tell(before + sent) });
      tell((before += file.size));
      answers.push({ ok: a.ok, reason: a.reason, file: a.file_id, name: file.name });
    }
    return answers;
  }

  // What reads each list that the page shows and that names no limit.
  const shown = new Set();

  const routes = {
    async list([thing], params) {
      const query = asked(params), id = params.get("id");
      if (id) {
        kit.record(thing, id);
        await until(() => !kit.coming(thing, { id }));
        const one = kit.record(thing, id);
        return json({ rows: rowsOf(thing, one ? [one] : [], params) });
      }
      kit.records(thing, query);
      const room = +params.get("room");
      await until(() => {
        if (kit.coming(thing, query)) return false;
        // The kit reads on a page at a time: at once from what it holds, or from the host, which answers later.
        for (let had = -1, n; (n = kit.records(thing, query).length) < room && kit.more(thing, query); had = n) {
          if (n === had) return false;
          kit.next(thing, query);
        }
        return true;
      });
      return json({ rows: rowsOf(thing, kit.records(thing, query), params), more: kit.more(thing, query) });
    },
    async count([thing], params) {
      const { places, where, find } = asked(params);
      const n = () => kit.count(thing, { places, where, find });
      await until(() => n() !== null);
      return json(n());
    },
    async history([thing, id]) {
      const h = await kit.history(thing, id);
      return json({ ...h, moves: (h.moves ?? []).map((m) => ({ ...m, at: at(m.at), by: (m.by ?? []).map(who) })) });
    },
    why: ([thing, id, name]) => json(kit.why(thing, kit.record(thing, id), name)),
    async simulate(_, __, request) {
      const a = await kit.simulate(request);
      return json(a.ok ? a.forecast : { reason: a.reason, would_pass: a.wouldPass }, a.ok ? 200 : 422);
    },
    run([thing, id]) {
      const r = kit.run(thing, id);
      return json(r && { ...r, started: at(r.started_at), ended: at(r.ended_at), heard: at(r.heard_at), numbers: r.numbers ?? null });
    },
    app: () => json({ name: kit.app.name, summary: kit.app.summary, people: kit.people, labels: labels(), tokens: Object.entries({ ...kit.look.tokens, ...declared() }).map(([k, v]) => [k, String(v)]) }),
    things: () => json(Object.entries(kit.things).map(([name, t]) => ({ name, ...t }))),
    open: async (_, __, url) => answer(await kit.open(url)),
    busy([on]) { kit.busy(on === "true"); return json({ ok: true }); },
    how() { kit.howItWorks(); return json({ ok: true }); },
    move: ([thing, id, name], _, values) => move(thing, name, { id, values }),
    add: ([thing, name], _, values) => move(thing, name, { values }),
    me: () => json({ me: { person: kit.me.id, name: kit.me.name, roles: [kit.me.role, ...(kit.me.holds ?? [])], link: `https://${kit.app.id}.unikon.app` } }),
    authorize: (_, __, { moves }) => json({ moves: moves.map((m) => ({ ok: m.id ? kit.can(kit.record(m.set, m.id), m.action) : kit.can(m.set, "add") })) }),
    async upload([id], _, file) { const [a] = await put(id, [file]); return json(a, a.ok ? 200 : 422); },
    async keep([name], _, url) {
      const [head, data] = url.split(","), type = head.slice(5).split(";")[0];
      const a = await kit.upload(new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], name, { type }));
      return json({ ok: a.ok, reason: a.reason, file: a.file_id }, a.ok ? 200 : 422);
    },
    async held(_, params, at) {
      const file = globalThis.__bwPorts.browser.file(at);
      if (!file) return json({ ok: false }, 422);
      const a = await kit.upload(file, { thing: params.get("thing") || undefined });
      return json({ ok: a.ok, reason: a.reason, file: a.file_id }, a.ok ? 200 : 422);
    },
    uploads: async ([id]) => json({ files: await put(id, chosen(id)) }),
  };

  (globalThis.__bwPorts ??= {}).unikon = {
    async fetch(path, { body, headers, signal }) {
      await inited;
      const { pathname, searchParams } = new URL(path, "port:/");
      const [, name, ...parts] = pathname.split("/").map(decodeURIComponent);
      const text = body instanceof Uint8Array ? new TextDecoder().decode(body) : "";
      const sent = !text ? body : headers["Content-Type"] === "application/json" ? JSON.parse(text) : text;
      const own = ["app", "me", "things"].includes(name);
      near += own;
      let reply;
      try { reply = await routes[name](parts, searchParams, sent); } finally { near -= own; }
      signal?.throwIfAborted();
      return reply;
    },
    // Everything the host sends is told as one "something moved": a list is read again from what the kit holds.
    events(path) {
      const stream = new EventTarget();
      if (path.startsWith("/shown/")) {
        const { pathname, searchParams } = new URL(path, "port:/"), query = asked(searchParams);
        const thing = pathname.slice(7), id = searchParams.get("id");
        const key = listKey(thing, searchParams);
        const list = searchParams.get("can") ? active.get(key) ?? { users: 0, pending: [] } : null;
        if (list) {
          list.users++;
          active.set(key, list);
        }
        // Only an endless feed needs the kit to watch for the end of the screen.
        const read = () => kit.records(thing, query);
        if (!id && !query.limit) shown.add(read);
        inited.then(() => {
          if (list && active.get(key) === list) {
            const rows = id ? [kit.record(thing, id)].filter(Boolean) : read();
            list.pending = rows.filter((r) => !r.asked);
          } else if (shown.has(read)) read();
        });
        stream.close = () => {
          shown.delete(read);
          if (list && --list.users === 0) active.delete(key);
          stream.close = () => {};
        };
        return stream;
      }
      if (path === "/said") {
        const tell = (e) => {
          const { type, target, detail: d } = e;
          const at = (name) => target.getAttribute?.(name) ?? "", own = d?.tone === "notnow" && target.closest?.("[data-refused]");
          if (own) e.preventDefault();
          stream.dispatchEvent(new MessageEvent("said", { data: JSON.stringify({ done: type === "k-done", thing: at("thing"), id: at("record"), name: at("move"), at: own ? own.dataset.refused : "", ok: d?.ok ?? d?.tone === "ok", text: d?.text ?? "", hint: d?.hint ?? "" }) }));
        };
        for (const type of ["k-answer", "k-done"]) document.addEventListener(type, tell);
        stream.close = () => { for (const type of ["k-answer", "k-done"]) document.removeEventListener(type, tell); };
        return stream;
      }
      if (path.startsWith("/sent/")) {
        const id = decodeURIComponent(path.slice(6)), all = hearing.get(id) ?? new Set();
        hearing.set(id, all.add(stream));
        stream.close = () => all.delete(stream);
        return stream;
      }
      // The records' types that changed since the last message; "" when it could be any, and then none is named.
      let things = null;
      const tell = (thing) => {
        if (things) return things.add(thing);
        things = new Set([thing]);
        queueMicrotask(() => {
          const moves = things.has("") ? [] : [...things].map((record) => ({ record }));
          things = null;
          stream.dispatchEvent(new MessageEvent("moves", { data: JSON.stringify({ moves }) }));
        });
      };
      const offs = changed.map((name) => kit.on(name, (what) => tell((name === "change" ? what : name === "waiting" ? what?.thing : "") || "")));
      inited.then(() => stream.dispatchEvent(new Event("open")));
      stream.close = () => offs.forEach((off) => off());
      return stream;
    },
  };

  // The files that the host keeps for the page. The page names each `/_m/<hash>.<ending>`, and where that isn't their
  // address the host has written the right one into this list: it can't into the module, which is packed.
  const kept = new Map();
  for (const at of JSON.parse(document.getElementById("bw-media")?.textContent || "[]")) kept.set(`/_m/${at.slice(at.lastIndexOf("/") + 1)}`, at);
  globalThis.__bwAddress = (text) => text.replace(/\/_m\/[0-9a-f]{64}\.\w+/g, (at) => kept.get(at) ?? at);

  // The app's screens have their address at the host (`v.on_route`, `c.navigate`).
  // A frame may not step back in the browser's history, so the way the person came is kept here.
  const been = [];
  const shows = (path, more) => { if (!more) been.pop(); else if (!been.length) been.push(kit.path || "/"); been.push(path); setTimeout(() => shown.forEach((read) => read()), 100); };
  let tell = () => {};
  globalThis.__bwRouter = {
    path: () => kit.path || "/",
    go(path, replace) { shows(path, !replace); kit.route(path, replace ? "replace" : "push"); },
    back() {
      if (been.length < 2) return;
      been.pop();
      kit.route(been.at(-1), "replace");
      tell(been.at(-1));
    },
    on(moved) {
      tell = moved;
      inited.then(() => { if (kit.path && kit.path !== "/") moved(kit.path); });
      return kit.on("go", (path) => { shows(path); moved(path); });
    },
  };
}
