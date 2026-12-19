"use client"

import { Toggle as TogglePrimitive } from "@base-ui/react/toggle"
import { ToggleGroup as ToggleGroupPrimitive } from "@base-ui/react/toggle-group"
import { type VariantProps } from "class-variance-authority"

import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"

function ToggleGroup<Value extends string>({
  className,
  ...props
}: ToggleGroupPrimitive.Props<Value>) {
  return (
    <ToggleGroupPrimitive<Value>
      data-slot="toggle-group"
      className={cn(
        "flex w-fit items-center gap-1 rounded-lg data-disabled:opacity-50 data-[orientation=vertical]:flex-col data-[orientation=vertical]:items-stretch",
        className
      )}
      {...props}
    />
  )
}

function ToggleGroupItem<Value extends string>({
  className,
  variant = "ghost",
  size = "default",
  ...props
}: TogglePrimitive.Props<Value> & VariantProps<typeof buttonVariants>) {
  return (
    <TogglePrimitive<Value>
      data-slot="toggle-group-item"
      className={cn(
        buttonVariants({ variant, size }),
        "data-pressed:bg-accent data-pressed:text-accent-foreground data-pressed:hover:bg-accent data-disabled:pointer-events-none data-disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
}

export { ToggleGroup, ToggleGroupItem }
