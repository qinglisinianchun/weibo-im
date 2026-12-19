"use client"

import * as React from "react"
import { Select as SelectPrimitive } from "@base-ui/react/select"
import { cva } from "class-variance-authority"
import { CheckIcon, ChevronDownIcon, ChevronUpIcon } from "lucide-react"

import { cn } from "@/lib/utils"

type SelectSize = "default" | "sm"

/*
 * The agent sidebar is a third of the window wide, so a select rendered there has to be visibly
 * denser than one on the IM side. Rather than making every call site repeat `size="sm"` on the
 * trigger, the content and every item, the root publishes the size once and the parts read it
 * back. Each part still accepts an explicit `size` for the rare mixed case.
 */
const SelectSizeContext = React.createContext<SelectSize>("default")

function useSelectSize(size?: SelectSize): SelectSize {
  const inherited = React.useContext(SelectSizeContext)
  return size ?? inherited
}

function Select<Value, Multiple extends boolean | undefined = false>({
  size = "default",
  ...props
}: SelectPrimitive.Root.Props<Value, Multiple> & { size?: SelectSize }) {
  return (
    <SelectSizeContext.Provider value={size}>
      <SelectPrimitive.Root<Value, Multiple> {...props} />
    </SelectSizeContext.Provider>
  )
}

const selectTriggerVariants = cva(
  "group/select-trigger flex w-full items-center justify-between gap-2 rounded-lg border border-input bg-transparent whitespace-nowrap transition-colors outline-none select-none hover:not-data-disabled:bg-muted focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 data-disabled:pointer-events-none data-disabled:opacity-50 disabled:pointer-events-none disabled:opacity-50 data-[popup-open]:bg-muted aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      size: {
        default: "h-8 px-2.5 text-base [&_svg:not([class*='size-'])]:size-4",
        sm: "h-7 px-2 text-sm [&_svg:not([class*='size-'])]:size-3.5",
      },
    },
    defaultVariants: {
      size: "default",
    },
  }
)

function SelectTrigger({
  className,
  children,
  size,
  ...props
}: SelectPrimitive.Trigger.Props & { size?: SelectSize }) {
  const resolvedSize = useSelectSize(size)

  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      data-size={resolvedSize}
      className={cn(selectTriggerVariants({ size: resolvedSize }), className)}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon
        data-slot="select-icon"
        className="flex shrink-0 items-center text-muted-foreground transition-transform duration-150 group-data-[popup-open]/select-trigger:rotate-180"
      >
        <ChevronDownIcon />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  )
}

function SelectValue({ className, ...props }: SelectPrimitive.Value.Props) {
  return (
    <SelectPrimitive.Value
      data-slot="select-value"
      className={cn(
        "truncate text-left data-placeholder:text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

const selectScrollArrowClassName =
  "z-1 flex h-5 w-full cursor-default items-center justify-center bg-popover text-muted-foreground [&_svg:not([class*='size-'])]:size-3.5"

function SelectContent({
  className,
  children,
  size,
  align = "start",
  alignOffset = 0,
  alignItemWithTrigger = false,
  side = "bottom",
  sideOffset = 4,
  ...props
}: SelectPrimitive.Popup.Props &
  Pick<
    SelectPrimitive.Positioner.Props,
    "align" | "alignOffset" | "alignItemWithTrigger" | "side" | "sideOffset"
  > & { size?: SelectSize }) {
  const resolvedSize = useSelectSize(size)

  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Positioner
        align={align}
        alignOffset={alignOffset}
        alignItemWithTrigger={alignItemWithTrigger}
        side={side}
        sideOffset={sideOffset}
        className="isolate z-50 outline-none"
      >
        <SelectPrimitive.Popup
          data-slot="select-content"
          data-size={resolvedSize}
          className={cn(
            "z-50 max-h-(--available-height) min-w-(--anchor-width) origin-(--transform-origin) overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-md outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
            className
          )}
          {...props}
        >
          <SelectPrimitive.ScrollUpArrow
            data-slot="select-scroll-up-arrow"
            className={selectScrollArrowClassName}
          >
            <ChevronUpIcon />
          </SelectPrimitive.ScrollUpArrow>
          <SelectPrimitive.List
            data-slot="select-list"
            className="max-h-(--available-height) scroll-py-1 overflow-y-auto overscroll-contain p-1"
          >
            {children}
          </SelectPrimitive.List>
          <SelectPrimitive.ScrollDownArrow
            data-slot="select-scroll-down-arrow"
            className={selectScrollArrowClassName}
          >
            <ChevronDownIcon />
          </SelectPrimitive.ScrollDownArrow>
        </SelectPrimitive.Popup>
      </SelectPrimitive.Positioner>
    </SelectPrimitive.Portal>
  )
}

const selectItemVariants = cva(
  "relative flex w-full cursor-default items-center gap-2 rounded-md outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-accent data-highlighted:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      size: {
        default: "py-1.5 pr-2 pl-7 text-base [&_svg:not([class*='size-'])]:size-4",
        sm: "py-1 pr-1.5 pl-6 text-sm [&_svg:not([class*='size-'])]:size-3.5",
      },
    },
    defaultVariants: {
      size: "default",
    },
  }
)

const selectItemIndicatorVariants = cva(
  "absolute flex items-center justify-center text-primary",
  {
    variants: {
      size: {
        default: "left-2",
        sm: "left-1.5",
      },
    },
    defaultVariants: {
      size: "default",
    },
  }
)

function SelectItem({
  className,
  children,
  size,
  ...props
}: SelectPrimitive.Item.Props & { size?: SelectSize }) {
  const resolvedSize = useSelectSize(size)

  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      className={cn(selectItemVariants({ size: resolvedSize }), className)}
      {...props}
    >
      <SelectPrimitive.ItemIndicator
        data-slot="select-item-indicator"
        className={selectItemIndicatorVariants({ size: resolvedSize })}
      >
        <CheckIcon />
      </SelectPrimitive.ItemIndicator>
      <SelectPrimitive.ItemText
        data-slot="select-item-text"
        className="flex-1 truncate"
      >
        {children}
      </SelectPrimitive.ItemText>
    </SelectPrimitive.Item>
  )
}

function SelectGroup({ className, ...props }: SelectPrimitive.Group.Props) {
  return (
    <SelectPrimitive.Group
      data-slot="select-group"
      className={cn(
        "[&:not(:first-child)]:mt-1 [&:not(:first-child)]:border-t [&:not(:first-child)]:border-border [&:not(:first-child)]:pt-1",
        className
      )}
      {...props}
    />
  )
}

function SelectGroupLabel({
  className,
  ...props
}: SelectPrimitive.GroupLabel.Props) {
  return (
    <SelectPrimitive.GroupLabel
      data-slot="select-group-label"
      className={cn(
        "px-2 py-1 text-xs font-medium text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

function SelectSeparator({
  className,
  ...props
}: SelectPrimitive.Separator.Props) {
  return (
    <SelectPrimitive.Separator
      data-slot="select-separator"
      className={cn("-mx-1 my-1 h-px bg-border", className)}
      {...props}
    />
  )
}

export {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
  SelectGroup,
  SelectGroupLabel,
  SelectSeparator,
  selectTriggerVariants,
}
