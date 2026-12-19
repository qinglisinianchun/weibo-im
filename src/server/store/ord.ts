import { InvalidParamsError } from "@/server/weibo/errors";

/**
 * Message identity stays a string everywhere (ADR-0001); `message_ord` is the same value as a
 * 64-bit integer used only for SQL ordering and range arithmetic. `node:sqlite` throws
 * `ERR_OUT_OF_RANGE` rather than silently losing precision when such a column is read without
 * `setReadBigInts(true)`, so every ord crosses the JS boundary as a `bigint`.
 */
// Written as a call because the project targets ES2017, where BigInt literals are unavailable.
const MAX_SIGNED_INT64 = BigInt("9223372036854775807");

export function messageOrdFromId(messageId: string): bigint {
  const trimmedId = String(messageId).trim();
  if (!/^\d{1,20}$/.test(trimmedId)) {
    throw new InvalidParamsError("message id must be a decimal integer string");
  }
  const ord = BigInt(trimmedId);
  if (ord > MAX_SIGNED_INT64) {
    throw new InvalidParamsError("message id exceeds the 64-bit range the store can order by");
  }
  return ord;
}

export function tryMessageOrdFromId(messageId: string): bigint | null {
  try {
    return messageOrdFromId(messageId);
  } catch {
    return null;
  }
}

export function asBigInt(value: unknown): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number" && Number.isInteger(value)) {
    return BigInt(value);
  }
  throw new TypeError("Expected an integer column value");
}

/** Columns read alongside an ord come back as `bigint` too, because the flag is per statement. */
export function asNumber(value: unknown): number {
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "number") {
    return value;
  }
  return 0;
}

export function minOrd(first: bigint, second: bigint): bigint {
  return first < second ? first : second;
}

export function maxOrd(first: bigint, second: bigint): bigint {
  return first > second ? first : second;
}
