import { WeiboApiError } from "@/server/weibo/errors";

/**
 * ACP failure taxonomy. Every class extends the shared `WeiboApiError` base so the agent routes
 * reuse the ADR-0001 envelope and the `toErrorResponse` mapping in `@/server/weibo/http`.
 *
 * Messages avoid forward slashes on purpose: the shared sanitizer collapses anything that
 * looks like a path, and `session/new` would otherwise render as `session[PATH]`.
 */
export class AcpError extends WeiboApiError {
  constructor(message: string, statusCode: number, errorCode: string) {
    super(message, statusCode, errorCode);
    this.name = "AcpError";
  }
}

export class SessionNotFoundError extends AcpError {
  constructor(message: string = "Agent session not found") {
    super(message, 404, "SESSION_NOT_FOUND");
    this.name = "SessionNotFoundError";
  }
}

export class SessionBusyError extends AcpError {
  constructor(message: string = "A prompt turn is already running for this session") {
    super(message, 409, "SESSION_BUSY");
    this.name = "SessionBusyError";
  }
}

/** The adapter process is gone and the session never received a prompt, so there is nothing to load. */
export class NeverPromptedError extends AcpError {
  constructor(message: string = "The session ended before its first prompt and cannot be resumed") {
    super(message, 410, "NEVER_PROMPTED");
    this.name = "NeverPromptedError";
  }
}

export class AgentUnavailableError extends AcpError {
  constructor(message: string) {
    super(message, 503, "AGENT_UNAVAILABLE");
    this.name = "AgentUnavailableError";
  }
}

/** The adapter answered a JSON-RPC request with an error object. */
export class AdapterError extends AcpError {
  constructor(message: string, errorCode: string = "ACP_ERROR", statusCode: number = 502) {
    super(message, statusCode, errorCode);
    this.name = "AdapterError";
  }
}

export class AcpTimeoutError extends AcpError {
  constructor(message: string) {
    super(message, 504, "ACP_TIMEOUT");
    this.name = "AcpTimeoutError";
  }
}

export class ProcessExitedError extends AcpError {
  constructor(message: string) {
    super(message, 502, "PROCESS_EXITED");
    this.name = "ProcessExitedError";
  }
}

export class LoadFailedError extends AcpError {
  constructor(message: string) {
    super(message, 502, "LOAD_FAILED");
    this.name = "LoadFailedError";
  }
}
