"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

function subscribeVisibility(callback: () => void) {
  document.addEventListener("visibilitychange", callback);
  return () => document.removeEventListener("visibilitychange", callback);
}

export function usePageVisible(): boolean {
  return useSyncExternalStore(subscribeVisibility, () => !document.hidden, () => false);
}

/** Removing the image node releases active animation work; lazy loading alone keeps it alive. */
export function useVisibleImage(enabled: boolean) {
  const ref = useRef<HTMLSpanElement>(null);
  const [intersecting, setIntersecting] = useState(false);
  const pageVisible = usePageVisible();
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new IntersectionObserver(entries => {
      setIntersecting(entries.some(entry => entry.isIntersecting));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, visible: enabled && pageVisible && intersecting };
}
