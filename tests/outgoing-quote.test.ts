import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/weibo/send/route";
import { readContacts, readQuoteRecord } from "@/server/im/read-through";
import { getDatabase, resetStoreForTests } from "@/server/store/db";
import { storeGlobals } from "@/server/store/globals";
import { storedMessage, upsertMessages } from "@/server/store/messages";

const session = { accountId: "uid:19", ownUserId: "19", cookie: "fictional" };
const group = "group:30";
const reply = "9007199254740993";
let directory: string;

function store(id: string, key = group, account = session.accountId, summaryOnly = false) {
  upsertMessages(account, key, [{
    messageId: id, ord: BigInt(id), time: 1, rawJson: JSON.stringify({ id, content: "fictional", from_uid: "19" }),
    isRecalled: false, bodyText: "fictional", imageUrl: null,
  }], 1, summaryOnly);
}

function send(target = "20", key = group) {
  return POST(new NextRequest("http://localhost/api/weibo/send", {
    method: "POST", headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ accountId: session.accountId, conversationKey: key, text: "reply", replyTo: target }),
  }));
}

function receipt(json: string) {
  const fetch = vi.fn(async () => new Response(json));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function pending() {
  return getDatabase().prepare("select message_id, source_id from outgoing_quote_receipts where verified=0").all();
}

describe("outgoing quote receipt", () => {
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "weibo-quote-receipt-"));
    vi.stubEnv("WEIBO_IM_DB", join(directory, "store.sqlite"));
    vi.stubEnv("WEIBO_ACCOUNT_ID", session.ownUserId);
    vi.stubEnv("WEIBO_COOKIE", session.cookie);
    resetStoreForTests();
    store("20");
  });
  afterEach(() => {
    // Reset reopens the configured database, so restore the Vitest environment first.
    vi.unstubAllEnvs();
    resetStoreForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    expect(storeGlobals().dbPath).toBe(":memory:");
    rmSync(directory, { recursive: true, force: true });
  });

  it("keeps the exact unquoted 64-bit receipt through restart, sparse summary and history replacement", async () => {
    receipt(`{"mid":${reply},"id":"${reply}","gid":30,"from_uid":19,"result":true}`);
    expect(await (await send()).json()).toMatchObject({ ok: true, quoteRelationStored: true });
    expect(storedMessage(session.accountId, group, reply)).toBeUndefined();
    expect(pending()).toEqual([{ message_id: reply, source_id: "20" }]);

    resetStoreForTests();
    store(reply, "group:31");
    store(reply, group, "uid:99");
    expect(storedMessage(session.accountId, "group:31", reply)?.quoteSourceId).toBeNull();
    expect(storedMessage("uid:99", group, reply)?.quoteSourceId).toBeNull();
    receipt(`{"contacts":[{"user":{"id":30,"type":2},"message":{"id":${reply},"from_uid":19,"content":"summary"}}]}`);
    await readContacts(session);
    expect(storedMessage(session.accountId, group, reply)).toMatchObject({ summaryOnly: true, quoteSourceId: "20" });
    receipt(`{"messages":[{"id":${reply},"gid":30,"from_uid":19,"content":"reply","time":1}]}`);
    await readQuoteRecord(session, group, reply, true);
    expect(storedMessage(session.accountId, group, reply)?.summaryOnly).toBe(false);
    resetStoreForTests();
    expect(pending()).toEqual([]);
    expect(await readQuoteRecord(session, group, reply, false)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: reply, quote: expect.objectContaining({ id: "20" }) }),
    ]));
  });

  it("attaches a DM receipt to the already synced row and preserves the first relation on replay", async () => {
    const dm = "dm:30";
    store("20", dm); store("21", dm); store("23", dm);
    receipt('{"id":"23","recipient_id":"30","sender_id":19}');
    expect(await (await send("20", dm)).json()).toMatchObject({ quoteRelationStored: true });
    expect(await (await send("20", dm)).json()).toMatchObject({ quoteRelationStored: true });
    expect(await (await send("21", dm)).json()).toMatchObject({ quoteRelationStored: false });
    expect(storedMessage(session.accountId, dm, "23")?.quoteSourceId).toBe("20");
  });

  it("keeps a pending relation idempotent when a conflicting receipt is replayed", async () => {
    store("21");
    receipt('{"mid":"23","gid":"30"}');
    for (const target of ["20", "20", "21"]) await send(target);
    expect(pending()).toEqual([{ message_id: "23", source_id: "20" }]);
  });

  it.each([
    ['{"mid":23,"gid":31}', false], ['{"mid":23,"gid":[30]}', false],
    ['{"mid":23,"gid":30,"result":0}', false], ['{"mid":23,"gid":30,"result":false}', false],
    ['{"mid":23,"gid":30,"error_code":502}', false], ['{"mid":9223372036854775808,"gid":30}', false],
    ['{"mid":23.00000000000000001,"gid":30}', false], ['{"id":23,"gid":30}', false],
    ['{"mid":23}', true], ['{"mid":23,"id":24,"gid":30}', true],
    ['{"mid":23,"gid":30,"from_uid":99}', true], ['{"mid":20,"gid":30}', true],
    ['{"mid":23,"gid":30,"sender":{"id":99}}', true],
    ['{"mid":23,"gid":30,"sender_id":19,"from_user":{"id":99}}', true],
    ['{"mid":52,"mid":53,"gid":30}', true],
    ['{"mid":23,"idstr":"24","gid":30}', true],
    ['{"mid":23,"gid":30,"extensions":{"source_msg_id":21}}', true],
    [JSON.stringify({ mid: 23, gid: 30, annotations: '{"source_msg_id":21}' }), true],
    [JSON.stringify({ mid: 23, gid: 30, annotations: '{"source_msg_id":21,"source_msg_id":20}' }), true],
    [JSON.stringify({ mid: 23, gid: 30, group_chat_xinfo: '{"source_mid":21}' }), true],
    [JSON.stringify({ mid: 23, gid: 30, source_msg: '{"id":21}' }), true],
    [JSON.stringify({ mid: 23, gid: 30, sender: '{"id":98}' }), true],
    [JSON.stringify({ mid: 23, gid: 30, annotations: 'malformed' }), true],
    [JSON.stringify({ mid: 23, gid: 30, extensions: '{"source_msg_id":21,"source_msg_id":20}' }), true],
    [String.raw`{"mid":52,"m\u0069d":53,"gid":30}`, true],
    ['{"mid":23,"gid":30,"sender":{"id":99,"id":19}}', true],
    ['{"mid":23,"gid":30,"source_msg_id":21}', true], ['{"mid":23,"gid":30,"ok":0}', false],
    ['{"mid":23,"gid":30,"source_msg_id":"20","annotations":{"source_msg_id":"21"}}', true],
  ])("does not bind an unsuccessful or ambiguous receipt %s", async (body, delivered) => {
    receipt(body);
    expect((await (await send()).json()).ok).toBe(delivered);
    expect(pending()).toEqual([]);
  });

  it.each([
    [{ from_user: { id: "99" } }, undefined],
    [{ from_uid: "19", sender: { id: "99" } }, undefined],
    [{ sender: { id: "19" }, from_uid: true }, undefined],
    [{ from_uid: 19, source_msg_id: 21 }, "21"],
  ])("reconciles a pending receipt with the actual reply's author and protocol ID", async (fields, expected) => {
    store("21");
    receipt('{"mid":23,"gid":30}');
    expect(await (await send()).json()).toMatchObject({ quoteRelationStored: true });
    receipt(JSON.stringify({ messages: [{ id: 23, gid: 30, content: "fictional", ...fields }] }));
    const messages = await readQuoteRecord(session, group, "23", true);
    expect(messages.find(message => message.id === "23")?.quote?.id).toBe(expected);
    resetStoreForTests();
    expect(storedMessage(session.accountId, group, "23")?.quoteSourceId).toBe(expected ?? null);
    expect(pending()).toEqual([]);
  });

  it("waits for sender evidence, preserves confirmation across sparse refresh, and yields to later history", async () => {
    receipt('{"mid":23,"gid":30}');
    await send();
    for (const [fields, expected] of [
      [{}, null], [{ sender: { id: "19" } }, "20"], [{}, "20"], [{ source_msg_id: 21 }, "21"], [{}, "21"],
    ] as const) {
      receipt(JSON.stringify({ messages: [{ id: 23, gid: 30, content: "fictional", ...fields }] }));
      await readQuoteRecord(session, group, "23", true);
      expect(storedMessage(session.accountId, group, "23")?.quoteSourceId).toBe(expected);
    }
  });

  it("accepts receipt text with quoted key-like substrings and equal names in separate objects", async () => {
    receipt(JSON.stringify({ mid: 23, gid: 30, text: 'a "mid":24', annotations: '{"source_msg_id":20}', sender: { id: 19 }, source_msg: { id: 20 } }));
    expect(await (await send()).json()).toMatchObject({ quoteRelationStored: true });
  });

  it("requires the selected source in this account and conversation before sending", async () => {
    store("50", "group:31");
    store("50", group, "uid:99");
    const post = receipt('{"mid":"23","gid":30}');
    expect((await send("50")).status).toBe(400);
    expect(post).not.toHaveBeenCalled();
  });

  it("does not attach a receipt to a known incoming message", async () => {
    store("23");
    getDatabase().prepare("update messages set raw_json=? where message_id='23'")
      .run(JSON.stringify({ id: "23", content: "incoming", from_uid: "99" }));
    receipt('{"mid":23,"gid":30}');
    expect(await (await send()).json()).toMatchObject({ ok: true, quoteRelationStored: false });
    expect(storedMessage(session.accountId, group, "23")?.quoteSourceId).toBeNull();
  });

  it("never binds a timeout or retries the POST", async () => {
    const post = vi.fn().mockRejectedValue(new DOMException("timeout", "TimeoutError"));
    vi.stubGlobal("fetch", post);
    expect((await send()).status).toBe(504);
    expect(post).toHaveBeenCalledTimes(1);
    expect(pending()).toEqual([]);
  });

  it("rolls back a failed local write without reporting the delivered message as unsent", async () => {
    getDatabase().exec(`create trigger fail_local_quote after insert on outgoing_quote_receipts
      begin select raise(abort,'test write failure'); end;`);
    const post = receipt('{"mid":23,"gid":30}');
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await (await send()).json()).toMatchObject({ ok: true, quoteRelationStored: false });
    expect(post).toHaveBeenCalledTimes(1);
    expect(pending()).toEqual([]);
  });
});
