import type { AgentId, AgentSessionRecord } from "@/types/agent";
import type { ConversationKey } from "@/types/api";
import { getDatabase } from "./db";
import { asNumber } from "./ord";

/**
 * Index of the ACP sessions this app started (ADR-0003 D7). Stage 2 owns the runtime; the store
 * only keeps the record, mapping the camelCase wire shape to the snake_case columns.
 */
export type AgentSessionPatch = Partial<Omit<AgentSessionRecord, "id">>;

const SELECT_COLUMNS =
  "id, agent_id, acp_session_id, title, cwd, model, effort, conversation_key, prompt_count, created_at, updated_at";

interface RawAgentSessionRecord {
  id: string;
  agent_id: string;
  acp_session_id: string;
  title: string | null;
  cwd: string;
  model: string | null;
  effort: string | null;
  conversation_key: string | null;
  prompt_count: number | bigint;
  created_at: number | bigint;
  updated_at: number | bigint;
}

function toRecord(record: RawAgentSessionRecord): AgentSessionRecord {
  return {
    id: record.id,
    agentId: record.agent_id as AgentId,
    acpSessionId: record.acp_session_id,
    title: record.title,
    cwd: record.cwd,
    model: record.model,
    effort: record.effort,
    conversationKey: record.conversation_key as ConversationKey | null,
    promptCount: asNumber(record.prompt_count),
    createdAt: asNumber(record.created_at),
    updatedAt: asNumber(record.updated_at),
  };
}

const COLUMN_BY_FIELD: Record<keyof AgentSessionPatch, string> = {
  agentId: "agent_id",
  acpSessionId: "acp_session_id",
  title: "title",
  cwd: "cwd",
  model: "model",
  effort: "effort",
  conversationKey: "conversation_key",
  promptCount: "prompt_count",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

export function listAgentSessions(): AgentSessionRecord[] {
  const records = getDatabase()
    .prepare(`select ${SELECT_COLUMNS} from agent_sessions order by updated_at desc, id asc`)
    .all() as unknown as RawAgentSessionRecord[];
  return records.map(toRecord);
}

export function getAgentSession(id: string): AgentSessionRecord | null {
  const record = getDatabase()
    .prepare(`select ${SELECT_COLUMNS} from agent_sessions where id = ?`)
    .get(id) as unknown as RawAgentSessionRecord | undefined;
  return record ? toRecord(record) : null;
}

export function insertAgentSession(record: AgentSessionRecord): void {
  getDatabase()
    .prepare(
      `insert into agent_sessions (
         id, agent_id, acp_session_id, title, cwd, model, effort,
         conversation_key, prompt_count, created_at, updated_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      record.id,
      record.agentId,
      record.acpSessionId,
      record.title,
      record.cwd,
      record.model,
      record.effort,
      record.conversationKey,
      record.promptCount,
      record.createdAt,
      record.updatedAt
    );
}

export function updateAgentSession(
  id: string,
  patch: AgentSessionPatch
): AgentSessionRecord | null {
  const assignments: string[] = [];
  const values: (string | number | null)[] = [];
  for (const field of Object.keys(patch) as (keyof AgentSessionPatch)[]) {
    const value = patch[field];
    if (value === undefined) {
      continue;
    }
    assignments.push(`${COLUMN_BY_FIELD[field]} = ?`);
    values.push(value as string | number | null);
  }
  if (assignments.length === 0) {
    return getAgentSession(id);
  }
  getDatabase()
    .prepare(`update agent_sessions set ${assignments.join(", ")} where id = ?`)
    .run(...values, id);
  return getAgentSession(id);
}

export function deleteAgentSession(id: string): boolean {
  const result = getDatabase().prepare("delete from agent_sessions where id = ?").run(id);
  return asNumber(result.changes) > 0;
}
