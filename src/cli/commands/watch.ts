import type { MessagesResponse } from "@/types/api";
import {
  expectNoExtraPositionals,
  parseCommandArgs,
  parseConversationKeyArgument,
  parseIntegerOption,
  requireStringOption,
} from "../args";
import { connectToDesktop } from "../client";
import { type CliContext } from "../context";
import { EXIT_SUCCESS, UsageError } from "../errors";
import { WATCH_HELP, WATCH_USAGE } from "../help";
import { projectMessage } from "../project";
import { isSessionExpired, normalizeUpstream, reportUpstream } from "../upstream";

export const DEFAULT_INTERVAL_SECONDS = 4;
export const MINIMUM_INTERVAL_SECONDS = 2;
const MAX_INTERVAL_SECONDS = 3600;
/** Ids only ever grow, so a bounded window of remembered ids is enough to dedupe. */
const SEEN_HIGH_WATERMARK = 2000;
const SEEN_LOW_WATERMARK = 1000;

/**
 * Repeatedly reads the latest page and emits whatever has not been emitted yet, one JSON
 * object per line (ADR-0003, "CLI"). The first poll is a baseline and prints nothing.
 */
export async function runWatch(context: CliContext, argv: string[]): Promise<number> {
  const parsed = parseCommandArgs(
    argv,
    { interval: { type: "string" }, count: { type: "string" }, "max-polls": { type: "string" } },
    WATCH_USAGE
  );
  if (parsed.helpRequested) {
    context.stdout(WATCH_HELP);
    return EXIT_SUCCESS;
  }
  expectNoExtraPositionals(parsed.positionals, 1, WATCH_USAGE);

  const conversation = parseConversationKeyArgument(parsed.positionals[0], WATCH_USAGE);
  const intervalSeconds = parseIntegerOption(
    requireStringOption(parsed.values, "interval"),
    "--interval",
    DEFAULT_INTERVAL_SECONDS,
    0,
    MAX_INTERVAL_SECONDS,
    WATCH_USAGE
  );
  if (intervalSeconds < MINIMUM_INTERVAL_SECONDS) {
    throw new UsageError(
      "--interval must be at least " + String(MINIMUM_INTERVAL_SECONDS) + " seconds",
      WATCH_USAGE
    );
  }
  const count = parseIntegerOption(
    requireStringOption(parsed.values, "count"),
    "--count",
    20,
    1,
    100,
    WATCH_USAGE
  );
  const maxPolls = parseIntegerOption(
    requireStringOption(parsed.values, "max-polls"),
    "--max-polls",
    Number.POSITIVE_INFINITY,
    1,
    Number.MAX_SAFE_INTEGER,
    WATCH_USAGE
  );

  const { client } = await connectToDesktop(context, parsed.global.server);

  const seenIds = new Set<string>();
  let isBaselinePoll = true;
  let pollCount = 0;
  let warnedAboutUpstream = false;

  while (pollCount < maxPolls) {
    if (pollCount > 0) {
      await context.sleep(intervalSeconds * 1000);
    }
    pollCount += 1;

    const response = await client.getJson<MessagesResponse>("/api/weibo/messages", {
      id: conversation.id,
      isGroup: conversation.isGroup,
      maxMid: "0",
      count,
    });

    const upstream = normalizeUpstream(response.upstream);
    if (isSessionExpired(upstream)) {
      // The stream cannot stay useful without a session; stop with the contract status.
      return reportUpstream(context, upstream);
    }
    if (upstream.status === "unreachable" && !warnedAboutUpstream) {
      reportUpstream(context, upstream);
      warnedAboutUpstream = true;
    } else if (upstream.status === "ok") {
      warnedAboutUpstream = false;
    }

    const pageMessages = Array.isArray(response.messages) ? response.messages : [];
    for (const rawMessage of pageMessages) {
      const projected = projectMessage(rawMessage);
      if (projected.id.length === 0 || seenIds.has(projected.id)) {
        continue;
      }
      rememberId(seenIds, projected.id);
      if (!isBaselinePoll) {
        context.stdout(JSON.stringify({ key: conversation.key, ...projected }) + "\n");
      }
    }
    isBaselinePoll = false;
  }

  return EXIT_SUCCESS;
}

function rememberId(seenIds: Set<string>, identifier: string): void {
  seenIds.add(identifier);
  if (seenIds.size <= SEEN_HIGH_WATERMARK) {
    return;
  }
  const dropCount = seenIds.size - SEEN_LOW_WATERMARK;
  let dropped = 0;
  for (const existingId of seenIds) {
    if (dropped >= dropCount) {
      break;
    }
    seenIds.delete(existingId);
    dropped += 1;
  }
}
