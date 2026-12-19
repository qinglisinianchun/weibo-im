import { NextResponse } from "next/server";
import { WeiboApiError, sanitizeErrorMessage } from "./errors";

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" } as const;

function errorResponse(code: string, message: string, status: number): NextResponse {
  return NextResponse.json({ ok: false, error: { code, message } }, {
    status,
    headers: NO_STORE_HEADERS,
  });
}

/** Maps a thrown value onto the ADR-0001 failure envelope `{ ok: false, error: { code, message } }`. */
export function toErrorResponse(error: unknown): NextResponse {
  if (error instanceof WeiboApiError) {
    return errorResponse(error.errorCode, sanitizeErrorMessage(error.message), error.statusCode);
  }

  if (error instanceof DOMException && error.name === "TimeoutError") {
    return errorResponse("UPSTREAM_TIMEOUT", "Upstream request timed out", 504);
  }

  return errorResponse("INTERNAL_ERROR", "An unexpected internal error occurred", 500);
}

export function jsonResponse<Body>(body: Body): NextResponse {
  return NextResponse.json(body, { headers: NO_STORE_HEADERS });
}
