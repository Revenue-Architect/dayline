/**
 * Dayline design system (ADR-025): every reusable UI primitive, one import.
 *
 *   import { Button, Badge, MorphPopover, MenuItem, SwipeRow, toast } from "@dayline/ui";
 *
 * Layers, lowest first:
 *  - tokens.css + styles/theme.css: the look (import "@dayline/ui/styles.css" once).
 *  - components/ui/*: shadcn/Watermelon registry primitives, restyled to the tokens.
 *  - components/*, hooks/*: Dayline primitives built on FluidKit and the vendored morphlet.
 *  - motion/*: morphlet wrappers (one card per surface).
 */
export { cn } from "./lib/utils";

// Registry primitives (Watermelon via the pinned shadcn CLI: `pnpm --filter @dayline/ui ui:add @watermelon/<name>`)
export { Button, buttonVariants } from "./components/ui/button";
export { Badge, badgeVariants } from "./components/ui/badge";
export { Alert, AlertTitle, AlertDescription } from "./components/ui/alert";
export { Card, CardHeader, CardTitle, CardDescription, CardAction, CardContent, CardFooter } from "./components/ui/card";
export { Input } from "./components/ui/input";
export { Textarea } from "./components/ui/textarea";
export { Label } from "./components/ui/label";
export { Separator } from "./components/ui/separator";
export { Skeleton } from "./components/ui/skeleton";
export { Switch } from "./components/ui/switch";
export { CopyButton, copyText } from "./components/ui/copy";

// Dayline primitives
export { Kbd, SectionTitle, EmptyState, StatusDot, Field, listCardClass, chipClass } from "./components/basics";
export { SegmentedTabs } from "./components/segmented-tabs";
export { MenuLabel, MenuItem } from "./components/menu";
export { SwipeRow, type SwipeAction } from "./components/swipe-row";
// The identity kit (spec 2026-12-01 §4): lead tile, now line, ink ramp, avatars, day grid, rising digits.
export { NowLine, StatStrip, StageBar, PhaseTrack, StageStepper, Avatar, DayGrid, DigitRise, LeadTile, rampStep, type StageBarStage, type PhaseTrackPhase } from "./components/identity";
export { Toaster, toast } from "./components/toaster";
export { useGrowFrom } from "./hooks/use-grow-from";
export { glass } from "@fluidkit/react";

// Motion (morphlet)
export { MorphPopover, MorphButton, consumeMorphOrigin, useMorphCard, type MorphPopoverProps } from "./motion";
// Shared-geometry morphs: states with matched pieces (FluidKit Morph), wrapped by useMorphCard.
export { Morph, Indicator } from "@fluidkit/react";
// A drag with snap points (FluidKit Drag): the CRM board moves a card to a column or a Won/Lost well (spec 2026-12-01 §3.1, D12).
export { useDrag } from "@fluidkit/react";
// Named views inside one MorphPopover card (a menu that reshapes into the form it opens).
export { Tray } from "./vendor/morphlet/morphlet";
