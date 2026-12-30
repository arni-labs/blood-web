// A page for a machine or a node is built once and holds a stand-in for the app's name. This puts the real one in before
// the module starts: the `content` of <meta name="unikon-app">, which whoever serves the page may write.
const STAND_IN = "unikon:app";
const root = document.getElementById("root");
const name = document.querySelector('meta[name="unikon-app"]')?.content ?? "";
// A string as the module's wire has it, in hex: its length in four bytes, then its UTF-8.
const wire = (s) => {
  const b = new TextEncoder().encode(s);
  return [b.length & 255, (b.length >> 8) & 255, 0, 0, ...b].map((x) => x.toString(16).padStart(2, "0")).join("");
};
if (!name) console.error('This page names no app: its meta tag "unikon-app" is empty.');
for (const el of root.querySelectorAll("[data-bw-props]")) {
  el.setAttribute("data-bw-props", el.getAttribute("data-bw-props").replaceAll(wire(STAND_IN), wire(name)));
}
// Links that were drawn before anyone knew.
for (const el of root.querySelectorAll('[href*="unikon%3Aapp"],[src*="unikon%3Aapp"]')) {
  for (const a of ["href", "src"]) {
    const at = el.getAttribute(a);
    if (at) el.setAttribute(a, at.replaceAll(encodeURIComponent(STAND_IN), encodeURIComponent(name)));
  }
}
