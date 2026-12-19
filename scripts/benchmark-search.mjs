import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

function positiveInteger(value, fallback) {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer, received ${value}`);
  }
  return parsed;
}

function percentile(sorted, fraction) {
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function time(statement, parameters, samples) {
  const durations = [];
  statement.all(...parameters);
  for (let sample = 0; sample < samples; sample += 1) {
    const startedAt = performance.now();
    statement.all(...parameters);
    durations.push(performance.now() - startedAt);
  }
  durations.sort((left, right) => left - right);
  return {
    p50Ms: Number(percentile(durations, 0.5).toFixed(2)),
    p95Ms: Number(percentile(durations, 0.95).toFixed(2)),
    maxMs: Number(durations.at(-1).toFixed(2)),
  };
}

const rowCount = positiveInteger(process.argv[2], 100_000);
const samples = positiveInteger(process.argv[3], 20);
const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), "weibo-im-search-benchmark-"));
const database = new DatabaseSync(path.join(temporaryRoot, "benchmark.sqlite"));

try {
  database.exec(`
    pragma journal_mode = WAL;
    pragma synchronous = NORMAL;
    create table messages (
      account_id text not null,
      conversation_key text not null,
      message_id text not null,
      message_ord integer not null,
      time integer not null,
      preserved_text text,
      primary key (account_id, conversation_key, message_id)
    );
    create index messages_by_ord on messages (account_id, conversation_key, message_ord);
  `);
  const insert = database.prepare(
    `insert into messages
       (account_id, conversation_key, message_id, message_ord, time, preserved_text)
     values (?, ?, ?, ?, ?, ?)`
  );
  const insertionStartedAt = performance.now();
  database.exec("begin");
  for (let index = 1; index <= rowCount; index += 1) {
    const conversation = `group:${String(index % 100).padStart(3, "0")}`;
    const searchable = index % 9_973 === 0 ? "例会纪要 performance needle" : "普通聊天内容";
    insert.run("benchmark-account", conversation, String(index), index, index, `${searchable} ${index}`);
  }
  database.exec("commit");
  const insertionMs = performance.now() - insertionStartedAt;

  const allConversationsSql = `select conversation_key, message_id from messages
    where account_id = ? and preserved_text is not null and preserved_text like ? escape '\\'
    order by time desc, message_ord desc limit ?`;
  const oneConversationSql = `select conversation_key, message_id from messages
    where account_id = ? and conversation_key = ?
      and preserved_text is not null and preserved_text like ? escape '\\'
    order by time desc, message_ord desc limit ?`;
  const allParameters = ["benchmark-account", "%performance needle%", 100];
  const oneParameters = ["benchmark-account", "group:073", "%普通聊天%", 100];

  const result = {
    rows: rowCount,
    samples,
    insertionMs: Number(insertionMs.toFixed(2)),
    allConversations: {
      plan: database.prepare(`explain query plan ${allConversationsSql}`).all(...allParameters)
        .map((row) => String(row.detail)),
      ...time(database.prepare(allConversationsSql), allParameters, samples),
    },
    oneConversation: {
      plan: database.prepare(`explain query plan ${oneConversationSql}`).all(...oneParameters)
        .map((row) => String(row.detail)),
      ...time(database.prepare(oneConversationSql), oneParameters, samples),
    },
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} finally {
  database.close();
  rmSync(temporaryRoot, { recursive: true, force: true });
}
