import type { NextRequest } from "next/server";
import { bannerPanel, saveBannerFilter } from "@/server/im/banner-filter";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { requireLocalOrigin, sessionForAccount } from "@/server/weibo/mutation";
import { parseStringId } from "@/server/weibo/validation";

export async function GET(request: NextRequest) {
  try {
    const q = request.nextUrl.searchParams;
    const session = sessionForAccount(q.get("accountId"));
    const group = parseStringId(q.get("id"), "id");
    return jsonResponse({ accountId: session.accountId, id: group, ...bannerPanel(session.accountId, group) });
  } catch (error) { return toErrorResponse(error); }
}
export async function POST(request: NextRequest) {
  try {
    requireLocalOrigin(request);
    const input = await request.json();
    const session = sessionForAccount(input.accountId);
    const group = parseStringId(input.id, "id");
    const filter = saveBannerFilter(session.accountId, group, input.filter, input.expected);
    return jsonResponse({ accountId: session.accountId, id: group, filter });
  } catch (error) { return toErrorResponse(error); }
}
