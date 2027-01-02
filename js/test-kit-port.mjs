// The host port `unikon` (pkg/unikon/kit-port.js) over a stand-in for UniKon's kit: what each request asks of the kit, and
// what comes back.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HASH = "0123456789abcdef".repeat(4);
const heard = new Map(), did = [];
const emit = (name, ...args) => { for (const fn of heard.get(name) ?? []) fn(...args); };
let come = false, tally = null, asks = 0;
const notes = [];
const rec = { id: "s1", place: "open", title: "Call", fields: { starts: 1, ends: null }, can: ["book"], moved_at: "2026-12-31T00:00:00Z", created_at: "2026-12-30T00:00:00Z", made_by: { id: "p", name: "Ana" }, moved_by: { id: "p", name: "Ana" }, moved_via: "page" };
const kit = {
  app: { id: "a1", name: "Trips", summary: "" }, me: { id: "p", name: "Ana", role: "owner", holds: ["guide"] }, people: [{ id: "p", name: "Ana", role: "owner", here: true }], path: "/trips/5",
  on(name, fn) { heard.set(name, [...(heard.get(name) ?? []), fn]); return () => heard.set(name, heard.get(name).filter((x) => x !== fn)); },
  ready: async (start) => { did.push(["ready"]); await start(); did.push(["drawn"]); },
  things: { slot: { states: [{ name: "open" }], moves: [{ name: "book" }], fields: [] } }, look: { tokens: { here: "#ff0" } },
  label: (...a) => a.join(" "), reach: (el, at) => did.push(["reach", at]),
  records: (thing) => (thing === "note" ? notes : come ? [rec] : []), more: (thing) => thing === "note" && notes.length < 5,
  next: () => { asks += 1; }, record: (_, id) => (id === "s1" ? rec : null), coming: () => !come,
  can: (r) => { did.push(["can", r.id]); return false; },
  count: () => tally, who: (p) => p.name, history: async () => ({ ok: true, moves: [{ at: "2026-12-31T00:00:00Z", move: "book", from: "", to: "open", by: [{ id: "p", name: "Ana" }] }], whole: true, gap: "" }),
  waiting: (thing, id) => thing === "slot" && id === "s1", why: (thing, r, name) => (name === "book" ? "" : `${name} is not possible while this ${thing} is ${r.place}.`),
  run: () => null, busy: (on) => did.push(["busy", on]), howItWorks: () => did.push(["how"]), route: (...a) => did.push(["route", ...a]),
  simulate: async ({ steps }) => (steps > 5 ? { ok: false, reason: "Too far.", wouldPass: "Fewer steps." } : { ok: true, forecast: { runs: [{ steps }] } }),
  open: async (url) => { did.push(["open", url]); return { ok: true }; },
  move: async (...a) => { did.push(["one", ...a]); return { ok: false, reason: "That is not allowed right now." }; },
  add: async (...a) => { did.push(["one add", ...a]); return { ok: true, record: { id: "new" } }; },
  moveMany: async (thing, name, rows) => { did.push(["move", thing, name, rows]); return { ok: true, results: rows.map(() => ({ ok: true, record: { id: "new" } })), notSent: [] }; },
  upload: async (file, o) => { o?.onProgress?.(file.size / 2, file.size); return { ok: true, file_id: `af-${file.name}${o?.thing ? ` in ${o.thing}` : ""}` }; },
};
const inputs = { files: { files: [new File(["ab"], "a.png"), new File(["cd"], "b.png")] }, "bw-media": { textContent: JSON.stringify([`https://site.test/api/apps/a1/media/s/live/${HASH}.bin`]) } };
const pressed = new Map();
globalThis.window = { katagami: kit, addEventListener: (type, fn) => pressed.set(type, fn) };
let drew;
globalThis.MutationObserver = class { constructor(fn) { drew = fn; } observe() {} };
const at_root = { "--k-here": "#000", "--k-magenta": " #F2307E", "--k-lemon": "#FFDC2E" };
globalThis.getComputedStyle = () => ({ getPropertyValue: (name) => at_root[name] ?? "" });
const styleSheets = [
  { get cssRules() { throw new Error("another site's sheet"); } },
  { cssRules: [{ style: ["color", "--k-here", "--k-magenta", "--mine"] }, { cssRules: [{ style: ["--k-lemon", "--k-elsewhere"] }] }] },
];
globalThis.document = { readyState: "complete", documentElement: {}, styleSheets, getElementById: (id) => inputs[id] ?? null };
// The page carries the packed one (scripts/build-js.mjs), so both are asked the same.
const packed = process.argv.includes("--packed");
await import(packed ? "../pkg/unikon/kit-port.min.js" : "../pkg/unikon/kit-port.js");
const port = globalThis.__bwPorts.unikon;
const ask = async (path, body, type = "") => {
  const r = await port.fetch(path, { headers: type ? { "Content-Type": type } : {}, body: typeof body === "string" ? new TextEncoder().encode(body) : body });
  return JSON.parse(new TextDecoder().decode(await r.arrayBuffer()));
};

// Nothing is answered before the page starts, and it starts inside the kit's own opening: the kit hears that the page is
// drawn once the answers it has itself have come, and is not kept waiting for a list.
{
  let name = "", list;
  const early = ask("/me");
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(did.splice(0), []);
  await globalThis.__bwStart(async () => {
    ask("/app").then((a) => { name = a.name; list = ask("/list/slot?q=%7B%7D"); });
  });
  assert.equal(name, "Trips");
  assert.equal((await early).me.name, "Ana");
  assert.deepEqual(did.splice(0), [["ready"], ["drawn"]]);
  come = true; emit("change"); await list; come = false; did.length = 0;
}

// A list and a count wait until the kit has them.
{
  const list = ask("/list/slot?q=%7B%7D"), count = ask("/count/slot?q=%7B%7D");
  await new Promise((r) => setTimeout(r));
  come = true; tally = 7;
  emit("change");
  assert.deepEqual((await list).rows, [{ id: "s1", place: "open", title: "Call", fields: { starts: 1 }, can: ["book"], moved: Date.parse(rec.moved_at), created: Date.parse(rec.created_at), by: { id: "p", name: "Ana" }, moved_by: { id: "p", name: "Ana" }, via: "page", fresh: false, asked: false, waiting: true }]);
  assert.equal(await count, 7);
  assert.equal((await ask("/list/slot?q=%7B%7D&id=s1")).rows.length, 1);
  assert.equal((await ask("/list/slot?q=%7B%7D&id=gone")).rows.length, 0);
  assert.deepEqual(did, []);
  const feed = port.events("/shown/slot?q=%7B%7D&can=1");
  // Only a list that says so has the kit ask for each row's moves.
  await ask("/list/slot?q=%7B%7D&can=1");
  await ask("/list/slot?q=%7B%7D&id=s1&can=1");
  assert.deepEqual(did.splice(0), [["can", "s1"], ["can", "s1"]]);
  // The kit is asked again each time the page drew, until it has the answer.
  drew();
  assert.deepEqual(did.splice(0), [["can", "s1"]]);
  rec.asked = true;
  await ask("/list/slot?q=%7B%7D&can=1");
  drew();
  assert.deepEqual(did, []);
  rec.asked = false;
  feed.close();
}
// Replacing a list drops unanswered rows. Closing the last copy drops the rest.
{
  const path = "/note?q=%7B%22limit%22%3A1%7D&can=1";
  const first = port.events("/shown" + path), second = port.events("/shown" + path);
  for (let i = 0; i < 100; i++) {
    notes[0] = { ...rec, id: String(i) };
    await ask("/list" + path);
  }
  did.length = 0;
  first.close();
  drew();
  assert.deepEqual(did.splice(0), [["can", "99"]]);
  notes.length = 0;
  await ask("/list" + path);
  drew();
  assert.deepEqual(did, []);
  notes.push(rec);
  await ask("/list" + path);
  did.length = 0;
  second.close();
  drew();
  assert.deepEqual(did, []);
  notes.length = 0;
}
// A list with room for more than a page is read on until it is full or at its end, once for each page.
{
  const note = (id) => ({ ...rec, id }), told = () => new Promise((r) => setTimeout(r));
  notes.push(note("n1"), note("n2"));
  const four = ask("/list/note?q=%7B%7D&room=4");
  await told();
  emit("people");
  await told();
  notes.push(note("n3"));
  emit("change");
  await told();
  notes.push(note("n4"));
  emit("change");
  const got = await four;
  assert.deepEqual([got.rows.length, got.more], [4, true]);
  const all = ask("/list/note?q=%7B%7D&room=99");
  await told();
  notes.push(note("n5"));
  emit("change");
  assert.deepEqual([(await all).rows.length, (await all).more], [5, false]);
}
// A list without a limit is read again wherever the page goes, while the page shows it.
{
  const read = [], records = kit.records, later = () => new Promise((r) => setTimeout(r, 120));
  kit.records = (thing, query) => { read.push([thing, query]); return records(thing, query); };
  const stream = port.events('/shown/slot?q=%7B%22places%22%3A%5B%22open%22%5D%7D');
  await later();
  globalThis.__bwRouter.go("/trips", true);
  await later();
  stream.close();
  globalThis.__bwRouter.go("/trips/5", true);
  await later();
  assert.deepEqual(read, [["slot", { places: ["open"] }], ["slot", { places: ["open"] }]]);
  kit.records = records;
  did.length = 0;
}
// Moves go on as JSON, an address as it is.
{
  assert.deepEqual(await ask("/add/slot/open_slot", '{"label":"x"}', "application/json"), { ok: true, id: "new" });
  await ask("/open", "https://example.org/a?b=1", "text/plain; charset=utf-8");
  await ask("/busy/true"); await ask("/busy/false"); await ask("/how");
  assert.deepEqual(did, [["move", "slot", "open_slot", [{ values: { label: "x" } }]], ["open", "https://example.org/a?b=1"], ["busy", true], ["busy", false], ["how"]]);
  assert.equal(await ask("/why/slot/s1/drop"), "drop is not possible while this slot is open.");
  assert.equal(await ask("/why/slot/s1/book"), "");
  assert.equal((await ask("/history/slot/s1")).moves[0].at, Date.parse("2026-12-31T00:00:00Z"));
  assert.equal(await ask("/run/slot/s1"), null);
  assert.deepEqual(await ask("/things"), [{ name: "slot", states: [{ name: "open" }], moves: [{ name: "book" }], fields: [] }]);
  assert.deepEqual(await ask("/simulate", '{"steps":2}', "application/json"), { runs: [{ steps: 2 }] });
  assert.deepEqual(await ask("/simulate", '{"steps":9}', "application/json"), { reason: "Too far.", would_pass: "Fewer steps." });
  const app = await ask("/app");
  assert.equal(app.name, "Trips");
  assert.deepEqual(app.labels, [["slot", "slot thing"], ["slot/things", "slot things"], ["slot/add", "slot add"], ["slot/place/open", "slot place open"], ["slot/move/book", "slot move book"]]);
  assert.deepEqual(app.tokens, [["here", "#000"], ["magenta", "#F2307E"], ["lemon", "#FFDC2E"]]);
  pressed.get("contextmenu")({ target: { closest: () => ({ dataset: { reach: "slot", record: "s1", near: "top" } }) } });
  pressed.get("pointerdown")({ target: { closest: () => null } });
  assert.deepEqual(did.at(-1), ["reach", { thing: "slot", record: "s1", near: "top" }]);
}
// A move alone goes as one, and those of one press as many.
{
  did.length = 0;
  const book = () => ask("/move/slot/s1/book", "{}", "application/json");
  assert.deepEqual(await book(), { ok: false, reason: "That is not allowed right now." });
  assert.equal((await ask("/add/slot/add", '{"label":"x"}', "application/json")).id, "new");
  await Promise.all([book(), book()]);
  assert.deepEqual(did, [["one", "slot", "s1", "book", {}], ["one add", "slot", { label: "x" }], ["move", "slot", "book", [{ id: "s1", values: {} }, { id: "s1", values: {} }]]]);
}
// Files go one after another, and tell how much of them all has gone.
{
  const told = [], stream = port.events("/sent/files");
  stream.addEventListener("sent", (e) => told.push(e.data));
  assert.deepEqual((await ask("/uploads/files")).files, [{ ok: true, file: "af-a.png", name: "a.png" }, { ok: true, file: "af-b.png", name: "b.png" }]);
  assert.deepEqual(told, ["25", "50", "75", "100"]);
  assert.deepEqual(await ask("/keep/sheet.png", "data:image/png;base64,aGk=", "text/plain"), { ok: true, file: "af-sheet.png" });
  globalThis.__bwPorts.browser = { file: (at) => (at === "blob:1" ? { name: "held.jpg", size: 4 } : undefined) };
  assert.deepEqual(await ask("/held?thing=picture", "blob:1", "text/plain"), { ok: true, file: "af-held.jpg in picture" });
  assert.deepEqual(await ask("/held?thing=", "blob:2", "text/plain"), { ok: false });
  stream.close();
}
// What UniKon's own elements say reaches the page.
{
  const on = new Map(), told = [], of = (at) => ({ getAttribute: (name) => at[name] ?? null });
  Object.assign(globalThis.document, { addEventListener: (type, fn) => on.set(type, fn), removeEventListener: (type) => on.delete(type) });
  const stream = port.events("/said");
  stream.addEventListener("said", (e) => told.push(JSON.parse(e.data)));
  on.get("k-done")({ type: "k-done", target: of({ thing: "slot", record: "s1", move: "book" }), detail: { ok: true, text: "Booked." } });
  on.get("k-done")({ type: "k-done", target: of({ thing: "slot", record: "s1", move: "book" }), detail: {} });
  on.get("k-answer")({ type: "k-answer", target: of({ move: "book" }), detail: { tone: "notnow", text: "Not now.", hint: "" } });
  const it = { done: true, thing: "slot", id: "s1", name: "book", at: "", hint: "" };
  assert.deepEqual(told, [{ ...it, ok: true, text: "Booked." }, { ...it, ok: false, text: "" }, { done: false, thing: "", id: "", name: "book", at: "", hint: "", ok: false, text: "Not now." }]);
  told.length = 0;
  let kept = 0;
  on.get("k-answer")({ type: "k-answer", preventDefault: () => kept++, target: { ...of({ move: "book" }), closest: () => ({ dataset: { refused: "form" } }) }, detail: { tone: "notnow", text: "Not now.", hint: "" } });
  on.get("k-answer")({ type: "k-answer", preventDefault: () => kept++, target: { ...of({ move: "book" }), closest: () => ({ dataset: { refused: "form" } }) }, detail: { tone: "ok", text: "Booked.", hint: "" } });
  assert.deepEqual([told.map((t) => t.at), kept], [["form", ""], 1]);
  stream.close();
  assert.equal(on.size, 0);
}
// What changed is told once for all that changes together, by name where the kit says it.
{
  const told = [], stream = port.events("/stream");
  stream.addEventListener("moves", (e) => told.push(JSON.parse(e.data).moves.map((m) => m.record)));
  const said = async (...all) => { for (const one of all) emit(...one); await new Promise((r) => setTimeout(r)); return told.splice(0); };
  assert.deepEqual(await said(["change", "slot", []], ["change", "slot", []], ["waiting", { thing: "trip" }]), [["slot", "trip"]]);
  assert.deepEqual(await said(["change", "slot", []], ["people", []]), [[]]);
  assert.deepEqual(await said(["change", "trip", []]), [["trip"]]);
  stream.close();
  assert.deepEqual(await said(["change", "slot", []]), []);
}
// The page's files are where the host put them, and its screens at the host's address.
{
  assert.equal(globalThis.__bwAddress(`url(/_m/${HASH}.bin)`), `url(https://site.test/api/apps/a1/media/s/live/${HASH}.bin)`);
  const other = `/_m/${"f".repeat(64)}.png`;
  assert.equal(globalThis.__bwAddress(other), other);
  const went = [], off = globalThis.__bwRouter.on((path) => went.push(path));
  await new Promise((r) => setTimeout(r));
  emit("go", "/back");
  off();
  emit("go", "/late");
  assert.deepEqual(went, ["/trips/5", "/back"]);
  globalThis.__bwRouter.go("/new", true);
  assert.deepEqual(did.at(-1), ["route", "/new", "replace"]);
  // Back is the screen before, and at the first one nothing.
  globalThis.__bwRouter.back();
  assert.deepEqual(did.at(-1), ["route", "/new", "replace"]);
  globalThis.__bwRouter.go("/next?a=1", false);
  globalThis.__bwRouter.back();
  assert.deepEqual(did.at(-1), ["route", "/new", "replace"]);
  assert.equal(went.at(-1), "/new");
}
console.log("ok: test-kit-port.mjs");
if (!packed) execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--packed"], { stdio: "inherit" });
