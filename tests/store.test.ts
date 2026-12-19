import { closeSearchWorker } from "@/server/store/search-worker";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  countMessages,
  countMessagesBelow,
  countMessagesInWindow,
  currentSchemaVersion,
  deleteAgentSession,
  getAgentSession,
  getDatabase,
  getDownloadedFile,
  insertAgentSession,
  latestSchemaVersion,
  listAgentSessions,
  listRanges,
  listStoredContacts,
  mergeRange,
  messageOrdFromId,
  recallRepairVersion,
  replaceContactsSnapshot,
  resetStoreForTests,
  resolveDatabasePath,
  searchPreservedText,
  searchPreservedTextAsync,
  selectMessageWindow,
  storeGlobals,
  updateAgentSession,
  upsertMessages,
  upsertMessageSnapshot,
} from "@/server/store";
import type { MessageUpsert } from "@/server/store";

const ACCOUNT = "uid:1234";
const KEY = "group:101";

function record(id: string, overrides: Partial<MessageUpsert> = {}): MessageUpsert {
  return {
    messageId: id,
    ord: messageOrdFromId(id),
    time: Number(id),
    rawJson: JSON.stringify({ id, content: `message-${id}` }),
    isRecalled: false,
    bodyText: `message-${id}`,
    imageUrl: null,
    ...overrides,
  };
}

function range(min: string, max: string, reachedStart = false) {
  return { minOrd: BigInt(min), maxOrd: BigInt(max), reachedStart };
}

beforeEach(() => {
  resetStoreForTests();
});

describe("store schema", () => {
  it("distinguishes an archived contact summary from confirmed history with the same MID", () => {
    const snapshot = record("101", { rawJson: '{"id":"101","text":"摘要"}', bodyText: "摘要" });
    upsertMessageSnapshot(ACCOUNT, KEY, snapshot, 1);
    expect(selectMessageWindow(ACCOUNT, KEY, null, 1)[0].summaryOnly).toBe(true);
    expect(searchPreservedText(ACCOUNT, "摘要", KEY, 10)).toHaveLength(1);
    getDatabase().prepare("insert into group_banner_filters(account_id,group_id,settings) values(?,?,?)")
      .run(ACCOUNT, "101", JSON.stringify({ enabled: true, keys: ["known:join"] }));
    expect(searchPreservedText(ACCOUNT, "摘要", KEY, 10)).toHaveLength(0);
    upsertMessages(ACCOUNT, KEY, [record("101")], 2);
    expect(selectMessageWindow(ACCOUNT, KEY, null, 1)[0].summaryOnly).toBe(false);
    expect(searchPreservedText(ACCOUNT, "摘要", KEY, 10)).toHaveLength(0);
    expect(searchPreservedText(ACCOUNT, "message-101", KEY, 10)).toHaveLength(1);
    upsertMessageSnapshot(ACCOUNT, KEY, snapshot, 3);
    expect(selectMessageWindow(ACCOUNT, KEY, null, 1)[0].summaryOnly).toBe(false);
  });
  it("applies every migration once and records the version", () => {
    expect(currentSchemaVersion()).toBe(latestSchemaVersion());

    const tables = getDatabase()
      .prepare("select name from sqlite_master where type = 'table' order by name")
      .all() as { name: string }[];
    const names = tables.map((table) => table.name);
    expect(names).toContain("contacts");
    expect(names).toContain("messages");
    expect(names).toContain("message_ranges");
    expect(names).toContain("group_banner_filters");
    expect(names).toContain("agent_sessions");
    expect(names).toContain("downloaded_files");
    expect(names).toContain("schema_version");
    expect(names).toEqual(expect.arrayContaining(["backup_omissions","backup_record_issues","backup_media_identity"]));

    // A second connection over the same schema must be a no-op, not a re-apply.
    expect(() => getDatabase()).not.toThrow();
    expect(currentSchemaVersion()).toBe(latestSchemaVersion());
    const versions = getDatabase().prepare("select version from schema_version").all();
    expect(versions).toHaveLength(1);
  });

  it("only carries active group banner choices forward from schema 10", () => {
    const db = getDatabase();
    const insert = db.prepare("insert into group_banner_filters(account_id,group_id,settings) values(?,?,?)");
    for (const [group, enabled, keys] of [
      ["1", false, ["known:luck"]], ["2", true, ["known:receipt"]], ["3", true, []],
    ] as const) insert.run(ACCOUNT, group, JSON.stringify({ enabled, keys }));
    db.exec("update schema_version set version=10");
    storeGlobals().migrationVersion = 10;
    const migrated = getDatabase().prepare("select settings from group_banner_filters order by group_id").all();
    expect(migrated.map(r => JSON.parse(String(r.settings)))).toEqual([
      { enabled: false, keys: [] }, { enabled: true, keys: ["known:receipt"] }, { enabled: false, keys: [] },
    ]);
  });

  it("keeps the migration list and the recorded version in step", () => {
    expect(latestSchemaVersion()).toBe(18);
    const columns = getDatabase()
      .prepare("select name from pragma_table_info('contacts')")
      .all() as { name: string }[];
    // Proves migration 2 ran on top of migration 1 rather than being folded into it.
    expect(columns.map((column) => column.name)).toContain("position");
  });

  it("resolves the database path from the documented precedence", () => {
    expect(resolveDatabasePath()).toBe(":memory:");

    const previousDb = process.env.WEIBO_IM_DB;
    const previousDir = process.env.WEIBO_IM_DATA_DIR;
    try {
      delete process.env.WEIBO_IM_DB;
      process.env.WEIBO_IM_DATA_DIR = path.join(os.tmpdir(), "weibo-im-store-test");
      expect(resolveDatabasePath()).toBe(path.join(os.tmpdir(), "weibo-im-store-test", "weibo-im.sqlite"));

      delete process.env.WEIBO_IM_DATA_DIR;
      expect(resolveDatabasePath()).toBe(path.join(process.cwd(), ".local", "weibo-im.sqlite"));
    } finally {
      if (previousDb === undefined) delete process.env.WEIBO_IM_DB;
      else process.env.WEIBO_IM_DB = previousDb;
      if (previousDir === undefined) delete process.env.WEIBO_IM_DATA_DIR;
      else process.env.WEIBO_IM_DATA_DIR = previousDir;
    }
  });
});

describe("file backed database", () => {
  let temporaryRoot: string | null = null;
  let previousDb: string | undefined;
  let previousDataDir: string | undefined;

  beforeEach(() => {
    previousDb = process.env.WEIBO_IM_DB;
    previousDataDir = process.env.WEIBO_IM_DATA_DIR;
    // A system temp directory, never one inside the repository: a store rooted in the checkout
    // can reach the project's dev dependencies and hide packaging mistakes (retrospective 2026-09-05).
    temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "weibo-im-store-"));
    delete process.env.WEIBO_IM_DB;
    process.env.WEIBO_IM_DATA_DIR = path.join(temporaryRoot, "nested", "data");
    resetStoreForTests();
  });

  afterEach(async () => {
    await closeSearchWorker();
    if (previousDb === undefined) delete process.env.WEIBO_IM_DB;
    else process.env.WEIBO_IM_DB = previousDb;
    if (previousDataDir === undefined) delete process.env.WEIBO_IM_DATA_DIR;
    else process.env.WEIBO_IM_DATA_DIR = previousDataDir;
    resetStoreForTests();
    if (temporaryRoot) {
      fs.rmSync(temporaryRoot, { recursive: true, force: true });
      temporaryRoot = null;
    }
  });

  it("creates the data directory, runs in WAL, and survives closing the connection", () => {
    const databasePath = resolveDatabasePath();
    expect(databasePath).toBe(path.join(temporaryRoot!, "nested", "data", "weibo-im.sqlite"));
    expect(fs.existsSync(databasePath)).toBe(true);
    expect(currentSchemaVersion()).toBe(latestSchemaVersion());

    const journalMode = getDatabase().prepare("pragma journal_mode").get() as {
      journal_mode: string;
    };
    expect(journalMode.journal_mode).toBe("wal");
    const busyTimeout = getDatabase().prepare("pragma busy_timeout").get() as {
      timeout: number | bigint;
    };
    expect(Number(busyTimeout.timeout)).toBe(5000);

    upsertMessages(ACCOUNT, KEY, [record("1001"), record("1002")], 1700000000);
    mergeRange(ACCOUNT, KEY, { minOrd: BigInt(1001), maxOrd: BigInt(1002), reachedStart: true });

    // Close and reopen the same file: migrations must not re-apply and rows must still be there.
    resetStoreForTests();
    expect(currentSchemaVersion()).toBe(latestSchemaVersion());
    expect(countMessages(ACCOUNT, KEY)).toBe(2);
    expect(listRanges(ACCOUNT, KEY)).toEqual([
      { minOrd: BigInt(1001), maxOrd: BigInt(1002), reachedStart: true },
    ]);

    // A second, independent connection sees the committed rows, which is what WAL is for.
    const reader = new DatabaseSync(databasePath);
    try {
      const total = reader
        .prepare("select count(*) as total from messages where account_id = ?")
        .get(ACCOUNT) as { total: number | bigint };
      expect(Number(total.total)).toBe(2);
    } finally {
      reader.close();
    }
  });

  it("searches a file-backed WAL database through the asynchronous search path", async () => {
    upsertMessages(
      ACCOUNT,
      KEY,
      Array.from({ length: 1_000 }, (_, index) =>
        record(String(10_000 + index), {
          bodyText: index === 731 ? "异步搜索专用词" : `普通消息 ${index}`,
        })
      ),
      1700000000
    );

    const hits = await searchPreservedTextAsync(ACCOUNT, "异步搜索专用词", null, 10);
    expect(hits.map((hit) => hit.messageId)).toEqual(["10731"]);
  });

  it("keeps schema 14 downloads and owners unchanged across migration and reopen", () => {
    const db = getDatabase();
    db.exec(`
      drop table pending_downloads;
      alter table downloaded_files drop column operation_id;
      alter table downloaded_files drop column file_identity;
      update schema_version set version=14;
      insert into downloaded_files values ('42','url','legacy.txt','legacy.txt',7,'text/plain',123);
      insert into backup_download_owners values ('42','url','uid:1');
    `);
    for (let attempt = 0; attempt < 2; attempt++) {
      resetStoreForTests();
      expect(currentSchemaVersion()).toBe(18);
      expect(getDownloadedFile("42", "url")).toEqual({
        messageId: "42", attachmentUrl: "url", filename: "legacy.txt", localPath: "legacy.txt",
        byteLength: 7, contentType: "text/plain", savedAt: 123, operationId: null, fileIdentity: null,
      });
      expect(getDatabase().prepare("select * from pending_downloads").all()).toEqual([]);
      expect(getDatabase().prepare("select account_id from backup_download_owners").all())
        .toEqual([{ account_id: "uid:1" }]);
    }
  });

  it("upgrades a legacy version-4 database whose fourth migration was sync_state", () => {
    const databasePath = resolveDatabasePath();
    const globals = storeGlobals();
    globals.db?.close();
    globals.db = null;
    globals.dbPath = null;
    globals.migrationVersion = 0;
    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(`${databasePath}${suffix}`, { force: true });
    }

    const legacy = new DatabaseSync(databasePath);
    legacy.exec(`
      create table schema_version (version integer not null);
      insert into schema_version (version) values (4);
      create table messages (message_id text primary key, account_id text, conversation_key text, raw_json text);
      create table contacts (account_id text, conversation_key text, raw_json text, last_message_id text);
      create table sync_state (scope text primary key, fetched_at integer not null);
      insert into sync_state (scope, fetched_at) values ('account:legacy', 1700000000);
    `);
    legacy.close();

    resetStoreForTests();

    expect(currentSchemaVersion()).toBe(latestSchemaVersion());
    const downloadedTable = getDatabase()
      .prepare("select name from sqlite_master where type = 'table' and name = 'downloaded_files'")
      .get() as { name: string } | undefined;
    expect(downloadedTable?.name).toBe("downloaded_files");
    expect(getDatabase().prepare("select * from sync_state").get()).toEqual({
      scope: "account:legacy",
      fetched_at: 1700000000,
    });
  });

  it("migrates a shared database handle opened by another route bundle", () => {
    const databasePath = resolveDatabasePath();
    const globals = storeGlobals();
    globals.db?.close();
    globals.db = null;
    globals.dbPath = null;
    globals.migrationVersion = 0;
    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(`${databasePath}${suffix}`, { force: true });
    }

    const legacy = new DatabaseSync(databasePath);
    legacy.exec(`
      create table schema_version (version integer not null);
      insert into schema_version (version) values (4);
      create table messages (message_id text primary key, account_id text, conversation_key text, raw_json text);
      create table contacts (account_id text, conversation_key text, raw_json text, last_message_id text);
    `);
    globals.db = legacy;
    globals.dbPath = databasePath;
    delete globals.migrationVersion;

    expect(getDatabase()).toBe(legacy);
    expect(currentSchemaVersion()).toBe(latestSchemaVersion());
    expect(legacy.prepare(
      "select count(*) as total from sqlite_master where type = 'table' and name = 'downloaded_files'"
    ).get()).toEqual({ total: 1 });
  });
});

describe("message ordering and 64-bit identifiers", () => {
  it("round-trips an ord above the safe integer range without losing precision", () => {
    const hugeId = "9007199254740993";
    upsertMessages(ACCOUNT, KEY, [record(hugeId, { time: 10 })], 100);

    const rows = selectMessageWindow(ACCOUNT, KEY, null, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0].messageId).toBe(hugeId);
    expect(rows[0].ord).toBe(BigInt(hugeId));
    expect(String(rows[0].ord)).toBe(hugeId);
  });

  it("rejects an identifier beyond the signed 64-bit range", () => {
    expect(() => messageOrdFromId("9223372036854775808")).toThrowError(/64-bit/);
    expect(() => messageOrdFromId("not-a-number")).toThrowError(/decimal integer/);
    expect(messageOrdFromId("9223372036854775807")).toBe(BigInt("9223372036854775807"));
  });

  it("returns the newest rows below a cursor in (time, ord) ascending order", () => {
    upsertMessages(
      ACCOUNT,
      KEY,
      [
        record("10", { time: 100 }),
        record("20", { time: 300 }),
        record("30", { time: 200 }),
        record("40", { time: 400 }),
      ],
      1
    );

    const latest = selectMessageWindow(ACCOUNT, KEY, null, 2);
    expect(latest.map((row) => row.messageId)).toEqual(["30", "40"]);

    const older = selectMessageWindow(ACCOUNT, KEY, BigInt(30), 10);
    expect(older.map((row) => row.messageId)).toEqual(["10", "20"]);

    expect(countMessagesBelow(ACCOUNT, KEY, BigInt(30))).toBe(2);
    expect(countMessagesInWindow(ACCOUNT, KEY, BigInt(20), BigInt(40))).toBe(2);
    expect(countMessages(ACCOUNT, KEY)).toBe(4);
  });
});

describe("recall preservation", () => {
  it("keeps the first non-recalled body and never lets a recall unset itself", () => {
    upsertMessages(ACCOUNT, KEY, [record("10", { bodyText: "原始正文", imageUrl: "https://img/1.png" })], 1);
    upsertMessages(
      ACCOUNT,
      KEY,
      [
        record("10", {
          isRecalled: true,
          bodyText: "对方撤回了一条消息",
          imageUrl: null,
          rawJson: JSON.stringify({ id: "10", content: "对方撤回了一条消息", recall_status: 1 }),
        }),
      ],
      2
    );

    const [row] = selectMessageWindow(ACCOUNT, KEY, null, 10);
    expect(row.isRecalled).toBe(true);
    expect(row.preservedText).toBe("原始正文");
    expect(row.preservedImage).toBe("https://img/1.png");
    expect(JSON.parse(row.rawJson).recall_status).toBe(1);

    // A later non-recalled sighting must not resurrect the message as visible.
    upsertMessages(ACCOUNT, KEY, [record("10", { bodyText: "改写" })], 3);
    const [afterRow] = selectMessageWindow(ACCOUNT, KEY, null, 10);
    expect(afterRow.isRecalled).toBe(true);
    expect(afterRow.preservedText).toBe("原始正文");
  });

  it("does not fabricate a body for a message first seen as recalled", () => {
    upsertMessages(
      ACCOUNT,
      KEY,
      [record("11", { isRecalled: true, bodyText: "撤回提示", imageUrl: "https://img/2.png" })],
      1
    );
    const [row] = selectMessageWindow(ACCOUNT, KEY, null, 10);
    expect(row.preservedText).toBeNull();
    expect(row.preservedImage).toBeNull();
  });
});

describe("recall reclassification migration", () => {
  const SYSTEM_TIP = "涉及资金问题请务必提高警惕，谨防诈骗。查看案例";

  function seedRecalledRow(
    messageId: string,
    rawMessage: Record<string, unknown>,
    preservedText: string | null,
    preservedImage: string | null
  ): void {
    getDatabase()
      .prepare(
        `insert into messages (
           account_id, conversation_key, message_id, message_ord, time, raw_json,
           preserved_text, preserved_image, is_recalled, first_seen_at, last_seen_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1)`
      )
      .run(
        ACCOUNT,
        KEY,
        messageId,
        messageOrdFromId(messageId),
        Number(messageId),
        JSON.stringify(rawMessage),
        preservedText,
        preservedImage
      );
  }

  function readRow(messageId: string) {
    return getDatabase()
      .prepare(
        `select is_recalled, preserved_text, preserved_image from messages
         where account_id = ? and conversation_key = ? and message_id = ?`
      )
      .get(ACCOUNT, KEY, messageId) as {
      is_recalled: number | bigint;
      preserved_text: string | null;
      preserved_image: string | null;
    };
  }

  /** Rewinds the recorded version so reopening the connection replays the repair migration. */
  function replayRepairMigration(): void {
    getDatabase().exec("drop trigger verify_quote_receipt_insert; drop trigger verify_quote_receipt_update");
    getDatabase().exec("drop trigger consume_pending_quote");
    getDatabase().exec("alter table messages drop column summary_only");
    getDatabase().exec("alter table messages drop column quote_source_id");
    getDatabase().exec("alter table messages drop column original_json");
    getDatabase()
      .prepare("update schema_version set version = ?")
      .run(recallRepairVersion() - 1);
    resetStoreForTests();
  }

  let temporaryRoot: string | null = null;
  let previousDb: string | undefined;
  let previousDataDir: string | undefined;

  beforeEach(() => {
    // The repair only observes rows that survive a reopen, which an in-memory database cannot do.
    previousDb = process.env.WEIBO_IM_DB;
    previousDataDir = process.env.WEIBO_IM_DATA_DIR;
    temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "weibo-im-migration-"));
    delete process.env.WEIBO_IM_DB;
    process.env.WEIBO_IM_DATA_DIR = path.join(temporaryRoot, "data");
    resetStoreForTests();
  });

  afterEach(() => {
    if (previousDb === undefined) delete process.env.WEIBO_IM_DB;
    else process.env.WEIBO_IM_DB = previousDb;
    if (previousDataDir === undefined) delete process.env.WEIBO_IM_DATA_DIR;
    else process.env.WEIBO_IM_DATA_DIR = previousDataDir;
    resetStoreForTests();
    if (temporaryRoot) {
      fs.rmSync(temporaryRoot, { recursive: true, force: true });
      temporaryRoot = null;
    }
  });

  it("clears a misjudged recall and repopulates the body the old rule suppressed", () => {
    seedRecalledRow(
      "2001",
      { id: "2001", sub_type: 101, content: SYSTEM_TIP, fids: ["fid_tip_1"], from_uid: 9001 },
      null,
      null
    );

    replayRepairMigration();

    const repaired = readRow("2001");
    expect(Number(repaired.is_recalled)).toBe(0);
    expect(repaired.preserved_text).toBe(SYSTEM_TIP);
    expect(repaired.preserved_image).toContain("fid_tip_1");
  });

  it("leaves a genuine recall and its captured body untouched", () => {
    seedRecalledRow(
      "2002",
      { id: "2002", content: "对方撤回了一条消息", recall_status: 1, from_uid: 9001 },
      "撤回前的正文",
      "https://img/keep.png"
    );

    replayRepairMigration();

    const untouched = readRow("2002");
    expect(Number(untouched.is_recalled)).toBe(1);
    expect(untouched.preserved_text).toBe("撤回前的正文");
    expect(untouched.preserved_image).toBe("https://img/keep.png");
  });

  it("does not overwrite a body the store already captured", () => {
    seedRecalledRow(
      "2003",
      { id: "2003", sub_type: 101, content: SYSTEM_TIP, from_uid: 9001 },
      "更早抓到的正文",
      null
    );

    replayRepairMigration();

    const repaired = readRow("2003");
    expect(Number(repaired.is_recalled)).toBe(0);
    expect(repaired.preserved_text).toBe("更早抓到的正文");
    expect(repaired.preserved_image).toBeNull();
  });
});

describe("range coverage", () => {
  it("merges overlapping intervals and leaves disjoint ones alone", () => {
    mergeRange(ACCOUNT, KEY, range("10", "20"));
    mergeRange(ACCOUNT, KEY, range("40", "50"));
    expect(listRanges(ACCOUNT, KEY)).toEqual([range("10", "20"), range("40", "50")]);

    mergeRange(ACCOUNT, KEY, range("15", "45"));
    expect(listRanges(ACCOUNT, KEY)).toEqual([range("10", "50")]);
  });

  it("carries reached_start only from the interval that owns the merged lower bound", () => {
    mergeRange(ACCOUNT, KEY, range("10", "20", true));
    mergeRange(ACCOUNT, KEY, range("18", "40", false));
    expect(listRanges(ACCOUNT, KEY)).toEqual([range("10", "40", true)]);

    mergeRange(ACCOUNT, "group:202", range("50", "60", true));
    mergeRange(ACCOUNT, "group:202", range("30", "55", false));
    // The lower bound moved below the interval that claimed the start, so the claim is dropped.
    expect(listRanges(ACCOUNT, "group:202")).toEqual([range("30", "60", false)]);
  });
});

describe("contacts mirror", () => {
  it("replaces the snapshot and deletes conversations the account no longer has", () => {
    replaceContactsSnapshot(
      ACCOUNT,
      [
        { conversationKey: "group:101", rawJson: "{\"a\":1}", unreadCount: 3, lastMessageId: "10", lastMessageOrd: BigInt(10), position: 0 },
        { conversationKey: "dm:303", rawJson: "{\"a\":2}", unreadCount: 0, lastMessageId: "20", lastMessageOrd: BigInt(20), position: 1 },
      ],
      100
    );
    expect(listStoredContacts(ACCOUNT).map((row) => row.conversationKey)).toEqual(["group:101", "dm:303"]);

    replaceContactsSnapshot(
      ACCOUNT,
      [{ conversationKey: "group:101", rawJson: "{\"a\":3}", unreadCount: 7, lastMessageId: "11", lastMessageOrd: BigInt(11), position: 0 }],
      200
    );
    const rows = listStoredContacts(ACCOUNT);
    expect(rows).toHaveLength(1);
    expect(rows[0].conversationKey).toBe("group:101");
    expect(rows[0].unreadCount).toBe(7);
  });

  it("replays snapshot order rather than message recency", () => {
    // A pinned conversation whose newest message is the oldest of the three must stay first.
    replaceContactsSnapshot(
      ACCOUNT,
      [
        { conversationKey: "group:101", rawJson: "{\"pinned\":true}", unreadCount: 0, lastMessageId: "10", lastMessageOrd: BigInt(10), position: 0 },
        { conversationKey: "dm:404", rawJson: "{}", unreadCount: 0, lastMessageId: null, lastMessageOrd: null, position: 1 },
        { conversationKey: "dm:303", rawJson: "{}", unreadCount: 0, lastMessageId: "99", lastMessageOrd: BigInt(99), position: 2 },
      ],
      100
    );
    expect(listStoredContacts(ACCOUNT).map((row) => row.conversationKey)).toEqual([
      "group:101",
      "dm:404",
      "dm:303",
    ]);
  });
});

describe("local search", () => {
  it("matches preserved bodies, including a message that was later recalled", () => {
    upsertMessages(ACCOUNT, KEY, [record("10", { bodyText: "会议纪要在这里" })], 1);
    upsertMessages(
      ACCOUNT,
      KEY,
      [record("10", { isRecalled: true, bodyText: "对方撤回了一条消息" })],
      2
    );
    upsertMessages(ACCOUNT, "dm:303", [record("20", { bodyText: "另一个会话的会议纪要" })], 3);

    expect(searchPreservedText(ACCOUNT, "会议纪要", null, 10).map((hit) => hit.messageId)).toEqual([
      "20",
      "10",
    ]);
    expect(searchPreservedText(ACCOUNT, "会议纪要", KEY, 10).map((hit) => hit.messageId)).toEqual(["10"]);
  });

  it("treats LIKE wildcards in the query as literal characters", () => {
    upsertMessages(ACCOUNT, KEY, [record("10", { bodyText: "百分之五十" })], 1);
    upsertMessages(ACCOUNT, KEY, [record("20", { bodyText: "折扣 50% off" })], 1);

    expect(searchPreservedText(ACCOUNT, "%", null, 10).map((hit) => hit.messageId)).toEqual(["20"]);
    expect(searchPreservedText(ACCOUNT, "_", null, 10)).toHaveLength(0);
  });
});

describe("agent session index", () => {
  it("round-trips the camelCase record through the snake_case columns", () => {
    insertAgentSession({
      id: "session-1",
      agentId: "claude",
      acpSessionId: "acp-1",
      title: null,
      cwd: "/tmp/agent",
      model: "opus",
      effort: "high",
      conversationKey: "group:101",
      promptCount: 0,
      createdAt: 100,
      updatedAt: 100,
    });

    expect(getAgentSession("session-1")).toEqual({
      id: "session-1",
      agentId: "claude",
      acpSessionId: "acp-1",
      title: null,
      cwd: "/tmp/agent",
      model: "opus",
      effort: "high",
      conversationKey: "group:101",
      promptCount: 0,
      createdAt: 100,
      updatedAt: 100,
    });

    const updated = updateAgentSession("session-1", { promptCount: 2, title: "第一轮", updatedAt: 200 });
    expect(updated?.promptCount).toBe(2);
    expect(updated?.title).toBe("第一轮");
    expect(updated?.updatedAt).toBe(200);

    expect(listAgentSessions()).toHaveLength(1);
    expect(deleteAgentSession("session-1")).toBe(true);
    expect(deleteAgentSession("session-1")).toBe(false);
    expect(getAgentSession("session-1")).toBeNull();
    expect(listAgentSessions()).toEqual([]);
  });
});
