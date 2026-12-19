import { NextRequest } from "next/server";
import type { FavoritesResponse, FavoriteToggleResponse } from "@/types/api";
import type { WeiboMessage } from "@/types/im";
import { getServerSession } from "@/server/weibo/session";
import { addFavoriteView, listFavoriteViews, removeFavorite } from "@/server/im/favorites";
import { InvalidParamsError, SessionMissingError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { requireLocalOrigin, sessionForAccount } from "@/server/weibo/mutation";
import { parseConversationKeyParam, parseStringId } from "@/server/weibo/validation";

export const dynamic = "force-dynamic";

/** Every bookmark of the signed-in account, newest first. */
export async function GET() {
  const session = getServerSession();
  if (!session) {
    return toErrorResponse(new SessionMissingError());
  }
  try {
    const body: FavoritesResponse = {
      ok: true,
      accountId: session.accountId,
      favorites: listFavoriteViews(session),
    };
    return jsonResponse(body);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}

/** Toggle a bookmark: `{ accountId, conversationKey, messageId, favorite: boolean }`. */
export async function POST(request: NextRequest) {
  try {
    requireLocalOrigin(request);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.favorite !== "boolean") {
      throw new InvalidParamsError("favorite must be a boolean");
    }
    const conversationKey = parseConversationKeyParam(body.conversationKey);
    if (!conversationKey) {
      throw new InvalidParamsError("conversationKey is required");
    }
    const messageId = parseStringId(body.messageId, "messageId");
    const session = sessionForAccount(body.accountId);
    if (body.favorite) {
      const item = addFavoriteView(
        session,
        conversationKey,
        messageId,
        body.message && typeof body.message === "object" ? (body.message as WeiboMessage) : null
      );
      const response: FavoriteToggleResponse = {
        ok: true, accountId: session.accountId, conversationKey, messageId, favorite: true, item,
      };
      return jsonResponse(response);
    }
    removeFavorite(session, conversationKey, messageId);
    const response: FavoriteToggleResponse = {
      ok: true, accountId: session.accountId, conversationKey, messageId, favorite: false,
    };
    return jsonResponse(response);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
