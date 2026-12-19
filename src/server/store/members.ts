import { getDatabase, runInTransaction } from "./db";
import { asNumber } from "./ord";
import { memberInitials } from "@/domain/im/member-initials";

export interface MemberRow {
  id: string;
  name: string;
  avatar: string;
}

interface RawMemberRow {
  uid: string;
  name: string;
  avatar: string;
}

/** Roster / contact reads are authoritative: a non-empty value always replaces the stored one. */
const UPSERT_AUTHORITATIVE_SQL = `
insert into members (account_id, uid, name, avatar, updated_at) values (?, ?, ?, ?, ?)
on conflict (account_id, uid) do update set
  name = case when excluded.name <> '' then excluded.name else members.name end,
  avatar = case when excluded.avatar <> '' then excluded.avatar else members.avatar end,
  updated_at = excluded.updated_at`;

/** Message hints only fill gaps: a stored nickname from a roster is newer than old messages. */
const UPSERT_FILL_SQL = `
insert into members (account_id, uid, name, avatar, updated_at) values (?, ?, ?, ?, ?)
on conflict (account_id, uid) do update set
  name = case when members.name = '' then excluded.name else members.name end,
  avatar = case when members.avatar = '' then excluded.avatar else members.avatar end,
  updated_at = case when members.name = '' then excluded.updated_at else members.updated_at end`;

function toMemberRow(row: RawMemberRow): MemberRow {
  return { id: row.uid, name: row.name, avatar: row.avatar };
}

export function upsertMembers(
  accountId: string,
  members: MemberRow[],
  nowSeconds: number,
  options?: { fillOnly?: boolean }
): void {
  if (members.length === 0) return;
  const statement = getDatabase().prepare(
    options?.fillOnly ? UPSERT_FILL_SQL : UPSERT_AUTHORITATIVE_SQL
  );
  runInTransaction(() => {
    for (const member of members) {
      if (!member.id) continue;
      statement.run(accountId, member.id, member.name ?? "", member.avatar ?? "", nowSeconds);
    }
  });
}

/**
 * Collect every sender already seen in the stored history and every direct contact, so the
 * directory is useful even before (or without) a roster fetch. Rows already named by a roster
 * or contact keep their current name; these observations only fill blanks.
 */
export function insertLocalMemberHints(accountId: string, nowSeconds: number): number {
  const database = getDatabase();
  const rows = database
    .prepare(
      `select cast(coalesce(json_extract(raw_json,'$.from_uid'), json_extract(raw_json,'$.sender_id')) as text) as uid,
              max(coalesce(
                nullif(json_extract(raw_json,'$.from_user.screen_name'), ''),
                nullif(json_extract(raw_json,'$.sender_screen_name'), ''),
                ''
              )) as name
         from messages
        where account_id = ?
          and json_valid(raw_json)
          and coalesce(json_extract(raw_json,'$.from_uid'), json_extract(raw_json,'$.sender_id')) is not null
        group by 1`
    )
    .all(accountId) as unknown as { uid: string | null; name: string | null }[];
  const hints: MemberRow[] = rows
    .filter((row) => row.uid !== null && String(row.uid).length > 0)
    .map((row) => ({ id: String(row.uid), name: (row.name ?? "").trim(), avatar: "" }));
  upsertMembers(accountId, hints, nowSeconds, { fillOnly: true });
  return hints.length + upsertContactMembers(accountId, nowSeconds);
}

/** Mirror the direct-contact rows of the latest contacts snapshot into the directory. */
export function upsertContactMembers(accountId: string, nowSeconds: number): number {
  const database = getDatabase();
  const contacts = database
    .prepare("select raw_json from contacts where account_id = ?")
    .all(accountId) as unknown as { raw_json: string }[];
  const people: MemberRow[] = [];
  for (const contact of contacts) {
    try {
      const raw = JSON.parse(contact.raw_json) as {
        user?: { id?: unknown; type?: unknown; name?: unknown; screen_name?: unknown; avatar_large?: unknown; profile_image_url?: unknown };
      };
      const user = raw.user;
      if (!user || user.type === 2 || user.id === undefined || user.id === null) continue;
      const id = String(user.id);
      if (!/^[1-9]\d{0,19}$/.test(id)) continue;
      const name = typeof user.name === "string" && user.name.trim()
        ? user.name.trim()
        : typeof user.screen_name === "string" ? user.screen_name.trim() : "";
      const avatar = typeof user.avatar_large === "string" && user.avatar_large
        ? user.avatar_large
        : typeof user.profile_image_url === "string" ? user.profile_image_url : "";
      people.push({ id, name, avatar });
    } catch {
      // A malformed mirror row must not stop the directory build.
    }
  }
  upsertMembers(accountId, people, nowSeconds);
  return people.length;
}

/**
 * Directory lookup: nickname or UID substring, plus pinyin initials for Latin input ("xdb"
 * finds 小大饼). Literal nickname matches come first, then UID matches, then pinyin matches;
 * within a tier shorter names lead, then the name and UID.
 */
export function listMembers(accountId: string, query: string, limit: number): MemberRow[] {
  const database = getDatabase();
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    const rows = database
      .prepare(
        `select uid, name, avatar from members
          where account_id = ?
          order by case when name = '' then 1 else 0 end, length(name), name collate nocase, uid
          limit ?`
      )
      .all(accountId, limit) as unknown as RawMemberRow[];
    return rows.map(toMemberRow);
  }
  const needle = trimmed.toLowerCase();
  const all = database
    .prepare("select uid, name, avatar from members where account_id = ?")
    .all(accountId) as unknown as RawMemberRow[];
  const scored: { member: MemberRow; rank: number }[] = [];
  for (const row of all) {
    const name = (row.name ?? "").toLowerCase();
    const uid = String(row.uid ?? "").toLowerCase();
    const initials = memberInitials(row.name ?? "");
    let rank = -1;
    if (name.startsWith(needle)) {
      rank = 0;
    } else if (uid === needle || initials.startsWith(needle)) {
      // UID typed in full, or pinyin initials typed as a prefix ("xd" -> 小大饼 starts here).
      rank = 1;
    } else if (name.includes(needle) || uid.includes(needle)) {
      rank = 2;
    } else if (initials.includes(needle)) {
      rank = 3;
    }
    if (rank >= 0) {
      scored.push({ member: toMemberRow(row), rank });
    }
  }
  scored.sort((left, right) =>
    left.rank - right.rank ||
    left.member.name.length - right.member.name.length ||
    (left.member.name.toLowerCase() < right.member.name.toLowerCase() ? -1 :
      left.member.name.toLowerCase() > right.member.name.toLowerCase() ? 1 :
        (left.member.id < right.member.id ? -1 : left.member.id > right.member.id ? 1 : 0))
  );
  return scored.slice(0, limit).map((entry) => entry.member);
}

export function countMembers(accountId: string): number {
  const row = getDatabase()
    .prepare("select count(*) as total from members where account_id = ?")
    .get(accountId) as { total: number | bigint };
  return asNumber(row.total);
}
