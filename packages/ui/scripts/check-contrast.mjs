// Checks WCAG 2.x AA contrast ratios for Dayline token pairs parsed from src/tokens.css.
import { readFileSync } from "node:fs";

const tokensUrl = new URL("../src/tokens.css", import.meta.url);
const css = readFileSync(tokensUrl, "utf8");
// Two palettes (dark mode plan 2026-11-29): :root is Light; :root[data-theme="dark"] overrides it for Dark.
function block(re, name) {
  const m = re.exec(css);
  if (!m) { console.error(`Could not find the ${name} block in src/tokens.css`); process.exit(1); }
  const map = new Map();
  for (const match of m[1].replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(--dl-[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\b/g)) map.set(match[1], match[2].toLowerCase());
  return map;
}
const light = block(/:root\s*\{([\s\S]*?)\}/, ":root");
const dark = new Map([...light, ...block(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\}/, ':root[data-theme="dark"]')]);

function relativeLuminance(hex) {
  const channels = [1, 3, 5].map((i) => {
    const srgb = parseInt(hex.slice(i, i + 2), 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

// Token pairs actually rendered by @dayline/ui and apps/web.
// min: 4.5 for text (WCAG AA normal text), 3 for UI boundaries / graphical controls.
const pairs = [
  // Text on card (#ffffff)
  { fg: "--dl-ink", bg: "--dl-card", min: 4.5, where: "Card, Input, Button secondary, listCardClass" },
  { fg: "--dl-ink-muted", bg: "--dl-card", min: 4.5, where: "CardDescription, TaskRow notes/due, Inbox summary" },
  { fg: "--dl-ink-faint", bg: "--dl-card", min: 4.5, where: "CardRow/Notes meta, Input placeholder, done TaskRow" },
  { fg: "--dl-accent-strong", bg: "--dl-card", min: 4.5, where: "Button link, Inbox external links" },
  { fg: "--dl-danger-ink", bg: "--dl-card", min: 4.5, where: "TaskRow overdue, Chat failed status, error alerts" },
  { fg: "--dl-ok", bg: "--dl-card", min: 4.5, where: "Chat tool-call Done status in MorphPopover" },

  // Text on workspace panel
  { fg: "--dl-ink", bg: "--dl-panel", min: 4.5, where: "Workspace body text, Textarea" },
  { fg: "--dl-ink-muted", bg: "--dl-panel", min: 4.5, where: "Field/Settings labels, Today/Tasks muted text" },
  { fg: "--dl-ink-faint", bg: "--dl-panel", min: 4.5, where: "page-head sub, SectionTitle, EmptyState, Textarea placeholder" },
  { fg: "--dl-accent-strong", bg: "--dl-panel", min: 4.5, where: "Links on workspace panel" },

  // Text on panel-sunk
  { fg: "--dl-ink", bg: "--dl-panel-sunk", min: 4.5, where: "User chat bubbles, code/pre blocks, Settings copy row" },
  { fg: "--dl-ink-muted", bg: "--dl-panel-sunk", min: 4.5, where: "Badge neutral, Alert note, Chip, SegmentedTabs, table head" },
  { fg: "--dl-ink-faint", bg: "--dl-panel-sunk", min: 4.5, where: "Hovered .chat-item .m, hovered MenuItem provider/Kbd, hovered ghost Button" },

  // Text on a section's tile (a record's body, ADR-061)
  { fg: "--dl-ink", bg: "--dl-well", min: 4.5, where: "Section text" },
  { fg: "--dl-ink-muted", bg: "--dl-well", min: 4.5, where: "Quote, Copy" },
  { fg: "--dl-ink-faint", bg: "--dl-well", min: 4.5, where: "Section label, facts label, timeline detail" },
  { fg: "--dl-ok", bg: "--dl-well", min: 3, where: "The result strip's check" },

  // Text on line (active/hover highlight)
  { fg: "--dl-ink", bg: "--dl-line", min: 4.5, where: "Active slash command name, hovered chips/links" },
  { fg: "--dl-ink-muted", bg: "--dl-line", min: 4.5, where: "Active slash command args and description" },

  // Brand, wash, and inverted surfaces
  { fg: "--dl-accent-strong", bg: "--dl-accent-wash", min: 4.5, where: "Badge brand, .ctx-chip" },
  { fg: "--dl-accent-ink", bg: "--dl-accent", min: 4.5, where: "Badge urgent, rail .nav-item .count" },
  { fg: "--dl-brand-foreground", bg: "--dl-accent-strong", min: 4.5, where: "Button brand label" },
  { fg: "--dl-brand-foreground", bg: "--dl-accent-hover", min: 4.5, where: "Button brand hover label" },
  { fg: "--dl-primary-foreground", bg: "--dl-ink", min: 4.5, where: "Button primary, SwipeRow right action, done checks" },
  { fg: "--dl-primary-foreground", bg: "--dl-ink-hover", min: 4.5, where: "Button primary hover" },
  { fg: "--dl-primary-foreground", bg: "--dl-ink-muted", min: 4.5, where: "SwipeRow left action" },
  { fg: "--dl-primary-foreground", bg: "--dl-primary-fill", min: 4.5, where: "Button primary, generated-UI buttons (red in Dark)" },
  { fg: "--dl-primary-foreground", bg: "--dl-primary-fill-hover", min: 4.5, where: "Button primary hover" },
  { fg: "--dl-kbd-on-primary", bg: "--dl-primary-fill", min: 4.5, where: "Kbd inside primary Button" },
  { fg: "--dl-toast-ink", bg: "--dl-toast-bg", min: 4.5, where: "Toaster" },
  { fg: "--dl-alert-warn-ink", bg: "--dl-warn-wash", min: 4.5, where: "Alert warn" },
  { fg: "--dl-alert-error-ink", bg: "--dl-danger-wash", min: 4.5, where: "Alert error" },
  { fg: "--dl-danger-ink", bg: "--dl-panel", min: 4.5, where: "Overdue text on the page" },
  // Dark only: Codex's dark-palette checks. Light keeps today's look exactly (4.32:1 and a decorative dot).
  { fg: "--dl-ink-faint", bg: "--dl-line", min: 4.5, where: "Meta text on a hovered or active line", only: "dark" },

  // Status washes
  { fg: "--dl-danger-ink", bg: "--dl-danger-wash", min: 4.5, where: "Badge high, failed Chip" },
  { fg: "--dl-warn", bg: "--dl-warn-wash", min: 4.5, where: "Badge warn" },

  // Shell / navigation rail
  { fg: "--dl-shell-ink", bg: "--dl-shell", min: 4.5, where: "Rail brand and text" },
  { fg: "--dl-shell-muted", bg: "--dl-shell", min: 4.5, where: "Rail .nav-item and .rail-foot" },
  { fg: "--dl-shell-ink-soft", bg: "--dl-shell", min: 4.5, where: "Mobile rail inactive .nav-item" },
  { fg: "--dl-shell-ink", bg: "--dl-shell-soft", min: 4.5, where: "Rail .nav-item:hover" },
  { fg: "--dl-shell-ink", bg: "--dl-shell-active", min: 4.5, where: "Rail active .nav-item" },

  // UI boundaries and non-text controls (WCAG 1.4.11, 3:1)
  { fg: "--dl-field-line", bg: "--dl-card", min: 3, where: "Input and Textarea edges, unchecked Switch track" },
  { fg: "--dl-field-line", bg: "--dl-panel", min: 3, where: "Textarea edge on the page" },
  { fg: "--dl-ink-faint", bg: "--dl-card", min: 3, where: "TaskRow unchecked checkbox border, Search icon" },
  { fg: "--dl-accent", bg: "--dl-card", min: 3, where: "Focus-visible outline on buttons and links" },
  { fg: "--dl-ink", bg: "--dl-card", min: 3, where: "Focus ring on text fields, selected listCardClass outline" },
  { fg: "--dl-shell-accent", bg: "--dl-shell", min: 3, where: "Rail brand mark, frame focus, StatusDot bad on the rail" },
  { fg: "--dl-shell-accent", bg: "--dl-shell-soft", min: 3, where: "Frame focus on a hovered frame control" },
  { fg: "--dl-shell-accent", bg: "--dl-shell-active", min: 3, where: "Pressed Assistant glyph" },
  { fg: "--dl-shell-ok", bg: "--dl-shell", min: 3, where: "Rail StatusDot ok" },
  { fg: "--dl-shell-ink-soft", bg: "--dl-shell-active", min: 4.5, where: "Search shortcut on the frame" },
  // Status roles (spec 2026-11-30 §8): text on its wash, text on the card and on a tile, fills (rings, meters) at 3:1.
  { fg: "--dl-ok-ink", bg: "--dl-ok-wash", min: 4.5, where: "Badge ok, status pill ok" },
  { fg: "--dl-info", bg: "--dl-info-wash", min: 4.5, where: "Badge info, status pill info" },
  { fg: "--dl-info", bg: "--dl-card", min: 4.5, where: "Info text and glyphs on a card" },
  { fg: "--dl-info", bg: "--dl-panel-sunk", min: 4.5, where: "Info text on a stat tile" },
  { fg: "--dl-danger-ink", bg: "--dl-panel-sunk", min: 4.5, where: "Overdue on a stat tile" },
  { fg: "--dl-ok", bg: "--dl-card", min: 3, where: "Ring and meter fill, ok" },
  { fg: "--dl-ok", bg: "--dl-panel-sunk", min: 3, where: "Ring and meter fill on a tile, ok" },
  { fg: "--dl-info", bg: "--dl-panel-sunk", min: 3, where: "Ring and meter fill on a tile, info" },
  { fg: "--dl-warn", bg: "--dl-panel-sunk", min: 3, where: "Ring and meter fill on a tile, warn" },
  // Module identity glyphs (tokens.css, Q8): on the surfaces they are drawn on, at 3:1 for graphics.
  ...["notes", "finance", "tasks", "calendar", "views", "projects", "crm"].flatMap((m) => [
    { fg: `--dl-mod-${m}`, bg: "--dl-card", min: 3, where: `${m} glyph on a card` },
    { fg: `--dl-mod-${m}`, bg: "--dl-panel-sunk", min: 3, where: `${m} glyph on a tile` },
    { fg: `--dl-shell-mod-${m}`, bg: "--dl-shell", min: 3, where: `${m} glyph in the rail` },
    { fg: `--dl-shell-mod-${m}`, bg: "--dl-shell-active", min: 3, where: `${m} glyph, current place` },
  ]),
  // Identity kit (spec 2026-12-01 §4.3): the lead tile, the now line, the ink ramp, avatars, the stage stepper.
  { fg: "--dl-lead-ink", bg: "--dl-lead", min: 4.5, where: "Lead tile value and label" },
  { fg: "--dl-lead-muted", bg: "--dl-lead", min: 4.5, where: "Lead tile context line" },
  ...["ok", "info", "warn", "danger"].flatMap((t) => [
    { fg: `--dl-lead-${t}`, bg: "--dl-lead", min: 4.5, where: `Lead tile context, ${t}` },
    { fg: `--dl-lead-${t}`, bg: "--dl-lead-soft", min: 3, where: `Lead tile status glyph on its chip, ${t}` },
  ]),
  { fg: "--dl-lead-ink", bg: "--dl-lead-soft", min: 4.5, where: "Hovered lead tile" },
  { fg: "--dl-lead-now", bg: "--dl-lead", min: 3, where: "A now mark on the lead tile" },
  { fg: "--dl-now", bg: "--dl-card", min: 3, where: "Now line on the calendar grid, phase track" },
  { fg: "--dl-now", bg: "--dl-panel-sunk", min: 3, where: "Now line on a tile or a sunk track" },
  { fg: "--dl-now", bg: "--dl-panel", min: 3, where: "Now line on the page (empty-state day grid)" },
  { fg: "--dl-ramp-3", bg: "--dl-card", min: 3, where: "Stage bar and phase track, third step" },
  { fg: "--dl-ramp-4", bg: "--dl-card", min: 3, where: "Stage bar, last step" },
  { fg: "--dl-panel", bg: "--dl-ink", min: 4.5, where: "Stage stepper, current step label" },
  ...[1, 2, 3, 4].map((n) => ({ fg: `--dl-avatar-${n}-ink`, bg: `--dl-avatar-${n}`, min: 4.5, where: `Avatar initials, tint ${n}` })),
  ...["notes", "finance", "tasks", "calendar", "views", "projects", "crm"].map((m) => ({ fg: `--dl-shell-mod-${m}`, bg: "--dl-lead-soft", min: 3, where: `${m} glyph on the lead tile's chip` })),
  { fg: "--dl-switch-thumb-off", bg: "--dl-field-line", min: 3, where: "Switch thumb, off" },
  { fg: "--dl-switch-thumb-on", bg: "--dl-primary-fill", min: 3, where: "Switch thumb, on" },
  { fg: "--dl-event-dot", bg: "--dl-panel", min: 3, where: "Today week strip: a day with something on it", only: "dark" },
  { fg: "--dl-cal-arc", bg: "--dl-cal-track", min: 3, where: "A meeting's live arc on its track", only: "dark" },
];

// Generated-UI chart series (src/chart-palette.json, also read by apps/web/src/genui/Render.tsx), drawn on the
// card in each palette. Not held to a WCAG minimum: each must stay at or above its ratio of 2026-11-29, so a
// change can raise a colour's contrast but never lower it. Light gold was #c99a2e (2.58:1); P7 (founder,
// 2026-11-30) darkened it to #b68c2a, 3.10:1, so every light series now clears 3:1 for graphics.
const chartPalette = JSON.parse(readFileSync(new URL("../src/chart-palette.json", import.meta.url), "utf8"));
const chartFloors = {
  light: [4.71, 5.31, 3.25, 17.75, 3.25, 5.03, 3.1],
  dark: [5.62, 5.69, 8.52, 5.35, 5.83, 7.97, 8.80],
};
const chartRows = [["light", light], ["dark", dark]].flatMap(([theme, tokens]) => {
  const colours = chartPalette[theme];
  if (!Array.isArray(colours) || colours.length !== chartFloors[theme].length) throw new Error(`src/chart-palette.json: expected ${chartFloors[theme].length} ${theme} colours`);
  return colours.map((hex, i) => {
    const ratio = contrastRatio(hex.toLowerCase(), tokens.get("--dl-card"));
    const ok = ratio >= chartFloors[theme][i];
    return { pair: `${theme}: chart ${i + 1} ${hex} on card`, ratio: `${ratio.toFixed(2)}:1`, min: `${chartFloors[theme][i]}:1`, status: ok ? "pass" : "FAIL", where: "Generated-UI chart series (today's ratio is the floor)", ok };
  });
});

const rows = [["light", light], ["dark", dark]].flatMap(([theme, tokens]) => pairs.filter((pair) => !pair.only || pair.only === theme).map((pair) => {
  const fgHex = tokens.get(pair.fg);
  const bgHex = tokens.get(pair.bg);
  if (!fgHex) throw new Error(`Missing token ${pair.fg} in src/tokens.css`);
  if (!bgHex) throw new Error(`Missing token ${pair.bg} in src/tokens.css`);
  const ratio = contrastRatio(fgHex, bgHex);
  const ok = ratio >= pair.min;
  return {
    pair: `${theme}: ${pair.fg.slice(5)} on ${pair.bg.slice(5)}`,
    ratio: `${ratio.toFixed(2)}:1`,
    min: `${pair.min}:1`,
    status: ok ? "pass" : "FAIL",
    where: pair.where,
    ok,
  };
}));

rows.push(...chartRows);

const wPair = Math.max(4, ...rows.map((r) => r.pair.length));
const wRatio = Math.max(5, ...rows.map((r) => r.ratio.length));
const wMin = Math.max(3, ...rows.map((r) => r.min.length));
const wStatus = 6;

const line = (p, r, m, s, w) =>
  `${p.padEnd(wPair)}  ${r.padStart(wRatio)}  ${m.padStart(wMin)}  ${s.padEnd(wStatus)}  ${w}`;

console.log(line("PAIR", "RATIO", "MIN", "STATUS", "WHERE"));
console.log("-".repeat(wPair + wRatio + wMin + wStatus + 16));
for (const r of rows) {
  console.log(line(r.pair, r.ratio, r.min, r.status, r.where));
}

const failed = rows.filter((r) => !r.ok);
if (failed.length > 0) {
  console.error(`\n${failed.length} of ${rows.length} contrast check(s) FAILED.`);
  process.exit(1);
}
console.log(`\nAll ${rows.length} contrast checks passed.`);
