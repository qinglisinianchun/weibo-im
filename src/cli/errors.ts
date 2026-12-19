/**
 * Exit codes are part of the CLI contract (ADR-0003, "CLI"). Agents branch on them,
 * so they must stay stable even when the wording of a message changes.
 */
export const EXIT_SUCCESS = 0;
export const EXIT_REQUEST_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_SERVICE_UNAVAILABLE = 3;
export const EXIT_SESSION_EXPIRED = 4;

export class CliError extends Error {
  readonly exitCode: number;
  /** Usage block printed after the message; only argument errors carry one. */
  readonly usage: string | null;
  /** Error code from the service response, so a command can report it structurally. */
  readonly code: string | null;

  constructor(
    message: string,
    exitCode: number,
    usage: string | null = null,
    code: string | null = null
  ) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
    this.usage = usage;
    this.code = code;
  }
}

/** Bad arguments, bad environment configuration, or an unknown command. */
export class UsageError extends CliError {
  constructor(message: string, usage: string | null = null) {
    super(message, EXIT_USAGE, usage);
    this.name = "UsageError";
  }
}

/** The desktop app is not listening, or whatever answered is not the desktop app. */
export class ServiceUnavailableError extends CliError {
  constructor(message: string) {
    super(message, EXIT_SERVICE_UNAVAILABLE);
    this.name = "ServiceUnavailableError";
  }
}

/** HTTP 401, or an upstream error code of SESSION_EXPIRED. */
export class SessionExpiredError extends CliError {
  constructor(message: string, code: string = "SESSION_EXPIRED") {
    super(message, EXIT_SESSION_EXPIRED, null, code);
    this.name = "SessionExpiredError";
  }
}

/** The service answered, but not with the data that was asked for. */
export class RequestFailedError extends CliError {
  constructor(message: string, code: string | null = null) {
    super(message, EXIT_REQUEST_FAILED, null, code);
    this.name = "RequestFailedError";
  }
}

const COOKIE_VALUE_PATTERN = /((?:set-)?cookie\s*[:=]\s*)\S+/gi;
const SESSION_TOKEN_PATTERN = /\b(SUB|SUBP|SSOLoginState|ALF)=[^\s;,]+/gi;
const ABSOLUTE_PATH_PATTERN =
  /(?<![\w:/])\/(?:Users|home|private|var|tmp|opt|usr|etc|Applications|Library)(?:\/[\w.\-@+]+)+/g;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]+/g;
const MAX_MESSAGE_LENGTH = 400;

/**
 * Server error strings are already redacted server-side; this is the second layer that
 * keeps cookies and host filesystem paths out of anything the CLI prints (ADR-0003).
 */
export function sanitizeServerMessage(rawMessage: string): string {
  let sanitized = String(rawMessage);
  sanitized = sanitized.replace(COOKIE_VALUE_PATTERN, "$1[REDACTED]");
  sanitized = sanitized.replace(SESSION_TOKEN_PATTERN, "$1=[REDACTED]");
  sanitized = sanitized.replace(ABSOLUTE_PATH_PATTERN, "[PATH]");
  sanitized = sanitized.replace(CONTROL_CHARACTER_PATTERN, " ").trim();
  if (sanitized.length > MAX_MESSAGE_LENGTH) {
    sanitized = sanitized.slice(0, MAX_MESSAGE_LENGTH) + "...";
  }
  return sanitized;
}
