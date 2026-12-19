import type { HealthResponse } from "@/types/api";
import type { CliContext } from "./context";
import { resolveServer } from "./discovery";
import {
  RequestFailedError,
  ServiceUnavailableError,
  SessionExpiredError,
  sanitizeServerMessage,
} from "./errors";
import { NetworkError, requestUrl, type HttpResponse } from "./http";

export const HEALTH_PATH = "/api/desktop/health";
export const DESKTOP_SERVICE_NAME = "weibo-im-desktop";

const DEFAULT_TIMEOUT_MILLISECONDS = 30_000;
const HEALTH_TIMEOUT_MILLISECONDS = 5_000;

export type QueryParameters = Record<string, string | number | boolean | undefined>;

export async function connectToDesktop(context: CliContext, serverFlag?: string) {
  const { baseUrl } = resolveServer(context, serverFlag);
  const client = new ApiClient(baseUrl);
  const health = await client.probeHealth();
  return { client, health };
}

export class ApiClient {
  readonly baseUrl: string;
  private readonly timeoutMilliseconds: number;

  constructor(baseUrl: string, timeoutMilliseconds: number = DEFAULT_TIMEOUT_MILLISECONDS) {
    this.baseUrl = baseUrl;
    this.timeoutMilliseconds = timeoutMilliseconds;
  }

  /**
   * Confirms the loopback port really belongs to the desktop app. A refused connection, a
   * non-200 answer, or a foreign `service` field all mean "app not running" (exit code 3).
   */
  async probeHealth(): Promise<HealthResponse> {
    let response: HttpResponse;
    try {
      response = await requestUrl(this.buildUrl(HEALTH_PATH, {}), HEALTH_TIMEOUT_MILLISECONDS);
    } catch (error: unknown) {
      throw new ServiceUnavailableError(
        "Weibo IM is not reachable at " + this.baseUrl + " (" + describeNetworkError(error) + ")"
      );
    }
    if (response.status !== 200) {
      throw new ServiceUnavailableError(
        "Weibo IM is not reachable at " +
          this.baseUrl +
          " (health check returned HTTP " +
          String(response.status) +
          ")"
      );
    }
    const payload = decodeJson(response.body);
    const service =
      typeof payload === "object" && payload !== null
        ? (payload as { service?: unknown }).service
        : undefined;
    if (service !== DESKTOP_SERVICE_NAME) {
      throw new ServiceUnavailableError(
        "Something else is listening on " + this.baseUrl + "; it is not the Weibo IM app"
      );
    }
    return payload as HealthResponse;
  }

  async getJson<TResponse>(pathname: string, query: QueryParameters): Promise<TResponse> {
    const response = await this.send(pathname, query);
    const payload = decodeJson(response.body);
    if (response.status < 200 || response.status >= 300) {
      throw toApiError(response.status, payload);
    }
    if (typeof payload !== "object" || payload === null) {
      throw new RequestFailedError("The service returned a malformed response body");
    }
    return payload as TResponse;
  }

  /** Used by `image`; the proxy answers with image bytes on success and JSON on failure. */
  async getBinary(pathname: string, query: QueryParameters): Promise<HttpResponse> {
    const response = await this.send(pathname, query);
    if (response.status < 200 || response.status >= 300) {
      throw toApiError(response.status, decodeJson(response.body));
    }
    if (response.contentType.includes("application/json")) {
      throw toApiError(response.status, decodeJson(response.body));
    }
    return response;
  }

  private async send(pathname: string, query: QueryParameters): Promise<HttpResponse> {
    try {
      return await requestUrl(this.buildUrl(pathname, query), this.timeoutMilliseconds);
    } catch (error: unknown) {
      // Health already succeeded, so losing the connection now means the app went away.
      throw new ServiceUnavailableError(
        "Lost the connection to Weibo IM at " +
          this.baseUrl +
          " (" +
          describeNetworkError(error) +
          ")"
      );
    }
  }

  private buildUrl(pathname: string, query: QueryParameters): URL {
    const targetUrl = new URL(this.baseUrl + pathname);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        targetUrl.searchParams.set(key, String(value));
      }
    }
    return targetUrl;
  }
}

function decodeJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * HTTP 401 is always a session problem (ADR-0003: `SESSION_MISSING` and `SESSION_EXPIRED`
 * are the only 401s the service emits), everything else is a plain request failure.
 */
function toApiError(status: number, payload: unknown): RequestFailedError | SessionExpiredError {
  const errorBody =
    typeof payload === "object" && payload !== null
      ? (payload as { error?: { code?: unknown; message?: unknown } }).error
      : undefined;
  const code = typeof errorBody?.code === "string" ? errorBody.code : "UNKNOWN";
  const message =
    typeof errorBody?.message === "string"
      ? sanitizeServerMessage(errorBody.message)
      : "no details provided";

  if (status === 401) {
    return new SessionExpiredError(
      "The Weibo session is not usable (" + code + "): " + message + ". Ask the user to refresh it.",
      code
    );
  }
  return new RequestFailedError(
    "Request failed with HTTP " + String(status) + " (" + code + "): " + message,
    code
  );
}

function describeNetworkError(error: unknown): string {
  if (error instanceof NetworkError) {
    return error.code;
  }
  return "E_NETWORK";
}
