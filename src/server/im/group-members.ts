import { canonicalizePublicAvatarUrl } from "@/domain/im/avatar";
import { UpstreamProtocolError } from "@/server/weibo/errors";
import { checkBusinessError } from "@/server/weibo/protocol";
import { fetchUpstreamJson } from "@/server/weibo/service";
import type { ServerSession } from "@/server/weibo/session";

export interface GroupMember {
  id: string;
  name: string;
  avatar: string;
}

export interface GroupRoster {
  members: GroupMember[];
  truncated: boolean;
}

/** The official group roster (all members, not only those who have spoken). */
export async function readGroupRoster(session: ServerSession, groupId: string): Promise<GroupRoster> {
  const params = new URLSearchParams({ id: groupId, source: "209678993", is_pc: "1", query_member: "1", sort_by_jp: "1",
    query_all_member: "1", query_member_count: "5000", t: String(Date.now()) });
  const data = await fetchUpstreamJson("https://api.weibo.com/webim/query_group.json?" + params, session.cookie, 12000);
  checkBusinessError(data);
  const group = data as Record<string, unknown>;
  if (String(group.id ?? group.gid) !== groupId || !Array.isArray(group.member_infos)) {
    throw new UpstreamProtocolError("微博未返回本群成员");
  }
  const members: GroupMember[] = [];
  for (const m of group.member_infos as { uid?: unknown; screen_name?: unknown; profile_image_url?: unknown }[]) {
    if (m?.uid && String(m.uid) !== session.ownUserId && typeof m.screen_name === "string") {
      members.push({ id: String(m.uid), name: m.screen_name,
        avatar: canonicalizePublicAvatarUrl(typeof m.profile_image_url === "string" ? m.profile_image_url : "") });
    }
  }
  return { members, truncated: Number(group.member_count) > group.member_infos.length };
}
