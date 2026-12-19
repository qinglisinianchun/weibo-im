import { NextRequest, NextResponse } from "next/server";

/**
 * Host allow list (ADR-0003 D2). This is not authentication: the service binds loopback only and is open to
 * every local process and browser page. The check exists solely to defeat DNS rebinding, where a hostile page
 * points its own domain at 127.0.0.1 and reads the loopback API as if it were same-origin.
 *
 * Next writes the port it actually bound into PORT before serving (`next dev -p`, automatic dev port fallback,
 * `next start`, and the standalone server all go through `startServer`), so the list follows the real port.
 */
function allowedHosts(): Set<string> {
  const port = process.env.PORT || "3000";
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
}

export function proxy(request: NextRequest) {
  const host = request.headers.get("host")?.trim().toLowerCase();
  if (!host || !allowedHosts().has(host)) {
    return new NextResponse("Forbidden host", { status: 403 });
  }
  return NextResponse.next();
}
