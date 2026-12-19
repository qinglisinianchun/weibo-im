import type { SearchResponse } from "@/types/api";
import {
  expectNoExtraPositionals,
  parseCommandArgs,
  parseConversationKeyArgument,
  parseIntegerOption,
  requireStringOption,
} from "../args";
import { connectToDesktop } from "../client";
import { shouldRenderJson, writeJson, type CliContext } from "../context";
import { EXIT_SUCCESS, UsageError } from "../errors";
import { formatUtcTimestamp, renderTable, toSingleLine, truncateToWidth } from "../format";
import { SEARCH_HELP, SEARCH_USAGE } from "../help";
import { projectMessage, type CliMessage } from "../project";

interface CliSearchHit {
  key: string;
  message: CliMessage;
}

export async function runSearch(context: CliContext, argv: string[]): Promise<number> {
  const parsed = parseCommandArgs(
    argv,
    { key: { type: "string" }, count: { type: "string" } },
    SEARCH_USAGE
  );
  if (parsed.helpRequested) {
    context.stdout(SEARCH_HELP);
    return EXIT_SUCCESS;
  }
  expectNoExtraPositionals(parsed.positionals, 1, SEARCH_USAGE);

  const query = parsed.positionals[0];
  if (query === undefined || query.trim().length === 0) {
    throw new UsageError("a search query is required", SEARCH_USAGE);
  }
  const rawKey = requireStringOption(parsed.values, "key");
  const conversation =
    rawKey === undefined ? null : parseConversationKeyArgument(rawKey, SEARCH_USAGE);
  const count = parseIntegerOption(
    requireStringOption(parsed.values, "count"),
    "--count",
    20,
    1,
    100,
    SEARCH_USAGE
  );

  const { client } = await connectToDesktop(context, parsed.global.server);

  // Search never touches Weibo, so there is no upstream block to report here.
  const response = await client.getJson<SearchResponse>("/api/weibo/search", {
    q: query,
    key: conversation?.key,
    count,
  });

  const hits: CliSearchHit[] = (Array.isArray(response.hits) ? response.hits : []).map((hit) => ({
    key: String(hit.conversationKey),
    message: projectMessage(hit.message),
  }));

  if (shouldRenderJson(context, parsed.global)) {
    writeJson(context, {
      ok: true,
      accountId: response.accountId ?? null,
      query,
      key: conversation?.key ?? null,
      count: hits.length,
      hits,
    });
  } else {
    context.stdout(renderSearchTable(hits));
  }
  return EXIT_SUCCESS;
}

function renderSearchTable(hits: CliSearchHit[]): string {
  if (hits.length === 0) {
    return "No matches in locally stored history.\n";
  }
  const rows = hits.map((hit) => [
    hit.key,
    hit.message.id,
    formatUtcTimestamp(hit.message.time),
    truncateToWidth(toSingleLine(hit.message.sender), 16),
    truncateToWidth(toSingleLine(hit.message.text), 60),
  ]);
  return renderTable(["KEY", "ID", "TIME (UTC)", "SENDER", "TEXT"], rows);
}
