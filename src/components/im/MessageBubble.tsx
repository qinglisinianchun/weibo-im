"use client";

import React, { useMemo, useState } from "react";
import { Reply, Star, ThumbsUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { buildMessageBody, messageBodyPlainText } from "@/domain/im/message-body";
import { TextActionMenu } from "./TextActionMenu";
import { ContextMenu } from "@base-ui/react/context-menu";
import { menuItemStyle } from "./MessageActionMenu";
import { getMessageId, getMessageSenderAvatar, getMessageSenderName, getRecallNotice } from "@/domain/im/message";
import { senderProfileUrl } from "@/domain/im/weibo-profile";
import type { MessageKind } from "@/domain/im/message-kind";
import { highlightRanges } from "@/domain/im/search";
import { cn, formatSmartTime } from "@/lib/utils";
import type { WeiboMessage } from "@/types/im";
import { HighlightedText, MessagePreviewText } from "./MessageInlineText";
import { MessageSegments } from "./MessageSegments";
import { MessageReactions } from "./MessageReactions";
import { WeiboAvatar } from "./WeiboAvatar";

/**
 * One row of the conversation stream.
 *
 * The kind decides the shape of the row, and it is decided once, upstream, by the classifier
 * (ADR-0004 §I): platform notices and withdrawals without a local original are centred hints.
 * Archived messages use the same body and layout as ordinary chat.
 * Nothing here re-derives a kind from `sub_type` or from the body text, and nothing here
 * drops a message because of a word it contains.
 */

export interface MessagePresentation {
  /** The one kind this message has; the pane resolves it so grouping can read it too. */
  kind: MessageKind;
  /** `message-<id>`, pinned by the acceptance suite. */
  testId: string;
  /** DOM id, so a search result can scroll a row that is far outside the viewport into view. */
  domId: string;
  isSelf: boolean;
  isMentioned: boolean;
  /**
   * This row continues the run above it — same sender, same calendar day, nothing (a notice, the
   * unread divider, a day separator) in between. The avatar and the sender line are drawn once per
   * run, on its first row; every later row keeps only its own timestamp.
   */
  isGroupContinued: boolean;
  /** Momentarily tinted because a search result just jumped here. */
  isFlashed: boolean;
}

export interface CurrentUserSummary {
  name?: string;
  screen_name?: string;
  avatar?: string;
}

interface MessageNoticeProps {
  message: WeiboMessage;
  presentation: MessagePresentation;
  highlightQuery?: string;
}

function isSamePresentation(left: MessagePresentation, right: MessagePresentation): boolean {
  return left.kind === right.kind &&
    left.testId === right.testId &&
    left.domId === right.domId &&
    left.isSelf === right.isSelf &&
    left.isMentioned === right.isMentioned &&
    left.isGroupContinued === right.isGroupContinued &&
    left.isFlashed === right.isFlashed;
}

function ignoreOpenedNoticeImage() {
  // A notice never carries an openable image; the viewer stays out of this row.
}

/**
 * A platform notice or a join notice: one centred line, no bubble, no avatar, and in particular no
 * recall badge. The anti-fraud tip that started this work is exactly this row.
 */
export const MessageNotice = React.memo(function MessageNotice({
  message,
  presentation,
  highlightQuery,
}: MessageNoticeProps) {
  const segments = useMemo(() => buildMessageBody(message), [message]);

  return (
    <div
      data-testid={presentation.testId}
      data-message-kind={presentation.kind}
      id={presentation.domId}
      className="my-2 flex justify-center select-text"
    >
      {/* A block wrapper, not a `<span>`: a body segment renders as a `<p>`, which is flow content. */}
      <div
        className={cn(
          "max-w-[80%] rounded-full bg-notice px-3 py-0.5 text-center text-xs text-notice-foreground transition-colors duration-500",
          presentation.isFlashed && "bg-highlight text-highlight-foreground"
        )}
      >
        <MessageSegments
          offlineFiles={message.offlineAttachments}
          messageId={getMessageId(message)}
          segments={segments}
          highlightQuery={highlightQuery}
          onOpenImage={ignoreOpenedNoticeImage}
        />
      </div>
    </div>
  );
}, (previous, next) =>
  previous.message === next.message &&
  previous.highlightQuery === next.highlightQuery &&
  isSamePresentation(previous.presentation, next.presentation));

interface MessageBubbleProps {
  onReply: (message: WeiboMessage) => void;
  onLike?: (id: string, selected: boolean) => Promise<void>;
  onOpenQuote: (reply: WeiboMessage, keyboardSource?: HTMLButtonElement) => void;
  quoteFeedback?: React.ReactNode;
  message: WeiboMessage;
  knownMentionNames?: readonly string[];
  presentation: MessagePresentation;
  currentUser?: CurrentUserSummary | null;
  highlightQuery?: string;
  /** This message is bookmarked; the star stays filled and visible. */
  favorited?: boolean;
  /** Add or remove the bookmark. Absent hides the star and the context-menu entry. */
  onToggleFavorite?: (message: WeiboMessage) => void;
  onOpenImage: (messageId: string) => void;
}

export const MessageBubble = React.memo(function MessageBubble({
  onReply, onLike, onOpenQuote, quoteFeedback,
  message,
  knownMentionNames,
  presentation,
  currentUser,
  highlightQuery,
  favorited = false,
  onToggleFavorite,
  onOpenImage,
}: MessageBubbleProps) {
  const segments = useMemo(() => buildMessageBody(message, knownMentionNames), [message, knownMentionNames]);
  const { isSelf, isMentioned, isGroupContinued, isFlashed } = presentation;
  const recalled = presentation.kind === "recalled";
  const [busy, setBusy] = useState(false);
  const [likeError, setLikeError] = useState("");
  const liked = Boolean(message.reactions?.some(reaction => reaction.name === "good" && reaction.selected));
  async function toggleLike() {
    if (busy || !onLike) return;
    setBusy(true);
    setLikeError("");
    try {
      await onLike(getMessageId(message), !liked);
    } catch (error) {
      setLikeError(error instanceof Error ? error.message : "点赞状态未确认");
    } finally {
      setBusy(false);
    }
  }
  if (recalled && !message.hasRecallArchive) {
    const notice = getRecallNotice(message) ?? "一条消息已撤回";
    const label = <HighlightedText text={notice} ranges={highlightRanges(notice, highlightQuery || "")} />;
    return (
      <div data-testid={presentation.testId} data-message-kind="recalled" id={presentation.domId}
        className="my-2 flex justify-center">
        <div className={cn("max-w-[80%] rounded-xl bg-notice px-3 py-0.5 text-xs text-notice-foreground",
          isFlashed && "bg-highlight text-highlight-foreground")}>
          {label}
        </div>
      </div>
    );
  }
  const rawTime = message.time || message.created_at;
  // `formatSmartTime` and not a bare clock: a message from another day has to say which day, the
  // same way it did before the timestamp moved into the corner. Today's rows stay at `17:28`.
  const timeLabel = formatSmartTime(rawTime);
  const senderName = getMessageSenderName(message) || "群成员";
  // A fellow member's avatar links to their Weibo profile (opened in the system browser via the
  // same _blank link path as links inside messages); our own avatar stays a plain picture.
  const senderProfile = isSelf ? null : senderProfileUrl(message);
  const avatarSrc = isSelf
    ? currentUser?.avatar || getMessageSenderAvatar(message)
    : getMessageSenderAvatar(message);
  const avatarName = isSelf ? currentUser?.screen_name || currentUser?.name || "我" : senderName;

  /*
   * The clock rides in the bottom-right corner of the bubble, on every row.
   *
   * When the body ends in text it is floated into that last paragraph, so a short message keeps
   * the clock on its own line and a long one gets it tucked under the final words — either way it
   * costs no extra row. A body that ends in an image or a card has no paragraph to join, so it
   * falls back to a right-aligned line of its own.
   */
  const endsInText = segments.length > 0 && segments[segments.length - 1].kind === "text";
  const timestamp = timeLabel ? (
    <span
      data-slot="message-time"
      className={cn(
        "font-mono text-3xs text-muted-foreground select-none",
        endsInText ? "float-right ml-2 translate-y-1" : "mt-0.5 block text-right"
      )}
    >
      {timeLabel}
    </span>
  ) : null;

  const bodyText = messageBodyPlainText(segments);
  const mixedMedia = segments.some(segment => segment.kind !== "text" && segment.kind !== "link-card");
  const bubble = (
    <div
      data-slot="message-bubble"
      {...(mixedMedia && { tabIndex: -1 })}
      className={cn(
        "min-w-0 rounded-2xl border px-3 py-1.5 text-sm leading-relaxed break-words shadow-2xs transition-colors duration-500",
        isSelf
          ? "rounded-tr-xs border-bubble-self-border bg-bubble-self text-foreground"
          : isMentioned
            ? "rounded-tl-xs border-bubble-mention-border bg-bubble-mention text-foreground ring-1 ring-bubble-mention-border/40"
            : "rounded-tl-xs border-border bg-card text-foreground",
        // The jump flash: a tint that is repainted away by the transition above once the pane
        // clears the flag, so the row announces itself and then settles back.
        isFlashed && "border-highlight bg-highlight text-highlight-foreground ring-2 ring-highlight"
      )}
    >
      {isMentioned && (
        <div className="mb-0.5 flex items-center gap-1 text-2xs font-bold text-accent-foreground">
          <span>@提到你</span>
        </div>
      )}

      <MessageSegments
        offlineFiles={message.offlineAttachments}
        messageId={getMessageId(message)}
        textMenu={mixedMedia ? bodyText : undefined}
        segments={segments}
        highlightQuery={highlightQuery}
        onOpenImage={onOpenImage}
        trailing={endsInText ? timestamp : undefined}
      />
      {!endsInText && timestamp}
    </div>
  );

  return (
    <div
      data-testid={presentation.testId}
      data-message-kind={presentation.kind}
      id={presentation.domId}
      className={cn(
        // Wider than the old 85/75 split: a long paragraph used to stop well short of the pane and
        // leave a column of unused paper down the right-hand side.
        "group flex max-w-[92%] items-start gap-2 sm:max-w-[88%]",
        isGroupContinued ? "mt-0.5" : "mt-2.5",
        isSelf ? "ml-auto flex-row-reverse" : "mr-auto"
      )}
    >
      {isGroupContinued ? (
        // A spacer, not a hover-revealed clock: the clock is in the bubble now, and the column has
        // to stay reserved so a continued row lines up with the first row of its run.
        <div className="w-8 flex-shrink-0" aria-hidden />
      ) : senderProfile ? (
        <a
          href={senderProfile}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="message-sender-profile"
          title={"打开 " + senderName + " 的微博主页"}
          aria-label={"打开 " + senderName + " 的微博主页"}
          className="mt-0.5 inline-flex shrink-0 self-start rounded-full outline-none hover:opacity-85 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <WeiboAvatar src={avatarSrc} name={avatarName} size="sm" />
        </a>
      ) : (
        <WeiboAvatar src={avatarSrc} name={avatarName} size="sm" className="mt-0.5" />
      )}

      <div className="flex min-w-0 flex-col">
        {!isSelf && !isGroupContinued && (
          <div className="mb-0.5 flex items-center gap-1.5 px-1">
            <span className="text-xs font-semibold text-foreground">{senderName}</span>
          </div>
        )}

        <div className={recalled ? "flex min-w-0 items-center gap-1.5" : "contents"}>
          {mixedMedia ? (
            <TextActionMenu trigger={bubble} text="">
              {onToggleFavorite && !recalled && <ContextMenu.Item className={menuItemStyle} onClick={() => onToggleFavorite(message)}>
                {favorited ? "取消收藏" : "收藏消息"}
              </ContextMenu.Item>}
            </TextActionMenu>
          ) : <TextActionMenu trigger={bubble} text={bodyText}>
            {!bodyText && !recalled && <ContextMenu.Item className={menuItemStyle} onClick={() => onReply(message)}>引用回复</ContextMenu.Item>}
            {onToggleFavorite && !recalled && <ContextMenu.Item className={menuItemStyle} onClick={() => onToggleFavorite(message)}>
              {favorited ? "取消收藏" : "收藏消息"}
            </ContextMenu.Item>}
          </TextActionMenu>}
          {recalled && <span className="shrink-0 text-2xs text-muted-foreground">已撤回</span>}
        </div>
        {message.quote && <button type="button" data-slot="message-quote" title="定位原消息"
          onClick={event => onOpenQuote(message, event.detail === 0 ? event.currentTarget : undefined)}
          className="mt-1 max-w-sm cursor-pointer rounded-md border-l-2 border-border bg-muted px-2 py-1 text-left text-xs text-muted-foreground hover:border-primary hover:text-foreground focus-visible:outline-ring">
          <span className="line-clamp-2">{message.quote.sender && message.quote.sender + "："}<MessagePreviewText text={message.quote.text} /></span>
        </button>}
        {quoteFeedback}
        {!!message.reactions?.length && <MessageReactions reactions={message.reactions}
          onLike={onLike && !recalled ? toggleLike : undefined} busy={busy} />}
        {likeError && <span role="alert" className="text-xs text-destructive">{likeError}</span>}
      </div>
      {!recalled && <div className={cn("flex shrink-0 self-center items-center gap-0.5 text-muted-foreground",
        favorited ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100")}>
        {onToggleFavorite && <Button type="button" variant="ghost" size="icon-xs"
          data-testid="message-favorite-toggle" title={favorited ? "取消收藏" : "收藏消息"}
          aria-label={favorited ? "取消收藏" : "收藏消息"} aria-pressed={favorited}
          onClick={() => onToggleFavorite(message)}
          className={favorited ? "text-warning hover:bg-warning/10 hover:text-warning" : undefined}>
          <Star className={favorited ? "fill-current" : undefined} />
        </Button>}
        <Button type="button" variant="ghost" size="icon-xs" title="引用回复" aria-label="引用回复" onClick={() => onReply(message)}><Reply /></Button>
        {onLike && <Button type="button" variant="ghost" size="icon-xs" title={liked ? "取消点赞" : "点赞"}
          aria-label={liked ? "取消点赞" : "点赞"} aria-pressed={liked} disabled={busy} onClick={toggleLike}><ThumbsUp /></Button>}
      </div>}
    </div>
  );
}, (previous, next) =>
  previous.message === next.message && previous.quoteFeedback === next.quoteFeedback &&
  previous.onReply === next.onReply && previous.onLike === next.onLike && previous.onOpenQuote === next.onOpenQuote &&
  previous.highlightQuery === next.highlightQuery &&
  previous.onOpenImage === next.onOpenImage &&
  previous.knownMentionNames === next.knownMentionNames &&
  previous.currentUser?.name === next.currentUser?.name &&
  previous.currentUser?.screen_name === next.currentUser?.screen_name &&
  previous.currentUser?.avatar === next.currentUser?.avatar &&
  previous.favorited === next.favorited &&
  previous.onToggleFavorite === next.onToggleFavorite &&
  isSamePresentation(previous.presentation, next.presentation));
