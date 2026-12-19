"use client";

import React from "react";
import { Bell, X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface ToastItem {
  id: string;
  title: string;
  body: string;
  isMention?: boolean;
}

interface NotificationToastProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

export function NotificationToastContainer({ toasts, onDismiss }: NotificationToastProps) {
  const viewport = React.useRef<HTMLDivElement>(null);
  const latestId = toasts.at(-1)?.id;
  React.useLayoutEffect(() => {
    // Return from older reminders on arrival without scrolling the conversation or moving focus.
    if (viewport.current) viewport.current.scrollTop = 0;
  }, [latestId]);

  if (toasts.length === 0) {
    return null;
  }

  return (
    <div
      ref={viewport}
      // Let reverse flex keep the newest card at the bottom. Browser scroll anchoring can
      // otherwise pin an older card during resize and push the newest one below the viewport.
      className="pointer-events-none fixed top-0 right-0 z-50 flex max-h-full w-full max-w-[calc(var(--container-sm)+2rem)] flex-col-reverse overflow-y-auto overscroll-contain [overflow-anchor:none] select-none"
    >
      <div className="flex shrink-0 flex-col gap-2 p-4">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            role="status"
            className={cn(
              "pointer-events-auto flex items-start gap-3 rounded-xl border p-3.5 text-foreground shadow-lg backdrop-blur-md transition-all duration-300 animate-in fade-in slide-in-from-top-3",
              // Use the full height for the focused dismiss target when two-line cards overlap.
              // Keep the newest card in front without changing the tab order.
              "has-[:focus-visible]:sticky has-[:focus-visible]:top-0 has-[:focus-visible]:z-10 last:z-20",
              toast.isMention
                ? "border-primary/50 bg-warning-surface/95 ring-2 ring-primary/25"
                : "border-border bg-card/95"
            )}
          >
            <div
              className={cn(
                "rounded-lg p-2",
                toast.isMention ? "bg-accent text-primary" : "bg-secondary text-secondary-foreground"
              )}
            >
              <Bell className="size-4" />
            </div>

            <div className="min-w-0 flex-1">
              <div className="mb-0.5 flex items-center gap-1.5">
                <span className="truncate text-sm font-semibold">{toast.title}</span>
                {toast.isMention && (
                  <Badge className="h-4 shrink-0 rounded-sm px-1.5 text-3xs font-bold">
                    @有人@我
                  </Badge>
                )}
              </div>
              <p className="line-clamp-2 text-xs leading-relaxed wrap-anywhere text-secondary-foreground">
                {toast.body}
              </p>
            </div>

            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="关闭通知"
              onClick={() => {
                onDismiss(toast.id);
              }}
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}
