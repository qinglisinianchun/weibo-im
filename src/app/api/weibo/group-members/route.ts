import type { NextRequest } from "next/server";
import { SessionMissingError, WeiboApiError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { readGroupRoster } from "@/server/im/group-members";
import { getServerSession } from "@/server/weibo/session";
import { parseStringId } from "@/server/weibo/validation";

function getAccount(account: unknown) {
  const session = getServerSession();
  if (!session) throw new SessionMissingError();
  if (session.accountId !== account) throw new WeiboApiError("账号已切换，请重新打开群通知", 409, "ACCOUNT_MISMATCH");
  return session;
}

async function readGroup(account: unknown, id: string) {
  const session = getAccount(account);
  const roster = await readGroupRoster(session, id);
  // The account may have changed while the roster was in flight.
  getAccount(account);
  return { accountId: session.accountId, id, ...roster };
}

export async function GET(req: NextRequest) {
  try {
    const q = req.nextUrl.searchParams;
    return jsonResponse(await readGroup(q.get("accountId"), parseStringId(q.get("id"), "id")));
  } catch (error) { return toErrorResponse(error); }
}
