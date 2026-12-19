import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { open } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlobReader, BlobWriter, TextReader, TextWriter, ZipReader, ZipWriter } from "@zip.js/zip.js";
import { exportArchive, openStaging, validateArchive, type Operation } from "@/server/backup/archive";
import { messageBody } from "@/server/backup/protocol";
import { hash } from "@/server/backup/media";
import { mergeArchive } from "@/server/backup/merge";
import { appendChunk, cancel, commit, findJob, preview, startExport, startImport, status } from "@/server/backup/jobs";
import { historyPage, offlineResource } from "@/server/backup/history";
import { getDatabase, resetStoreForTests } from "@/server/store/db";
import { rememberOutgoingQuote } from "@/server/store/outgoing-quotes";
import { storedMessage, upsertMessages } from "@/server/store/messages";
import { listRanges, mergeRange } from "@/server/store/ranges";
import { confirmDownload, getDownloadedFile, stageDownload } from "@/server/store/downloads";
import { downloadRecordedAttachment } from "@/server/file-download/download-records";
import { fileIdentity } from "@/server/file-download/file-identity";
import type { ServerSession } from "@/server/weibo/session";

const requestAttachment = vi.hoisted(() => vi.fn());
vi.mock("@/server/file-download/raw-response", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/file-download/raw-response")>(),
  requestAttachment,
}));

function attachmentResponse(statusCode: number, body: string) {
  return Object.assign(Readable.from([Buffer.from(body)]), {
    statusCode, complete: true,
    headers: { "content-type": "text/plain", "content-disposition": "attachment; filename=sample.txt" },
  });
}

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

const session: ServerSession = { accountId: "uid:101", ownUserId: "101", cookie: "fictional-excluded" };
const key = "dm:202",
  a = "9007199254740993",
  b = "9007199254740995";
const op: Operation = { signal: new AbortController().signal, check() {}, progress() {} };
let root: string;
function machine(name: string) {
  vi.stubEnv("WEIBO_IM_DB", path.join(root, name + ".sqlite"));
  resetStoreForTests();
}
function save(id: string, text: string, extra: object = {}, other = session.accountId) {
  upsertMessages(
    other,
    key,
    [
      {
        messageId: id,
        ord: BigInt(id),
        time: 100,
        isRecalled: false,
        bodyText: text,
        imageUrl: null,
        rawJson: JSON.stringify({
          id,
          text,
          from_uid: "202",
          cookie: "fictional-excluded",
          time: 100,
          ...extra,
        }),
      },
    ],
    100,
  );
}
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "weibo-backup-test-"));
  vi.stubEnv("WEIBO_IM_DOWNLOAD_DIR", root);
  machine("a");
});
afterEach(() => {
  requestAttachment.mockReset();
  vi.stubEnv("WEIBO_IM_DB", ":memory:");
  resetStoreForTests();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("portable backup", () => {
  it("previews and restores every intact row across many pages", async () => {
    const count = process.env.WEIBO_BACKUP_MILLION === "1" ? 1_000_000 : 8192;
    const broken = count / 2;
    const first = BigInt(a);
    getDatabase().prepare(`
      with recursive seq(n) as (select 1 union all select n+1 from seq where n<?)
      insert into messages(account_id,conversation_key,message_id,message_ord,time,
        raw_json,preserved_text,is_recalled,first_seen_at,last_seen_at)
      select ?,?,cast(?+n as text),?+n,100,
        case when n=? then '{' else json_object('id',cast(?+n as text),'text','row-'||n) end,
        case when n<>? then 'row-'||n end,0,100,100 from seq
    `).run(count, session.accountId, key, first, first, broken, first, broken);
    const zip = path.join(root, "many-pages.zip");
    await exportArchive(zip, session, "", false, op);
    const stage = openStaging(path.join(root, "many-pages.sqlite"));
    try {
      const manifest = await validateArchive(zip, stage, session.accountId, "", op);
      expect(manifest.losses?.skipped).toBe(1);
      machine("many-pages-target");
      const db = getDatabase();
      expect(mergeArchive(stage, manifest, false, op).added).toBe(count - 1);
      expect(db.prepare("select count(*) n from messages").get()?.n).toBe(0);
      expect(mergeArchive(stage, manifest, true, op).added).toBe(count - 1);
      expect(db.prepare(`
        select count(*) n from messages where message_ord-? between 1 and ?
          and message_ord<>? and message_id=cast(message_ord as text)
          and preserved_text='row-'||(message_ord-?)
      `).get(first, count, first + BigInt(broken), first)?.n).toBe(count - 1);
    } finally {
      stage.close();
    }
  }, process.env.WEIBO_BACKUP_MILLION === "1" ? 600_000 : 30_000);

  it.each(["locked", "unlocked"])("keeps a newer rejection when an old backup resumes %s", async (phase) => {
    save(a, "file", { media_type: 5, fids: ["889"] });
    const db = getDatabase();
    db.exec("pragma busy_timeout = 0");
    const url = (await import("@/domain/im/message")).weiboFileUrl("889");
    const filename = "sample.txt", localPath = path.join(root, filename);
    const register = (operationId: string) => {
      writeFileSync(localPath, operationId, { flag: "wx" });
      const record = {
        messageId: a, attachmentUrl: url, filename, localPath, operationId,
        contentType: "text/plain", savedAt: 10, byteLength: 8,
        fileIdentity: fileIdentity(statSync(localPath, { bigint: true }))!,
      };
      stageDownload(record);
      confirmDownload(record, session.accountId);
    };
    const backup = async (name: string) =>
      (await exportArchive(path.join(root, name + ".zip"), session, "", false, op)).coverage;
    const current = () => getDownloadedFile(a, url);
    register("previous");
    const lock = new DatabaseSync(path.join(root, "a.sqlite"));
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let observed = false;
    try {
      // Interleave after the snapshot and path lookup but before opening the file.
      vi.mocked(open).mockImplementation(async (...args) => {
        if (args[0] === localPath && !observed) {
          renameSync(localPath, path.join(root, "first"));
          register("current!");
          lock.exec("begin immediate");
          renameSync(localPath, path.join(root, "held"));
          writeFileSync(localPath, "foreign!", { flag: "wx" });
          observed = current() === null;
          renameSync(localPath, path.join(root, "other"));
          renameSync(path.join(root, "held"), localPath);
          writeFileSync(localPath, "modified");
          if (phase === "unlocked") lock.exec("rollback");
        }
        return fs.open(...args);
      });
      expect(await backup("stale")).toMatchObject({ missing: 1, original: 0 });
      expect(observed).toBe(true);
      expect(db.prepare("select operation_id from downloaded_files").get()?.operation_id).toBe("current!");
      expect(await backup("fresh")).toMatchObject({ missing: 1, original: 0 });
      expect(current()).toBeNull();
    } finally {
      vi.mocked(open).mockReset();
      lock.close();
    }
    expect(current()).toBeNull();
    expect(db.prepare("select * from downloaded_files").all()).toEqual([]);
    expect(db.prepare("select * from backup_download_owners").all()).toEqual([]);
    requestAttachment.mockResolvedValueOnce(attachmentResponse(200, "new copy"));
    const retry = await downloadRecordedAttachment(
      { accountId: session.accountId, messageId: a, attachmentUrl: url }, session.cookie,
    );
    expect(requestAttachment).toHaveBeenCalledTimes(1);
    expect(retry.filename).toBe("sample (1).txt");
    expect(readFileSync(retry.localPath, "utf8")).toBe("new copy");
    expect(await backup("retried")).toMatchObject({ original: 1, missing: 0 });
    expect(current()).toEqual(retry);
    expect(readFileSync(localPath, "utf8")).toBe("modified");
    expect(readFileSync(path.join(root, "first"), "utf8")).toBe("previous");
    expect(readFileSync(path.join(root, "other"), "utf8")).toBe("foreign!");
  });

  it("backs up only the registered selection outside Downloads, never a same-name replacement", async () => {
    save(a, "file", { media_type: 5, fids: ["889"] });
    const url = (await import("@/domain/im/message")).weiboFileUrl("889");
    const folder = path.join(root, "selected");
    mkdirSync(folder);
    const filename = process.platform === "win32" ? "sample.txt" : "selected\\draft.txt";
    const localPath = path.join(folder, filename);
    writeFileSync(localPath, "original");
    const record = {
      messageId: a, attachmentUrl: url, filename, localPath, operationId: "save-as:example",
      contentType: "text/plain", savedAt: 10, byteLength: 8,
      fileIdentity: fileIdentity(statSync(localPath, { bigint: true }))!,
    };
    stageDownload(record);
    confirmDownload(record, session.accountId);
    const backup = async (name: string) =>
      (await exportArchive(path.join(root, name), session, "", false, op)).coverage;
    expect(await backup("before.zip")).toMatchObject({ original: 1, missing: 0 });
    renameSync(localPath, localPath + ".held");
    writeFileSync(localPath, "foreign!");
    expect(await backup("after.zip")).toMatchObject({ original: 0, missing: 1 });
  });

  it("does not count a partial attachment as an original during remote backup fill", async () => {
    save(a, "file", { media_type: 5, fids: ["889"] });
    requestAttachment.mockImplementation(async () => attachmentResponse(206, "part"));
    const result = await exportArchive(path.join(root, "partial.zip"), session, "", true, op);
    expect(requestAttachment).toHaveBeenCalledTimes(2);
    expect(result.coverage).toEqual({ original: 0, thumbnail: 0, missing: 1 });
    expect(getDatabase().prepare("select * from downloaded_files").all()).toEqual([]);
  });

  it("excludes unconfirmed and replaced files even on the backup snapshot connection", async () => {
    save(a, "file", { media_type: 5, fids: ["889"] });
    const filename = "sample.txt";
    const localPath = path.join(root, filename);
    writeFileSync(localPath, "original", { flag: "wx" });
    const record = {
      messageId: a, attachmentUrl: (await import("@/domain/im/message")).weiboFileUrl("889"),
      filename, localPath, contentType: "text/plain", byteLength: 8, savedAt: 10,
      operationId: "fixture", fileIdentity: fileIdentity(statSync(localPath, { bigint: true }))!,
    };
    const coverage = async (phase: string) =>
      (await exportArchive(path.join(root, phase + ".zip"), session, "", false, op)).coverage;
    stageDownload(record);
    expect(await coverage("pending")).toMatchObject({ missing: 1, original: 0 });
    confirmDownload(record, session.accountId);
    expect(await coverage("confirmed")).toMatchObject({ missing: 0, original: 1 });
    // Same inode and length remain eligible; no content digest or timestamp rule.
    writeFileSync(localPath, "modified");
    expect(await coverage("edited")).toMatchObject({ missing: 0, original: 1 });
    renameSync(localPath, path.join(root, "held"));
    writeFileSync(localPath, "replaced", { flag: "wx" });
    expect(await coverage("swapped")).toMatchObject({ missing: 1, original: 0 });
    renameSync(localPath, path.join(root, "alternate"));
    renameSync(path.join(root, "held"), localPath);
    resetStoreForTests();
    expect(await coverage("returned")).toMatchObject({ missing: 1, original: 0 });
    expect(getDatabase().prepare("select * from downloaded_files").all()).toEqual([]);
    expect(getDatabase().prepare("select * from backup_download_owners").all()).toEqual([]);
    expect(readFileSync(localPath, "utf8")).toBe("modified");
    expect(readFileSync(path.join(root, "alternate"), "utf8")).toBe("replaced");
  });

  it("round-trips a verified receipt without promoting it to protocol evidence during restore or merge", async () => {
    const sender = { from_uid: session.ownUserId };
    const protocol = (target: string) => getDatabase().prepare(
      "update messages set quote_source_id=? where account_id=? and conversation_key=? and message_id=?",
    ).run(target, session.accountId, key, b);
    const stage = openStaging(":memory:");
    const historyStage = openStaging(":memory:");
    try {
      save(a, "source");
      save(b, "reply", sender);
      expect(rememberOutgoingQuote(getDatabase(), session.accountId, key, b, a, session.ownUserId)).toBe(true);
      const zip = path.join(root, "receipt.zip");
      await exportArchive(zip, session, "", false, op);
      const manifest = await validateArchive(zip, stage, session.accountId, "", op);
      machine("restored-receipt");
      expect(mergeArchive(stage, manifest, true, op).added).toBe(2);
      expect(mergeArchive(stage, manifest, false, op).unchanged).toBe(2);
      expect(historyPage(session.accountId, { thread: key, target: b, before: null, query: "" }).items[0].quote).toBe(a);
      expect(getDatabase().prepare("select quote_source_id from messages where message_id=?").get(b)?.quote_source_id).toBeNull();

      machine("history");
      save(b, "reply", { ...sender, sender_screen_name: "Fictional" });
      const historyZip = path.join(root, "history.zip");
      await exportArchive(historyZip, session, "", false, op);
      const history = await validateArchive(historyZip, historyStage, session.accountId, "", op);
      machine("restored-receipt");
      expect(mergeArchive(historyStage, history, true, op)).toMatchObject({ updated: 1, conflicts: 0 });
      save(b, "reply", { from_uid: "202" });
      expect(storedMessage(session.accountId, key, b)?.quoteSourceId).toBeNull();

      machine("history");
      protocol("77");
      const explicitZip = path.join(root, "explicit.zip");
      await exportArchive(explicitZip, session, "", false, op);
      const explicitStage = openStaging(":memory:");
      try {
        const explicit = await validateArchive(explicitZip, explicitStage, session.accountId, "", op);
        machine("a");
        expect(mergeArchive(explicitStage, explicit, false, op).conflicts).toBe(0);
        expect(mergeArchive(explicitStage, explicit, true, op).updated).toBe(1);
        expect(storedMessage(session.accountId, key, b)?.quoteSourceId).toBe("77");
      } finally { explicitStage.close(); }
    } finally {
      historyStage.close();
      stage.close();
    }
  });

  it("exports legacy empty group metadata while retaining the original, nested reply and 64-bit reference", async () => {
    save(a, "earlier");
    save(b, "reply", {
      group_chat_xinfo: "",
      source_msg: { mid: a, content: "earlier", group_chat_xinfo: "" },
    });
    getDatabase()
      .prepare("update messages set original_json=raw_json, is_recalled=1, raw_json=? where message_id=?")
      .run(JSON.stringify({ id: b, text: "recalled", group_chat_xinfo: "" }), b);
    const zip = path.join(root, "legacy.zip");
    await exportArchive(zip, session, "", false, op);
    machine("restored");
    const staged = openStaging(":memory:");
    try {
      const manifest = await validateArchive(zip, staged, session.accountId, "", op);
      expect(mergeArchive(staged, manifest, true, op).added).toBe(2);
      const page = historyPage(session.accountId, { thread: key, target: b, before: null, query: "" });
      expect(page.items[0]).toMatchObject({ id: b, recalled: true, quote: a, text: "reply" });
    } finally {
      staged.close();
    }
  });
  it("preserves legacy numeric strings in link cards, quoted messages and recalled originals across migration", async () => {
    const link = "https://example.invalid/card";
    const card = {
      url_ori: link,
      info: { title: "01234", description: "sample description" },
      object: { object: { url: link, image: { url: link + ".png", width: "0640", height: "360" } } },
    };
    expect(messageBody.safeParse({ url_objects: [card] }).success).toBe(false);
    const cards = { url_objects: [card], from_user: { id: a, verified_type: "0" } };
    save(a, "01234", cards);
    save(b, "reply", { ...cards, source_msg: { mid: a, ...cards } });
    getDatabase()
      .prepare("update messages set original_json=raw_json, is_recalled=1, raw_json=? where message_id=?")
      .run(JSON.stringify({ id: b, type: 344 }), b);
    const expected = {
      ...cards,
      from_user: { id: a, verified_type: 0 },
      url_objects: [
        {
          ...card,
          object: { object: { url: link, image: { url: link + ".png", width: 640, height: 360 } } },
        },
      ],
    };
    for (const name of ["first", "roundtrip"]) {
      const zip = path.join(root, name + ".zip");
      await exportArchive(zip, session, "", false, op);
      const stage = openStaging(":memory:");
      try {
        const manifest = await validateArchive(zip, stage, session.accountId, "", op);
        const record = (id: string) =>
          JSON.parse(String(stage.prepare("select doc from records where id=?").get(id)?.doc));
        expect(record(a).message).toMatchObject({ id: a, text: "01234", ...expected });
        expect(record(b).original).toMatchObject({ ...expected, source_msg: { mid: a, ...expected } });
        if (name === "first") {
          machine("restored-cards");
          expect(mergeArchive(stage, manifest, true, op).added).toBe(2);
        }
      } finally {
        stage.close();
      }
    }
  });
  it.each(["640px", "9007199254740993", ""])(
    "drops only an unrepresentable dimension (%s)",
    async (width) => {
      save(a, "card", {
        url_objects: [
          { info: { url_long: "https://example.invalid/" }, object: { object: { image: { url: "image", width, height: "360" } } } },
        ],
      });
      const zip = path.join(root, "invalid.zip");
      await exportArchive(zip, session, "", false, op);
      const stage = openStaging(":memory:");
      try {
        const m = await validateArchive(zip, stage, session.accountId, "", op);
        expect(m.losses).toMatchObject({ preview: 1, core: 0, skipped: 0 });
        const row = JSON.parse(String(stage.prepare("select doc from records").get()?.doc));
        expect(row.message.url_objects[0]).toEqual({
          info: { url_long: "https://example.invalid/" },
          object: { object: { image: { url: "image", height: 360 } } },
        });
      } finally { stage.close(); }
    },
  );
  it.each(["", "虚构 密码"])(
    "merges account snapshots, media and recall across independent data directories (%s)",
    async (password) => {
      save(a, "first", {
        from_user: {
          id: "202",
          profile_image_url: "https://wx1.sinaimg.cn/large/example.jpg?access_token=fictional-excluded",
        },
      });
      save(b, "document", { media_type: 5, fids: ["889"], group_chat_xinfo: { source_mid: a } });
      getDatabase().prepare("update messages set quote_source_id=? where message_id=?").run(a, b);
      save("91", "another-account", {}, "uid:303");
      writeFileSync(path.join(root, "fixture.txt"), "offline contents");
      const url = (await import("@/domain/im/message")).weiboFileUrl("889");
      // Older stores put every fid into preserved_image, including typed documents.
      getDatabase().prepare("update messages set preserved_image=? where message_id=?").run(url, b);
      const download = {
        messageId: b,
        attachmentUrl: url,
        filename: "fixture.txt",
        localPath: path.join(root, "fixture.txt"),
        byteLength: 16,
        contentType: "text/plain",
        savedAt: 10,
        operationId: "local-operation",
        fileIdentity: fileIdentity(statSync(path.join(root, "fixture.txt"), { bigint: true }))!,
      };
      stageDownload(download);
      confirmDownload(download, session.accountId);
      for (const id of [a, b])
        mergeRange(session.accountId, key, {
          minOrd: BigInt(id),
          maxOrd: BigInt(id),
          reachedStart: id === a,
        });
      const archive = path.join(root, "backup.zip");
      const m = await exportArchive(archive, session, password, false, op);
      expect(m.coverage).toEqual({ original: 1, thumbnail: 0, missing: 0 });
      expect(m.count).toBe(2);
      const reader = new ZipReader(new BlobReader(new Blob([readFileSync(archive)])));
      for (const entry of await reader.getEntries()) {
        expect(entry.encrypted).toBe(Boolean(password));
        expect(entry.filename).not.toMatch(/fixture|101|202/);
        if (!entry.directory && entry.filename.endsWith(".json")) {
          const contents = await entry.getData(new TextWriter(), { password, useWebWorkers: false });
          expect(contents).not.toMatch(/fictional-excluded|another-account|local_path|local-operation|file_identity/);
          expect(contents).not.toContain(download.fileIdentity);
        }
      }
      await reader.close();
      machine("b");
      save("9007199254740999", "target-only");
      const stage = openStaging(path.join(root, "stage.sqlite"));
      try {
        const manifest = await validateArchive(archive, stage, session.accountId, password, op);
        expect(mergeArchive(stage, manifest, false, op).added).toBe(2);
        expect(getDatabase().prepare("select count(*) n from messages").get()?.n).toBe(1);
        expect(mergeArchive(stage, manifest, true, op).added).toBe(2);
        expect(getDatabase().prepare("select * from downloaded_files").all()).toEqual([]);
        expect(getDatabase().prepare("select * from pending_downloads").all()).toEqual([]);
        expect(mergeArchive(stage, manifest, true, op).unchanged).toBe(2);
        const history = historyPage(session.accountId, { thread: key, target: b, before: null, query: "" });
        expect(history.items.map((row) => row.id)).toEqual([b, a]);
        expect(history.items[0].quote).toBe(a);
        expect(await offlineResource(session.accountId, history.items[0].attachments[0].digest).text()).toBe(
          "offline contents",
        );
        const partial = offlineResource(
          session.accountId,
          history.items[0].attachments[0].digest,
          "bytes=0-6",
        );
        expect(partial.status).toBe(206);
        expect(await partial.text()).toBe("offline");
        expect(listRanges(session.accountId, key)).toHaveLength(2);
        getDatabase().prepare("update messages set quote_source_id='12' where message_id=?").run(b);
        expect(mergeArchive(stage, manifest, false, op).conflicts).toBe(1);
        expect(mergeArchive(stage, manifest, true, op).conflicts).toBe(1);
        expect(getDatabase().prepare("select quote_source_id from messages where message_id=?").get(b)?.quote_source_id).toBe("12");
        getDatabase().prepare("update messages set quote_source_id=? where message_id=?").run(a, b);
        expect(mergeArchive(stage, manifest, false, op).conflicts).toBe(0);
        getDatabase().prepare("update messages set quote_source_id='13' where message_id=?").run(b);
        getDatabase().prepare("delete from messages where message_id=?").run(a);
        expect(() => mergeArchive(stage, manifest, true, op)).toThrow(/冲突/);
        expect(getDatabase().prepare("select 1 from messages where message_id=?").get(a)).toBeUndefined();
        expect(
          getDatabase().prepare("select 1 from messages where preserved_text='target-only'").get(),
        ).toBeTruthy();
      } finally {
        stage.close();
      }
    },
  );
  it("rejects wrong account, wrong password, truncated and unsupported archives", async () => {
    save("1", "fixture");
    const zip = path.join(root, "bad.zip");
    await exportArchive(zip, session, "secret", false, op);
    const stage = openStaging(":memory:");
    try {
      await expect(validateArchive(zip, stage, session.accountId, "wrong", op)).rejects.toThrow();
      await expect(validateArchive(zip, stage, "uid:404", "secret", op)).rejects.toThrow(/账号/);
      writeFileSync(zip, readFileSync(zip).subarray(0, 50));
      await expect(validateArchive(zip, stage, session.accountId, "secret", op)).rejects.toThrow();
      const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
      await writer.add(
        "manifest.json",
        new TextReader(JSON.stringify({ format: "weibo-im-history", version: 999 })),
      );
      writeFileSync(zip, Buffer.from(await (await writer.close()).arrayBuffer()));
      await expect(validateArchive(zip, stage, session.accountId, "", op)).rejects.toThrow(/升级/);
    } finally {
      stage.close();
    }
  });
});

describe("backup boundaries", () => {
  it("handles punctuation inside Unicode filenames and two adjacent links", async () => {
    const urls = ["https://example.invalid/报告（终稿）.pdf", "https://example.invalid/资料，附件【二】.png"];
    save(a, urls[0] + "?token=fixture-only，另见" + urls[1] + "?access_token=private。");
    const zip = path.join(root, "punctuation.zip");
    await exportArchive(zip, session, "", false, op);
    const stage = openStaging(":memory:");
    try {
      await validateArchive(zip, stage, session.accountId, "", op);
      const data = String(stage.prepare("select doc from records").get()?.doc);
      expect(data).not.toMatch(/fixture-only|private|token=/);
      const record = JSON.parse(data);
      expect(record.text).toBe(urls[0] + "，另见" + urls[1] + "。");
      expect(record.message.text).toBe(record.text);
    } finally {
      stage.close();
    }
  });
  it("removes temporary parameters after Unicode paths without dropping the caption", async () => {
    const caption = "看这里 https://example.invalid/中文/图?name=中文&token=fixture-only&st=private补充说明";
    save(a, caption, {
      url_objects: [
        { info: { url_long: "https://example.invalid/文件?token=fixture-only#access_token=private" } },
      ],
    });
    const zip = path.join(root, "unicode.zip");
    await exportArchive(zip, session, "", false, op);
    const stage = openStaging(":memory:");
    try {
      await validateArchive(zip, stage, session.accountId, "", op);
      const data = String(stage.prepare("select doc from records").get()?.doc);
      expect(data).not.toMatch(/fixture-only|private|token=/);
      const record = JSON.parse(data);
      expect(record.text).toBe("看这里 https://example.invalid/中文/图?name=中文补充说明");
      expect(record.message.text).toBe(record.text);
      expect(record.message.url_objects[0].info.url_long).toBe("https://example.invalid/文件");
    } finally {
      stage.close();
    }
  });
  it("keeps adjacent caption text when removing temporary address parameters", async () => {
    save(
      a,
      "https://example.invalid/a?token=fixture-only，明天见。\nhttps://example.invalid/b?st=private补充说明",
    );
    const zip = path.join(root, "caption.zip");
    await exportArchive(zip, session, "", false, op);
    const stage = openStaging(":memory:");
    try {
      await validateArchive(zip, stage, session.accountId, "", op);
      const doc = JSON.parse(String(stage.prepare("select doc from records").get()?.doc));
      expect(doc.text).toBe("https://example.invalid/a，明天见。\nhttps://example.invalid/b补充说明");
      expect(doc.message.text).toBe(doc.text);
    } finally {
      stage.close();
    }
  });
  it("keeps the target timestamp on conflicting full observations", async () => {
    save(a, "same");
    getDatabase().exec("update messages set time=200,last_seen_at=300");
    const zip = path.join(root, "time.zip");
    await exportArchive(zip, session, "", false, op);
    machine("target");
    save(a, "same");
    const stage = openStaging(":memory:");
    try {
      const m = await validateArchive(zip, stage, session.accountId, "", op);
      expect(mergeArchive(stage, m, false, op).conflicts).toBe(1);
      expect(mergeArchive(stage, m, true, op).updated).toBe(0);
      expect(getDatabase().prepare("select time from messages").get()?.time).toBe(100);
    } finally {
      stage.close();
    }
  });
  it("isolates an unrepresentable legacy timestamp after checking the page digest", async () => {
    const zip = path.join(root, "legacy.zip");
    const reader = new ZipReader(new BlobReader(new Blob([readFileSync("docs/backup/example-v1.zip")])));
    const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
    const entries = new Map<string, Blob>();
    for (const entry of await reader.getEntries())
      if (!entry.directory) entries.set(entry.filename, await entry.getData(new BlobWriter()));
    await reader.close();
    const header = JSON.parse(await entries.get("manifest.json")!.text());
    const page = header.entries.find((e: { path: string }) => e.path.startsWith("conversations/"));
    const data = JSON.parse(await entries.get(page.path)!.text());
    data.messages[1].time = "unknown";
    delete data.messages[1].message.time;
    const body = Buffer.from(JSON.stringify(data));
    page.sha256 = hash(body);
    page.bytes = body.length;
    entries.set(page.path, new Blob([body]));
    entries.set("manifest.json", new Blob([JSON.stringify(header)]));
    for (const [name, contents] of entries) await writer.add(name, new BlobReader(contents));
    writeFileSync(zip, Buffer.from(await (await writer.close()).arrayBuffer()));
    const stage = openStaging(":memory:");
    try {
      const m = await validateArchive(zip, stage, header.account, "", op);
      expect(m.count).toBe(2);
      expect(m.losses?.skipped).toBe(1);
    } finally {
      stage.close();
    }
  });
  it("matches legacy gallery bytes and covers by resource instead of new slot order", async () => {
    save(a, "gallery", {
      pic_infos: ["one", "two"].map((pid) => ({
        pid,
        original_pic: "https://wx1.sinaimg.cn/large/" + pid + ".png",
      })),
      url_objects: [
        {
          url_ori: "https://example.invalid/",
          object: { object: { image: { url: "https://example.invalid/card.png" } } },
        },
      ],
    });
    const db = getDatabase();
    for (const [slot, name] of ["one", "cover", "two"].entries()) {
      const bytes = Buffer.from(name);
      db.prepare("insert into backup_blobs values(?,?,?)").run(session.accountId, hash(bytes), bytes);
      db.prepare("insert into backup_attachments values(?,?,?,?,?,?,?,?)").run(
        session.accountId,
        key,
        a,
        slot,
        slot === 1 ? "thumbnail" : "original",
        hash(bytes),
        "image/png",
        name,
      );
    }
    const zip = path.join(root, "gallery.zip");
    const m = await exportArchive(zip, session, "", false, op);
    expect(m.coverage).toEqual({ original: 2, thumbnail: 1, missing: 0 });
    const stage = openStaging(":memory:");
    try {
      await validateArchive(zip, stage, session.accountId, "", op);
      const row = JSON.parse(String(stage.prepare("select doc from records").get()?.doc));
      expect(row.attachments.map((f: { name: string }) => f.name)).toEqual(["one", "two", "cover"]);
      expect(mergeArchive(stage, m, false, op).conflicts).toBe(0);
      expect(mergeArchive(stage, m, true, op).unchanged).toBe(1);
    } finally {
      stage.close();
    }
  });
  it("hides a restored file after sync replaces its media identity", async () => {
    const stage = openStaging(":memory:");
    try {
      const m = await validateArchive("docs/backup/example-v1.zip", stage, "uid:700012", "", op);
      mergeArchive(stage, m, true, op);
      getDatabase()
        .prepare("update messages set raw_json=json_set(raw_json,'$.fids[0]','other') where message_id=?")
        .run(a);
      const history = historyPage(m.account, { thread: "group:720012", target: a, before: null, query: "" });
      expect(history.items[0].attachments).toHaveLength(0);
      const zip = path.join(root, "replaced.zip");
      const next = openStaging(":memory:");
      try {
        const account = m.account;
        await exportArchive(zip, { ...session, accountId: account }, "", false, op);
        const replaced = await validateArchive(zip, next, account, "", op);
        expect(replaced.coverage.missing).toBe(1);
        expect(mergeArchive(next, replaced, true, op).conflicts).toBe(0);
        expect(
          historyPage(account, { thread: "group:720012", target: a, before: null, query: "" }).items[0]
            .attachments,
        ).toHaveLength(0);
      } finally {
        next.close();
      }
    } finally {
      stage.close();
    }
  });
  it("publishes a verified partial archive and commits only the previewed non-conflicts", async () => {
    vi.stubEnv("WEIBO_ACCOUNT_ID", "101");
    vi.stubEnv("WEIBO_COOKIE", "fictional");
    save(a, "caption", { url_objects: [{ info: { url_long: "https://example.invalid/one", title: 123 } }] });
    save(b, "two");
    const current = (id: string) => findJob(session.accountId, id);
    const result = await startExport(session.accountId, "", false);
    await vi.waitFor(() => expect(status(current(result.id)).phase).toBe("done"), { timeout: 5000 });
    const exported = status(current(result.id));
    expect(exported.backup?.losses?.preview).toBe(1);
    const bytes = readFileSync(path.join(root, exported.filename!));
    await cancel(current(result.id));
    machine("target");
    save(a, "caption", { url_objects: [{ info: { url_long: "https://example.invalid/two" } }] });
    const importing = await startImport(session.accountId);
    const job = current(importing.id);
    await appendChunk(job, 0, bytes);
    preview(job, bytes.length, "");
    await vi.waitFor(() => expect(status(job).phase).toBe("preview"), { timeout: 5000 });
    expect(status(job).summary).toMatchObject({ added: 1, conflicts: 1 });
    expect((await commit(job)).phase).toBe("done");
    const items = historyPage(session.accountId, {
      thread: key,
      query: "",
      before: null,
      target: null,
    }).items;
    expect(items.map((item) => item.text)).toEqual(["two", "caption"]);
    expect(items[1].links[0].url).toBe("https://example.invalid/two");
    await cancel(job);
  });
  it("keeps good messages when local rows and thread metadata cannot be recovered", async () => {
    save(a, "text https://example.invalid/a?token=fixture-only");
    save(b, "two");
    const db = getDatabase();
    db.prepare("update messages set conversation_key='invalid' where message_id=?").run(b);
    db.prepare("insert into contacts(account_id,conversation_key,raw_json,updated_at) values(?,?,?,0)").run(
      session.accountId,
      key,
      "{",
    );
    const zip = path.join(root, "partial.zip");
    const m = await exportArchive(zip, session, "", false, op);
    expect(m.losses).toMatchObject({ threads: 1, metadata: 1, skipped: 1 });
    const stage = openStaging(":memory:");
    try {
      await validateArchive(zip, stage, session.accountId, "", op);
      expect(stage.prepare("select doc from records").get()?.doc).not.toContain("fixture-only");
    } finally {
      stage.close();
    }
  });
  it("upgrades the same picture from a thumbnail to an original across two independently exported packages", async () => {
    vi.stubEnv("WEIBO_ACCOUNT_ID", "101");
    vi.stubEnv("WEIBO_COOKIE", "fictional-offline");
    const pic = { pid: "fixture-upgrade", thumbnail_pic: "https://wx1.sinaimg.cn/thumbnail/upgrade.png" };
    const remote = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async (input) =>
          new Response(
            Buffer.from(
              String(input).includes("large") ? "89504e470d0a1a0a0001" : "89504e470d0a1a0a0002",
              "hex",
            ),
            { headers: { "Content-Type": "image/png" } },
          ),
      );
    try {
      for (const full of [false, true]) {
        machine("export-" + full);
        save(a, "photo", {
          media_type: 1,
          pic_infos: [full ? { ...pic, original_pic: "https://wx1.sinaimg.cn/large/upgrade.png" } : pic],
        });
        const m = await exportArchive(path.join(root, full + ".zip"), session, "", true, op);
        expect(m.coverage[full ? "original" : "thumbnail"]).toBe(1);
      }
      machine("target");
      for (const full of [false, true]) {
        const stage = openStaging(":memory:");
        try {
          const m = await validateArchive(path.join(root, full + ".zip"), stage, session.accountId, "", op);
          expect(mergeArchive(stage, m, false, op).conflicts).toBe(0);
          mergeArchive(stage, m, true, op);
        } finally {
          stage.close();
        }
      }
      const copied = await exportArchive(path.join(root, "completed.zip"), session, "", false, op);
      expect(copied.coverage).toEqual({ original: 1, thumbnail: 0, missing: 0 });
    } finally {
      remote.mockRestore();
    }
  });
  it("retries stale part cleanup independently of the next import and removes decrypted staging", async () => {
    vi.stubEnv("WEIBO_ACCOUNT_ID", "101");
    vi.stubEnv("WEIBO_COOKIE", "fictional-offline");
    const stale = "67cc3fbc-c5af-43f7-b8bc-32c7252de063";
    const marker = path.join(root, ".backup-staging", process.pid + "-" + stale + "-aaaaaa");
    const part = path.join(root, ".weibo-im-" + stale + ".part");
    mkdirSync(marker, { recursive: true });
    writeFileSync(path.join(marker, "stage.sqlite"), "fictional stale stage");
    mkdirSync(part); // A non-removable entry exercises the same cleanup failure branch as a sharing lock.
    const first = await startImport(session.accountId);
    expect(first.phase).toBe("upload");
    expect(existsSync(path.join(marker, "stage.sqlite"))).toBe(false);
    expect(existsSync(marker)).toBe(true);
    await cancel(findJob(session.accountId, first.id));
    rmSync(part, { recursive: true });
    const second = await startImport(session.accountId);
    expect(existsSync(marker)).toBe(false);
    await cancel(findJob(session.accountId, second.id));
  });
  it("keeps sender, canonical DM reference and archived bytes when a newer observation lacks those fields", async () => {
    const stage = openStaging(":memory:");
    const account = "uid:700012";
    try {
      const manifest = await validateArchive(
        path.resolve("docs/backup/example-v1.zip"),
        stage,
        account,
        "",
        op,
      );
      const item = JSON.parse(String(stage.prepare("select doc from records where id=?").get(a)!.doc));
      item.message.source_msg = { mid: "9007199254741001" };
      stage.prepare("update records set doc=? where id=?").run(JSON.stringify(item), a);
      mergeArchive(stage, manifest, true, op);
      item.message = { id: a, content: item.message.content };
      item.attachments = [];
      item.lastSeen++;
      stage.prepare("update records set doc=? where id=?").run(JSON.stringify(item), a);
      expect(mergeArchive(stage, manifest, true, op)).toMatchObject({ updated: 1, conflicts: 0 });
      const page = historyPage(account, { thread: "group:720012", target: a, query: "", before: null });
      expect(page.items[0]).toMatchObject({ sender: "Sample User", quote: "9007199254741001" });
      expect(page.items[0].attachments).toHaveLength(1);
      const next = await exportArchive(
        path.join(root, "sparse.zip"),
        { ...session, accountId: account },
        "",
        false,
        op,
      );
      expect(next.coverage.original).toBe(1);
      expect(mergeArchive(stage, manifest, false, op).unchanged).toBe(3);
    } finally {
      stage.close();
    }
  });
  it("reports legacy thumbnail-only media, including archived originals of recalled messages", async () => {
    vi.stubEnv("WEIBO_ACCOUNT_ID", "101");
    vi.stubEnv("WEIBO_COOKIE", "fictional-offline");
    const body = {
      pic_infos: [
        { thumbnail_pic: "//wx1.sinaimg.cn/thumbnail/example1.png" },
        { thumbnail_pic: "http://wx1.sinaimg.cn/thumbnail/example2.png" },
      ],
      media_type: 1,
      attitude_info: { attitudes: [{ name: "like", count: 2, selected: true }] },
    };
    save(a, "photo", body);
    getDatabase()
      .prepare("update messages set original_json=raw_json,is_recalled=1,raw_json=? where message_id=?")
      .run(JSON.stringify({ id: a, type: 344 }), a);
    const remote = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(Buffer.from("89504e470d0a1a0a00010203", "hex"), {
          headers: { "Content-Type": "image/png" },
        }),
    );
    try {
      const m = await exportArchive(path.join(root, "preview.zip"), session, "", true, op);
      expect(m.coverage).toEqual({ original: 0, thumbnail: 2, missing: 0 });
    } finally {
      remote.mockRestore();
    }
  });
  it.each(["undeclared", "incorrect count", "mixed encryption", "changed media"])(
    "rejects inconsistent %s contents during preview without writing any target data",
    async (variant) => {
      const source = readFileSync(path.resolve("docs/backup/example-v1.zip"));
      const reader = new ZipReader(new BlobReader(new Blob([source])));
      const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
      for (const entry of await reader.getEntries()) {
        if (entry.directory) continue;
        let contents = await entry.getData(new BlobWriter());
        if (entry.filename === "manifest.json" && variant === "incorrect count") {
          const manifest = JSON.parse(await contents.text());
          manifest.count++;
          contents = new Blob([JSON.stringify(manifest)]);
        }
        if (entry.filename === "resources/0" && variant === "changed media") {
          const bytes = new Uint8Array(await contents.arrayBuffer());
          bytes[0] = 0;
          contents = new Blob([bytes]);
        }
        const password =
          variant === "mixed encryption" && entry.filename === "resources/0" ? "fixture" : undefined;
        await writer.add(entry.filename, new BlobReader(contents), { password, encryptionStrength: 3 });
      }
      if (variant === "undeclared") await writer.add("resources/9", new TextReader("fixture"));
      const archive = path.join(root, "inconsistent.zip");
      writeFileSync(archive, Buffer.from(await (await writer.close()).arrayBuffer()));
      await reader.close();
      const stage = openStaging(":memory:");
      try {
        await expect(validateArchive(archive, stage, "uid:700012", "", op)).rejects.toThrow();
        expect(getDatabase().prepare("select count(*) as n from messages").get()?.n).toBe(0);
        expect(stage.prepare("select count(*) as n from records").get()?.n).toBe(0);
      } finally {
        stage.close();
      }
    },
  );
  it.skipIf(spawnSync("7zz", ["i"], { stdio: "ignore" }).status !== 0)(
    "reads standard AES ZIPs written by 7-Zip and exports archives it authenticates",
    async () => {
      const sample = path.resolve("docs/backup/example-v1.zip");
      const data = path.join(root, "external");
      execFileSync("7zz", ["x", sample, "-o" + data], { stdio: "ignore" });
      const archive = path.join(root, "external.zip");
      execFileSync(
        "7zz",
        [
          "a",
          "-tzip",
          "-mem=AES256",
          "-pfixture-only",
          archive,
          "manifest.json",
          "conversations",
          "resources",
        ],
        { cwd: data, stdio: "ignore" },
      );
      const stage = openStaging(":memory:");
      try {
        const m = await validateArchive(archive, stage, "uid:700012", "fixture-only", op);
        expect(m.count).toBe(3);
        mergeArchive(stage, m, true, op);
        const output = path.join(root, "roundtrip.zip");
        await exportArchive(output, { ...session, accountId: m.account }, "fixture-only", false, op);
        expect(execFileSync("7zz", ["t", "-pfixture-only", output], { encoding: "utf8" })).toContain(
          "Everything is Ok",
        );
      } finally {
        stage.close();
      }
    },
  );
  it("keeps a single WAL snapshot while the active store receives another message", async () => {
    save(a, "before");
    let inserted = false;
    const manifest = await exportArchive(path.join(root, "snapshot.zip"), session, "", false, {
      ...op,
      check() {
        if (!inserted) {
          inserted = true;
          save(b, "after snapshot");
        }
      },
    });
    expect(manifest.count).toBe(1);
    expect(getDatabase().prepare("select count(*) as n from messages").get()?.n).toBe(2);
  });
  it("does not adopt unowned or another account's saved attachment after importing a message", async () => {
    save(a, "file", { media_type: 5, fids: ["889"] });
    const url = (await import("@/domain/im/message")).weiboFileUrl("889");
    const filename = "other.txt",
      localPath = path.join(root, filename);
    writeFileSync(localPath, "fixture");
    // A legacy download has no operation or local file identity.
    getDatabase().prepare(`insert into downloaded_files
      (message_id,attachment_url,filename,local_path,byte_length,content_type,saved_at)
      values(?,?,?,?,7,'text/plain',10)`).run(a, url, filename, localPath);
    for (const owner of [undefined, "uid:303"]) {
      if (owner) getDatabase().prepare("insert into backup_download_owners values (?,?,?)").run(a, url, owner);
      const manifest = await exportArchive(path.join(root, String(owner) + ".zip"), session, "", false, op);
      expect(manifest.coverage).toEqual({ original: 0, thumbnail: 0, missing: 1 });
    }
  });
  it("reads the independently encoded public sample, preserves sticky recall, and can re-export offline images", async () => {
    const account = "uid:700012";
    const sample = path.resolve("docs/backup/example-v1.zip");
    const stage = openStaging(":memory:");
    try {
      const manifest = await validateArchive(sample, stage, account, "", op);
      expect(mergeArchive(stage, manifest, true, op)).toMatchObject({ added: 3, conflicts: 0 });
      const page = historyPage(account, {
        thread: "group:720012",
        target: null,
        before: null,
        query: "Archived before",
      });
      expect(page.items[0].recalled).toBe(true);
      expect(mergeArchive(stage, manifest, true, op)).toMatchObject({ unchanged: 3 });
      const again = await exportArchive(
        path.join(root, "again.zip"),
        { ...session, accountId: account },
        "",
        false,
        op,
      );
      expect(again.coverage).toEqual(manifest.coverage);
    } finally {
      stage.close();
    }
  });
  it("only fetches remotely when explicitly requested and records the fallback thumbnail", async () => {
    vi.stubEnv("WEIBO_ACCOUNT_ID", "101");
    vi.stubEnv("WEIBO_COOKIE", "fictional-offline");
    save(a, "photo", {
      media_type: 1,
      pic_infos: [
        {
          original_pic: "https://wx1.sinaimg.cn/large/example.png",
          thumbnail_pic: "https://wx1.sinaimg.cn/thumbnail/example.png",
        },
      ],
    });
    const remote = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (!String(input).includes("thumbnail")) return new Response(null, { status: 404 });
      return new Response(Buffer.from("89504e470d0a1a0a00010203", "hex"), {
        headers: { "Content-Type": "image/png" },
      });
    });
    try {
      const local = await exportArchive(path.join(root, "local.zip"), session, "", false, op);
      expect(remote).not.toHaveBeenCalled();
      expect(local.coverage.missing).toBe(1);
      const filled = await exportArchive(path.join(root, "filled.zip"), session, "", true, op);
      expect(remote).toHaveBeenCalled();
      expect(filled.coverage).toEqual({ original: 0, thumbnail: 1, missing: 0 });
    } finally {
      remote.mockRestore();
    }
  });
  it("rolls back a last-moment account change or interruption together with media and ranges", async () => {
    const stage = openStaging(":memory:");
    try {
      const manifest = await validateArchive(
        path.resolve("docs/backup/example-v1.zip"),
        stage,
        "uid:700012",
        "",
        op,
      );
      expect(() =>
        mergeArchive(stage, manifest, true, {
          ...op,
          check() {
            throw new Error("account changed");
          },
        }),
      ).toThrow("account changed");
      for (const table of [
        "messages",
        "backup_blobs",
        "backup_attachments",
        "backup_conversations",
        "message_ranges",
      ]) {
        expect(getDatabase().prepare(`select count(*) as n from ${table}`).get()?.n).toBe(0);
      }
    } finally {
      stage.close();
    }
  });
});
