"use client";

import { ContextMenu } from "@base-ui/react/context-menu";
import { flushSync } from "react-dom";
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";

export const menuItemStyle = "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-50";

export function MessageActionMenu({ trigger, triggerProps, label, onOpenChange, children }: {
  trigger: ReactElement; label: string; onOpenChange?: (open: boolean) => void; children: ReactNode;
  triggerProps?: Pick<ContextMenu.Trigger.Props, "tabIndex" | "onMouseDownCapture" | "onContextMenuCapture" | "onTouchStartCapture">;
}) {
  const [open, setOpen] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const focusTarget = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    // The document lock does not cover independently scrolling conversation panes.
    function blockBackground(event: WheelEvent | TouchEvent) {
      if (event instanceof WheelEvent && event.ctrlKey) return;
      if (event.cancelable && (!popup.current || !event.composedPath().includes(popup.current))) event.preventDefault();
    }
    document.addEventListener("wheel", blockBackground, { capture: true, passive: false });
    document.addEventListener("touchmove", blockBackground, { capture: true, passive: false });
    return () => {
      document.removeEventListener("wheel", blockBackground, true);
      document.removeEventListener("touchmove", blockBackground, true);
    };
  }, [open]);
  return <ContextMenu.Root onOpenChange={value => { setOpen(value); onOpenChange?.(value); }}>
    <ContextMenu.Trigger ref={triggerRef} render={trigger} {...triggerProps}
      onContextMenuCapture={event => {
        focusTarget.current = event.target instanceof Element ? event.target.closest("a[href], button") : null;
        triggerProps?.onContextMenuCapture?.(event);
      }}
      onKeyDown={event => {
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault();
        const target = event.target as HTMLElement;
        const rect = target.getBoundingClientRect();
        // Take focus before the next key can activate the underlying conversation button.
        flushSync(() => target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2,
          clientX: rect.left + Math.min(12, rect.width / 2), clientY: rect.top + Math.min(12, rect.height / 2) })));
        popup.current?.focus({ preventScroll: true });
      }} />
    {/* A scaled containing block lets the positioner convert viewport pixels to local CSS pixels. */}
    <ContextMenu.Portal className="pointer-events-none fixed inset-0 z-[70] transform-gpu [&>*]:pointer-events-auto">
      <ContextMenu.Positioner className="z-[70]" sideOffset={2} alignOffset={2} collisionPadding={4}>
        <ContextMenu.Popup ref={popup} aria-label={label} finalFocus={() => focusTarget.current?.isConnected
          ? focusTarget.current : triggerRef.current?.isConnected ? triggerRef.current : undefined}
          className="max-h-[var(--available-height)] min-w-32 max-w-[calc(100vw-8px)] overflow-y-auto overscroll-contain rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg">
          {children}
        </ContextMenu.Popup>
      </ContextMenu.Positioner>
    </ContextMenu.Portal>
  </ContextMenu.Root>;
}
