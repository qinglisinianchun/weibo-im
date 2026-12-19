import type { NextRequest } from "next/server";
import { SessionMissingError, WeiboApiError } from "./errors";
import { getServerSession } from "./session";

export function requireLocalOrigin(request: NextRequest) {
  const host = request.headers.get("host");
  if (!host || request.headers.get("origin") !== `${request.nextUrl.protocol}//${host}`) {
    throw new WeiboApiError("Cross-origin writes are not permitted", 403, "FORBIDDEN");
  }
}

export function sessionForAccount(accountId: unknown) {
  const session = getServerSession();
  if (!session) throw new SessionMissingError();
  if (session.accountId !== accountId) {
    throw new WeiboApiError("The active Weibo account has changed", 409, "ACCOUNT_MISMATCH");
  }
  return session;
}
