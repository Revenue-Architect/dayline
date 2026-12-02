// First paint has one explained duplicate (spec W4): public/theme-init.js is a classic blocking script that paints the
// theme before any module or stylesheet loads, so it repeats what src/lib/theme.ts and the tokens say. This keeps the
// copies equal. The paint itself is checked in theme.spec.ts ("first paint: a saved choice ...").
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const one = (src: string, re: RegExp, what: string) => {
  const m = re.exec(src);
  expect(m, what).not.toBeNull();
  return m!.slice(1).map((s) => s.toLowerCase());
};

test("theme-init.js, lib/theme.ts, the tokens, index.html and the manifest agree on the key and the frame colours", async ({ isMobile }) => {
  test.skip(isMobile, "reads source files only");
  const init = read("../public/theme-init.js");
  const lib = read("../src/lib/theme.ts");
  const tokens = read("../../../packages/ui/src/tokens.css");
  const manifest = JSON.parse(read("../public/manifest.webmanifest")) as { background_color: string; theme_color: string };

  const [initKey] = one(init, /localStorage\.getItem\("([^"]+)"\)/, "theme-init.js storage key");
  // lib/theme.ts reads and writes the choice through lib/prefs.ts.
  expect(lib).toContain("PREF.theme");
  const [libKey] = one(read("../src/lib/prefs.ts"), /theme: "([^"]+)"/, "lib/prefs.ts theme key");
  expect(initKey).toBe(libKey);

  const [initDark, initLight] = one(init, /var shell = dark \? "(#[0-9a-f]{6})" : "(#[0-9a-f]{6})"/i, "theme-init.js frame colours");
  const [libLight, libDark] = one(lib, /const SHELL[^=]*= \{ light: "(#[0-9a-f]{6})", dark: "(#[0-9a-f]{6})" \}/i, "lib/theme.ts frame colours");
  const [tokenLight] = one(tokens, /:root\s*\{[^}]*?--dl-shell:\s*(#[0-9a-f]{6})/i, "tokens.css Light --dl-shell");
  const [tokenDark] = one(tokens, /:root\[data-theme="dark"\]\s*\{[^}]*?--dl-shell:\s*(#[0-9a-f]{6})/i, "tokens.css Dark --dl-shell");
  const [meta] = one(read("../index.html"), /<meta name="theme-color" content="(#[0-9a-f]{6})"/i, "index.html theme-color");

  expect({ init: initLight, lib: libLight, meta, manifestBackground: manifest.background_color.toLowerCase(), manifestTheme: manifest.theme_color.toLowerCase() })
    .toEqual({ init: tokenLight, lib: tokenLight, meta: tokenLight, manifestBackground: tokenLight, manifestTheme: tokenLight });
  expect({ init: initDark, lib: libDark }).toEqual({ init: tokenDark, lib: tokenDark });
});
