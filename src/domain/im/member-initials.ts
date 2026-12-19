import { pinyin } from "pinyin-pro";

const CACHE_LIMIT = 20_000;
const cache = new Map<string, string>();

/**
 * Pinyin initial letters for a nickname, so typing Latin letters finds a Han nickname:
 * 小大饼 -> "xdb", 开心果2024 -> "kxg2024", tombkeeper -> "tombkeeper".
 *
 * Han characters contribute their first pinyin letter; non-Han runs keep their own spelling
 * (lower-cased); punctuation and whitespace are dropped. Cached per name: a fresh process pays
 * one pass over the directory (~10 ms for a thousand names), then lookups are free.
 */
export function memberInitials(name: string): string {
  const key = name ?? "";
  const cached = cache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  let initials = "";
  try {
    initials = pinyin(key, { pattern: "first", toneType: "none", type: "array", nonZh: "consecutive" })
      .join("")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
  } catch {
    initials = "";
  }
  if (cache.size >= CACHE_LIMIT) {
    cache.clear();
  }
  cache.set(key, initials);
  return initials;
}
