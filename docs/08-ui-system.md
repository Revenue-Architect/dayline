# Dayline UI system: primitives, motion and design-engineering rules

Status: decided by the founder on 2026-11-27 (ADR-024). This document is the contract for every UI change.

## 1. Visual direction (locked)

The look is calm and quiet:
- A black app background (`--dl-shell #101012`).
- White floating surfaces (`--dl-panel #fcfcfb`, cards `#ffffff`) with rounded corners (18 px for panels, 14 px for cards).
- Compact monochrome navigation and a restrained vermilion accent.
- Hanken Grotesk for type.

Tokens live in `packages/ui/src/tokens.css`, with contrast checked in PRD §12. Brand assets must be original (ADR-023).

**Dark mode (ADR-048, 2026-11-29).** Option A: in Dark the frame turns warm off-white (`#f1f1ee`) and the workspace turns dark grey (`#17181a` panel, `#202124` card, `#ececea` ink).
- Both palettes are in `tokens.css`; use roles, never raw colours. Frame surfaces use `--dl-shell-*`; anything inside the workspace uses the panel/card/ink tokens; text on a fill uses its foreground role (`text-on-primary`, `text-on-brand`, `bg-toast text-toast-ink`).
- Dark keeps the vermilion for the strongest fill: primary buttons, generated-UI buttons, checked switches and a single chart series are red with dark text (`--dl-primary-fill`), never white.
- `dark:` in Tailwind means the root theme, not the nearest `data-theme` (the phone glass bar sets its own).
- Settings › Appearance: System, Light or Dark, per browser. The switch is KaizenOS's circular reveal from the press.
- Check a new colour with `node packages/ui/scripts/check-contrast.mjs` (both themes) and at 375 and 1440 px in both themes.

**Colour as one system (founder, 2026-11-30: screens felt "dull, all black and grey"; spec `docs/plans/2026-11-30-create-flows-and-morph-polish.md` §8 and §11, ADR-050).** Four families, one meaning each:
- **Neutral:** structure, text, chips with no state.
- **Accent (vermilion):** create, "you are here", the primary action in dark, urgent. Never a record's state.
- **Status:** `ok` done or healthy, `info` under way or waiting on someone, `warn` needs a look, `danger` late or broken, `neutral` not started or parked. A status is shown with `StatusPill` (wash, text and a glyph; colour is never the only signal). Danger is crimson (OKLCH hue 12), 19° from the accent, so "overdue" and "create" differ at a glance.
- **Module identity:** a tint on a module's own glyph only (`--dl-mod-*` on workspace surfaces, `--dl-shell-mod-*` in the rail; `data-mod` on the element). Never on a border, bar or whole card.
- Chart series stay `chart-palette.json`. Every pair is in `check-contrast.mjs`, both themes.

**The identity kit (founder, 2026-12-01: "too boring and plain"; spec `docs/plans/2026-12-01-modules-depth-and-identity.md` §4).** Four marks that only Dayline makes, all in `packages/ui/src/components/identity.tsx` and `styles/identity.css`, all in the gallery (`/ui.html`, with a Light/Dark switch):
- **The now line.** One 2 px vermilion line (`--dl-now`, `NowLine`) marks the present on anything with time on it: the calendar grid (FullCalendar's indicator, with a 6 px dot), a phase track, the day grid. It is the only accent inside content, and it marks a point on an axis: it never outlines or edges anything.
- **The lead tile.** At most one tile per page is filled with the frame's colour (`--dl-lead`, black in Light, off-white in Dark) with 40 px numerals (34 px under 480 px): `<Stats lead>` makes the first `Stat` lead; `StatStrip(lead, [others])` in generated UI. It re-points the workspace roles inside it, so labels, status text (the other theme's inks), glyph chips and module glyphs invert without knowing it. Today it leads CRM › Deals (open value), a CRM company, a project (days to target) and Finance (outstanding); an invoice does not, because Finance's strip already leads.
- **Ink, not hue, for order.** Stages and phases step from light grey to full ink (`--dl-ramp-1` … `-4`; `StageBar`, `PhaseTrack`, `StageStepper`). Steps 1 and 2 are under 3:1, so a ramp is never the only signal: segments have 4 px gaps and every one has its label in text.
- **Pills.** Buttons, icon buttons, chips and stepper steps are pills (`--dl-radius-pill`); text fields and selects keep 10 px, so a button and a field never look alike.
- **Nesting.** A rounded box inside another uses the outer radius minus the gap, never under 8 px: panel 18, a card 4 px inside it 14, a tile 4 px inside a card 10.
- Also: initials `Avatar`s (four tints from the name, so a person keeps theirs; no ring), the `DayGrid` behind an empty list (faint 24 px lines and the now line at this time of day), and `DigitRise` (digits rise 8 px, 240 ms, 25 ms apart, when a number first shows in a session and when it changes; never on a refetch of the same value). Numbers are 600 weight with tight tracking (`.dl-num`).

**Sections, not walls (founder, 2026-12-02; ADR-061).** Text the agent wrote is drawn as filled tiles, never with long rules:
- A tile is `--dl-well`, 12 px corners, no border and no accent bar, 8 px apart. Text on it uses `--dl-on-well` for its quiet label. `.dl-sections`, `.dl-tile`, `.dl-steps`, `.dl-facts` and `.dl-timeline` are in `apps/web/src/markdown.css`, so a screen can use the same tiles for its own parts.
- What the agent is doing has one mark and one wording everywhere, from `components/AgentState.tsx`: a dashed ring (starting or paused), a turning arc (working), a triangle (stopped), a check (done). The ring on Chat is the only one in the navigation.

**Closer to a reference app's calm (founder, 2026-11-28; review `docs/reviews/2026-11-28-ux-journeys.md`).** General style only, never copied layouts or assets (ADR-023):
- Lists are plain rows on the page, not boxed cards (`listCardClass`): hover tints, the selected row is white with an ink outline.
- Page titles are large (28 px, 700, tight tracking) with the date or count on their own line; no rule under the header.
- Section labels are sentence case, quiet and aligned with the rows' text; empty states are one quiet line.
- Today opens with a one-line summary with tinted counts.

## 2. Core primitives, in priority order

All of these reach screens through one package, the design system **`@dayline/ui`** (ADR-025; how to use and extend it: `packages/ui/README.md`; agent playbook: the `dayline-ui` project skill).

| Need | Use | Notes |
|---|---|---|
| **Multi-state buttons and every surface that grows from a control** (menus, popovers, selects, the create card, snooze picker, Approve → working → done, the card-action sheet on phones) | **morphlet-web**, vendored in `packages/ui/src/vendor/morphlet/` | The founder's rule from KaizenOS is **one card per surface**: a control morphs into its panel and folds back. Port `MorphPopover`, `MorphSelect` and `morphOrigin` from `kaizenos-reference/`. Springs use SwiftUI-style `{response, dampingFraction}`, retargetable, with `SPEED = 0.7` (the founder liked it faster). |
| **Motion foundation**: named springs, press feedback, sliding indicators (tabs, the Inbox view switcher), drag (swipe-to-triage on phones), lift menus, layout transitions, scroll-edge fades, the glass bottom bar | **FluidKit** `@fluidkit/react` 2.0.0 (MIT) plus `@fluidkit/react/style.css` | Headless and framework-agnostic. Components and hooks: `Glass`/`Glass.Group`, `Morph`, `Indicator`, `Drag`, `Lift.*`, `Layout`, Scroll Edge, Motion springs, Text, `usePress`. Use it wherever morphlet isn't the owner of the surface. |
| **Ready-made components and blocks** (empty states, settings forms, stat tiles, timeline rows, animated text, skeletons) | **Watermelon UI** via the shadcn registry, configured as the `@watermelon` namespace in `packages/ui/components.json`: `pnpm --filter @dayline/ui ui:add @watermelon/<name>` | Lands in `packages/ui/src/components/ui/`. Restyle every copied component to Dayline tokens. Record its source in `THIRD_PARTY_NOTICES.md`. Watermelon's hosted MCP and the shadcn MCP are configured in `.mcp.json` for searching. |
| **Toasts** (undo after a swipe) | **sonner** 2.0.8 (MIT, Emil Kowalski) via `Toaster`/`toast` in `@dayline/ui` | Dark pill at the bottom, above the phone bar. |
| Low-level fallbacks | `motion` 14.x, CSS transitions, `@starting-style`, WAAPI | Only when the three above don't cover it. |

**Shared-geometry morphs (founder, 2026-11-28, from FluidKit's morph demo and morphlet's demo; `.reanimate/spec.md`).** A control that opens into a card, or a card with more than one state, is **one surface** that grows from the control's own box and stays on its side of the screen. Pieces the states share fly to their match, and the new contents focus in mid-flight.

- **Tool:** FluidKit `Morph` (`Morph.Match` for shared pieces), wrapped by `useMorphCard` in `@dayline/ui`. FluidKit leaves Escape, outside presses, focus and hiding the states that are away to the app; the hook adds them.
- **Light surface:** the trigger shares the card's light surface (`dl-morph-pill`), so nothing changes colour mid-flight.
- **Where it is used:**
  - "+ New" at the top right of Today, Tasks and Notes. The pill grows into a menu, which reshapes into the task or note form; "+ New" and the picked word fly into the form's heading. Nothing is created until the form is submitted.
  - A task row grows in place into the task's card, its title flying into the title field.
  - `ConfirmButton`, in place of the browser's `confirm()`.
- **Layout:** cards are laid out where they appear (`dl-morph-card`, absolutely positioned over their trigger), not centred, and not as bottom sheets.
- **Popovers too (founder, 2026-11-28):** `MorphPopover` (Snooze, Dismiss reasons, the kind filter, the model picker, tool calls, the chat pickers, More) is built on the same FluidKit morph, with its props unchanged. The panel grows from its button toward the room there is: down from a button in the upper part of the screen, up from the phone bar or the composer. It lines up with the button's left or right edge by which half of the screen the button is in. There are no bottom sheets.
- **Morphlet** remains only behind `MorphButton`'s label swap.

**Ownership rule.** Each surface has exactly one motion owner: FluidKit `Morph` (through `useMorphCard`) for every control that grows into a card or a popover, and every card with more than one state; morphlet for `MorphButton`'s label swap; FluidKit for indicators, drag and lift; on desktop, the shell grid's CSS transition for the Assistant column, and on phones `useGrowFrom` (WAAPI clip-path) for the Assistant sheet; and CSS for hover and press. Never stack two animated layers on the same surface.

The Assistant drawer is not a morphlet tray, because morphlet trays are modal (they make the page inert) and the drawer must stay usable beside the page it talks about.

**Assistant layout (founder, 2026-11-27).** The Assistant is a separate card panel beside the workspace, as in a reference app, never an overlay on top of the app. It takes its own grid column at every width from 768 px up; only phones (below 768 px) show it as a full sheet. Screens inside the workspace lay out by the workspace card's width (`container: workspace`), not the window's. Beside the page, the Assistant is a column of the shell grid that is 0 px when closed. Opening animates the column's width (a CSS transition on `grid-template-columns`: 420 ms to open, 300 ms to close, on the drawer curve), so the workspace card narrows and moves left in step. The Assistant keeps its full width, with its left edge (the gap and rounded corners) pinned to the column's left, so it slides in whole from the right edge. Nothing snaps and nothing fades in over the page (founder, 2026-11-28: the old short slide-and-fade left the workspace jumping a frame early and a grey ghost). On phones, where it is a sheet, it grows out of the bar button, and the glass bar fades out in place while it does, so the sheet's rounded edge never sweeps across a half-covered bar.

## 3. Migration plan (done 2026-11-27 except where noted)

1. **(Done 2026-11-27.) Add Tailwind 4 alongside the existing CSS.** Use `@tailwindcss/vite`. Map Tailwind theme tokens to the `--dl-*` variables, keep `styles.css` working, and convert screens gradually.
2. **(Done 2026-11-27; FluidKit's own springs are used as is, so no `motion-tokens.ts` until a surface needs a named Dayline spring. Morphlet runs at KaizenOS's latest `SPEED = 0.7 × 0.85`.) Add FluidKit.** Install `@fluidkit/react` (now a dependency of `packages/ui`, whose `styles/theme.css` imports its CSS). Use FluidKit springs as the default.
3. **(Done 2026-11-27, MorphSelect still to port.) Wire up morphlet.** Make `packages/ui` a TS package exporting `vendor/morphlet`. Port `MorphPopover`, `MorphSelect` and `morphOrigin` into `packages/ui/src/motion/`.
4. **(Done 2026-11-27. MorphSelect waits for a form that needs a select.) Convert the screens, in this order:**
   - **Inbox card actions.** Snooze becomes a MorphPopover with presets. Approve becomes a multi-state morph button (idle → "Working…" → done/unknown). Dismiss gets an optional reason picker (done 2026-11-27: Dismiss, or Dismiss because Not useful / Already handled / Wrong or out of date / Don't want cards like this; `D` dismisses at once).
   - **Inbox view tabs.** Use a FluidKit `Indicator`.
   - **Phone bottom bar.** Use FluidKit `Glass` on the black shell.
   - **Swipe triage on phones** (FR-IN-9). Use FluidKit `Drag`, with momentum dismissal and undo.
   - **Assistant drawer.** Morph from the rail button. (Changed 2026-11-27: on desktop it enters within its own column; see the Assistant layout note in §2.)
   - **Chat tool pills.** Expand into a detail panel with a morph.
   - **Settings.** Use Watermelon form blocks.
5. **Test.** (Done: `apps/web/tests/morph.spec.ts`, desktop and phone.) Keep the server tests green. Add a Playwright check that each surface keeps **one** card through a morph. Frame-by-frame review done 2026-11-27: `docs/reviews/2026-11-27-motion-review.md` (tool: `apps/web/tests/motion-frames.spec.ts`).

## 4. Design-engineering rules (Emil Kowalski's principles, applied)

- **Should it animate?**
  - Keyboard actions (J/K/A/S/D, ⌘K) **never** animate.
  - Things seen tens of times a day (Inbox list moves) get minimal or no motion.
  - Drawers, morph cards and toasts get standard motion.
  - Rare moments, like the first agent card and an empty Inbox, can delight.
- **Purpose.** Every animation states its job: spatial consistency, state change, feedback, or preventing a jarring change.
- **Easing.** Never `ease-in` for UI.

  ```
  --ease-out: cubic-bezier(0.23,1,0.32,1);  --ease-in-out: cubic-bezier(0.77,0,0.175,1);  --ease-drawer: cubic-bezier(0.32,0.72,0,1)
  ```

  Entering or exiting uses ease-out, moving on screen uses ease-in-out, and hover or colour uses `ease`.
- **Duration.**

  | Element | Duration |
  |---|---|
  | Press | 100–160 ms |
  | Tooltip | 125–200 ms |
  | Dropdown or morph panel | 150–250 ms |
  | Drawer or sheet | ≤ 500 ms |

  Exit is faster than enter.
- **Press.** Every pressable gets `scale(0.97)` on `:active` with a 160 ms ease-out.
- **Entrances.** Never animate from `scale(0)`; start at 0.95 plus opacity.
- **Popovers** scale from their trigger (`transform-origin` set to the trigger). Modals stay centred.
- **Springs** are for interruptible things: drag, morph and gestures. Bounce is 0.1–0.3 and only for drag-dismiss.
- **Performance.**
  - Animate only `transform` and `opacity`. Three exceptions:
    - A task opened in a list (Tasks, Today, a note, a project) animates its scene's `height` like an accordion (founder, 2026-11-30: everywhere, not only inside a box) (`.task-scene--inline`, 320 ms open, 260 ms close, the morph's own durations), so the box grows with the card instead of the card floating over it (founder, 2026-11-30; spec `docs/plans/2026-11-30-create-flows-and-morph-polish.md` §3). FluidKit still owns the card; the scene draws nothing. Its cost is a reflow of the box each frame while it moves.
    - `useGrowFrom` (the phone Assistant sheet) also animates `clip-path`, so the panel can be cropped to its trigger's shape without squashing its content.
    - The desktop Assistant column animates `grid-template-columns`. It is a layout animation, chosen on purpose because the founder asked for the middle card to narrow smoothly as the Assistant comes in; a transform would squash the page. Its cost is a reflow of the workspace each frame for 420 ms. A known side effect: at window widths where the workspace crosses 560 px mid-way, the container-query layouts switch during the slide (Gemini QA round 1, finding 4).
  - Prefer CSS or WAAPI under load. Motion layout animations run on the main thread.
  - Don't drive per-frame values through inherited CSS variables.
- **Interruptible.** Use transitions rather than keyframes for anything that can be retriggered fast.
- **Blur.** Use 2 px blur to bridge crossfades between button states.
- **Stagger.** 30–80 ms, non-uniform, and never blocking input.
- **Hover** is gated behind `@media (hover: hover) and (pointer: fine)`.
- **Reduced motion.** Fewer and gentler animations, not zero. Keep opacity changes and remove movement. Don't add `!important` resets, which killed morphs in KaizenOS.
- **Reviews.** Write every UI review as a `| Before | After | Why |` table. Review motion the next day, and in slow motion.
