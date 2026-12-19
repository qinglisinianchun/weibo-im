import type { NextRequest } from "next/server";
import type { MembersResponse } from "@/types/api";
import { getServerSession } from "@/server/weibo/session";
import { memberDirectory } from "@/server/im/members";
import { InvalidParamsError, SessionMissingError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { parsePaginationCount } from "@/server/weibo/validation";

export const dynamic = "force-dynamic";

function parseDirectoryQuery(value: string | null): string {
  if (value === null) return "";
  const trimmed = value.trim();
  if (trimmed.length > 100) {
    throw new InvalidParamsError("q must be at most 100 characters");
  }
  return trimmed;
}

/** Directory of known people for the speaker filter: nickname or UID substring match. */
export async function GET(request: NextRequest) {
  const session = getServerSession();
  if (!session) {
    return toErrorResponse(new SessionMissingError());
  }
  try {
    const searchParams = request.nextUrl.searchParams;
    const query = parseDirectoryQuery(searchParams.get("q"));
    const limit = parsePaginationCount(searchParams.get("limit"), 40, 5000);
    const body: MembersResponse = memberDirectory(session, query, limit);
    return jsonResponse(body);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
