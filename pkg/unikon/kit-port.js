// The host port `unikon`: answers `port:unikon/…` (host.blood, `Host.Kit`) from the kit that UniKon puts on an app's
// page. Inline it before the runtime: `web_build.solo(html, css, [kit_port, runtime], wasm)`.
{
  const kit = window.katagami;
  const changed = ["change", "grew", "people", "me", "waiting"];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const answer = (a) => json({ ok: a.ok, id: a.record?.id, reason: a.reason, would_pass: a.wouldPass, file: a.file_id }, a.ok ? 200 : 422);

  // Resolves when `done()` is true. The kit says when anything it holds has changed.
  const until = (done) => new Promise((ok) => {
    if (done()) return ok();
    const offs = changed.map((name) => kit.on(name, () => { if (done()) { offs.forEach((off) => off()); ok(); } }));
  });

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

  const routes = {
    async list([thing], params) {
      const query = JSON.parse(params.get("q") || "{}");
      kit.records(thing, query);
      await until(() => !kit.coming(thing, query));
      const rows = kit.records(thing, query).map((r) => ({ id: r.id, place: r.place, fields: r.fields, can: r.can, moved: Date.parse(r.moved_at) || 0 }));
      return json({ rows });
    },
    move: ([thing, id, name], _, values) => move(thing, name, { id, values }),
    add: ([thing, name], _, values) => move(thing, name, { values }),
    me: () => json({ me: { person: kit.me.id, name: kit.me.name, roles: [kit.me.role, ...(kit.me.holds ?? [])], link: `https://${kit.app.id}.unikon.app` } }),
    authorize: (_, __, { moves }) => json({ moves: moves.map((m) => ({ ok: m.id ? kit.can(kit.record(m.set, m.id), m.action) : kit.can(m.set, "add") })) }),
    upload: async (_, __, file) => answer(await kit.upload(file)),
  };

  (globalThis.__bwPorts ??= {}).unikon = {
    async fetch(path, { body, signal }) {
      await kit.ready();
      const { pathname, searchParams } = new URL(path, "port:/");
      const [, name, ...parts] = pathname.split("/").map(decodeURIComponent);
      const sent = body instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(body)) : body;
      const reply = await routes[name](parts, searchParams, sent);
      signal?.throwIfAborted();
      return reply;
    },
    // Everything the host sends is told as one "something moved": a list is read again from what the kit holds.
    events() {
      const stream = new EventTarget();
      let told = false;
      const tell = () => {
        if (told) return;
        told = true;
        queueMicrotask(() => { told = false; stream.dispatchEvent(new MessageEvent("moves", { data: '{"moves":[]}' })); });
      };
      const offs = changed.map((name) => kit.on(name, tell));
      kit.ready().then(() => stream.dispatchEvent(new Event("open")));
      stream.close = () => offs.forEach((off) => off());
      return stream;
    },
  };

  // Signal ready once DOM is parsed so Pure-Blood UIs/3D games that render without an initial host fetch never hit the 4s no_ready timeout.
  const markReady = () => kit?.ready?.();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", markReady, { once: true });
  else queueMicrotask(markReady);
}
