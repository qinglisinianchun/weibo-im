import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImController } from "@/client/im/controller";
import * as transport from "@/client/im/transport";
import { WeiboContact, WeiboMessage } from "@/types/im";
import type { UpstreamStatus } from "@/types/api";

const upstreamOk: UpstreamStatus = { status: "ok", fetchedAt: 1700000000 };
const upstreamOffline: UpstreamStatus = {
  status: "unreachable",
  fetchedAt: 1700000000,
  error: { code: "UPSTREAM_TIMEOUT", message: "Upstream request timed out" },
};

function deferred<Result>() {
  let resolve!: (result: Result) => void;
  const promise = new Promise<Result>(settle => { resolve = settle; });
  return { promise, resolve };
}

const message = (id: string, time = 10): WeiboMessage => ({ id, time, content: `message-${id}` });
const contact = (id: string, unread: number): WeiboContact => ({
  user: { id, type: 2, name: `group-${id}`, profile_image_url: "", verified: false },
  message: message(id + "3"), unread_count: unread,
});
const contacts = [contact("101", 3), contact("202", 5)];
const page = (id: string, messages: WeiboMessage[] = [message(id + "3")]): transport.MessagesResponse => ({
  ok: true, accountId: "test-account", conversationKey: `group:${id}`, messages,
  hasMore: true, nextCursor: "99", upstream: upstreamOk,
});
const acknowledgement = (id: string): transport.ReadResponse => ({ ok: true, accountId: "test-account", conversationKey: `group:${id}` });
let controller: ImController;
let toasts = vi.fn<(toast: { title: string; body: string; isMention?: boolean }) => void>();
let visibilityDocument: EventTarget & { visibilityState: DocumentVisibilityState };

beforeEach(async () => {
  vi.useFakeTimers();
  visibilityDocument = new EventTarget() as EventTarget & {
    visibilityState: DocumentVisibilityState;
  };
  visibilityDocument.visibilityState = "visible";
  vi.stubGlobal("document", visibilityDocument);
  vi.spyOn(transport, "fetchContacts").mockResolvedValue({ ok: true, accountId: "test-account", contacts, upstream: upstreamOk });
  vi.spyOn(transport, "fetchMessages").mockImplementation(async request => page(String(request.id)));
  vi.spyOn(transport, "postRead").mockImplementation(async request => acknowledgement(String(request.id)));
  vi.spyOn(transport, "fetchPoll").mockImplementation(async request => ({
    ok: true, accountId: "test-account", conversationKey: `group:${request.activeId}`, newMessages: [],
    upstream: upstreamOk,
  }));
  toasts = vi.fn();
  controller = new ImController({ onToast: toasts, settings: {
    soundEnabled: false, desktopNotification: false, doNotDisturb: false, notifyOnMentionOnly: false,
  } });
  controller.start();
  await vi.advanceTimersByTimeAsync(0);
});

afterEach(() => { controller.stop(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Astro state-machine acceptance", () => {
  it("does not refetch initial messages on unrelated renders or read acknowledgement", async () => {
    await controller.acknowledge();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.fetchMessages).toHaveBeenCalledTimes(1);
    expect(transport.postRead).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().contacts[0].unread_count).toBe(0);
  });

  it("keeps new unread while an older read confirmation is pending", async () => {
    const pending = deferred<transport.ReadResponse>();
    vi.mocked(transport.postRead).mockReturnValueOnce(pending.promise);
    const reading = controller.acknowledge();
    vi.mocked(transport.fetchPoll).mockResolvedValueOnce({ ok: true, accountId: "test-account", conversationKey: "group:101", newMessages: [{ ...message("1014", 11), group_chat_xinfo: { at: 1 } }], upstream: upstreamOk });
    await vi.advanceTimersByTimeAsync(4000);
    expect(controller.getSnapshot().contacts[0].unread_count).toBe(4);
    pending.resolve(acknowledgement("101"));
    await reading;
    expect(controller.getSnapshot().contacts[0].unread_count).toBe(1);
    expect(controller.getSnapshot().contacts[0].hasMention).toBe(true);
    await controller.acknowledge();
    expect(controller.getSnapshot().contacts[0].unread_count).toBe(0);
    expect(controller.getSnapshot().contacts[0].hasMention).toBe(false);
    expect(transport.postRead).toHaveBeenCalledTimes(2);
  });

  it("waits for the latest foreground refresh even when the list is unchanged", async () => {
    const stale = deferred<transport.ContactsResponse>();
    const latest = deferred<transport.ContactsResponse>();
    vi.mocked(transport.fetchContacts).mockReturnValueOnce(stale.promise).mockReturnValueOnce(latest.promise);
    const list = { ok: true as const, accountId: "test-account", contacts, upstream: upstreamOk };
    visibilityDocument.dispatchEvent(new Event("visibilitychange"));
    expect(controller.getSnapshot().readVerification).toBe("checking");
    const refresh = controller.refreshContacts();
    stale.resolve(list);
    await vi.advanceTimersByTimeAsync(0);
    await controller.acknowledge();
    await controller.markCurrentConversationAsRead();
    expect(transport.postRead).not.toHaveBeenCalled();
    const waiting = controller.getSnapshot();
    latest.resolve(list);
    await refresh;
    expect(controller.getSnapshot()).not.toBe(waiting);
    expect(controller.getSnapshot().readVerification).toBeNull();
    await controller.acknowledge();
    await controller.acknowledge();
    expect(transport.postRead).toHaveBeenCalledTimes(1);
    expect(transport.postRead).toHaveBeenCalledWith(expect.objectContaining({ expectedAccountId: "test-account", id: "101" }));
  });

  it("keeps reads paused through a failed refresh and an offline list, then uses the new selection", async () => {
    vi.mocked(transport.fetchContacts).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ ok: true, accountId: "test-account", contacts, upstream: upstreamOffline });
    visibilityDocument.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot().readVerification).toBe("failed");
    await controller.acknowledge();
    await controller.refreshContacts();
    expect(controller.getSnapshot().readVerification).toBe("failed");
    await controller.selectConversation("group:202");
    await controller.markCurrentConversationAsRead();
    expect(transport.postRead).not.toHaveBeenCalled();
    await controller.refreshContacts();
    await controller.acknowledge();
    expect(transport.postRead).toHaveBeenCalledTimes(1);
    expect(transport.postRead).toHaveBeenCalledWith(expect.objectContaining({ id: "202" }));
    expect(controller.getSnapshot().contacts[0].unread_count).toBe(3);
  });

  it("requires loaded messages before acknowledging an unread summary", async () => {
    vi.mocked(transport.fetchMessages).mockResolvedValueOnce(page("101", []));
    await controller.loadConversation();
    await controller.acknowledge();
    await controller.markCurrentConversationAsRead();
    expect(transport.postRead).not.toHaveBeenCalled();
    expect(controller.getSnapshot().contacts[0].unread_count).toBe(3);
    await controller.loadConversation();
    await controller.acknowledge();
    expect(transport.postRead).toHaveBeenCalledOnce();
  });

  it("keeps an unread mention until a healthy latest page covers the missing body", async () => {
    const target = { ...message("2023"), group_chat_xinfo: { at: 1 } };
    vi.mocked(transport.fetchContacts).mockResolvedValueOnce({ ok: true, accountId: "test-account", upstream: upstreamOk,
      contacts: [contacts[0], { ...contacts[1], hasMention: true }] });
    await controller.refreshContacts();
    vi.mocked(transport.fetchMessages).mockResolvedValueOnce({ ...page("202", [message("2020")]), upstream: upstreamOffline });
    await controller.selectConversation("group:202");
    const poll = async (newMessages: WeiboMessage[], upstream = upstreamOk) => {
      vi.mocked(transport.fetchPoll).mockResolvedValueOnce({ ok: true, accountId: "test-account",
        conversationKey: "group:202", newMessages, upstream });
      await vi.advanceTimersByTimeAsync(4000);
    };
    await controller.acknowledge();
    await controller.markCurrentConversationAsRead();
    await poll([message("2021"), { ...target, summaryOnly: true }]);
    await controller.acknowledge();
    await poll([{ ...target, text: "", content: "" }]);
    await controller.acknowledge();
    await poll([target], upstreamOffline);
    await controller.acknowledge();
    expect(transport.postRead).not.toHaveBeenCalled();
    await poll([target]);
    expect(controller.getSnapshot().contacts[1]).toMatchObject({ unread_count: 5, hasMention: true });
    expect(toasts).not.toHaveBeenCalled();
    await controller.acknowledge();
    await controller.acknowledge();
    expect(transport.postRead).toHaveBeenCalledOnce();
    expect(controller.getSnapshot().contacts[1]).toMatchObject({ unread_count: 0, hasMention: false });
  });

  it("distinguishes a mention badge without content from a textless attachment", async () => {
    const empty = { ...message("2023"), content: "", text: "", group_chat_xinfo: { at: 1 } };
    vi.mocked(transport.fetchMessages).mockResolvedValueOnce(page("202", [empty]));
    await controller.selectConversation("group:202");
    await controller.acknowledge();
    expect(transport.postRead).not.toHaveBeenCalled();
    vi.mocked(transport.fetchPoll).mockResolvedValueOnce({ ok: true, accountId: "test-account",
      conversationKey: "group:202", newMessages: [{ ...empty, media_type: 1, fids: ["123"] }], upstream: upstreamOk });
    await vi.advanceTimersByTimeAsync(4000);
    await controller.acknowledge();
    expect(transport.postRead).toHaveBeenCalledOnce();
  });

  it.each(["test-account", "other"])("ignores a late receipt after signing back in as %s", async accountId => {
    const pending = deferred<transport.ReadResponse>();
    vi.mocked(transport.postRead).mockReturnValueOnce(pending.promise);
    const reading = controller.acknowledge();
    controller.sessionChanged(true);
    vi.mocked(transport.fetchContacts).mockResolvedValueOnce({ ok: true, accountId, upstream: upstreamOk,
      contacts: [{ ...contact("101", 7), hasMention: true }] });
    vi.mocked(transport.fetchMessages).mockResolvedValueOnce({ ...page("101"), accountId });
    controller.sessionChanged();
    await vi.advanceTimersByTimeAsync(0);
    const current = controller.getSnapshot();
    pending.resolve(acknowledgement("101"));
    await reading;
    expect(controller.getSnapshot()).toBe(current);
    expect(current.contacts[0]).toMatchObject({ unread_count: 7, hasMention: true });
    vi.mocked(transport.postRead).mockResolvedValueOnce({ ...acknowledgement("101"), accountId });
    await controller.acknowledge();
    expect(transport.postRead).toHaveBeenLastCalledWith(expect.objectContaining({ expectedAccountId: accountId }));
    expect(controller.getSnapshot().contacts[0]).toMatchObject({ unread_count: 0, hasMention: false });
  });

  it("does not resurrect old unread from a stale contacts response", async () => {
    const pending = deferred<transport.ContactsResponse>();
    vi.mocked(transport.fetchContacts).mockReturnValueOnce(pending.promise);
    const refreshing = controller.refreshContacts();
    await controller.acknowledge();
    pending.resolve({ ok: true, accountId: "test-account", contacts, upstream: upstreamOk });
    await refreshing;
    expect(controller.getSnapshot().contacts[0].unread_count).toBe(0);
  });

  it("ignores late read A when B is selected", async () => {
    const pending = deferred<transport.ReadResponse>();
    vi.mocked(transport.postRead).mockReturnValueOnce(pending.promise);
    const reading = controller.acknowledge();
    controller.selectConversation("group:202");
    await vi.advanceTimersByTimeAsync(0);
    pending.resolve(acknowledgement("101"));
    await reading;
    expect(controller.getSnapshot().selectedKey).toBe("group:202");
    expect(controller.getSnapshot().contacts[1].unread_count).toBe(5);
  });

  it("opens the cited conversation and stops paging when its cited message arrives", async () => {
    vi.mocked(transport.fetchMessages).mockImplementation(async request =>
      request.maxMid
        ? { ...page(String(request.id), [message("2021", 8)]), nextCursor: "90" }
        : page(String(request.id))
    );

    await expect(controller.locateMessage("group:202", "2021")).resolves.toBe("found");
    expect(controller.getSnapshot().selectedKey).toBe("group:202");
    expect(controller.getSnapshot().conversations["group:202"].messages.map(row => row.id)).toEqual(["2021", "2023"]);
    expect(vi.mocked(transport.fetchMessages).mock.calls.filter(([request]) => request.maxMid)).toHaveLength(1);
  });

  it("discards a citation lookup when the reader selects a different chat", async () => {
    const pending = deferred<transport.MessagesResponse>();
    vi.mocked(transport.fetchMessages).mockReturnValueOnce(pending.promise);
    const locating = controller.locateMessage("group:202", "2023");
    controller.selectConversation("group:101");
    pending.resolve(page("202"));

    await expect(locating).resolves.toBe("superseded");
    expect(controller.getSnapshot().selectedKey).toBe("group:101");
  });

  it("retains polling messages when an older history request finishes later", async () => {
    const pending = deferred<transport.MessagesResponse>();
    vi.mocked(transport.fetchMessages).mockReturnValueOnce(pending.promise);
    const history = controller.loadHistory();
    vi.mocked(transport.fetchPoll).mockResolvedValueOnce({ ok: true, accountId: "test-account", conversationKey: "group:101", newMessages: [message("1014", 11)], upstream: upstreamOk });
    await vi.advanceTimersByTimeAsync(4000);
    pending.resolve({ ...page("101", [message("1011", 1)]), hasMore: false, nextCursor: null });
    await history;
    expect(controller.getSnapshot().conversations["group:101"].messages.map(entry => entry.id)).toEqual(["1011", "1013", "1014"]);
  });

  it("merges same-id recall updates and never notifies duplicate polling messages", async () => {
    vi.mocked(transport.fetchPoll).mockResolvedValue({ ok: true, accountId: "test-account", conversationKey: "group:101", newMessages: [message("1014", 11)], upstream: upstreamOk });
    await vi.advanceTimersByTimeAsync(8000);
    expect(toasts).toHaveBeenCalledTimes(1);
    vi.mocked(transport.fetchPoll).mockResolvedValueOnce({ ok: true, accountId: "test-account", conversationKey: "group:101", newMessages: [{ ...message("1014", 11), isRecalled: true }], upstream: upstreamOk });
    await vi.advanceTimersByTimeAsync(4000);
    expect(controller.getSnapshot().conversations["group:101"].messages.find(entry => entry.id === "1014")?.isRecalled).toBe(true);
    expect(toasts).toHaveBeenCalledTimes(1);
  });

  it("keeps the snapshot, message array, and message objects stable for an unchanged poll", async () => {
    const beforeSnapshot = controller.getSnapshot();
    const beforeMessages = beforeSnapshot.conversations["group:101"].messages;
    const beforeMessage = beforeMessages[0];
    vi.mocked(transport.fetchPoll).mockResolvedValueOnce({
      ok: true,
      accountId: "test-account",
      conversationKey: "group:101",
      newMessages: [{ ...beforeMessage }],
      upstream: { ...upstreamOk, fetchedAt: upstreamOk.fetchedAt! + 4 },
    });

    await vi.advanceTimersByTimeAsync(4000);

    expect(controller.getSnapshot()).toBe(beforeSnapshot);
    expect(controller.getSnapshot().conversations["group:101"].messages).toBe(beforeMessages);
    expect(controller.getSnapshot().conversations["group:101"].messages[0]).toBe(beforeMessage);
  });

  it("keeps the snapshot and contact objects stable for an unchanged contacts refresh", async () => {
    const beforeSnapshot = controller.getSnapshot();
    const beforeContacts = beforeSnapshot.contacts;
    vi.mocked(transport.fetchContacts).mockResolvedValueOnce({
      ok: true,
      accountId: "test-account",
      contacts: structuredClone(beforeContacts),
      upstream: { ...upstreamOk, fetchedAt: upstreamOk.fetchedAt! + 12 },
    });

    await controller.refreshContacts();

    expect(controller.getSnapshot()).toBe(beforeSnapshot);
    expect(controller.getSnapshot().contacts).toBe(beforeContacts);
    expect(controller.getSnapshot().contacts[0]).toBe(beforeContacts[0]);
  });

  it("replaces only the contact whose visible data changed", async () => {
    const beforeContacts = controller.getSnapshot().contacts;
    const incoming = structuredClone(beforeContacts);
    incoming[1].user.name = "renamed-group";
    vi.mocked(transport.fetchContacts).mockResolvedValueOnce({
      ok: true,
      accountId: "test-account",
      contacts: incoming,
      upstream: upstreamOk,
    });

    await controller.refreshContacts();

    const afterContacts = controller.getSnapshot().contacts;
    expect(afterContacts).not.toBe(beforeContacts);
    expect(afterContacts[0]).toBe(beforeContacts[0]);
    expect(afterContacts[1]).not.toBe(beforeContacts[1]);
    expect(afterContacts[1].user.name).toBe("renamed-group");
  });

  it("replaces only the revised object when a same-id poll changes its body", async () => {
    const beforeMessages = controller.getSnapshot().conversations["group:101"].messages;
    vi.mocked(transport.fetchPoll).mockResolvedValueOnce({
      ok: true,
      accountId: "test-account",
      conversationKey: "group:101",
      newMessages: [{ ...beforeMessages[0], content: "revised body" }],
      upstream: upstreamOk,
    });

    await vi.advanceTimersByTimeAsync(4000);

    const afterMessages = controller.getSnapshot().conversations["group:101"].messages;
    expect(afterMessages).not.toBe(beforeMessages);
    expect(afterMessages[0]).not.toBe(beforeMessages[0]);
    expect(afterMessages[0].content).toBe("revised body");
  });

  it("backs off while hidden but keeps polling for notifications", async () => {
    visibilityDocument.visibilityState = "hidden";
    visibilityDocument.dispatchEvent(new Event("visibilitychange"));

    await vi.advanceTimersByTimeAsync(29_999);
    expect(transport.fetchPoll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.fetchPoll).toHaveBeenCalledTimes(1);
  });

  it("refreshes contacts and the active conversation immediately on foreground restore", async () => {
    visibilityDocument.visibilityState = "hidden";
    visibilityDocument.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(transport.fetchPoll).not.toHaveBeenCalled();

    visibilityDocument.visibilityState = "visible";
    visibilityDocument.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);

    expect(transport.fetchPoll).toHaveBeenCalledTimes(1);
    expect(transport.fetchContacts).toHaveBeenCalledTimes(2);
  });

  it("evicts the least-recently-used inactive conversation view", async () => {
    controller.stop();
    const manyContacts = Array.from({ length: 9 }, (_, index) =>
      contact(String(1_001 + index), 0)
    );
    vi.mocked(transport.fetchContacts).mockResolvedValue({
      ok: true,
      accountId: "test-account",
      contacts: manyContacts,
      upstream: upstreamOk,
    });
    controller = new ImController({ onToast: toasts, settings: {
      soundEnabled: false,
      desktopNotification: false,
      doNotDisturb: false,
      notifyOnMentionOnly: false,
    } });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);

    for (const entry of manyContacts.slice(1, 8)) {
      controller.selectConversation(`group:${String(entry.user.id)}`);
      await vi.advanceTimersByTimeAsync(0);
    }
    controller.selectConversation("group:1001");
    await vi.advanceTimersByTimeAsync(0);
    controller.selectConversation("group:1009");
    await vi.advanceTimersByTimeAsync(0);

    const conversations = controller.getSnapshot().conversations;
    expect(Object.keys(conversations)).toHaveLength(8);
    expect(conversations["group:1001"]).toBeDefined();
    expect(conversations["group:1002"]).toBeUndefined();
    expect(conversations["group:1009"]).toBeDefined();
  });

  it("publishes upstream reachability from contacts and poll reads", async () => {
    expect(controller.getSnapshot().upstream).toEqual({
      errorCode: null, offline: false, sessionExpired: false, lastSyncedAt: upstreamOk.fetchedAt,
    });
    vi.mocked(transport.fetchPoll).mockResolvedValueOnce({
      ok: true, accountId: "test-account", conversationKey: "group:101",
      newMessages: [], upstream: upstreamOffline,
    });
    await vi.advanceTimersByTimeAsync(4000);
    expect(controller.getSnapshot().upstream.offline).toBe(true);
    expect(controller.getSnapshot().messagesUpstream).toEqual(upstreamOffline);
    expect(controller.getSnapshot().contactsError).toBeNull();
  });

  /*
   * The two channels used to share one field, so the 12s contact refresh kept erasing the 4s
   * poll's warning and the offline banner blinked instead of staying on (S-52).
   */
  it("keeps the offline banner raised while only the message channel is failing", async () => {
    vi.mocked(transport.fetchPoll).mockResolvedValue({
      ok: true, accountId: "test-account", conversationKey: "group:101",
      newMessages: [], upstream: upstreamOffline,
    });
    const offlineSamples: boolean[] = [];
    controller.subscribe(() => { offlineSamples.push(controller.getSnapshot().upstream.offline); });
    // Long enough to span several healthy contact refreshes at 12s.
    await vi.advanceTimersByTimeAsync(40_000);
    expect(offlineSamples.length).toBeGreaterThan(0);
    expect(offlineSamples.every(offline => offline)).toBe(true);
  });

  it("surfaces a session expiry the server masked behind cached rows", async () => {
    const masked = {
      status: "unreachable" as const, fetchedAt: 1700000000,
      error: { code: "SESSION_EXPIRED", message: "Weibo session has expired or is invalid" },
    };
    vi.mocked(transport.fetchContacts).mockResolvedValue({
      ok: true, accountId: "test-account", contacts, upstream: masked,
    });
    await vi.advanceTimersByTimeAsync(12_000);
    // The transport never threw, so the old `contactsErrorCode` route stays empty by design.
    expect(controller.getSnapshot().contactsErrorCode).toBeNull();
    expect(controller.getSnapshot().upstream.sessionExpired).toBe(true);
  });

  /*
   * S-52: `loadConversation` enters through `cancelSelection`, which clears the poll timer, and
   * its failure path armed nothing. One failed first page therefore froze that conversation for
   * good — no polling, no recovery, and no signal beyond a message that stopped updating.
   */
  it("keeps recovering after the initial conversation load fails", async () => {
    vi.mocked(transport.fetchMessages).mockRejectedValueOnce(
      new transport.ImTransportError("upstream boom", 502, "UPSTREAM_ERROR"));
    await controller.loadConversation();
    expect(controller.getSnapshot().conversations["group:101"].error).toBe("upstream boom");

    const callsAfterFailure = vi.mocked(transport.fetchMessages).mock.calls.length;
    await vi.advanceTimersByTimeAsync(4000);
    // The retry re-runs the full load rather than polling: a conversation whose first page never
    // arrived has no cursors, so polling alone would leave it half-built.
    expect(vi.mocked(transport.fetchMessages).mock.calls.length).toBeGreaterThan(callsAfterFailure);

    await vi.advanceTimersByTimeAsync(4000);
    const view = controller.getSnapshot().conversations["group:101"];
    expect(view.error).toBeNull();
    expect(view.messages.length).toBeGreaterThan(0);
    expect(view.nextCursor).toBe("99");

    // ...and once recovered it is the normal poll loop that keeps running, not the load retry.
    const pollsBefore = vi.mocked(transport.fetchPoll).mock.calls.length;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(vi.mocked(transport.fetchPoll).mock.calls.length).toBeGreaterThan(pollsBefore);
  });

  it("does not arm the load retry when the failure cleared the account", async () => {
    vi.mocked(transport.fetchMessages).mockRejectedValue(
      new transport.ImTransportError("account changed", 409, "ACCOUNT_MISMATCH"));
    await controller.loadConversation();
    expect(controller.getSnapshot().selectedKey).toBeNull();

    // One retry interval, staying clear of the 12s contact refresh — which legitimately
    // re-selects a conversation and reloads it, and would mask what this asserts.
    const callsAfterReset = vi.mocked(transport.fetchMessages).mock.calls.length;
    await vi.advanceTimersByTimeAsync(4000);
    expect(vi.mocked(transport.fetchMessages).mock.calls.length).toBe(callsAfterReset);
  });

  it("clears visible account state on session mismatch", async () => {
    vi.mocked(transport.fetchMessages).mockRejectedValueOnce(new transport.ImTransportError("account changed", 409, "ACCOUNT_MISMATCH"));
    await controller.loadConversation();
    expect(controller.getSnapshot().contacts).toEqual([]);
    expect(controller.getSnapshot().conversations).toEqual({});
    expect(controller.getSnapshot().selectedKey).toBeNull();
  });

  it("does not auto-retry read errors or read while hidden", async () => {
    vi.mocked(transport.postRead).mockRejectedValueOnce(new Error("read failed"));
    await controller.acknowledge();
    await controller.acknowledge();
    expect(transport.postRead).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().contacts[0].unread_count).toBe(3);
    vi.stubGlobal("document", { visibilityState: "hidden" });
    await controller.markCurrentConversationAsRead();
    expect(transport.postRead).toHaveBeenCalledTimes(1);
    vi.stubGlobal("document", { visibilityState: "visible" });
    await controller.markCurrentConversationAsRead();
    expect(controller.getSnapshot().contacts[0].unread_count).toBe(0);
  });
});

it("keeps an archived recall and its history cursor when switching back to an overlapping latest page", async () => {
  const recall = { ...message("98"), kind: "recalled" as const, hasRecallArchive: true, text: "captured original" };
  vi.mocked(transport.fetchMessages).mockResolvedValueOnce({ ...page("101", [recall]), nextCursor: "98" });
  await controller.loadHistory();
  await controller.selectConversation("group:202");
  vi.mocked(transport.fetchMessages).mockResolvedValueOnce({ ...page("101", [message("1013"), message("1014")]), nextCursor: "1013" });
  await controller.selectConversation("group:101");
  const view = controller.getSnapshot().conversations["group:101"];
  expect(view.messages).toContainEqual(recall);
  expect(view.nextCursor).toBe("98");
});

describe("Search-scoped history extension", () => {
  const olderPage = (label: string, size: number, cursor: string | null, hasMore = true): transport.MessagesResponse => ({
    ...page("101", Array.from({ length: size }, (_, offset) => message(`${label}-${offset}`, 1000 - offset))),
    hasMore, nextCursor: cursor,
  });

  it("pages until the requested message count is appended, then stops", async () => {
    let requested = 0;
    vi.mocked(transport.fetchMessages).mockImplementation(async () => {
      requested += 1;
      return olderPage(`p${requested}`, 100, `cursor-${requested}`);
    });

    await controller.extendHistory();

    const view = controller.getSnapshot().conversations["group:101"];
    expect(requested).toBe(5);
    expect(view.messages).toHaveLength(501);
    expect(view.hasMoreHistory).toBe(true);
    expect(view.nextCursor).toBe("cursor-5");
    expect(view.searchExtending).toBe(false);
    expect(view.searchExtendError).toBeNull();
    const extendCalls = vi.mocked(transport.fetchMessages).mock.calls.slice(1);
    expect(extendCalls).toHaveLength(5);
    expect(extendCalls.every(call => call[0].count === 100)).toBe(true);
    expect(extendCalls.map(call => call[0].maxMid)).toEqual(["99", "cursor-1", "cursor-2", "cursor-3", "cursor-4"]);
  });

  it("stops early when the server reports no more history", async () => {
    let requested = 0;
    vi.mocked(transport.fetchMessages).mockImplementation(async () => {
      requested += 1;
      return olderPage(`p${requested}`, 30, requested === 2 ? null : `cursor-${requested}`, requested < 2);
    });

    await controller.extendHistory();

    const view = controller.getSnapshot().conversations["group:101"];
    expect(requested).toBe(2);
    expect(view.messages).toHaveLength(61);
    expect(view.hasMoreHistory).toBe(false);
    expect(view.nextCursor).toBeNull();
    expect(view.searchExtending).toBe(false);
  });

  it("drops late pages when the conversation changed mid-run", async () => {
    const pending = deferred<transport.MessagesResponse>();
    vi.mocked(transport.fetchMessages).mockReturnValueOnce(pending.promise);
    const extending = controller.extendHistory();
    controller.selectConversation("group:202");
    await vi.advanceTimersByTimeAsync(0);
    pending.resolve(olderPage("late", 100, "cursor-late"));
    await extending;

    const snapshot = controller.getSnapshot();
    expect(snapshot.selectedKey).toBe("group:202");
    expect(snapshot.conversations["group:202"].messages.map(entry => entry.id)).toEqual(["2023"]);
    expect(snapshot.conversations["group:202"].searchExtending).toBe(false);
    expect(snapshot.conversations["group:101"].messages.map(entry => entry.id)).toEqual(["1013"]);
  });

  it("keeps the pages already fetched when one page fails", async () => {
    let requested = 0;
    vi.mocked(transport.fetchMessages).mockImplementation(async () => {
      requested += 1;
      if (requested === 2) throw new Error("history page failed");
      return olderPage(`p${requested}`, 100, `cursor-${requested}`);
    });

    await controller.extendHistory();

    const view = controller.getSnapshot().conversations["group:101"];
    expect(view.messages).toHaveLength(101);
    expect(view.searchExtending).toBe(false);
    expect(view.searchExtendError).toBe("history page failed");
    expect(view.error).toBeNull();
    expect(view.hasMoreHistory).toBe(true);
  });

  it("terminates instead of looping when the cursor does not move", async () => {
    let requested = 0;
    vi.mocked(transport.fetchMessages).mockImplementation(async request => {
      requested += 1;
      return olderPage(`p${requested}`, 10, String(request.maxMid));
    });

    await controller.extendHistory();

    const view = controller.getSnapshot().conversations["group:101"];
    expect(requested).toBe(1);
    expect(view.hasMoreHistory).toBe(false);
    expect(view.searchExtending).toBe(false);
    expect(view.searchExtendError).toBeNull();
  });

  it("ignores a second extension while one is already running", async () => {
    const pending = deferred<transport.MessagesResponse>();
    vi.mocked(transport.fetchMessages).mockReturnValueOnce(pending.promise);
    const extending = controller.extendHistory();
    expect(controller.getSnapshot().conversations["group:101"].searchExtending).toBe(true);
    await controller.extendHistory();
    await controller.loadHistory();
    expect(transport.fetchMessages).toHaveBeenCalledTimes(2);
    pending.resolve(olderPage("first", 10, null, false));
    await extending;
    expect(controller.getSnapshot().conversations["group:101"].messages).toHaveLength(11);
  });
});

describe("desktop session replacement", () => {
  it("scopes toasts to a login even when the same group and message IDs recur", async () => {
    const first = controller.getSnapshot().toastSession;
    expect(first).toBeTypeOf("symbol");
    const poll: transport.PollResponse = {
      ok: true, accountId: "test-account", conversationKey: "group:101",
      newMessages: [message("1014", 11)], upstream: upstreamOk,
    };
    vi.mocked(transport.fetchPoll).mockResolvedValue(poll);
    await vi.advanceTimersByTimeAsync(4000);
    expect(toasts.mock.calls[0][0]).toMatchObject({ title: "group-101", toastSession: first });

    const late = deferred<transport.PollResponse>();
    vi.mocked(transport.fetchPoll).mockReturnValueOnce(late.promise);
    await vi.advanceTimersByTimeAsync(4000);
    controller.sessionChanged();
    expect(controller.getSnapshot().toastSession).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    const second = controller.getSnapshot().toastSession;
    expect(second).toBeTypeOf("symbol");
    expect(second).not.toBe(first);
    late.resolve({ ...poll, newMessages: [message("late")] });
    await vi.advanceTimersByTimeAsync(8000);
    expect(toasts).toHaveBeenCalledTimes(2);
    expect(toasts.mock.calls[1][0]).toMatchObject({ title: "group-101", toastSession: second });
    await controller.selectConversation("group:202");
    expect(controller.getSnapshot().toastSession).toBe(second);
    controller.toggleMute("group:202");
    expect(toasts.mock.calls[2][0]).toMatchObject({ title: "group-202", toastSession: second });
  });

  it("discards an outstanding contact refresh when a poll invalidates the account", async () => {
    const pending = deferred<transport.ContactsResponse>();
    vi.mocked(transport.fetchContacts).mockReturnValueOnce(pending.promise);
    const refresh = controller.refreshContacts();
    vi.mocked(transport.fetchPoll).mockRejectedValueOnce(new transport.ImTransportError("stale", 409, "ACCOUNT_MISMATCH"));
    await vi.advanceTimersByTimeAsync(4000);
    pending.resolve({ ok: true, accountId: "test-account", contacts, upstream: upstreamOk });
    await refresh;
    expect(controller.getSnapshot()).toMatchObject({ accountId: "", toastSession: null, contacts: [] });
  });

  it("retires toasts when cached rows expose expiry, even after recovery", async () => {
    const first = controller.getSnapshot().toastSession;
    const late = deferred<transport.PollResponse>();
    vi.mocked(transport.fetchPoll).mockReturnValueOnce(late.promise);
    await vi.advanceTimersByTimeAsync(4000);
    vi.mocked(transport.fetchContacts).mockResolvedValueOnce({
      ok: true, accountId: "test-account", contacts,
      upstream: { ...upstreamOffline, error: { code: "SESSION_EXPIRED", message: "expired" } },
    });
    await controller.refreshContacts();
    expect(controller.getSnapshot()).toMatchObject({ accountId: "test-account", toastSession: null });
    await controller.refreshContacts();
    expect(controller.getSnapshot().toastSession).toBeTypeOf("symbol");
    expect(controller.getSnapshot().toastSession).not.toBe(first);
    late.resolve({
      ok: true, accountId: "test-account", conversationKey: "group:101",
      newMessages: [message("1014", 11)], upstream: upstreamOk,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(toasts).not.toHaveBeenCalled();
  });

  it.each(["SESSION_MISSING", "SESSION_EXPIRED", "ACCOUNT_MISMATCH", "cached"])(
    "retires cards and suppresses the summary fallback on background history failure (%s)", async failure => {
      const first = controller.getSnapshot().toastSession;
      const rule = { enabled: true, members: [], keywords: ["keyword"], mentions: true, redPackets: false, airborne: false };
      vi.spyOn(await import("@/client/im/desktop-group-reminder"), "readDesktopReminder")
        .mockImplementation((_account, id) => id === "202" ? rule : undefined);
      const latest = { ...message("2024"), sender_id: 17, content: "keyword" };
      vi.mocked(transport.fetchContacts).mockResolvedValue({
        ok: true, accountId: "test-account", upstream: upstreamOk, contacts: [contacts[0], { ...contacts[1], message: latest }],
      });
      if (failure === "cached") {
        vi.mocked(transport.fetchMessages).mockResolvedValueOnce({
          ...page("202"), upstream: { ...upstreamOffline, error: { code: "SESSION_EXPIRED", message: "expired" } },
        });
      } else {
        vi.mocked(transport.fetchMessages).mockRejectedValueOnce(
          new transport.ImTransportError("stale", failure === "ACCOUNT_MISMATCH" ? 409 : 401, failure));
      }
      await controller.refreshContacts();
      expect(controller.getSnapshot().toastSession).toBeNull();
      expect(toasts).not.toHaveBeenCalled();
      await controller.refreshContacts();
      expect(controller.getSnapshot().toastSession).toBeTypeOf("symbol");
      expect(controller.getSnapshot().toastSession).not.toBe(first);
    }
  );

  it("logout clears visible data immediately and ignores late old-account responses", async () => {
    const pendingContacts = deferred<transport.ContactsResponse>();
    const pendingMessages = deferred<transport.MessagesResponse>();
    vi.mocked(transport.fetchContacts).mockReturnValueOnce(pendingContacts.promise);
    vi.mocked(transport.fetchMessages).mockReturnValueOnce(pendingMessages.promise);
    const refreshing = controller.refreshContacts();
    const loading = controller.loadConversation();
    controller.sessionChanged(true);
    expect(controller.getSnapshot()).toMatchObject({
      accountId: "", contacts: [], conversations: {}, selectedKey: null, contactsErrorCode: "SESSION_MISSING",
    });
    pendingContacts.resolve({ ok: true, accountId: "test-account", contacts, upstream: upstreamOk });
    pendingMessages.resolve(page("101"));
    await Promise.all([refreshing, loading]);
    expect(controller.getSnapshot().accountId).toBe("");
    expect(controller.getSnapshot().conversations).toEqual({});
  });

  it("verified re-login drops cached account state even when refreshing the new session fails", async () => {
    vi.mocked(transport.fetchContacts).mockRejectedValueOnce(new Error("offline"));
    controller.sessionChanged();
    expect(controller.getSnapshot().contacts).toEqual([]);
    expect(controller.getSnapshot().conversations).toEqual({});
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot().accountId).toBe("");
    expect(controller.getSnapshot().contactsError).toBe("offline");
  });

  it("switching accounts loads only the newly verified account", async () => {
    vi.mocked(transport.fetchContacts).mockResolvedValueOnce({
      ok: true, accountId: "new-account", contacts: [], upstream: upstreamOk,
    });
    controller.sessionChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toMatchObject({
      accountId: "new-account", contacts: [], conversations: {}, selectedKey: null,
    });
  });
});

describe("silent session renewal", () => {
  const expired = () => new transport.ImTransportError("Weibo session has expired or is invalid", 401, "SESSION_EXPIRED");
  const settings = { soundEnabled: false, desktopNotification: false, doNotDisturb: false, notifyOnMentionOnly: false };

  function restartWith(renewSession: () => Promise<boolean>) {
    controller.stop();
    controller = new ImController({ onToast: toasts, settings, renewSession });
  }

  it("retires reminders while renewing and ignores a late failure after an account switch", async () => {
    const renewal = deferred<boolean>();
    restartWith(() => renewal.promise);
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    const first = controller.getSnapshot().toastSession;
    vi.mocked(transport.fetchContacts).mockRejectedValueOnce(expired());
    await controller.refreshContacts();
    expect(controller.getSnapshot().toastSession).toBeNull();
    vi.mocked(transport.fetchContacts).mockResolvedValueOnce({
      ok: true, accountId: "new-account", contacts: [], upstream: upstreamOk,
    });
    await controller.refreshContacts();
    renewal.resolve(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot().accountId).toBe("new-account");
    expect(controller.getSnapshot().toastSession).toBeTypeOf("symbol");
    expect(controller.getSnapshot().toastSession).not.toBe(first);
  });

  it.each([false, true])("ignores a read renewal completed after an account refresh (%s)", async renewed => {
    const renewal = deferred<boolean>();
    const renew = vi.fn(() => renewal.promise);
    restartWith(renew);
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(transport.postRead).mockRejectedValueOnce(expired());
    await controller.acknowledge();
    expect(renew).toHaveBeenCalledOnce();
    vi.mocked(transport.fetchContacts).mockResolvedValueOnce({ ok: true, accountId: "other", upstream: upstreamOk,
      contacts: [{ ...contact("101", 7), hasMention: true }] });
    vi.mocked(transport.fetchMessages).mockResolvedValueOnce({ ...page("101"), accountId: "other" });
    await controller.refreshContacts();
    await vi.advanceTimersByTimeAsync(0);
    const current = controller.getSnapshot();
    expect(current.accountId).toBe("other");
    renewal.resolve(renewed);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toBe(current);
    expect(transport.postRead).toHaveBeenCalledOnce();
  });

  it("keeps the account on screen while the host renews, then repeats the failed read", async () => {
    const renewal = deferred<boolean>();
    const renewSession = vi.fn(() => renewal.promise);
    restartWith(renewSession);
    vi.mocked(transport.fetchContacts).mockRejectedValueOnce(expired());
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(renewSession).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot()).toMatchObject({ contactsError: null, contactsErrorCode: null });

    renewal.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toMatchObject({ accountId: "test-account", contactsErrorCode: null });
    expect(controller.getSnapshot().contacts).toHaveLength(2);
  });

  it("prompts for login only after the host could not renew, and does not retry on every read", async () => {
    const renewSession = vi.fn(async () => false);
    restartWith(renewSession);
    vi.mocked(transport.fetchContacts).mockRejectedValue(expired());
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toMatchObject({ accountId: "", contactsErrorCode: "SESSION_EXPIRED" });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(renewSession).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(renewSession).toHaveBeenCalledTimes(2);
  });

  it("concurrent expiries share one renewal", async () => {
    const renewal = deferred<boolean>();
    const renewSession = vi.fn(() => renewal.promise);
    restartWith(renewSession);
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(transport.fetchContacts).mockRejectedValueOnce(expired());
    vi.mocked(transport.fetchMessages).mockRejectedValueOnce(expired());
    await Promise.all([controller.refreshContacts(), controller.loadConversation()]);
    expect(renewSession).toHaveBeenCalledTimes(1);
    renewal.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot().conversations["group:101"].error).toBeNull();
  });

  it("a renewal that finishes after logout cannot resurrect or overwrite the logged-out state", async () => {
    const renewal = deferred<boolean>();
    restartWith(() => renewal.promise);
    vi.mocked(transport.fetchContacts).mockRejectedValueOnce(expired());
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    controller.sessionChanged(true);
    renewal.resolve(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getSnapshot()).toMatchObject({ accountId: "", contactsErrorCode: "SESSION_MISSING" });
  });

  it("an expiry masked by local history also asks the host to renew", async () => {
    const renewSession = vi.fn(async () => true);
    restartWith(renewSession);
    vi.mocked(transport.fetchContacts).mockResolvedValueOnce({
      ok: true, accountId: "test-account", contacts,
      upstream: { status: "unreachable", fetchedAt: 1700000000, error: { code: "SESSION_EXPIRED", message: "expired" } },
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(renewSession).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().contactsUpstream).toEqual(upstreamOk);
    expect(controller.getSnapshot().upstream.offline).toBe(false);
  });
});

it("recovers an officially marked message hidden behind a newer ordinary group message and alerts once", async () => {
  const hit = { ...message("2024", 11), sender_id: 22, groupNotice: "特别提醒" as const };
  const newer = { ...message("2025", 12), sender_id: 22 };
  vi.mocked(transport.fetchMessages).mockResolvedValue({ ...page("202", [contacts[1].message, hit, newer]), hasMore: false, nextCursor: null });
  vi.mocked(transport.fetchContacts).mockResolvedValue({ ok: true, accountId: "test-account",
    contacts: [contacts[0], { ...contacts[1], groupNotificationSetting: "6", message: newer }], upstream: upstreamOk });
  await controller.refreshContacts();
  await controller.refreshContacts();
  expect(toasts).toHaveBeenCalledTimes(1);
  expect(toasts.mock.calls[0][0].body).toContain("[特别提醒]");
  expect(toasts.mock.calls[0][0].body).toContain("message-2024");
});

it("delivers a late official group reminder once, without replaying pre-existing history", async () => {
  const messageFromMember = message("2024", 11);
  const group = { ...contacts[1], groupNotificationSetting: "6", message: messageFromMember };
  vi.mocked(transport.fetchMessages).mockResolvedValue({
    ...page("202", [contacts[1].message, messageFromMember]), hasMore: false, nextCursor: null,
  });
  vi.mocked(transport.fetchContacts).mockResolvedValue({ ok: true, accountId: "test-account",
    contacts: [contacts[0], group], upstream: upstreamOk });
  await controller.refreshContacts();
  expect(toasts).not.toHaveBeenCalled();
  vi.mocked(transport.fetchContacts).mockResolvedValue({ ok: true, accountId: "test-account",
    contacts: [contacts[0], { ...group, groupNotices: { "2024": "特别提醒", "2023": "特别提醒" } }], upstream: upstreamOk });
  await controller.refreshContacts();
  await controller.refreshContacts();
  expect(toasts).toHaveBeenCalledTimes(1);
  expect(toasts.mock.calls[0][0].body).toContain("message-2024");
});

it("filters a muted background group by local member or keyword without official markers", async () => {
  const { emptyDesktopReminder } = await import("@/domain/im/group-notifications");
  const { writeDesktopReminder } = await import("@/client/im/desktop-group-reminder");
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, v: string) => values.set(key, v) });
  const rule = { ...emptyDesktopReminder(), enabled: true, members: [{ id: "17", name: "小陈" }], keywords: ["验收", "Release"] };
  writeDesktopReminder("another-account", "101", rule);
  writeDesktopReminder("test-account", "202", rule);
  const memberHit = { ...message("2024", 11), sender_id: 17 };
  const wordHit = { ...message("2025", 12), text: "release", content: "release", sender_id: 33 };
  const ordinary = { ...message("2026", 13), sender_id: 33 };
  const lastHit = { ...message("2027", 14), sender_id: 17 };
  const summary = { ...message("2027", 14), content: "[图片]" };
  vi.mocked(transport.fetchMessages).mockImplementation(async request => ({
    ...page("202", [contacts[1].message, memberHit, wordHit, ordinary, lastHit].filter(m => BigInt(m.id!) < BigInt(request.maxMid!))),
    hasMore: false, nextCursor: null,
  }));
  vi.mocked(transport.fetchContacts).mockResolvedValue({ ok: true, accountId: "test-account",
    contacts: [contacts[0], { ...contacts[1], groupNotificationSetting: "1", isMuted: true, message: summary }], upstream: upstreamOk });
  await controller.refreshContacts();
  await controller.refreshContacts();
  expect(controller.getSnapshot().contacts[0].desktopReminder).toBeUndefined();
  expect(toasts.mock.calls.map(([notice]) => notice.body)).toEqual([
    expect.stringContaining("[特别提醒] 用户: message-2024"), expect.stringContaining("[特别提醒] 用户: release"),
    expect.stringContaining("[特别提醒] 用户: message-2027"),
  ]);
});

it.each([true, false])("honors the saved desktop mode (mute ordinary: %s) despite the opposite account mode", async mute => {
  const { emptyDesktopReminder } = await import("@/domain/im/group-notifications");
  vi.spyOn(await import("@/client/im/desktop-group-reminder"), "readDesktopReminder")
    .mockImplementation((_account, id) => id === "202" ? { ...emptyDesktopReminder(), enabled: mute } : undefined);
  const ordinary = { ...message("2024", 11), sender_id: 42 };
  const mention = { ...message("2025", 12), sender_id: 42, group_chat_xinfo: { at: 1 } };
  vi.mocked(transport.fetchMessages).mockResolvedValue({ ...page("202", [ordinary, mention]), hasMore: false });
  vi.mocked(transport.fetchContacts).mockResolvedValue({ ok: true, accountId: "test-account", upstream: upstreamOk,
    contacts: [contacts[0], { ...contacts[1], groupNotificationSetting: mute ? "0" : "1", isMuted: !mute, message: mention }],
  });
  await controller.refreshContacts();
  await controller.refreshContacts();
  expect(toasts).toHaveBeenCalledTimes(mute ? 0 : 2);
});

it.each(["特别提醒", "红包通知", "空降通知", "@我"])("uses a confirmed %s summary while group history is unavailable", async type => {
  const rule = { enabled: true, members: [], keywords: ["keyword"], mentions: true, redPackets: true, airborne: true };
  vi.spyOn(await import("@/client/im/desktop-group-reminder"), "readDesktopReminder")
    .mockImplementation((_account, id) => id === "202" ? rule : undefined);
  const incoming = { ...message("2024", 11), sender_id: 42,
    content: type === "特别提醒" ? "keyword" : "new message",
    group_chat_xinfo: type === "@我" ? { at: 1 } : undefined,
    groupNotice: type === "红包通知" || type === "空降通知" ? type : undefined,
  } as WeiboMessage;
  vi.mocked(transport.fetchMessages).mockResolvedValue({ ...page("202"), upstream: upstreamOffline });
  vi.mocked(transport.fetchContacts).mockResolvedValue({ ok: true, accountId: "test-account", upstream: upstreamOk,
    contacts: [contacts[0], { ...contacts[1], isMuted: true, message: incoming }],
  });
  await controller.refreshContacts();
  await controller.refreshContacts();
  expect(toasts).toHaveBeenCalledTimes(1);
  expect(toasts.mock.calls[0][0]).toMatchObject(type === "@我" ? { isMention: true } : { body: expect.stringContaining("[" + type + "]") });
});

it("counts and reminds only for visible arrivals in a filtered group, including a repeated poll", async () => {
  const { knownBanner } = await import("@/domain/im/banner-filter");
  const filter = { enabled: true, keys: ["known:luck"] };
  vi.mocked(transport.fetchContacts).mockResolvedValue({ ok: true, accountId: "test-account", upstream: upstreamOk,
    contacts: [{ ...contacts[0], bannerFilter: filter }, contacts[1]] });
  await controller.refreshContacts();
  const hidden: WeiboMessage = { ...message("1014", 11), type: 321, sub_type: 101, kind: "system-notice",
    group_chat_xinfo: { at: 1 }, banner: knownBanner("luck") };
  vi.mocked(transport.fetchPoll).mockResolvedValue({ ok: true, accountId: "test-account",
    conversationKey: "group:101", newMessages: [hidden], upstream: upstreamOk });
  await vi.advanceTimersByTimeAsync(4000);
  expect(controller.getSnapshot().contacts[0].unread_count).toBe(3);
  expect(toasts).not.toHaveBeenCalled();
  vi.mocked(transport.fetchPoll).mockResolvedValue({ ok: true, accountId: "test-account",
    conversationKey: "group:101", newMessages: [hidden, message("1015", 12)], upstream: upstreamOk });
  await vi.advanceTimersByTimeAsync(8000);
  expect(controller.getSnapshot().contacts[0].unread_count).toBe(4);
  expect(toasts.mock.calls.map(([toast]) => toast.body)).toEqual([expect.stringContaining("message-1015")]);
  expect(controller.getSnapshot().conversations["group:101"].messages.some(m => m.id === "1014")).toBe(true);
});

it("waits for a history-backed background message when its ID arrives first in contacts", async () => {
  const { knownBanner } = await import("@/domain/im/banner-filter");
  const pending = { ...message("2024", 11), summaryOnly: true };
  const filtered = { ...contacts[1], bannerFilter: { enabled: true, keys: ["known:luck"] }, message: pending };
  vi.mocked(transport.fetchContacts).mockResolvedValue({ ok: true, accountId: "test-account",
    contacts: [contacts[0], filtered], upstream: upstreamOk });
  const history = (items: WeiboMessage[]) => ({ ...page("202", items), hasMore: false, nextCursor: null });
  vi.mocked(transport.fetchMessages).mockResolvedValue(history([contacts[1].message, pending]));
  await controller.refreshContacts();
  expect(toasts).not.toHaveBeenCalled();
  const hidden = { ...message("2024", 11), banner: knownBanner("luck") };
  vi.mocked(transport.fetchMessages).mockResolvedValue(history([contacts[1].message, hidden]));
  await controller.refreshContacts();
  expect(toasts).not.toHaveBeenCalled();
  const next = { ...message("2025", 12), summaryOnly: true };
  vi.mocked(transport.fetchContacts).mockResolvedValue({ ok: true, accountId: "test-account",
    contacts: [contacts[0], { ...filtered, message: next }], upstream: upstreamOk });
  vi.mocked(transport.fetchMessages).mockResolvedValue(history([hidden]));
  await controller.refreshContacts();
  vi.mocked(transport.fetchMessages).mockResolvedValue(history([hidden, message("2025", 12)]));
  await controller.refreshContacts();
  await controller.refreshContacts();
  expect(toasts.mock.calls.map(([toast]) => toast.body)).toEqual([expect.stringContaining("message-2025")]);
});
