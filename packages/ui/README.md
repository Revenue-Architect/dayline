# @dayline/ui — the Dayline design system

Every reusable piece of Dayline's interface lives here, and screens import it from one place:

```tsx
import "@dayline/ui/styles.css"; // once, first, in the app entry
import { Button, Badge, MorphPopover, MenuItem, SegmentedTabs, SwipeRow, toast } from "@dayline/ui";
```

Decision record: ADR-025 (`docs/03-adr-log.md`). Look and motion rules: `docs/08-ui-system.md`.

## Layers

| Layer | Where | What |
|---|---|---|
| Tokens | `src/tokens.css` | `--dl-*` colours, radii, shadows, font. **The source of truth.** Nothing else hard-codes a colour. |
| Theme | `src/styles/theme.css` | Tailwind 4 (with preflight), the Tailwind theme mapped onto the tokens, the fonts, FluidKit's CSS, the motion skins, and the cascade-layer order. Exposes Dayline names (`bg-shell`, `text-ink-muted`, `bg-brand`) **and** the shadcn names Watermelon components use (`bg-primary`, `text-muted-foreground`, `bg-accent`). In shadcn's names, `accent` means the hover grey; Dayline's vermilion is `brand`. |
| Registry primitives | `src/components/ui/*` | Components installed from the shadcn registry (Watermelon UI, `@watermelon/*`), restyled to the tokens. We own this code: edit it in place, and mark Dayline changes with a `// Dayline:` comment. |
| Dayline primitives | `src/components/*`, `src/hooks/*` | Pieces no registry has: `Kbd`, `Field`, `EmptyState`, `SectionTitle`, `StatusDot`, `listCardClass`, `SegmentedTabs` (FluidKit Indicator), `MenuLabel`/`MenuItem`, `SwipeRow` (FluidKit Drag), `Toaster`/`toast` (sonner), `useGrowFrom` (non-modal panel that grows from its trigger, or enters from its own edge when there is no trigger to grow from). |
| Motion | `src/motion/*`, `src/vendor/morphlet/` | `MorphPopover` (a button that becomes its card) and `MorphButton` (one button, several states), on the vendored morphlet. |

## Which tool owns what (one motion owner per surface)

| Need | Use |
|---|---|
| A control that opens a menu, picker or detail card | `MorphPopover` + `MenuLabel`/`MenuItem` (morphlet) |
| A button that changes state in place (Approve → Working…) | `MorphButton` (morphlet `Tray.Morph`) |
| A sliding selection (tabs, segmented views) | `SegmentedTabs` (FluidKit `Indicator`) |
| Drag or swipe | `SwipeRow` / FluidKit `useDrag` |
| A glass surface | `glass()` / FluidKit `Glass` |
| A non-modal panel that grows from its button, or enters within its own space | `useGrowFrom` (WAAPI; from a trigger: clip-path morph; with no trigger: slide and fade from `edge`; reversible mid-flight, ease-out close) |
| Transient feedback with Undo | `toast()` (sonner) |
| Plain controls: buttons, fields, cards, badges, banners, switches, skeletons, copy | `components/ui/*` (Watermelon registry) |
| Hover and press | CSS in the component (`hover:` only fires on fine pointers; press is `scale(0.97)`) |

## Adding a component

1. **Look here first.** `src/index.ts` lists everything; the gallery shows it (below).
2. **Then look for an existing one.** Search Watermelon UI (850+ components and blocks, MIT), which is set up as the `@watermelon` shadcn registry:
   ```powershell
   pnpm --filter @dayline/ui ui:search @watermelon -q "notification"
   pnpm --filter @dayline/ui ui:view @watermelon/notification-1
   ```
   Agents can use the Watermelon MCP (`search`, `get_component`, `get_inspiration`) and the shadcn MCP (registry search and view), both in `.mcp.json`. The default shadcn registry works too (`ui:add dialog`).
3. **Install it into this package:**
   ```powershell
   pnpm --filter @dayline/ui ui:add @watermelon/<name>
   ```
   Answer **No** if it asks to overwrite `src/lib/utils.ts`. Files land in `src/components/ui/`, with imports rewritten to `@dayline/ui/lib/utils`. Pin any new dependency versions in `package.json` (the CLI writes `^` ranges).
4. **Restyle it to the tokens:** Dayline radii (`rounded-control`, `rounded-card`), `text-ink*`, `bg-panel*`, `border-line*`. Remove `dark:` variants (Dayline's surfaces are white on black, not themed). Follow `docs/08-ui-system.md` §4: never animate from `scale(0)`, never `ease-in`, transform and opacity only. Prefer CSS to `motion` for small effects.
5. **Export it** from `src/index.ts`, **show it** in the gallery (`apps/web/src/gallery/main.tsx`), and record its source in `THIRD_PARTY_NOTICES.md`.

## Gallery and checks

- Gallery: run the web dev server and open `http://127.0.0.1:5173/ui.html`. It is dev-only (not in the production build) and needs no API or login.
- Morph checks (Playwright, installed Google Chrome, desktop and phone): `pnpm --filter @dayline/web test:ui`.
- Typecheck: `pnpm --filter @dayline/ui typecheck`.
