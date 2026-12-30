# Writing an app in blood-web

For someone, person or agent, who is about to write a screen. `README.md` says what the framework is and `AGENTS.md`
how to change it; this file is how to use it. Everything here is in use in a real app and in the tests it names.

## Pick the smallest tier

| The page | Tier | It loads |
| --- | --- | --- |
| words, pictures, links, a plain `<form method="post">` | 0 | no script |
| tabs, copy, open and close, light and dark (`v.tap`) | 1 | `blood-tap.min.js`, 624 B gzipped, no WASM |
| anything that keeps state, asks a server or hears events | 2 | the runtime (about 8 KB gzipped) and the app's WASM |

A page can hold several. Draw the page at tier 0 and put only what moves in an island (`v.island`). An island is drawn on
the server too, so its words are there before the WASM is.

## The shape of an app

```blood
namespace trips

@derive(Eq, Show, Default, web.Wire)
pub struct State { n: i64 = 0 }

pub enum Msg { More }

pub fn app() -> web.Part<State, Msg, web.Empty> { web.Part.new("trips", draw, on) }

priv fn draw(s: State, mut v: web.View<Msg>) {
    v.p { v => v.text("${s.n} trips") }
    v.button("more", "One more", .More)
}

priv fn on(mut s: State, move m: Msg, mut _c: web.Cmds<Msg>) {
    match move m { .More => s.n += 1 }
}
```

- **State** is plain data. It derives `web.Wire`, and so does everything in it.
- **draw** only reads the state. It also says what the part listens to: `v.on_fetch`, `v.after`, `web.net.events` and
  the `on_…` functions below work while `draw` mentions them, and stop when it doesn't.
- **on** is the only place where state changes. It asks the world for things through `c`; the answers come back as
  messages.
- `Part.from(name, init, draw, on)` makes the first state from props, and `.on_mount { s, env, c => … }` runs once in the
  browser. Requests start there, not in `init`, which the server runs too.

An app is three packages: the screens (`caps: []`), a module of one function, and a page builder.

```blood
@export("bw_call")
pub fn bw_call(op: u32, h: u64, arg: u32, input: [u8], mut out: [u8]) -> u64 {
    web.abi.serve({ mut b => b.add(trips.app()) }, op, h, arg, input, mut out)
}
```

`web.abi.serve_lite` makes a smaller module for one part, without requests, timers, streams or springs. With it those
calls do nothing, and nothing says so.

## UniKon apps: `pkg/unikon`

The same page runs in three places, and only its `Host` says which:

| `Host` | Where | How it asks |
| --- | --- | --- |
| `.Kit` | inside UniKon | the kit that UniKon puts on the page |
| `.Metal { app }` | a machine that runs the app itself | `/automatons/<app>/…`, and one stream of moves |
| `.Node { app }` | a Temper node | the same paths with `$filter`, and its event stream |

```blood
pub struct State { host: unikon.Host, slots: unikon.Feed<Slot>, answer: unikon.Answer }

// on_mount
s.slots.read(s.host, mut c)
// draw
s.slots.on(mut v) { move r => .Slots(move r) }
unikon.live(mut v, s.host) { move h => .Heard(move h) }
unikon.on_answer(mut v, "book") { move a => .Booked(move a) }
unikon.list_state(mut v, s.slots, "No open times.")
unikon.refusal(mut v, s.answer)
// on
.Slots(r) => s.slots.take(s.host, mut c, move r),
.Heard(h) => s.slots.hear(s.host, mut c, h),
.Take(id) => s.host.act(mut c, "book", "Slot", id, "book", Booking { guest_name: s.name.clone() }),
.Booked(a) => s.answer = move a,
```

- **Lists.** `Feed.of(Query { thing: "Slot", places: ["open"], tests: […], by: "starts", limit: 200 })`. A record's
  struct derives `std.Json` and `web.Wire`, and **every field has a default**: a person may not be allowed to read all of
  them. `feed.more()` and `feed.grow(host, mut c, 200)` are for a list longer than its limit.
- **Live.** `unikon.live` is one stream for the whole page. `hear` reads a list again only if what moved is in it, and
  once however many moves came while it was being read. Never read on a timer.
- **Moves.** `host.act` makes a move, `host.add` makes a record, and each request carries a key, so it happens once even if
  it is sent twice. `Answer.ok` is false with the reason in `why`: show that, in place, with `unikon.refusal`.
- **May they?** `host.authorize(mut c, key, [unikon.ask(…)])` with `unikon.on_allowed`. In UniKon a row also has `can`. A
  page hides what would be refused to be kind; the app's rules decide. `Metal` can't be asked, so show the control.
- **Who.** `host.ask_me` and `unikon.on_me` give `Person { id, name, roles, link }`. A visitor is `Person {}`.
- **Files.** `host.upload(mut c, key, thing, id, input_id)` sends what an `<input type="file">` holds without its bytes
  passing through WASM, and `host.file_url(…)` is where to show it. Not on `Metal` yet.
- **Keys and passwords.** An app never asks for one: `unikon.vault_link` leads to the host's own page. `vault_form` is for
  that page alone. It is a plain form with no listener, so what is typed never reaches state, WASM or a script.
- **Look.** `pkg/unikon/tokens.css` dresses the `k-` classes. An app with its own look dresses them itself.

### The browser: `web.browser`

Zones and dates, copying, saving a file, going to the top, and what is kept in this browser. Set `browser: true` in the page builder.
`web.browser.ask_clock(mut c, "clock", zone)` brings a `Clock` that knows when that zone's clocks change, and from then on
`clock.time(at)`, `clock.long_day(at)` and `clock.moment(…)` are worked out in Blood.

### One file for each host

```blood
pub fn main() -> u8 {
    provide { std.sys.Host } {
        unikon_page.write(.{ title: "Trips", css: ["trips/app.css"], browser: true }) { host, at, v =>
            v.island(trips.app().with(trips.Props { host: host.clone() }), at)
        }
    }
}
```

```sh
blood build trips_wasm.bw_call -o out/trips.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
gzip -9n out/trips.wasm
blood build trips_page.main -o out/trips-page
out/trips-page kit   trips-app-id blood-web out/trips.wasm.gz out/trips-kit.html
out/trips-page metal trips        blood-web out/trips.wasm.gz out/trips-metal.html
```

The page has its CSS, fonts, runtime and module inside, and asks for nothing but records. Pass the module gzipped: some
hosts compress nothing, and it is most of the page.

A page for a machine or a node has the app's name in one place, `<meta name="unikon-app" content="trips">`. Whoever serves
the same page for another app writes another name there. Nothing is compiled again.

### Only the screens: `pkg/unikon/build`

The builder takes a folder of source and writes the module and page packages itself, so an app is just `ui/`:

```
ui/main.blood          namespace trips, Props { host: unikon.Host } and pub fn app() -> web.Part<State, Msg, Props>
ui/*.blood             more of the same namespace; ui/*_tests.blood are run, and a failing one stops the build
ui/links.json          {"menu": "https://example.org/menu"}: the source has it as LINKS.menu
ui/main.css, ui/*.css  main.css first, then by name; url("./sea.jpg") is a file beside the stylesheet
```

```sh
blood build unikon_build.main -o out/unikon-build
out/unikon-build --web . --work out/work --prepare                          # once: fetches what blood-web depends on
out/unikon-build --web . --work out/work --source trips --out trips.html    # trips/ui/… → one page
out/unikon-build --web . --work out/work --slots 2 --port 3792 --key-file k # the same over HTTP: main.blood has the contract
```

It checks, tests, compiles, opens the interface as a browser would, and answers with the page or with the compiler's
words. The author's package has no capability, so source that reaches for a file, the network or C code is refused by the
compiler. Run the server as a user of its own all the same, on a machine that limits its memory: a loop that allocates is
stopped by the clock, after four seconds.

A picture goes in the stylesheet. Source can't name a file beside it yet.

## Test without a browser

`web.Probe` draws, presses, types and answers, through the same passes as the browser, in well under a millisecond.

```blood
test "a refused booking says why" {
    let p = web.Probe.open(app())?
    p.answer(p.state.slots.key(), 200, "{\"rows\":[…],\"next\":null}")
    assert p.press("10:00 AM")
    assert p.fill("Name", "Ann")
    assert p.press("Book")
    assert p.take_sent()[0].url == "/automatons/trips/Slot/a/book"
    p.answer("book", 409, "{\"ok\":false,\"reason\":\"It was just taken.\"}")
    assert p.text().contains("It was just taken.")
}
```

`blood test path/to/tests.blood --engine native`. Controls are found by what a person reads, so a test that can't find one
has found a label that is missing. Then open the page in a real browser: a Probe has no CSS, focus or layout.
`pkg/unikon/unikon_tests.blood` is a whole small app tested on all three hosts.

## Traps

**In the framework**

- `v.after(key, wait, msg)` fires once for each key. To repeat, change the key: `v.after("beat${s.beats}", …)`.
- `v.html` puts a `<span>` around what it is given. Draw a picture with `v.el("svg")` instead, or it moves by a pixel or two.
- A `<select>` needs both `selected` on its option and `v.value(…)` after the options. The first is for the server's HTML
  and the second for the browser.
- `v.form` takes no class: call `v.class("…")` first thing inside it.
- An element's id for `c.focus` is the path of keys to it: `c.child_id(row).child("form").child("name")`. Each `v.each`
  and each `key:` is a step.
- `v.each` needs a key that belongs to the row, not its index.
- Move focus yourself when a step replaces what had it, and give what appears `role="status"` or `role="alert"`.
- Clean up what a refusal leaves: keep the form as it was typed, and say why beside it.

**In Blood**

- `let xs = [a, b]` is an array of a fixed size. Write `let xs: Vec<str> = [a, b]` to push to it.
- A `v.el { v => … }` closure can't borrow a local. Pass it to a helper function, or read it from the state.
- A class put together from parts goes inside the element: `v.div { v => v.class("badge $tone") }`. As an argument,
  `class: "badge $tone"`, it is refused for not living long enough.
- Write an app's helpers for its own message, `v: web.View<Msg>`. One that is generic over the message can't take words
  made on the spot.
- `priv` on a method (`priv fn State.x`) hides it from the other files of the package, and `priv` on a plain function
  does not. Leave `priv` off a method that another file calls.
- `$` in a string is written `$$`.
- Named arguments work for structs of options (`FieldOptions`, `Attrs`), not for a function's own default parameters.
- Something generic is compiled again for each type. Do the work on plain values and keep the generic part small: doing
  that to `Feed.take` made a module 26 KB smaller.

**In UniKon**

- A visitor may make 20 moves a minute. A test that goes faster is refused, at what looks like random places.
- The page has no server of its own. `fetch` to anywhere else is refused: the app's own moves reach the world.
- Records are read again after a move of your own as well. Don't change a list by hand: the answer and the list can
  come in either order, so keep what the person is doing apart from the list.
