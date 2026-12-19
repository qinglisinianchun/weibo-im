import type { AccountProfileResponse } from "@/types/api";
import { SessionMissingError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { fetchAccountProfile } from "@/server/weibo/profile";
import { getServerSession } from "@/server/weibo/session";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = getServerSession();
  if (!session) return toErrorResponse(new SessionMissingError());
  try {
    return jsonResponse<AccountProfileResponse>({
      ok: true,
      accountId: session.accountId,
      profile: await fetchAccountProfile(session),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
