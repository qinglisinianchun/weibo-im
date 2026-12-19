import type { BigIntStats } from "node:fs";

/** Local file IDs can exceed Number.MAX_SAFE_INTEGER. Never export them in a backup. */
export function fileIdentity(stat: Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">): string | null {
  if (stat.ino <= BigInt(0) || stat.birthtimeNs <= BigInt(0)) return null;
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}
