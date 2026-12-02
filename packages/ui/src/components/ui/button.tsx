import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@dayline/ui/lib/utils"

// Watermelon `button` (shadcn registry), restyled for Dayline: black primary on white surfaces, pill corners
// (identity kit, spec 2026-12-01 §4.3; fields keep 10 px so a button and a field never look alike), 0.97 press on 160 ms ease-out, 44 px tall on phones, hover only for fine pointers.
const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-[7px] whitespace-nowrap rounded-full border font-semibold text-sm transition-[background-color,border-color,color,scale] duration-[160ms] ease-out [&_svg]:pointer-events-none [&_svg]:shrink-0 active:not-disabled:scale-[0.97] motion-reduce:active:not-disabled:scale-100 disabled:cursor-default disabled:opacity-50",
  {
    variants: {
      variant: {
        secondary: "border-line-strong bg-card text-ink hover:not-disabled:bg-panel-sunk",
        primary: "border-primary-fill bg-primary-fill text-on-primary hover:not-disabled:bg-primary-fill-hover",
        ghost: "border-transparent bg-transparent text-ink-muted hover:not-disabled:bg-panel-sunk hover:not-disabled:text-ink",
        brand: "border-brand-strong bg-brand-strong text-on-brand hover:not-disabled:bg-brand-hover",
        link: "h-auto border-transparent bg-transparent px-0 text-brand-strong underline-offset-4 hover:underline",
      },
      size: {
        default: "h-[34px] px-3.5 max-md:h-11",
        sm: "h-8 px-3 text-[13px]",
        icon: "size-[34px] p-0 max-md:size-11",
        "icon-sm": "size-8 p-0",
      },
    },
    defaultVariants: { variant: "secondary", size: "default" },
  }
)

function Button({
  className,
  variant = "secondary",
  size = "default",
  asChild = false,
  type = "button",
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      type={asChild ? undefined : type}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
