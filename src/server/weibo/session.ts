import fs from "node:fs";
import path from "node:path";
import { accountIdForUid } from "@/server/im/account";

export interface ServerSession {
  cookie: string;
  /** `uid:<ownUserId>`: the account, not the credential, names the stored history. */
  accountId: string;
  /** The signed-in account's numeric Weibo UID. */
  ownUserId: string;
}

interface Credential {
  cookie: string;
  uid: string;
}

const UID_PATTERN = /^[0-9]{1,20}$/;

function credentialFrom(cookie: unknown, uid: unknown): Credential | null {
  if (typeof cookie !== "string" || typeof uid !== "string") {
    return null;
  }
  const trimmedCookie = cookie.trim();
  const trimmedUid = uid.trim();
  if (trimmedCookie.length === 0 || !UID_PATTERN.test(trimmedUid)) {
    return null;
  }
  return { cookie: trimmedCookie, uid: trimmedUid };
}

function resolveSessionFilePath(): string {
  const customFilePath = process.env.WEIBO_SESSION_FILE?.trim();
  return customFilePath && customFilePath.length > 0
    ? customFilePath
    : path.join(process.cwd(), ".local", "weibo-session.json");
}

/**
 * The desktop host writes `{ cookie, uid, store }` after Weibo has verified both (ADR-0005), and
 * rewrites it whenever it renews the session; it is re-read per request, so a renewal needs no
 * restart. A credential without its account is not a session: a file from before UIDs were
 * recorded asks the user to sign in once more instead of guessing whose history this is.
 *
 * `WEIBO_COOKIE` with `WEIBO_ACCOUNT_ID` is the development and test seam for the same pair.
 */
function loadCredential(): Credential | null {
  if (process.env.WEIBO_COOKIE?.trim()) {
    return credentialFrom(process.env.WEIBO_COOKIE, process.env.WEIBO_ACCOUNT_ID);
  }

  if ((process.env.NODE_ENV === "test" || process.env.VITEST) && !process.env.WEIBO_SESSION_FILE) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(resolveSessionFilePath(), "utf8"));
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    return credentialFrom(record.cookie, record.uid);
  } catch {
    return null;
  }
}

export function getServerSession(): ServerSession | null {
  const credential = loadCredential();
  if (!credential) {
    return null;
  }
  return {
    cookie: credential.cookie,
    accountId: accountIdForUid(credential.uid),
    ownUserId: credential.uid,
  };
}
