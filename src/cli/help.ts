/**
 * All help text is English on purpose: its readers are agents (ADR-0003, D7). Keep it in
 * sync with `resources/agent-workspace/AGENTS.md`, which is the other document agents read.
 */

const COMMON_OPTIONS = `Common options:
  --server <url>          Base URL of the app; overrides discovery
  --json                  Force JSON output (already the default when stdout is not a TTY)
  -h, --help              Show this help and exit`;

const EXIT_STATUS = `Exit status:
  0  success
  1  the app or Weibo returned an error
  2  invalid arguments
  3  the Weibo IM app is not running
  4  the Weibo session has expired; ask the user to refresh it`;

export const ROOT_USAGE = "Usage: weibo-im <command> [options]";

export const ROOT_HELP = `weibo-im - read-only access to the local Weibo IM desktop app

${ROOT_USAGE}

Commands:
  whoami                  Report the service, the account identity and session validity
  contacts                List conversations
  messages <key>          Read one conversation, oldest message first
  search <query>          Substring search over locally stored history
  watch <key>             Stream newly arrived messages as NDJSON
  image <fid|url>         Download an image attachment through the app image proxy

Run "weibo-im <command> --help" for the options of a single command.

${COMMON_OPTIONS}

Conversation keys:
  A key is group:<id> for a group chat or dm:<id> for a direct message thread.
  "weibo-im contacts" prints the key of every conversation.

Output:
  JSON when stdout is not a TTY or when --json is given, an aligned table otherwise.
  "watch" always writes NDJSON, one JSON object per line.
  Timestamps are unix seconds; tables render them as UTC.

Server discovery, in order:
  1. --server <url>
  2. $WEIBO_IM_SERVER
  3. the "port" field of $WEIBO_IM_DATA_DIR/runtime.json
     (on macOS, without that variable: ~/Library/Application Support/com.someblue.weibo-im/runtime.json)
  4. http://127.0.0.1:43183
  runtime.json can be stale, so every command first calls /api/desktop/health and refuses
  to continue unless the answer identifies itself as the weibo-im-desktop service.

Upstream status:
  contacts, messages, whoami and watch report an "upstream" block. When its status is
  "unreachable" the rows came from locally stored history and may be stale; the CLI writes
  a warning to stderr and still exits 0, unless Weibo rejected the session (exit 4).

${EXIT_STATUS}

This CLI is read-only. There is no command that sends a message, marks a conversation as
read or changes any setting, and it never talks to weibo.com directly.
`;

export const WHOAMI_USAGE = "Usage: weibo-im whoami [options]";

export const WHOAMI_HELP = `Report whether the app is running, which account it serves and whether the
Weibo session still works. Combines /api/desktop/health with a conversation read.

${WHOAMI_USAGE}

Fields:
  server        the base URL that discovery settled on
  accountId     "uid:<Weibo UID>", the account namespace of every stored row
  sessionValid  false when Weibo rejected the session
  upstream      status of the last upstream read

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const CONTACTS_USAGE = "Usage: weibo-im contacts [--filter all|unread|group|dm] [--search <text>]";

export const CONTACTS_HELP = `List conversations in the order the app serves them, which follows Weibo. The CLI
filters and searches but never re-sorts, so do not rely on a particular ordering.

${CONTACTS_USAGE}

Options:
  --filter <name>         all (default), unread, group or dm
  --search <text>         case-insensitive substring match on the conversation name
                          and on the preview of its last message

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const MESSAGES_USAGE =
  "Usage: weibo-im messages <group:id|dm:id> [--count N] [--before <mid>] [--all] [--max-pages N]";

export const MESSAGES_HELP = `Read the history of one conversation. Messages are printed oldest first.

${MESSAGES_USAGE}

Options:
  --count <n>             messages per page, 1 to 100, default 20
  --before <mid>          read the page just before this message id; pass the
                          nextCursor of the previous page. The message itself is excluded
  --all                   keep following nextCursor backwards until the conversation
                          starts or --max-pages is reached
  --max-pages <n>         page budget for --all, 1 to 500, default 20

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const SEARCH_USAGE = "Usage: weibo-im search <query> [--key <group:id|dm:id>] [--count N]";

export const SEARCH_HELP = `Substring search over the history the app has already stored locally. This never
reaches Weibo, so it only finds messages that were fetched at some point.

${SEARCH_USAGE}

Options:
  --key <key>             restrict the search to one conversation
  --count <n>             maximum number of hits, 1 to 100, default 20

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const WATCH_USAGE = "Usage: weibo-im watch <group:id|dm:id> [--interval <seconds>] [--max-polls N]";

export const WATCH_HELP = `Follow a conversation and print each newly arrived message as one line of JSON
(NDJSON), regardless of whether stdout is a TTY.

${WATCH_USAGE}

Options:
  --interval <seconds>    seconds between polls, minimum 2, default 4
  --count <n>             messages per poll, 1 to 100, default 20
  --max-polls <n>         stop after this many polls instead of running until interrupted

Behaviour:
  The first poll only establishes the baseline and prints nothing; use "weibo-im messages"
  for the history. Messages already seen are never printed twice. Any error ends the
  stream with the matching exit status rather than retrying silently.

${COMMON_OPTIONS}

${EXIT_STATUS}
`;

export const IMAGE_USAGE = "Usage: weibo-im image <fid|https-url> --out <file>";

export const IMAGE_HELP = `Download one image attachment through the app image proxy and write it to a file.
The proxy is the only path that can authenticate against Weibo media.

${IMAGE_USAGE}

Arguments:
  <fid|https-url>         either the "imageUrl" that messages, search and watch print for
                          a message that carries a picture, or the bare attachment fid
                          embedded in such a URL

Options:
  --out <file>            destination path; required

${COMMON_OPTIONS}

${EXIT_STATUS}
`;
