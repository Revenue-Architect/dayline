import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@dayline/ui/lib/utils"

// Watermelon `badge`, restyled as Dayline's pill: small, rounded, tinted by meaning.
const badgeVariants = cva(
  "inline-flex h-5 w-fit shrink-0 items-center gap-[5px] overflow-hidden whitespace-nowrap rounded-full px-2 text-[11.5px] font-semibold [&>svg]:pointer-events-none [&>svg]:size-3",
  {
    variants: {
      variant: {
        neutral: "bg-panel-sunk text-ink-muted",
        urgent: "bg-brand text-brand-ink",
        high: "bg-danger-wash text-danger-ink",
        warn: "bg-warn-wash text-warn",
        brand: "bg-brand-wash text-brand-strong",
        // Status (spec 2026-11-30 §8): done or healthy, and under way or waiting on someone. Always with a glyph.
        ok: "bg-ok-wash text-ok-ink",
        info: "bg-info-wash text-info",
      },
    },
    defaultVariants: { variant: "neutral" },
  }
)

function Badge({
  className,
  variant,
  asChild = false,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : "span"

  return (
    <Comp
      data-slot="badge"
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  )
}

export { Badge, badgeVariants }
