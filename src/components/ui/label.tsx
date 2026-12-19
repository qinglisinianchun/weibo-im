import * as React from "react"

import { cn } from "@/lib/utils"

/*
 * Base UI has no standalone label part: `Field.Label` only exists inside a `Field.Root`, where it
 * wires up `htmlFor` automatically. This is the plain styled `<label>` for everything else.
 */
function Label({ className, ...props }: React.ComponentProps<"label">) {
  return (
    <label
      data-slot="label"
      className={cn(
        "flex items-center gap-2 text-base leading-none font-medium text-foreground select-none peer-disabled:cursor-not-allowed peer-disabled:opacity-50 has-disabled:cursor-not-allowed has-disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
}

export { Label }
