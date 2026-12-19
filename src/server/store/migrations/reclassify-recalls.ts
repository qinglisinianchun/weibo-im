import type { DatabaseSync } from "node:sqlite";
import { getMessageBodyText } from "@/domain/im/message-content";
import { classifyMessage } from "@/domain/im/message-kind";
import { normalizeMessage, type RawWeiboMsg } from "@/server/weibo/normalize";

/**
 * One-off repair for rows the old recall rule got wrong (ADR-0004 §III).
 *
 * `messages.is_recalled` is sticky and `preserved_text` / `preserved_image` are only ever written
 * for a row that is not recalled, so a single misjudgement suppressed the body and the image of
 * that message forever — refetching could not undo it. `sub_type === 101` used to be read as
 * recall evidence, so every group system tip already stored is such a row.
 *
 * SQL cannot express the classifier, which is why migrations may now be functions. This lives
 * outside `db.ts` on purpose: `db.ts` is the low-level connection module and must not acquire a
 * standing dependency on the domain and the upstream normalizer. Nothing on this module's import
 * path reaches back into the store, so pulling it in from `db.ts` closes no cycle.
 */

interface RecalledRow {
  account_id: string;
  conversation_key: string;
  message_id: string;
  raw_json: string;
  preserved_text: string | null;
  preserved_image: string | null;
}

export function reclassifyStoredRecalls(database: DatabaseSync): void {
  const rows = database
    .prepare(
      `select account_id, conversation_key, message_id, raw_json, preserved_text, preserved_image
       from messages where is_recalled = 1`
    )
    .all() as unknown as RecalledRow[];

  const update = database.prepare(
    `update messages
     set is_recalled = 0, preserved_text = ?, preserved_image = ?
     where account_id = ? and conversation_key = ? and message_id = ?`
  );

  for (const row of rows) {
    let raw: RawWeiboMsg;
    try {
      raw = JSON.parse(row.raw_json) as RawWeiboMsg;
    } catch {
      // A row whose payload no longer parses cannot be re-judged; leaving it recalled is the
      // conservative outcome, since a wrongly kept recall only hides a body we cannot read anyway.
      continue;
    }
    // A genuine recall is still a recall under the new rule, and its preserved body is still the
    // copy captured before the recall. Those rows are left exactly as they are.
    if (classifyMessage(raw) === "recalled") {
      continue;
    }

    const bodyText = getMessageBodyText(raw);
    const imageUrl = normalizeMessage(raw).imageUrl ?? null;
    update.run(
      row.preserved_text ?? (bodyText.length > 0 ? bodyText : null),
      row.preserved_image ?? imageUrl,
      row.account_id,
      row.conversation_key,
      row.message_id
    );
  }
}
