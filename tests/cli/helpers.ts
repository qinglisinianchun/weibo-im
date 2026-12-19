import http from "node:http";
import type { AddressInfo } from "node:net";
import type { CliContext } from "@/cli/context";
import type { ContactsResponse, HealthResponse, MessagesResponse, SearchResponse } from "@/types/api";
import type { WeiboContact, WeiboMessage } from "@/types/im";

export interface RecordedRequest {
  method: string;
  pathname: string;
  query: Record<string, string>;
}

export interface MockRoute {
  status?: number;
  headers?: Record<string, string>;
  /** Either a JSON payload or raw bytes; `body` wins when both are set. */
  json?: unknown;
  body?: Buffer;
}

export type MockRouteHandler = (
  request: RecordedRequest,
  callIndex: number
) => MockRoute | undefined;

export interface MockServer {
  url: string;
  port: number;
  requests: RecordedRequest[];
  requestsFor: (pathname: string) => RecordedRequest[];
  close: () => Promise<void>;
}

const DEFAULT_HEALTH: HealthResponse = {
  version: "1.0.0",
  service: "weibo-im-desktop",
  buildId: "test-build",
  revision: "test-revision",
};

/**
 * Contract fixture for the CLI: a real HTTP server on loopback, so the tests exercise the
 * same socket, status and header handling the packaged binary uses.
 */
export async function startMockServer(
  routes: Record<string, MockRouteHandler | MockRoute>,
  options: { health?: MockRoute | null } = {}
): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const callCounts = new Map<string, number>();

  const server = http.createServer((request, response) => {
    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    const query: Record<string, string> = {};
    requestUrl.searchParams.forEach((value, key) => {
      query[key] = value;
    });
    const recorded: RecordedRequest = {
      method: request.method ?? "GET",
      pathname: requestUrl.pathname,
      query,
    };
    requests.push(recorded);

    const callIndex = callCounts.get(recorded.pathname) ?? 0;
    callCounts.set(recorded.pathname, callIndex + 1);

    const route = resolveRoute(recorded, callIndex, routes, options.health);
    if (route === undefined) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "no route" } }));
      return;
    }

    const status = route.status ?? 200;
    const headers = { "content-type": "application/json", ...(route.headers ?? {}) };
    response.writeHead(status, headers);
    if (route.body !== undefined) {
      response.end(route.body);
      return;
    }
    response.end(JSON.stringify(route.json ?? {}));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: "http://127.0.0.1:" + String(port),
    port,
    requests,
    requestsFor: (pathname: string) => requests.filter((entry) => entry.pathname === pathname),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function resolveRoute(
  request: RecordedRequest,
  callIndex: number,
  routes: Record<string, MockRouteHandler | MockRoute>,
  health: MockRoute | null | undefined
): MockRoute | undefined {
  if (request.pathname === "/api/desktop/health") {
    if (health === null) {
      return { status: 503, json: { ok: false, error: { code: "DOWN", message: "down" } } };
    }
    return health ?? { json: DEFAULT_HEALTH };
  }
  const route = routes[request.pathname];
  if (route === undefined) {
    return undefined;
  }
  return typeof route === "function" ? route(request, callIndex) : route;
}

export interface CapturedCli {
  context: CliContext;
  stdout: () => string;
  stderr: () => string;
  stdoutLines: () => string[];
  sleepCalls: number[];
}

export function createTestContext(overrides: Partial<CliContext> = {}): CapturedCli {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const sleepCalls: number[] = [];

  const context: CliContext = {
    env: {},
    platform: "linux",
    homeDir: "/nonexistent-home",
    isTty: false,
    stdout: (text: string) => {
      stdoutChunks.push(text);
    },
    stderr: (text: string) => {
      stderrChunks.push(text);
    },
    // Instant by default so a watch test does not have to wait out its own interval.
    sleep: async (milliseconds: number) => {
      sleepCalls.push(milliseconds);
    },
    ...overrides,
  };

  return {
    context,
    stdout: () => stdoutChunks.join(""),
    stderr: () => stderrChunks.join(""),
    stdoutLines: () =>
      stdoutChunks
        .join("")
        .split("\n")
        .filter((line) => line.length > 0),
    sleepCalls,
  };
}

export function makeMessage(overrides: Partial<WeiboMessage> & { id: string | number }): WeiboMessage {
  return {
    time: 1_757_000_000,
    text: "hello",
    sender_id: 42,
    sender_screen_name: "Alice",
    ...overrides,
  };
}

export function makeContact(overrides: Partial<WeiboContact> = {}): WeiboContact {
  return {
    user: { id: 123, name: "Team", profile_image_url: "", verified: false, type: 2 },
    message: makeMessage({ id: "1001" }),
    unread_count: 0,
    ...overrides,
  };
}

export function makeContactsResponse(
  contacts: WeiboContact[],
  overrides: Partial<ContactsResponse> = {}
): ContactsResponse {
  return {
    ok: true,
    accountId: "uid:5566",
    contacts,
    upstream: { status: "ok", fetchedAt: 1_757_000_000 },
    ...overrides,
  };
}

export function makeMessagesResponse(
  messages: WeiboMessage[],
  overrides: Partial<MessagesResponse> = {}
): MessagesResponse {
  return {
    ok: true,
    accountId: "uid:5566",
    conversationKey: "group:123",
    messages,
    hasMore: false,
    nextCursor: null,
    upstream: { status: "ok", fetchedAt: 1_757_000_000 },
    ...overrides,
  };
}

export function makeSearchResponse(
  hits: SearchResponse["hits"],
  overrides: Partial<SearchResponse> = {}
): SearchResponse {
  return {
    ok: true,
    accountId: "uid:5566",
    query: "hello",
    hits,
    ...overrides,
  };
}
