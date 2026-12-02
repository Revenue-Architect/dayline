// Dark mode first paint (dark mode plan 2026-11-29, D2): a classic, parser-blocking script loaded in <head> before
// the styles and the app, so the right theme paints with no flash. Same-origin, so the CSP allows it (no inline
// scripts). The app's resolver (src/lib/theme.ts) uses the same key and rules.
(function () {
  var pref = "system";
  try { pref = localStorage.getItem("dayline.theme") || "system"; } catch (e) { /* storage blocked: follow the device */ }
  var dark = pref === "dark" || (pref !== "light" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  var root = document.documentElement;
  root.dataset.theme = dark ? "dark" : "light";
  // The canvas and the browser chrome match the frame before any stylesheet loads.
  var shell = dark ? "#f1f1ee" : "#101012";
  root.style.backgroundColor = shell;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", shell);
})();
