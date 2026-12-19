import type { NextRequest } from "next/server";
import { availableGroupTypes, sameGroupSetting } from "@/domain/im/group-notifications";
import { InvalidParamsError, SessionMissingError, UpstreamProtocolError, WeiboApiError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { checkBusinessError } from "@/server/weibo/protocol";
import { fetchUpstreamJson } from "@/server/weibo/service";
import { fetchSignedInUser } from "@/server/weibo/profile";
import { invalidateContactSettings } from "@/server/im/read-through";
import { getServerSession } from "@/server/weibo/session";
import { parseStringId } from "@/server/weibo/validation";

function getAccount(account: unknown) {
  const session = getServerSession();
  if (!session) throw new SessionMissingError();
  if (session.accountId !== account) throw new WeiboApiError("账号已切换，请重新打开群通知", 409, "ACCOUNT_MISMATCH");
  return session;
}

const saving = new Set<string>();

async function readGroup(account: unknown, id: string) {
  const session = getAccount(account);
  const params = new URLSearchParams({ id, source: "209678993", is_pc: "1", t: String(Date.now()) });
  const data = await fetchUpstreamJson("https://api.weibo.com/webim/query_group.json?" + params, session.cookie, 12000);
  checkBusinessError(data);
  const group = data as Record<string, unknown>;
  if (String(group.id ?? group.gid) !== id) {
    throw new UpstreamProtocolError("微博未返回本群资料");
  }
  const setting = group.user_custom_msg_setting;
  if (typeof setting !== "string" && !(typeof setting === "number" && Number.isSafeInteger(setting))) {
    throw new UpstreamProtocolError("微博未返回本群通知设置");
  }
  getAccount(account);
  return { accountId: session.accountId, id, setting: String(setting),
    availableTypes: availableGroupTypes(group.validate_type, group.owner, group.affiliation, session.ownUserId) };
}

async function panel(account: unknown, id: string) {
  const session = getAccount(account);
  const [group, keywordLimit] = await Promise.all([
    readGroup(account, id),
    fetchSignedInUser(session).then(user => {
      // The Android editor advertises one slot for a regular account and five for a member.
      if (user.mbtype === 0 || user.mbtype === 2) return 1;
      if ([11, 12, 13, 14].some(type => type === user.mbtype)) return 5;
      return null;
    }).catch(() => null),
  ]);
  getAccount(account);
  return { ...group, keywordLimit };
}

export async function GET(req: NextRequest) {
  try {
    const q = req.nextUrl.searchParams;
    return jsonResponse(await panel(q.get("accountId"), parseStringId(q.get("id"), "id")));
  } catch (error) { return toErrorResponse(error); }
}

export async function POST(req: NextRequest) {
  try {
    if (req.headers.get("origin") !== req.nextUrl.protocol + "//" + req.headers.get("host")) {
      throw new WeiboApiError("Invalid origin", 403, "FORBIDDEN");
    }
    const input = await req.json().catch(() => null);
    const id = parseStringId(input?.id, "id");
    const session = getAccount(input.accountId);
    const { setting, expectedSetting } = input;
    if (typeof setting !== "string" || !/^\d{1,3}(,\d{1,3}){0,15}$/.test(setting)) throw new InvalidParamsError("无效的群消息类型");
    if (typeof expectedSetting !== "string") throw new InvalidParamsError("需要群设置的原始值");
    const scope = session.accountId + ":" + id;
    if (saving.has(scope)) throw new WeiboApiError("群通知正在保存，请稍后重试", 409, "SAVE_IN_PROGRESS");
    saving.add(scope);
    try {
      const before = await readGroup(input.accountId, id);
      if (!sameGroupSetting(before.setting, setting)) {
        if (!sameGroupSetting(before.setting, expectedSetting)) {
          throw new WeiboApiError("群通知已在其他设备更改，请重新打开核对", 409, "SETTING_CHANGED");
        }
        if (!["0", "1"].includes(setting)) {
          const originalHidden = before.setting.split(",").filter(t => t && !["0","1","3"].includes(t) && !before.availableTypes.includes(t));
          const proposed = setting.split(",");
          const hidden = proposed.filter(t => !before.availableTypes.includes(t));
          if (!sameGroupSetting(originalHidden.join(","), hidden.join(",")) || proposed.some(t => ["0","1","3"].includes(t))) {
            throw new InvalidParamsError("此群不支持所选接收类型");
          }
        }
        const active = getAccount(input.accountId);
        const form = new URLSearchParams({ id, user_custom_msg_setting: setting, source: "209678993" });
        checkBusinessError(await fetchUpstreamJson("https://api.weibo.com/webim/groupchat/update_user_settings.json",
          active.cookie, 12000, form));
        await invalidateContactSettings(active.accountId);
      }
      const result = await panel(input.accountId, id);
      if (!sameGroupSetting(result.setting, setting)) throw new UpstreamProtocolError("微博尚未确认更改，请重新打开核对");
      return jsonResponse(result);
    } finally { saving.delete(scope); }
  } catch (error) { return toErrorResponse(error); }
}
