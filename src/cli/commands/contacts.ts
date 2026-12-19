import { filterContacts } from "@/domain/im/conversation";
import type { ContactsResponse } from "@/types/api";
import type { IMFilterType } from "@/types/im";
import { expectNoExtraPositionals, parseCommandArgs, requireStringOption } from "../args";
import { connectToDesktop } from "../client";
import { shouldRenderJson, writeJson, type CliContext } from "../context";
import { EXIT_SUCCESS, UsageError } from "../errors";
import { formatUtcTimestamp, renderTable, toSingleLine, truncateToWidth } from "../format";
import { CONTACTS_HELP, CONTACTS_USAGE } from "../help";
import { projectContact, type CliContact } from "../project";
import { normalizeUpstream, reportUpstream } from "../upstream";

const FILTER_VALUES: readonly IMFilterType[] = ["all", "unread", "group", "dm"];

export async function runContacts(context: CliContext, argv: string[]): Promise<number> {
  const parsed = parseCommandArgs(
    argv,
    { filter: { type: "string" }, search: { type: "string" } },
    CONTACTS_USAGE
  );
  if (parsed.helpRequested) {
    context.stdout(CONTACTS_HELP);
    return EXIT_SUCCESS;
  }
  expectNoExtraPositionals(parsed.positionals, 0, CONTACTS_USAGE);

  const filter = parseFilter(requireStringOption(parsed.values, "filter"));
  const searchQuery = requireStringOption(parsed.values, "search") ?? "";

  const { client } = await connectToDesktop(context, parsed.global.server);

  const response = await client.getJson<ContactsResponse>("/api/weibo/contacts", {});
  const upstream = normalizeUpstream(response.upstream);
  const exitCode = reportUpstream(context, upstream);

  // Filtering reuses the same pure function as the UI so both surfaces agree on "unread".
  const rawContacts = Array.isArray(response.contacts) ? response.contacts : [];
  const contacts = filterContacts(rawContacts, filter, searchQuery).map(projectContact);

  if (shouldRenderJson(context, parsed.global)) {
    writeJson(context, {
      ok: true,
      accountId: response.accountId ?? null,
      filter,
      search: searchQuery.length > 0 ? searchQuery : null,
      count: contacts.length,
      upstream,
      contacts,
    });
  } else {
    context.stdout(renderContactsTable(contacts));
  }
  return exitCode;
}

function parseFilter(rawValue: string | undefined): IMFilterType {
  if (rawValue === undefined) {
    return "all";
  }
  const candidate = rawValue.trim().toLowerCase() as IMFilterType;
  if (!FILTER_VALUES.includes(candidate)) {
    throw new UsageError(
      "--filter must be one of " + FILTER_VALUES.join(", ") + ", got '" + rawValue + "'",
      CONTACTS_USAGE
    );
  }
  return candidate;
}

function renderContactsTable(contacts: CliContact[]): string {
  if (contacts.length === 0) {
    return "No conversations matched.\n";
  }
  const rows = contacts.map((contact) => [
    contact.key,
    contact.kind,
    String(contact.unread),
    truncateToWidth(toSingleLine(contact.name), 24),
    contact.lastMessage ? formatUtcTimestamp(contact.lastMessage.time) : "-",
    contact.lastMessage ? truncateToWidth(toSingleLine(previewOf(contact)), 44) : "",
  ]);
  return renderTable(["KEY", "KIND", "UNREAD", "NAME", "LAST (UTC)", "PREVIEW"], rows);
}

function previewOf(contact: CliContact): string {
  const message = contact.lastMessage;
  if (message === null) {
    return "";
  }
  if (message.recalled) {
    return "[recalled] " + message.text;
  }
  if (message.text.length === 0 && message.imageUrl !== null) {
    return "[image]";
  }
  return message.text;
}
