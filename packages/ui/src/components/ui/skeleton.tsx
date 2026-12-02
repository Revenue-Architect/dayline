import { cn } from "@dayline/ui/lib/utils"

function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      className={cn("bg-panel-sunk animate-pulse rounded-control", className)}
      {...props}
    />
  )
}

export { Skeleton }
