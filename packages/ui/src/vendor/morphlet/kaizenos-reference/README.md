Reference only, not compiled. These are KaizenOS's app wrappers around morphlet-web (MorphPopover, MorphSelect,
press-time origin capture). Port them into `packages/ui/src/motion/` with Dayline imports. Gotchas learned in
KaizenOS:
- Capture the origin at press time, not focus time.
- One owner per surface (never fade a menu while a drawer scales in).
- No `!important` reduced-motion resets.
- StrictMode-safe mounting.
- A `MorphSelect` inside a `<label>` double-fires; use a sibling `<label htmlFor>` instead.
