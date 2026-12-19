import { useCallback, useState, useEffect, useSyncExternalStore } from "react";
import { getContactConversationKey } from "@/domain/im/conversation";
import { ImController, EMPTY_VIEW, ControllerOptions, type ImSnapshot, waitingForReadBody } from "@/client/im/controller";

export type { ConversationViewState } from "@/client/im/controller";

function readBlockedReason({ readVerification, upstream, contactsError }: ImSnapshot) {
  if (readVerification === "checking") return "正在核对当前账号，暂时无法标为已读。";
  if (upstream.sessionExpired) return "登录已失效，请在会话列表重新登录后再标为已读。";
  if (readVerification !== "failed") return null;
  return contactsError
    ? "账号核对失败，暂时无法标为已读。请在会话列表点击「重试」，或等待自动刷新。"
    : "账号核对失败，暂时无法标为已读。请检查网络并等待自动刷新。";
}

export function useImController(options: ControllerOptions) {
  const [controller] = useState(() => new ImController(options));
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);

  useEffect(() => { controller.configure(options); }, [controller, options]);

  useEffect(() => {
    controller.start();
    return controller.stop;
  }, [controller]);

  // A callback from an older render must never acknowledge the new selection.
  const markCurrentConversationAsRead = useCallback((manual: boolean) => {
    if (controller.getSnapshot() !== snapshot) return;
    if (manual) void controller.markCurrentConversationAsRead();
    else void controller.acknowledge();
  }, [controller, snapshot]);

  const activeState = (snapshot.selectedKey && snapshot.conversations[snapshot.selectedKey]) || EMPTY_VIEW;
  return {
    ...snapshot,
    selectedContact: snapshot.contacts.find(contact => getContactConversationKey(contact) === snapshot.selectedKey) || null,
    activeState,
    selectConversation: controller.selectConversation,
    locateMessage: controller.locateMessage,
    locateQuote: controller.locateQuote,
    sendMessage: controller.sendMessage,
    setLike: controller.setLike,
    loadHistory: controller.loadHistory,
    extendHistory: controller.extendHistory,
    extendHistoryToTime: controller.extendHistoryToTime,
    markCurrentConversationAsRead,
    readBlockedReason: readBlockedReason(snapshot) || (waitingForReadBody(activeState)
      ? "未读消息尚未加载，暂时无法标为已读。请等待自动刷新或重新打开会话。" : null),
    retryActiveConversationMessages: controller.loadConversation,
    retryContacts: controller.refreshContacts,
    sessionChanged: controller.sessionChanged,
    saveDesktopReminder: controller.saveDesktopReminder,
    bannerFilterSaved: controller.bannerFilterSaved,
    toggleMute: controller.toggleMute,
  };
}
