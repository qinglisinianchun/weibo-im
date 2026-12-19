import type { MemberChoice } from "@/types/im";
import type { LoadedSpeaker } from "./search";

/**
 * Speakers pinned to the top of the in-conversation speaker filter, in this order,
 * regardless of how often they appear in the loaded window.
 */
export const PINNED_SPEAKERS: readonly MemberChoice[] = [
  { id: "1401527553", name: "tombkeeper", initials: "tombkeeper" },
  { id: "6827625527", name: "t0mbkeeper", initials: "t0mbkeeper" },
];

/**
 * The in-conversation speaker picker order: pinned names first (with their loaded-window
 * count, `0 条` when silent), then everyone else in the loaded window by occurrence count —
 * the order `collectLoadedSpeakers` already returns. A pinned name is never repeated below.
 */
export function rankSpeakerChoices(
  loaded: readonly LoadedSpeaker[],
  pinned: readonly MemberChoice[] = PINNED_SPEAKERS
): MemberChoice[] {
  const loadedCount = new Map(loaded.map((speaker) => [speaker.id, speaker.count]));
  const pinnedIds = new Set(pinned.map((speaker) => speaker.id));
  return [
    ...pinned.map((speaker) => ({ ...speaker, count: loadedCount.get(speaker.id) ?? 0 })),
    ...loaded
      .filter((speaker) => !pinnedIds.has(speaker.id))
      .map((speaker) => ({ id: speaker.id, name: speaker.name, count: speaker.count })),
  ];
}
