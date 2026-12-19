"use client";

import { createContext } from "react";
import type { MessageImageSource } from "@/domain/im/message-image";

export const MessageImageAccount = createContext("");
export const MessageImagesVisible = createContext(true);

export function messageImageUrl(source: MessageImageSource, accountId: string): string {
  const params = new URLSearchParams({ accountId });
  if (source.kind === "pid") params.set("pid", source.pid);
  else params.set("url", source.url);
  return "/api/message-image?" + params;
}
