import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { exportArchive, openStaging, validateArchive } from "@/server/backup/archive";
import { historyPage, offlineResource } from "@/server/backup/history";
import { mergeArchive } from "@/server/backup/merge";
import { getDatabase, resetStoreForTests } from "@/server/store/db";
import { confirmDownload, stageDownload } from "@/server/store/downloads";
import { fileIdentity } from "@/server/file-download/file-identity";
import { upsertMessages } from "@/server/store/messages";
import { mergeRange, listRanges } from "@/server/store/ranges";
import { weiboFileUrl } from "@/domain/im/message";

const account = "uid:991",
  thread = "dm:992";
const session = { accountId: account, ownUserId: "991", cookie: "fixture-only" };
const op = { signal: new AbortController().signal, check() {}, progress() {} };
const id = (n: number) => String(BigInt("9007199254740993") + BigInt(n));
const title = "说明 🧩\n第二行";
const target = "https://example.invalid/document";
const bytes = ["alpha 甲", "beta 乙"];
const exchange = process.env.BACKUP_EXCHANGE;

function seed(dir: string) {
  const db = getDatabase();
  function message(n: number, text: string, fields: object = {}) {
    upsertMessages(
      account,
      thread,
      [
        {
          messageId: id(n),
          ord: BigInt(id(n)),
          time: 100 + n,
          rawJson: JSON.stringify({ id: id(n), from_uid: "992", text, ...fields }),
          bodyText: text,
          isRecalled: false,
          imageUrl: null,
        },
      ],
      200,
    );
  }
  message(0, title, {
    type: 917,
    url_objects: [
      {
        url_ori: "https://example.invalid/short",
        info: { url_long: target + "?token=fixture-only" },
        object: { object: { image: { url: "https://example.invalid/image", width: "10px", height: "12" } } },
      },
      { object: { object: { target_url: target + "/2" } } },
    ],
    from_user: { verified: "unknown" },
    attitude_info: { attitudes: [{ name: "like", count: "?" }] },
  });
  message(1, "reply", {
    source_msg: { mid: id(0), text: title },
    media_type: 5,
    fids: ["901", "902", "903"],
  });
  db.prepare(
    "update messages set original_json=raw_json,raw_json=?,is_recalled=1,quote_source_id=? where message_id=?",
  ).run(JSON.stringify({ id: id(1), type: 344 }), id(0), id(1));
  message(2, "summary");
  db.prepare("update messages set summary_only=1 where message_id=?").run(id(2));
  message(3, "fallback");
  message(4, "broken");
  db.prepare("update messages set raw_json='{' where message_id in (?,?)").run(id(3), id(4));
  db.prepare("update messages set preserved_text=null where message_id=?").run(id(4));
  db.prepare("insert into backup_conversations values(?,?,?)").run(account, thread, "中文 会话");
  for (const n of [0, 3])
    mergeRange(account, thread, { minOrd: BigInt(id(n)), maxOrd: BigInt(id(n)), reachedStart: n === 0 });
  for (const [slot, contents] of bytes.entries()) {
    const filename = "附件 " + slot + ".txt",
      localPath = path.join(dir, filename);
    writeFileSync(localPath, contents);
    const download = {
      messageId: id(1),
      attachmentUrl: weiboFileUrl(String(901 + slot)),
      filename,
      localPath,
      byteLength: Buffer.byteLength(contents),
      contentType: "text/plain",
      savedAt: 10,
      operationId: "fictional-" + slot,
      fileIdentity: fileIdentity(statSync(localPath, { bigint: true }))!,
    };
    stageDownload(download);
    confirmDownload(download, account);
  }
}

it.each(["", "fixture-password"])("exchanges portable snapshots (%s)", async (password) => {
  const root = mkdtempSync(path.join(tmpdir(), "backup-exchange-"));
  function machine(name: string) {
    vi.stubEnv("WEIBO_IM_DB", path.join(root, name + ".sqlite"));
    vi.stubEnv("WEIBO_IM_DOWNLOAD_DIR", path.join(root, name));
    mkdirSync(path.join(root, name), { recursive: true });
    resetStoreForTests();
  }
  const folder = exchange ? path.resolve("backup-exchange") : root;
  const zip = path.join(folder, password ? "encrypted.zip" : "plain.zip");
  try {
    if (exchange !== "import") {
      machine("source");
      seed(path.join(root, "source"));
      mkdirSync(folder, { recursive: true });
      const exported = await exportArchive(zip, session, password, false, op);
      expect(exported).toMatchObject({
        version: 2,
        count: 4,
        coverage: { original: 2, missing: 2 },
        losses: { preview: 1, core: 1, skipped: 1, offline: 2 },
      });
      expect(getDatabase().prepare("select count(*) n from messages where raw_json='{'").get()?.n).toBe(2);
      if (exchange === "export") return;
    }
    machine("destination");
    const stage = openStaging(":memory:");
    try {
      const m = await validateArchive(zip, stage, account, password, op);
      if (exchange === "import") expect(m.source.platform).toBe(process.env.BACKUP_SOURCE);
      expect(m).toMatchObject({
        count: 4,
        coverage: { original: 2, missing: 2 },
        losses: { preview: 1, core: 1, skipped: 1, offline: 2 },
      });
      const docs = (db: typeof stage) =>
        db
          .prepare("select doc from records order by id")
          .all()
          .map((row) => JSON.parse(String(row.doc)));
      const source = docs(stage);
      expect(JSON.stringify(source)).not.toContain("fixture-only");
      expect(source[0].message).toMatchObject({
        id: id(0),
        type: 917,
        text: title,
        from_uid: "992",
        from_user: {},
        attitude_info: { attitudes: [] },
      });
      expect(source[0].message.from_user).not.toHaveProperty("verified");
      expect(source[1].original).toMatchObject({
        fids: ["901", "902", "903"],
        source_msg: { mid: id(0), text: title },
      });
      expect(mergeArchive(stage, m, false, op)).toMatchObject({ added: 4, conflicts: 0 });
      expect(mergeArchive(stage, m, true, op).added).toBe(4);
      machine("destination");
      expect(mergeArchive(stage, m, true, op).unchanged).toBe(4);
      expect(listRanges(account, thread)).toHaveLength(2);
      const list = (query: string) =>
        historyPage(account, { thread, target: null, before: null, query }).items;
      expect(list("").map((x) => x.id)).toEqual([3, 2, 1, 0].map(id));
      expect(list("fallback")[0].text).toBe("fallback");
      expect(list("summary")[0].summaryOnly).toBe(true);
      expect(list("🧩")[0].links.map((link) => link.url)).toEqual([target, target + "/2"]);
      const reply = list("reply")[0];
      expect(reply).toMatchObject({ recalled: true, quote: id(0), quoteText: title });
      expect(reply.attachments).toHaveLength(2);
      for (const [i, file] of reply.attachments.entries()) {
        expect(file.name).toBe("附件 " + i + ".txt");
        expect(await offlineResource(account, file.digest).text()).toBe(bytes[i]);
      }
      const next = path.join(root, "again.zip");
      const result = await exportArchive(next, session, password, false, op);
      expect(result.losses).toEqual(m.losses);
      expect(result.coverage).toEqual(m.coverage);
      expect(result.conversations).toEqual(m.conversations);
      const again = openStaging(":memory:");
      try {
        await validateArchive(next, again, account, password, op);
        expect(docs(again)).toEqual(source);
        expect(again.prepare("select digest from blobs order by digest").all()).toEqual(
          stage.prepare("select digest from blobs order by digest").all(),
        );
      } finally {
        again.close();
      }
    } finally {
      stage.close();
    }
  } finally {
    vi.stubEnv("WEIBO_IM_DB", ":memory:");
    resetStoreForTests();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
