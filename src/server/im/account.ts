/**
 * Account identity is the namespace for every stored row (ADR-0003 §account-identity).
 *
 * It is the Weibo UID the desktop host verified at sign-in, never a function of the credential:
 * the cookie changes on every renewal and re-login, and the account's history must not.
 */
export function accountIdForUid(uid: string): string {
  return `uid:${uid}`;
}
