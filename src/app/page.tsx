"use client";

import React, { useState, useCallback, useEffect, useMemo, useRef } from "react";
import dynamic from "next/dynamic";
import { IMFilterType, IMSettings, type WeiboMessage } from "@/types/im";
import { DEFAULT_SETTINGS } from "@/client/im/notifications";
import { useImController } from "@/client/im/useImController";
import { useAccountProfile } from "@/client/im/useAccountProfile";
import { renewWeiboSession, startWeiboLogin, weiboLogout } from "@/client/desktop/login";
import { fetchFavorites, setFavorite, syncMembers } from "@/client/im/transport";
import { ConversationList } from "@/components/im/ConversationList";
import { MessagePane } from "@/components/im/MessagePane";
import { GroupSettings } from "@/components/im/GroupSettings";
import { FavoritesDialog } from "@/components/im/FavoritesDialog";
import { GlobalSearchDialog } from "@/components/im/GlobalSearchDialog";
import { getMessageId } from "@/domain/im/message";
import { desktopReminderDraft } from "@/domain/im/group-notifications";
import { MessageComposer, type ComposerActions } from "@/components/im/MessageComposer";
import { HistoryDialog } from "@/components/backup/HistoryDialog";
import { backupRequest } from "@/components/backup/api";
import { SettingsModal } from "@/components/im/SettingsModal";
import { NotificationToastContainer, ToastItem } from "@/components/im/NotificationToast";
import type { ConversationKey, FavoriteView } from "@/types/api";

// The first layout uses this device's saved widths and expanded state.
const WorkspacePanels = dynamic(() => import("@/components/im/WorkspacePanels"), { ssr: false });

type HomeToast = ToastItem & { toastSession?: symbol };

/** The IM controller carries the key as a plain string; the agent API wants the union. */
function toConversationKey(value: string | null): ConversationKey | null {
  if (!value) {
    return null;
  }
  return value.startsWith("group:") || value.startsWith("dm:") ? (value as ConversationKey) : null;
}

export default function Home() {
  const [filter, setFilter] = useState<IMFilterType>("all");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [settings, setSettings] = useState<IMSettings>(DEFAULT_SETTINGS);
  const [toasts, setToasts] = useState<HomeToast[]>([]);
  const nextToastId = useRef(0);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [rowSettings, setRowSettings] = useState<{ account: string; id: string; button: HTMLButtonElement } | null>(null);
  const [loginPending, setLoginPending] = useState<boolean>(false);
  const [messageJump, setMessageJump] = useState<{ key: ConversationKey; messageId: string } | null>(null);
  const [archivedJump, setArchivedJump] = useState<{ account: string; key: string; id: string } | null>(null);
  const [favoritesOpen, setFavoritesOpen] = useState<boolean>(false);
  const [favoritesState, setFavoritesState] = useState<{ account: string; items: FavoriteView[] } | null>(null);
  const [favoriteErrorState, setFavoriteErrorState] = useState<{ account: string; message: string } | null>(null);
  const [favoritesRefreshing, setFavoritesRefreshing] = useState<boolean>(false);
  const [favoritesRefreshKey, setFavoritesRefreshKey] = useState<number>(0);
  const [globalSearchOpen, setGlobalSearchOpen] = useState<boolean>(false);
  const messageJumpRequest = useRef(0);
  const composer = useRef<ComposerActions>(null);
  const replyToMessage = useCallback((message: WeiboMessage) => composer.current?.reply(message), []);
  const addToast = useCallback((toastData: Omit<HomeToast, "id">) => {
    const generatedId = "toast-" + ++nextToastId.current;
    setToasts((previousToasts) => [...previousToasts, { ...toastData, id: generatedId }]);
    setTimeout(() => {
      setToasts((previousToasts) =>
        previousToasts.filter((existingToast) => existingToast.id !== generatedId)
      );
    }, 4000);
  }, []);

  const handleDismissToast = useCallback((toastId: string) => {
    setToasts((previousToasts) =>
      previousToasts.filter((existingToast) => existingToast.id !== toastId)
    );
  }, []);

  const handleOpenSettings = useCallback(() => {
    setSettingsOpen(true);
  }, []);

  const {
    accountId,
    toastSession,
    contacts,
    contactsLoading,
    contactsError,
    contactsErrorCode,
    selectedKey,
    selectedContact,
    activeState,
    upstream,
    selectConversation,
    locateMessage,
    locateQuote,
    loadHistory,
    extendHistory,
    extendHistoryToTime,
    markCurrentConversationAsRead,
    readBlockedReason,
    retryActiveConversationMessages,
    retryContacts,
    sendMessage,
    setLike,
    sessionChanged,
    toggleMute,
    saveDesktopReminder,
    bannerFilterSaved,
  } = useImController({
    settings,
    onToast: addToast,
    renewSession: renewWeiboSession,
  });

  const handleToggleGlobalDnd = useCallback(() => {
    const nextDndState = !settings.doNotDisturb;
    addToast({
      title: "全局免打扰设置",
      body: nextDndState
        ? "🔕 全局免打扰已开启，所有普通消息将静音并不再弹窗"
        : "🔔 全局免打扰已关闭，恢复正常系统通知",
    });
    setSettings((previousSettings) => ({
      ...previousSettings,
      doNotDisturb: nextDndState,
    }));
  }, [settings.doNotDisturb, addToast]);

  const handleLogin = useCallback(() => {
    setLoginPending(true);
    void startWeiboLogin()
      .then((outcome) => {
        if (outcome.status === "ok") {
          // Discard old account requests before loading the newly verified session.
          sessionChanged();
          return;
        }
        if (outcome.status === "unsupported") {
          addToast({ title: "登录微博", body: "请在桌面版应用中登录，浏览器无法读取微博登录态。" });
          return;
        }
        if (outcome.status === "failed") {
          addToast({ title: "登录未完成", body: outcome.message });
        }
      })
      .finally(() => {
        setLoginPending(false);
      });
  }, [addToast, sessionChanged]);

  const handleLogout = useCallback(() => {
    void weiboLogout().then((outcome) => {
      if (outcome.status === "failed") {
        addToast({ title: "退出登录失败", body: outcome.message });
        return;
      }
      if (outcome.status === "unsupported") {
        addToast({ title: "退出登录", body: "请在桌面版应用中操作。" });
        return;
      }
      // Clear visible account data now, even if the next request is offline.
      sessionChanged(true);
    });
  }, [addToast, sessionChanged]);

  const currentUser = useAccountProfile(accountId);
  const rowGroup = rowSettings && rowSettings.account === accountId
    ? contacts.find(contact => contact.user.type === 2 && String(contact.user.id) === rowSettings.id) : undefined;
  const openRowSettings = useCallback((id: string, button: HTMLButtonElement) => {
    if (accountId) setRowSettings({ account: accountId, id, button });
  }, [accountId]);
  const paneKey = (accountId || "init") + ":" + (selectedKey || "none");
  const agentConversationKey = toConversationKey(selectedKey);
  const extendAbortRef = useRef<AbortController | null>(null);
  const handleExtendHistory = useCallback(() => {
    extendAbortRef.current?.abort();
    extendAbortRef.current = null;
    void extendHistory();
  }, [extendHistory]);
  const handleExtendToDate = useCallback((stopBeforeTime: number) => {
    extendAbortRef.current?.abort();
    const controller = new AbortController();
    extendAbortRef.current = controller;
    void extendHistoryToTime(stopBeforeTime, controller.signal).finally(() => {
      if (extendAbortRef.current === controller) extendAbortRef.current = null;
    });
  }, [extendHistoryToTime]);
  const handleCancelExtend = useCallback(() => {
    extendAbortRef.current?.abort();
    extendAbortRef.current = null;
  }, []);
  const handleOpenAgentMessage = useCallback((key: ConversationKey, messageId: string) => {
    const request = ++messageJumpRequest.current;
    setMessageJump(null);
    void locateMessage(key, messageId).then(async outcome => {
      if (messageJumpRequest.current !== request || outcome === "superseded") return;
      if (outcome === "found") {
        setMessageJump({ key, messageId });
      } else {
        if (outcome === "unavailable" && accountId) {
          const archived = await backupRequest<{ key: string }[]>(accountId, { action: "threads" }).catch(() => []);
          if (messageJumpRequest.current !== request) return;
          if (archived.some(thread => thread.key === key)) {
            setArchivedJump({ account: accountId, key, id: messageId });
            return;
          }
        }
        addToast({
          title: "定位原消息",
          body: outcome === "loading" ? "聊天记录正在加载，请稍后再点一次。" : "在可用的聊天记录中找不到这条消息。",
        });
      }
    });
  }, [accountId, addToast, locateMessage]);
  const handleMessageJump = useCallback(() => setMessageJump(null), []);

  const favorites = useMemo(
    () => (accountId && favoritesState?.account === accountId ? favoritesState.items : []),
    [accountId, favoritesState]
  );
  const favoriteIds = useMemo(() => new Set(favorites.map((favorite) => favorite.messageId)), [favorites]);
  const favoritesLoading = favoritesRefreshing || (Boolean(accountId) && favoritesState?.account !== accountId);
  const favoritesError = favoriteErrorState?.account === accountId ? favoriteErrorState.message : null;

  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    fetchFavorites(accountId, { signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted) return;
        setFavoritesState({ account: accountId, items: response.favorites });
        setFavoriteErrorState(null);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setFavoriteErrorState({
          account: accountId,
          message: error instanceof Error ? error.message : "收藏夹加载失败",
        });
      })
      .finally(() => {
        if (!controller.signal.aborted) setFavoritesRefreshing(false);
      });
    return () => controller.abort();
  }, [accountId, favoritesRefreshKey]);

  // Member directory: a login check plus a light check once a day (the server only reads group
  // rosters when a full day has passed since the last successful sync).
  useEffect(() => {
    if (!accountId) return;
    void syncMembers(accountId, "login").catch(() => undefined);
    const timer = window.setInterval(() => {
      void syncMembers(accountId, "focus").catch(() => undefined);
    }, 24 * 60 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [accountId]);

  const updateFavorites = useCallback((account: string, update: (items: FavoriteView[]) => FavoriteView[]) => {
    setFavoritesState((previous) => ({
      account,
      items: update(previous?.account === account ? previous.items : []),
    }));
  }, []);

  const handleRefreshFavorites = useCallback(() => {
    if (!accountId) return;
    setFavoritesRefreshing(true);
    setFavoritesRefreshKey((key) => key + 1);
  }, [accountId]);

  const handleToggleFavorite = useCallback((message: WeiboMessage) => {
    if (!accountId || !selectedKey) return;
    const account = accountId;
    const messageId = getMessageId(message);
    if (!messageId) return;
    const removing = favoriteIds.has(messageId);
    void setFavorite({ accountId: account, conversationKey: selectedKey, messageId, favorite: !removing, message })
      .then((response) => {
        if (response.favorite && response.item) {
          const item = response.item;
          updateFavorites(account, (items) => [item, ...items.filter((favorite) => favorite.messageId !== messageId)]);
          addToast({ title: "已收藏", body: "可用会话列表顶部的收藏夹查看或定位原文。" });
        } else {
          updateFavorites(account, (items) => items.filter((favorite) => favorite.messageId !== messageId));
          addToast({ title: "已取消收藏", body: "这条消息已从收藏夹移除。" });
        }
      })
      .catch((error: unknown) => {
        addToast({
          title: removing ? "取消收藏失败" : "收藏失败",
          body: error instanceof Error ? error.message : "请稍后重试",
        });
      });
  }, [accountId, selectedKey, favoriteIds, addToast, updateFavorites]);

  const handleOpenFavorite = useCallback((favorite: FavoriteView) => {
    setFavoritesOpen(false);
    void handleOpenAgentMessage(favorite.conversationKey, favorite.messageId);
  }, [handleOpenAgentMessage]);

  const handleRemoveFavorite = useCallback((favorite: FavoriteView) => {
    if (!accountId) return;
    const account = accountId;
    void setFavorite({
      accountId: account,
      conversationKey: favorite.conversationKey,
      messageId: favorite.messageId,
      favorite: false,
    })
      .then(() => {
        updateFavorites(account, (items) => items.filter((item) => item.messageId !== favorite.messageId));
      })
      .catch((error: unknown) => {
        setFavoriteErrorState({
          account,
          message: error instanceof Error ? error.message : "移除收藏失败",
        });
      });
  }, [accountId, updateFavorites]);

  const handleOpenGlobalSearchMessage = useCallback((key: ConversationKey, messageId: string) => {
    setGlobalSearchOpen(false);
    void handleOpenAgentMessage(key, messageId);
  }, [handleOpenAgentMessage]);

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background font-sans text-secondary-foreground selection:bg-highlight selection:text-highlight-foreground">
      <WorkspacePanels
        key={accountId}
        contacts={contacts}
        conversationKey={agentConversationKey}
        conversationName={selectedContact?.user.name ?? null}
        onOpenMessage={handleOpenAgentMessage}
        conversations={
          <ConversationList
            contacts={contacts}
            selectedKey={selectedKey}
            onSelectKey={selectConversation}
            onGroupSettings={openRowSettings}
            filter={filter}
            onFilterChange={setFilter}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            globalDnd={settings.doNotDisturb}
            onToggleGlobalDnd={handleToggleGlobalDnd}
            onOpenSettings={handleOpenSettings}
            onOpenFavorites={() => setFavoritesOpen(true)}
            favoriteCount={favorites.length}
            onOpenGlobalSearch={() => setGlobalSearchOpen(true)}
            currentUser={currentUser}
            contactsLoading={contactsLoading}
            contactsError={contactsError}
            contactsErrorCode={contactsErrorCode}
            onLogin={handleLogin}
            loginPending={loginPending}
            upstream={upstream}
            onRetryContacts={retryContacts}
          />
        }
      >
        <MessagePane
          key={paneKey}
          onReply={replyToMessage}
          onLike={selectedKey?.startsWith("group:") ? setLike : undefined}
          locateQuote={locateQuote}
          accountId={accountId}
          contact={selectedContact}
          conversationKey={selectedKey}
          messages={activeState.messages}
          loading={activeState.loading}
          loadingHistory={activeState.loadingHistory}
          hasMoreHistory={activeState.hasMoreHistory}
          nextCursor={activeState.nextCursor}
          error={activeState.error}
          readState={activeState.readState}
          readError={activeState.readError}
          initialUnreadCount={activeState.initialUnreadCount}
          openingLatestId={activeState.openingLatestId}
          searchExtending={activeState.searchExtending}
          searchExtendError={activeState.searchExtendError}
          jumpToMessageId={messageJump?.key === selectedKey ? messageJump.messageId : undefined}
          onMessageJump={handleMessageJump}
          onLoadHistory={loadHistory}
          // `extendHistory` takes an optional target count, so the click event must not be
          // forwarded into it as one.
          onExtendHistory={handleExtendHistory}
          onExtendToDate={handleExtendToDate}
          onCancelExtend={handleCancelExtend}
          onSaveDesktopReminder={saveDesktopReminder}
          onBannerFilterSaved={bannerFilterSaved}
          onToggleMute={toggleMute}
          onMarkRead={markCurrentConversationAsRead}
          readBlockedReason={readBlockedReason}
          onRetryMessages={retryActiveConversationMessages}
          currentUser={currentUser}
          favoritedIds={favoriteIds}
          onToggleFavorite={handleToggleFavorite}
        />
        {accountId && selectedKey && selectedContact && (
          <MessageComposer ref={composer} key={accountId} accountId={accountId} conversationKey={selectedKey} onSend={sendMessage} />
        )}
      </WorkspacePanels>

      {rowGroup && rowSettings && <GroupSettings key={rowSettings.account + ":" + rowSettings.id}
        accountId={rowSettings.account} id={rowSettings.id} name={rowGroup.user.name}
        fromRow={{ button: rowSettings.button, close: () => setRowSettings(null) }}
        filter={rowGroup.bannerFilter} onFilterSaved={bannerFilterSaved} onSaved={toggleMute}
        reminder={desktopReminderDraft(rowGroup)} onSaveDesktop={saveDesktopReminder} />}

      <SettingsModal
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onUpdateSettings={setSettings}
        accountId={accountId || null}
        contactsErrorCode={contactsErrorCode}
        onLogin={handleLogin}
        onLogout={handleLogout}
        loginPending={loginPending}
      />

      {archivedJump && accountId === archivedJump.account && <HistoryDialog account={accountId}
        initial={archivedJump} close={() => setArchivedJump(null)} />}

      <FavoritesDialog
        isOpen={favoritesOpen}
        onClose={() => setFavoritesOpen(false)}
        favorites={favorites}
        loading={favoritesLoading}
        error={favoritesError}
        onOpenMessage={handleOpenFavorite}
        onRemove={handleRemoveFavorite}
        onRefresh={handleRefreshFavorites}
      />

      <GlobalSearchDialog
        isOpen={globalSearchOpen}
        onClose={() => setGlobalSearchOpen(false)}
        accountId={accountId || null}
        contacts={contacts}
        onOpenMessage={handleOpenGlobalSearchMessage}
      />

      <NotificationToastContainer
        toasts={toasts.filter(toast => toast.toastSession === undefined || toast.toastSession === toastSession)}
        onDismiss={handleDismissToast}
      />
    </div>
  );
}
