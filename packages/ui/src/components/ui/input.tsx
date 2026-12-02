import * as React from "react"

import { cn } from "@dayline/ui/lib/utils"

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        // Dayline: 40 px field on the card surface, accent focus outline from the base layer.
        "placeholder:text-ink-faint h-10 w-full min-w-0 rounded-control border border-field-line bg-card px-3 text-base text-ink transition-[border-color] disabled:cursor-not-allowed disabled:opacity-50 md:text-sm",
        "aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
        className
      )}
      {...props}
    />
  )
}

export { Input }
