import type { WeiboReaction } from "@/types/im";

export function normalizeReactions(raw: unknown): WeiboReaction[] {
  if (!Array.isArray(raw)) return [];
  const reactions: WeiboReaction[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry.name !== "string" || !entry.name.trim()) continue;
    if (!Number.isSafeInteger(entry.count) || entry.count <= 0) continue;
    reactions.push({
      name: entry.name,
      count: entry.count,
      ...(entry.selected === 1 && { selected: true }),
    });
  }
  return reactions;
}
