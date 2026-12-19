export {
  currentSchemaVersion,
  getDatabase,
  latestSchemaVersion,
  recallRepairVersion,
  resetStoreForTests,
  resolveDatabasePath,
  runInTransaction,
} from "./db";
export { adoptCookieNamespaces } from "./accounts";
export { storeGlobals } from "./globals";
export type { StoreGlobals } from "./globals";
export {
  asBigInt,
  asNumber,
  maxOrd,
  messageOrdFromId,
  minOrd,
  tryMessageOrdFromId,
} from "./ord";
export {
  countMessages,
  countMessagesBelow,
  countMessagesInWindow,
  hasMessage,
  searchPreservedText,
  searchPreservedTextAsync,
  searchSpeakers,
  searchSpeakersAsync,
  selectMessageWindow,
  upsertMessages,
  upsertMessageSnapshot,
} from "./messages";
export type { MessageUpsert, SpeakerRecord, StoredMessageHit, StoredMessageRow, StoredWindowRow } from "./messages";
export { findRangeContaining, listRanges, mergeRange, rangesOverlap } from "./ranges";
export type { MessageRange } from "./ranges";
export { countStoredContacts, listStoredContacts, replaceContactsSnapshot } from "./contacts";
export type { ContactSnapshotRow, StoredContactRow } from "./contacts";
export {
  deleteFavorite,
  listFavorites,
  upsertFavorite,
} from "./favorites";
export type { FavoriteRecord } from "./favorites";
export {
  countMembers,
  insertLocalMemberHints,
  listMembers,
  upsertContactMembers,
  upsertMembers,
} from "./members";
export type { MemberRow } from "./members";
export { readSyncState, writeSyncState } from "./sync-state";
export {
  deleteAgentSession,
  getAgentSession,
  insertAgentSession,
  listAgentSessions,
  updateAgentSession,
} from "./agent-sessions";
export type { AgentSessionPatch } from "./agent-sessions";
export {
  deleteDownloadedFile,
  getDownloadedFile,
  stageDownload,
  confirmDownload,
} from "./downloads";
export type { DownloadedFileRecord } from "./downloads";
