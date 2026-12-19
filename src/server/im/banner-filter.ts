import {
  bannerCategories, emptyBannerFilter, filterableBanner, hidesBanner, knownBanner,
  type BannerExample, type BannerFilter,
} from "@/domain/im/banner-filter";
import { getMessageId, isMessageMention } from "@/domain/im/message";
import type { WeiboContact, WeiboMessage } from "@/types/im";
import { getDatabase } from "@/server/store/db";
import { InvalidParamsError, UpstreamProtocolError, WeiboApiError } from "@/server/weibo/errors";
import { normalizeMessage, type RawWeiboMsg } from "@/server/weibo/normalize";
import { fetchBannerHistory } from "@/server/weibo/service";
import type { ServerSession } from "@/server/weibo/session";

type Row = { settings: string; checkpoint: string | null };
function row(accountId: string, groupId: string) {
  return getDatabase().prepare("select settings, checkpoint from group_banner_filters where account_id=? and group_id=?")
    .get(accountId, groupId) as Row | undefined;
}

function* groupBannerRecords(accountId: string, groupId: string) {
  const db = getDatabase();
  const group = "group:" + groupId;
  const pageSize = 128;
  const select = `select message_id, raw_json from messages where account_id=? and conversation_key=?
    and is_recalled=0 and json_extract(raw_json,'$.sub_type')=101`;
  const order = " order by message_ord desc, message_id desc limit ?";
  const older = db.prepare(select + " and (message_ord, message_id) < (?, ?)" + order);
  // Materialize each bounded page. On Node 22.15 a native iterator can outlive its statement.
  let page = db.prepare(select + order).all(accountId, group, pageSize);
  while (page.length) {
    yield* page;
    if (page.length < pageSize) return;
    const lastId = String(page[page.length - 1].message_id);
    page = older.all(accountId, group, BigInt(lastId), lastId, pageSize);
  }
}

export function bannerPanel(accountId: string, groupId: string) {
  const filter: BannerFilter = JSON.parse(row(accountId, groupId)?.settings ?? "null") ?? emptyBannerFilter;
  const choices = new Map<string, BannerExample>();
  for (const id of Object.keys(bannerCategories) as (keyof typeof bannerCategories)[]) {
    const banner = knownBanner(id);
    choices.set(banner.key, { ...banner, examples: [] });
  }
  for (const record of groupBannerRecords(accountId, groupId)) {
    const message = normalizeMessage(JSON.parse(String(record.raw_json)));
    const banner = filterableBanner(message);
    if (!banner) continue;
    const choice = choices.get(banner.key) ?? { ...banner, examples: [] };
    const example = (message.content ?? "").trim().slice(0, 160);
    if (example && choice.examples.length < 3 && !choice.examples.includes(example)) choice.examples.push(example);
    choices.set(banner.key, choice);
  }
  // An old template can become a known class, leaving its saved key without a sample.
  // Keep that selection removable even if the group currently has no matching row.
  for (const key of filter.keys) {
    if (choices.has(key)) continue;
    const [kind, code] = key.split(":");
    if (kind === "template" || kind === "number") {
      choices.set(key, { key, kind, code, label: kind === "template" ? "已保存的模板" : "已保存的编号", examples: [] });
    }
  }
  return { filter, choices: [...choices.values()] };
}

export function saveBannerFilter(accountId: string, groupId: string, input: BannerFilter, expected: BannerFilter) {
  if (!input || typeof input.enabled !== "boolean" || !Array.isArray(input.keys) ||
      !input.keys.every(k => typeof k === "string" && /^(known:[a-z]+|number:\d+\/101|template:\d+\/101:[a-f0-9]{64})$/.test(k))) {
    throw new InvalidParamsError("无效的横幅过滤规则");
  }
  const current = row(accountId, groupId)?.settings ?? JSON.stringify(emptyBannerFilter);
  const keys = input.enabled ? [...new Set(input.keys)].sort() : [];
  const settings = JSON.stringify({ enabled: keys.length > 0, keys });
  if (current === settings) return JSON.parse(settings) as BannerFilter;
  if (current !== JSON.stringify(expected)) throw new WeiboApiError("设置已更改，请重新打开", 409, "SETTING_CHANGED");
  getDatabase().prepare(`insert into group_banner_filters(account_id,group_id,settings) values (?,?,?)
    on conflict(account_id,group_id) do update set settings=excluded.settings, checkpoint=null`).run(accountId, groupId, settings);
  return JSON.parse(settings) as BannerFilter;
}

interface Checkpoint {
  version: number;
  latest: string;
  upstreamUnread: number;
  count: number;
  mention: boolean;
  latestMessage: WeiboMessage;
}

// Reclassify stored unread summaries when the known banner templates change.
const checkpointVersion = 4;

// Contacts have only an aggregate count. Enumerate the interval (last_read_mid, summary MID]
// on full history, stopping once enough visible arrivals account for the entire upstream count.
async function inspectUnread(session: ServerSession, contact: WeiboContact, filter: BannerFilter): Promise<Checkpoint> {
  const group = String(contact.user.id);
  const latest = getMessageId(contact.message);
  const upper = BigInt(latest);
  const limit = contact.unread_count;
  let cursor = "0";
  let boundary: bigint | null = null;
  let count = 0;
  let mention = false;
  let head: RawWeiboMsg | undefined;
  const seen = new Set<string>();
  for (;;) {
    const page = await fetchBannerHistory(session.cookie, group, cursor);
    if (cursor === "0") {
      boundary = page.readMid;
      if (limit && boundary === null) throw new UpstreamProtocolError("群历史缺少已读位置");
    }
    let oldest: bigint | undefined;
    for (const raw of page.messages) {
      const id = String(raw.id ?? raw.mid);
      const ord = BigInt(id);
      if (oldest === undefined || ord < oldest) oldest = ord;
      if (id === latest) head = raw;
      if (ord > upper || (boundary !== null && ord <= boundary) || seen.has(id)) continue;
      seen.add(id);
      const message = normalizeMessage(raw, session.ownUserId);
      if (!message.isSelf && !hidesBanner(filter, message)) {
        count++;
        mention ||= isMessageMention(message);
      }
    }
    if (!head && oldest !== undefined && oldest <= upper) break;
    if (head && (count >= limit || (boundary !== null && oldest !== undefined && oldest <= boundary))) break;
    if (page.messages.length < 50 || oldest === undefined) break;
    if (cursor !== "0" && oldest >= BigInt(cursor)) throw new UpstreamProtocolError("群历史游标未前进");
    cursor = String(oldest);
  }
  if (!head) throw new UpstreamProtocolError("群历史尚未包含摘要消息");
  return { version: checkpointVersion, latest, upstreamUnread: limit, count: Math.min(limit, count), mention: limit > 0 && mention,
    latestMessage: normalizeMessage(head, session.ownUserId) };
}

export async function applyBannerFilters(session: ServerSession, contacts: WeiboContact[]) {
  const settings = getDatabase().prepare("select group_id, settings, checkpoint from group_banner_filters where account_id=?")
    .all(session.accountId) as (Row & { group_id: string })[];
  const groups = new Map(settings.map(s => [s.group_id, s]));
  return Promise.all(contacts.map(async contact => {
    const saved = contact.user.type === 2 && groups.get(String(contact.user.id));
    if (!saved) return contact;
    const filter: BannerFilter = JSON.parse(saved.settings);
    if (!filter.enabled || !filter.keys.length) return { ...contact, bannerFilter: filter };
    const latest = getMessageId(contact.message);
    let checkpoint: Checkpoint | null = JSON.parse(saved.checkpoint ?? "null");
    if (checkpoint?.version !== checkpointVersion || checkpoint.latest !== latest || checkpoint.upstreamUnread !== contact.unread_count ||
        (contact.message.type === 344 && checkpoint.latestMessage.type !== 344)) {
      try {
        const next = await inspectUnread(session, contact, filter);
        getDatabase().prepare("update group_banner_filters set checkpoint=? where account_id=? and group_id=? and settings=? and checkpoint is ?")
          .run(JSON.stringify(next), session.accountId, saved.group_id, saved.settings, saved.checkpoint);
        checkpoint = next;
      } catch {
        // A summary can omit the template. Keep the last verified badge during an outage;
        // never apply a number-only rule to the summary or count an unclassified arrival twice.
        const { id, mid, time, created_at } = contact.message;
        return { ...contact, bannerFilter: filter, message: { id, mid, time, created_at, summaryOnly: true },
          unread_count: Math.min(contact.unread_count, checkpoint?.count ?? 0),
          hasMention: !!contact.unread_count && !!checkpoint?.mention };
      }
    }
    return { ...contact, bannerFilter: filter, unread_count: checkpoint.count, hasMention: checkpoint.mention,
      message: { ...checkpoint.latestMessage, groupNotice: contact.message.groupNotice ?? checkpoint.latestMessage.groupNotice } };
  }));
}
