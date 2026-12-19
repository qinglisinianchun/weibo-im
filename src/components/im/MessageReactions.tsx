"use client";

import { useState } from "react";
import { getWeiboEmotionUrl } from "@/domain/im/weibo-emotions";
import { cn } from "@/lib/utils";
import type { WeiboReaction } from "@/types/im";

type Actions = { onLike?: () => void; busy?: boolean };

function Reaction({ name, count, selected, onLike, busy }: WeiboReaction & Actions) {
  const url = getWeiboEmotionUrl(name);
  const [imageFailed, setImageFailed] = useState(false);
  const contents = <>
      {url && !imageFailed ? (
        // eslint-disable-next-line @next/next/no-img-element -- official public expression via the image proxy.
        <img
          src={`/api/avatar?url=${encodeURIComponent(url)}`}
          alt={name}
          width={16}
          height={16}
          loading="lazy"
          onError={() => setImageFailed(true)}
        />
      ) : <span>{name}</span>}
      <span>{count}</span>
    </>;
  const style = cn("inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-xs tabular-nums",
    selected ? "border-primary/40 bg-accent text-accent-foreground" : "border-border bg-secondary text-secondary-foreground");
  return (
    <li aria-label={`${name} × ${count}`}>
      {name === "good" && onLike
        ? <button className={style} type="button" aria-label={selected ? "取消我的赞" : "我也赞"} aria-pressed={Boolean(selected)} disabled={busy} onClick={onLike}>{contents}</button>
        : <span className={style}>{contents}</span>}
    </li>
  );
}

export function MessageReactions({ reactions, ...actions }: { reactions: WeiboReaction[] } & Actions) {
  return (
    <ul aria-label="表情回应" data-slot="message-reactions" className="mt-1 flex flex-wrap gap-1">
      {reactions.map(reaction => <Reaction key={reaction.name} {...reaction} {...actions} />)}
    </ul>
  );
}
