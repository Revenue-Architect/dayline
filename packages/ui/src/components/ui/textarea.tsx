import * as React from "react"

import { cn } from "@dayline/ui/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        // Dayline: sunk panel fill, roomy line height for drafts.
        "aria-invalid:border-destructive flex min-h-16 w-full resize-none rounded-control border border-field-line bg-panel px-3 py-2.5 text-base leading-[1.55] text-ink placeholder:text-ink-faint disabled:cursor-not-allowed disabled:opacity-60 md:text-sm",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
