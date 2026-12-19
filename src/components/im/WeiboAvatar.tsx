"use client";

import React from "react";
import { Users } from "lucide-react";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { canonicalizePublicAvatarUrl } from "@/domain/im/avatar";
import { cn } from "@/lib/utils";

type WeiboAvatarSize = "xs" | "sm" | "default" | "lg";

interface WeiboAvatarProps {
  src?: string;
  name?: string;
  size?: WeiboAvatarSize;
  isGroup?: boolean;
  verified?: boolean;
  verifiedType?: number;
  className?: string;
}

/**
 * Fallback tints for contacts without a usable avatar.
 *
 * Drawn from the token layer rather than a colour palette (ADR-0004 §V), and picked by a hash of
 * the display name so one contact keeps one colour across renders without anything being stored.
 */
const FALLBACK_TINTS = [
  "bg-accent text-accent-foreground",
  "bg-warning-surface text-warning",
  "bg-muted text-secondary-foreground",
  "bg-success/10 text-success",
  "bg-destructive/10 text-destructive",
  "bg-primary/10 text-primary",
] as const;

/** Box size lives on the root, type size on the fallback: the two do not inherit across parts. */
const SIZE_CLASSES: Record<WeiboAvatarSize, { root: string; text: string }> = {
  xs: { root: "size-6", text: "text-2xs" },
  sm: { root: "size-8", text: "text-sm" },
  default: { root: "size-9", text: "text-sm" },
  lg: { root: "size-10", text: "text-base" },
};

function getInitials(name: string | undefined, isGroup: boolean): string {
  const trimmedName = name?.trim();
  if (!trimmedName) {
    return "微";
  }
  if (isGroup) {
    return trimmedName.slice(0, 1);
  }
  if (/^[A-Za-z]/.test(trimmedName)) {
    return trimmedName.replace(/[^A-Za-z]/g, "").slice(0, 2).toUpperCase();
  }
  return trimmedName.slice(0, 1);
}

function getFallbackTint(name?: string): string {
  if (!name) {
    return FALLBACK_TINTS[0];
  }
  let hashValue = 0;
  for (let charIndex = 0; charIndex < name.length; charIndex++) {
    hashValue = name.charCodeAt(charIndex) + ((hashValue << 5) - hashValue);
  }
  return FALLBACK_TINTS[Math.abs(hashValue) % FALLBACK_TINTS.length];
}

/**
 * Weibo serves avatars without CORS headers and over mixed origins, so remote URLs go through the
 * app's own proxy route; local and data URLs are already same-origin and pass through untouched.
 */
function getProxyUrl(rawUrl?: string): string | undefined {
  if (!rawUrl) {
    return undefined;
  }
  if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) {
    return "/api/avatar?url=" + encodeURIComponent(canonicalizePublicAvatarUrl(rawUrl));
  }
  return rawUrl;
}

export const WeiboAvatar = React.memo(function WeiboAvatar({
  src,
  name,
  size = "default",
  isGroup = false,
  verified = false,
  verifiedType,
  className,
}: WeiboAvatarProps) {
  const proxySrc = getProxyUrl(src);
  const sizeClasses = SIZE_CLASSES[size];
  // Weibo's own vocabulary: 0 is a verified person, everything else is an organisation.
  const verifiedLabel = verifiedType === 0 ? "个人认证" : "官方/企业机构认证";

  return (
    <Avatar className={cn(sizeClasses.root, "shadow-2xs", className)}>
      {proxySrc && (
        <AvatarImage src={proxySrc} alt={name || "用户头像"} referrerPolicy="no-referrer" />
      )}

      <AvatarFallback
        className={cn(
          sizeClasses.text,
          "font-semibold tracking-tight",
          isGroup
            ? "bg-linear-to-br from-primary to-chart-2 text-primary-foreground"
            : getFallbackTint(name)
        )}
      >
        {isGroup ? <Users className="size-4" /> : getInitials(name, isGroup)}
      </AvatarFallback>

      {verified && (
        <span
          title={verifiedLabel}
          aria-label={verifiedLabel}
          className={cn(
            "absolute -right-0.5 -bottom-0.5 z-10 flex size-3.5 items-center justify-center rounded-full border-2 border-card text-4xs font-bold text-primary-foreground shadow-xs",
            verifiedType === 0 ? "bg-warning" : "bg-primary"
          )}
        >
          V
        </span>
      )}
    </Avatar>
  );
});
