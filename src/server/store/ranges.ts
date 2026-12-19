import { getDatabase, runInTransaction } from "./db";
import { asBigInt, asNumber, maxOrd, minOrd } from "./ord";

/**
 * A closed interval of `message_ord` the store is known to hold completely. Coverage is decided
 * per interval instead of per message so a gap in history can never be served as continuous
 * (ADR-0003 D4 and its rejected alternatives).
 */
export interface MessageRange {
  minOrd: bigint;
  maxOrd: bigint;
  /** Upstream returned a short page below `minOrd`: this is the start of the conversation. */
  reachedStart: boolean;
}

interface RawRangeRecord {
  min_ord: bigint | number;
  max_ord: bigint | number;
  reached_start: bigint | number;
}

function toRange(record: RawRangeRecord): MessageRange {
  return {
    minOrd: asBigInt(record.min_ord),
    maxOrd: asBigInt(record.max_ord),
    reachedStart: asNumber(record.reached_start) === 1,
  };
}

export function listRanges(accountId: string, conversationKey: string): MessageRange[] {
  const statement = getDatabase().prepare(
    `select min_ord, max_ord, reached_start from message_ranges
     where account_id = ? and conversation_key = ? order by min_ord asc`
  );
  statement.setReadBigInts(true);
  const records = statement.all(accountId, conversationKey) as unknown as RawRangeRecord[];
  return records.map(toRange);
}

export function findRangeContaining(
  accountId: string,
  conversationKey: string,
  ord: bigint
): MessageRange | null {
  const ranges = listRanges(accountId, conversationKey);
  return ranges.find((range) => range.minOrd <= ord && ord <= range.maxOrd) ?? null;
}

export function rangesOverlap(first: MessageRange, second: MessageRange): boolean {
  return first.minOrd <= second.maxOrd && second.minOrd <= first.maxOrd;
}

/**
 * Folds `incoming` into the stored intervals, merging every interval it overlaps. Callers anchor
 * an older page at the cursor they paged from (`maxOrd = ord(before)`), which is what makes the
 * new page adjacent to the interval that held the anchor and therefore mergeable.
 */
export function mergeRange(
  accountId: string,
  conversationKey: string,
  incoming: MessageRange
): MessageRange {
  return runInTransaction(() => {
    const database = getDatabase();
    const existing = listRanges(accountId, conversationKey);
    const overlapping = existing.filter((range) => rangesOverlap(range, incoming));

    let merged: MessageRange = { ...incoming };
    for (const range of overlapping) {
      merged = {
        minOrd: minOrd(merged.minOrd, range.minOrd),
        maxOrd: maxOrd(merged.maxOrd, range.maxOrd),
        reachedStart: false,
      };
    }
    // Only the member that owns the merged lower bound can claim the conversation start.
    merged.reachedStart = [incoming, ...overlapping].some(
      (range) => range.reachedStart && range.minOrd === merged.minOrd
    );

    const deleteStatement = database.prepare(
      "delete from message_ranges where account_id = ? and conversation_key = ? and min_ord = ?"
    );
    for (const range of overlapping) {
      deleteStatement.run(accountId, conversationKey, range.minOrd);
    }

    database
      .prepare(
        `insert into message_ranges (account_id, conversation_key, min_ord, max_ord, reached_start)
         values (?, ?, ?, ?, ?)
         on conflict (account_id, conversation_key, min_ord) do update set
           max_ord = max(message_ranges.max_ord, excluded.max_ord),
           reached_start = max(message_ranges.reached_start, excluded.reached_start)`
      )
      .run(
        accountId,
        conversationKey,
        merged.minOrd,
        merged.maxOrd,
        merged.reachedStart ? 1 : 0
      );

    return merged;
  });
}
