import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@dayline/ui/lib/utils"

// Watermelon `alert`, restyled as Dayline's banner. Only errors interrupt a screen reader
// (role=alert); warnings and notes are polite (role=status).
const alertVariants = cva(
  // Dayline: flex, so plain text works as well as an icon + AlertTitle/AlertDescription.
  "relative flex w-full items-start gap-2.5 rounded-control px-3 py-2.5 text-[13px] [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-current",
  {
    variants: {
      variant: {
        warn: "bg-warn-wash text-alert-warn-ink",
        error: "bg-danger-wash text-alert-error-ink",
        note: "bg-panel-sunk text-ink-muted",
      },
    },
    defaultVariants: { variant: "warn" },
  }
)

function Alert({
  className,
  variant,
  role,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof alertVariants>) {
  return (
    <div
      data-slot="alert"
      role={role ?? (variant === "error" ? "alert" : "status")}
      className={cn(alertVariants({ variant }), className)}
      {...props}
    />
  )
}

function AlertTitle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-title"
      className={cn("font-semibold", className)}
      {...props}
    />
  )
}

function AlertDescription({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-description"
      className={cn("grid flex-1 justify-items-start gap-1 [&_p]:leading-relaxed", className)}
      {...props}
    />
  )
}

export { Alert, AlertTitle, AlertDescription }
