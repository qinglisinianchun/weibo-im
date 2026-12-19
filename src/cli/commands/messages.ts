import type { MessagesResponse, UpstreamStatus } from "@/types/api";
import type { WeiboMessage } from "@/types/im";
import {
  expectNoExtraPositionals,
  parseCommandArgs,
  parseConversationKeyArgument,
  parseCursorOption,
  parseIntegerOption,
  requireStringOption,
} from "../args";
import { connectToDesktop } from "../client";
import { shouldRenderJson, writeJson, type CliContext } from "../context";
import { EXIT_SUCCESS } from "../errors";
import { formatUtcTimestamp, renderTable, toSingleLine, truncateToWidth } from "../format";
import { MESSAGES_HELP, MESSAGES_USAGE } from "../help";
import { projectMessage, type CliMessage } from "../project";
import { mergeWorstUpstream, normalizeUpstream, reportUpstream } from "../upstream";

export const DEFAULT_MAX_PAGES = 20;
const MAX_MAX_PAGES = 500;

export async function runMessages(context: CliContext, argv: string[]): Promise<number> {
  const parsed = parseCommandArgs(
    argv,
    {
      count: { type: "string" },
      before: { type: "string" },
      all: { type: "boolean", default: false },
      "max-pages": { type: "string" },
    },
    MESSAGES_USAGE
  );
  if (parsed.helpRequested) {
    context.stdout(MESSAGES_HELP);
    return EXIT_SUCCESS;
  }
  expectNoExtraPositionals(parsed.positionals, 1, MESSAGES_USAGE);

  const conversation = parseConversationKeyArgument(parsed.positionals[0], MESSAGES_USAGE);
  const count = parseIntegerOption(
    requireStringOption(parsed.values, "count"),
    "--count",
    20,
    1,
    100,
    MESSAGES_USAGE
  );
  const before = parseCursorOption(requireStringOption(parsed.values, "before"), MESSAGES_USAGE);
  const followAll = parsed.values.all === true;
  const maxPages = parseIntegerOption(
    requireStringOption(parsed.values, "max-pages"),
    "--max-pages",
    DEFAULT_MAX_PAGES,
    1,
    MAX_MAX_PAGES,
    MESSAGES_USAGE
  );

  const { client } = await connectToDesktop(context, parsed.global.server);

  const pageBudget = followAll ? maxPages : 1;
  const pages: WeiboMessage[][] = [];
  let cursor = before;
  let lastResponse: MessagesResponse | null = null;
  let pagesRead = 0;
  let worstUpstream: UpstreamStatus = { status: "ok", fetchedAt: null };

  while (pagesRead < pageBudget) {
    const response = await client.getJson<MessagesResponse>("/api/weibo/messages", {
      id: conversation.id,
      isGroup: conversation.isGroup,
      maxMid: cursor ?? "0",
      count,
    });
    pagesRead += 1;
    lastResponse = response;

    worstUpstream = mergeWorstUpstream(worstUpstream, normalizeUpstream(response.upstream));

    const pageMessages = Array.isArray(response.messages) ? response.messages : [];
    // Pages walk backwards in time, so each new page belongs in front of the previous one.
    pages.unshift(pageMessages);

    const nextCursor = typeof response.nextCursor === "string" ? response.nextCursor : null;
    if (
      pageMessages.length === 0 ||
      response.hasMore !== true ||
      nextCursor === null ||
      nextCursor === cursor
    ) {
      break;
    }
    cursor = nextCursor;
  }

  const exitCode = reportUpstream(context, worstUpstream);
  const messages = dedupeById(pages.flat()).map(projectMessage);

  if (shouldRenderJson(context, parsed.global)) {
    writeJson(context, {
      ok: true,
      accountId: lastResponse?.accountId ?? null,
      conversationKey: conversation.key,
      count: messages.length,
      pages: pagesRead,
      hasMore: lastResponse?.hasMore === true,
      nextCursor: lastResponse?.nextCursor ?? null,
      upstream: worstUpstream,
      messages,
    });
  } else {
    context.stdout(renderMessagesTable(messages));
  }
  return exitCode;
}

/** `--before` is exclusive server-side, but a defensive dedupe keeps `--all` idempotent. */
function dedupeById(messages: WeiboMessage[]): WeiboMessage[] {
  const seenIds = new Set<string>();
  const result: WeiboMessage[] = [];
  for (const message of messages) {
    const identifier = String(message.id ?? message.mid ?? "");
    if (identifier.length > 0 && seenIds.has(identifier)) {
      continue;
    }
    if (identifier.length > 0) {
      seenIds.add(identifier);
    }
    result.push(message);
  }
  return result;
}

function renderMessagesTable(messages: CliMessage[]): string {
  if (messages.length === 0) {
    return "No messages.\n";
  }
  const rows = messages.map((message) => [
    message.id,
    formatUtcTimestamp(message.time),
    truncateToWidth(toSingleLine(message.sender), 16),
    message.isSelf ? "me" : "",
    truncateToWidth(toSingleLine(renderBody(message)), 60),
  ]);
  return renderTable(["ID", "TIME (UTC)", "SENDER", "SELF", "TEXT"], rows);
}

function renderBody(message: CliMessage): string {
  if (message.recalled) {
    return "[recalled] " + message.text;
  }
  if (message.text.length === 0 && message.imageUrl !== null) {
    return "[image] " + message.imageUrl;
  }
  return message.text;
}
