"use client";

import { useRef, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { ChevronLeft, ChevronRight, Smile } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getWeiboEmotionUrl, weiboEmotionGroups, weiboEmotionNames } from "@/domain/im/weibo-emotions";

const groupsPerPage = 5;
const pageSize = 32;

export function ComposerEmotions({ onSelect, disabled }: {
  onSelect: (token: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [groupIndex, setGroupIndex] = useState(0);
  const [page, setPage] = useState(0);
  const selected = useRef(false);
  const term = query.trim().replace(/^\[|\]$/g, "").toLowerCase();
  const groupPageStart = groupIndex - groupIndex % groupsPerPage;
  const group = weiboEmotionGroups[groupIndex];
  const matches = term
    ? weiboEmotionNames.filter(name => name.toLowerCase().includes(term))
    : group.emotions.map(emotion => emotion.label);
  const pageCount = Math.ceil(matches.length / pageSize);

  function choose(name: string) {
    selected.current = true;
    setOpen(false);
    onSelect(`[${name}]`);
  }

  function selectGroup(index: number) {
    setGroupIndex(index);
    setPage(0);
  }

  return (
    <Popover.Root open={open} onOpenChange={next => {
      if (next) {
        selected.current = false;
        setQuery("");
        selectGroup(0);
      }
      setOpen(next);
    }}>
      <Popover.Trigger type="button" aria-label="表情" title="表情" disabled={disabled}
        className={buttonVariants({ variant: "ghost", size: "icon-sm" })}>
        <Smile />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" align="start" sideOffset={6} className="z-50">
          <Popover.Popup aria-label="选择表情" finalFocus={() => !selected.current}
            className="flex max-h-(--available-height) w-96 max-w-(--available-width) flex-col gap-2 rounded-xl border border-border bg-popover p-2 text-popover-foreground shadow-lg">
            <Input aria-label="搜索表情" placeholder="搜索表情" value={query} onChange={event => {
              setQuery(event.target.value);
              setPage(0);
            }} onKeyDown={event => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                event.preventDefault();
                if (matches[page * pageSize]) choose(matches[page * pageSize]);
              }
            }} />
            {!term && (
              <div role="group" aria-label="表情分组" className="flex items-center gap-1 border-b border-border pb-1">
                <div className="flex min-w-0 flex-1 flex-wrap items-center">
                  {weiboEmotionGroups.slice(groupPageStart, groupPageStart + groupsPerPage).map((item, offset) => (
                    <Button key={item.name} type="button" variant="ghost" size="xs" aria-pressed={item === group}
                      className="px-1.5 aria-pressed:bg-accent aria-pressed:text-accent-foreground"
                      onClick={() => selectGroup(groupPageStart + offset)}>
                      {item.name}
                    </Button>
                  ))}
                </div>
                <Button type="button" variant="ghost" size="icon-xs" aria-label="上一页分组" disabled={groupPageStart === 0}
                  onClick={() => selectGroup(groupPageStart - groupsPerPage)}>
                  <ChevronLeft />
                </Button>
                <Button type="button" variant="ghost" size="icon-xs" aria-label="下一页分组"
                  disabled={groupPageStart + groupsPerPage >= weiboEmotionGroups.length}
                  onClick={() => selectGroup(groupPageStart + groupsPerPage)}>
                  <ChevronRight />
                </Button>
              </div>
            )}
            {matches.length === 0 ? (
              <p role="status" className="py-6 text-center text-sm text-muted-foreground">没有找到表情</p>
            ) : (
              <div className="grid min-h-0 grid-cols-8 gap-0.5 overflow-y-auto">
                {matches.slice(page * pageSize, (page + 1) * pageSize).map(name => {
                  const token = `[${name}]`;
                  const url = getWeiboEmotionUrl(name)!;
                  return (
                    <button type="button" key={name} aria-label={token} title={token} onClick={() => choose(name)}
                      className="grid aspect-square place-items-center rounded-md hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring">
                      {/* eslint-disable-next-line @next/next/no-img-element -- same CDN proxy as inline message emotions */}
                      <img src={`/api/avatar?url=${encodeURIComponent(url)}`} alt={name}
                        loading="lazy" decoding="async" className="size-6 object-contain text-2xs" />
                    </button>
                  );
                })}
              </div>
            )}
            {pageCount > 1 && (
              <div className="flex items-center justify-between border-t border-border pt-1">
                <Button type="button" variant="ghost" size="icon-xs" aria-label="上一页表情" disabled={!page} onClick={() => setPage(page - 1)}>
                  <ChevronLeft />
                </Button>
                <span aria-live="polite" className="font-mono text-xs text-muted-foreground">{page + 1} / {pageCount}</span>
                <Button type="button" variant="ghost" size="icon-xs" aria-label="下一页表情" disabled={page + 1 >= pageCount} onClick={() => setPage(page + 1)}>
                  <ChevronRight />
                </Button>
              </div>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
