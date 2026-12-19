import type { NextRequest } from "next/server";
import type { MemberSyncResponse } from "@/types/api";
import { requestMemberSync } from "@/server/im/members";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { requireLocalOrigin, sessionForAccount } from "@/server/weibo/mutation";

export const dynamic = "force-dynamic";

/**
 * Ask the server for a light member-directory check. `reason` only describes the caller
 * (`login` on app start, `focus` when the member search box opens): the server runs the full
 * roster pass at most once a day, and answers within a day from the recorded sync time.
 */
export async function POST(request: NextRequest) {
  try {
    requireLocalOrigin(request);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const session = sessionForAccount(body?.accountId);
    const reason = body?.reason === "focus" ? "focus" : "login";
    const response: MemberSyncResponse = requestMemberSync(session, { reason });
    return jsonResponse(response);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
