import type { ContactsResponse, UpstreamStatus } from "@/types/api";
import { expectNoExtraPositionals, parseCommandArgs } from "../args";
import { connectToDesktop } from "../client";
import { shouldRenderJson, writeJson, type CliContext } from "../context";
import { EXIT_SUCCESS, RequestFailedError, SessionExpiredError } from "../errors";
import { WHOAMI_HELP, WHOAMI_USAGE } from "../help";
import { isSessionExpired, normalizeUpstream, reportUpstream } from "../upstream";

interface WhoamiReport {
  ok: true;
  server: string;
  service: string;
  buildId: string;
  revision: string;
  accountId: string | null;
  sessionValid: boolean;
  upstream: UpstreamStatus;
}

/**
 * `whoami` is the diagnostic command, so it prints its report even when the session is
 * gone; the exit status still reports the failure so scripts can branch on it.
 */
export async function runWhoami(context: CliContext, argv: string[]): Promise<number> {
  const parsed = parseCommandArgs(argv, {}, WHOAMI_USAGE);
  if (parsed.helpRequested) {
    context.stdout(WHOAMI_HELP);
    return EXIT_SUCCESS;
  }
  expectNoExtraPositionals(parsed.positionals, 0, WHOAMI_USAGE);

  const { client, health } = await connectToDesktop(context, parsed.global.server);

  let report: WhoamiReport;
  let exitCode = EXIT_SUCCESS;

  try {
    const response = await client.getJson<ContactsResponse>("/api/weibo/contacts", {});
    const upstream = normalizeUpstream(response.upstream);
    report = {
      ok: true,
      server: client.baseUrl,
      service: health.service,
      buildId: health.buildId,
      revision: health.revision,
      accountId: typeof response.accountId === "string" ? response.accountId : null,
      sessionValid: !isSessionExpired(upstream),
      upstream,
    };
    exitCode = reportUpstream(context, upstream);
  } catch (error: unknown) {
    // A failed conversation read is still a diagnosis: the health probe already proved the
    // app is up, so report what is known and let the exit code carry the failure. Only a
    // dead service (ServiceUnavailableError) escapes, because then there is nothing to say.
    if (!(error instanceof SessionExpiredError) && !(error instanceof RequestFailedError)) {
      throw error;
    }
    context.stderr("warning: " + error.message + "\n");
    report = {
      ok: true,
      server: client.baseUrl,
      service: health.service,
      buildId: health.buildId,
      revision: health.revision,
      accountId: null,
      // Only an outright rejection disproves the session; a 5xx says nothing about it.
      sessionValid: !(error instanceof SessionExpiredError),
      upstream: {
        status: "unreachable",
        fetchedAt: null,
        error: { code: error.code ?? "UNKNOWN", message: error.message },
      },
    };
    exitCode = error.exitCode;
  }

  if (shouldRenderJson(context, parsed.global)) {
    writeJson(context, report);
  } else {
    context.stdout(renderWhoamiTable(report));
  }
  return exitCode;
}

function renderWhoamiTable(report: WhoamiReport): string {
  const lines = [
    "server        " + report.server,
    "service       " + report.service,
    "buildId       " + report.buildId,
    "revision      " + report.revision,
    "accountId     " + (report.accountId ?? "-"),
    "sessionValid  " + String(report.sessionValid),
    "upstream      " + report.upstream.status + describeUpstreamError(report.upstream),
  ];
  return lines.join("\n") + "\n";
}

function describeUpstreamError(upstream: UpstreamStatus): string {
  return upstream.error ? " (" + upstream.error.code + ")" : "";
}
