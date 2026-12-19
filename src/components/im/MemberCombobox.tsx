"use client";

import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { fetchMembers, syncMembers } from "@/client/im/transport";
import { cn } from "@/lib/utils";
import type { MemberChoice } from "@/types/im";

interface MemberComboboxProps {
  accountId: string | null;
  value: MemberChoice | null;
  onChange: (member: MemberChoice | null) => void;
  placeholder?: string;
  /** Becomes the input's data-testid; options are `${testId}-option`. */
  testId?: string;
  ariaLabel?: string;
  className?: string;
  inputClassName?: string;
  /**
   * Local candidates that own the list when it opens (e.g. pinned speakers first, then the
   * loaded window's speakers by occurrence count). Typing filters these in place; directory
   * suggestions fetched from the server are only appended after them while typing, so they
   * never displace the local order. Without this prop the list is the directory's own order.
   */
  quickMembers?: readonly MemberChoice[];
  /** Render `member.count` next to quick candidates that carry one. */
  showCounts?: boolean;
}

const SYNC_POLL_MS = 1500;
const SYNC_POLL_LIMIT = 40;

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Nickname-first speaker filter. Typing searches the persisted member directory (group rosters,
 * contacts and stored senders) with suggestion rows; picking one yields its Weibo UID.
 *
 * Focusing the input also sends a light directory check. The server only reads group rosters
 * once a day, so this normally returns immediately without upstream traffic; if it did start a
 * pass, the suggestion list is re-queried once that pass finishes.
 */
export function MemberCombobox({
  accountId,
  value,
  onChange,
  placeholder = "输入昵称搜索成员",
  testId,
  ariaLabel,
  className,
  inputClassName,
  quickMembers,
  showCounts = false,
}: MemberComboboxProps) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(value?.name ?? "");
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<MemberChoice[]>([]);
  const [total, setTotal] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [reloadToken, setReloadToken] = useState(0);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const requestSeq = useRef(0);

  const display = editing ? text : value?.name ?? "";
  const query = editing ? text.trim() : "";

  /**
   * What the list renders this frame.
   *
   * With `quickMembers`: no typing shows the quick order untouched; typing filters quick
   * candidates locally (nickname, UID, or their `initials`), then adds quick candidates the
   * server found only by pinyin initials (still in quick order, so pinned names and counts
   * survive), then directory-only suggestions from the server. Without `quickMembers` the
   * server's directory order is used as before (including pinyin-initial matches).
   */
  const shown = useMemo(() => {
    const local = quickMembers ?? [];
    const needle = query.toLowerCase();
    const localMatches = needle.length === 0
      ? local
      : local.filter((member) =>
          (member.name || "").toLowerCase().includes(needle) ||
          member.id.includes(needle) ||
          (member.initials || "").toLowerCase().includes(needle)
        );
    if (quickMembers === undefined) {
      return localMatches.length > 0 ? localMatches : options;
    }
    if (needle.length === 0) {
      return local;
    }
    const matchedIds = new Set(localMatches.map((member) => member.id));
    const quickById = new Map(local.map((member) => [member.id, member]));
    const serverQuickHits = new Set<string>();
    const extras: MemberChoice[] = [];
    for (const option of options) {
      if (matchedIds.has(option.id)) continue;
      if (quickById.has(option.id)) {
        serverQuickHits.add(option.id);
      } else {
        extras.push(option);
      }
    }
    return [
      ...localMatches,
      ...local.filter((member) => serverQuickHits.has(member.id)),
      ...extras,
    ];
  }, [quickMembers, query, options]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!accountId || !open) return;
    const controller = new AbortController();
    const sequence = ++requestSeq.current;
    const timer = window.setTimeout(() => {
      fetchMembers(accountId, query, { signal: controller.signal, limit: 30 })
        .then((response) => {
          if (controller.signal.aborted || sequence !== requestSeq.current) return;
          setOptions(response.members.map((member) => ({ id: member.id, name: member.name, avatar: member.avatar })));
          setTotal(response.total);
          setSyncing(response.syncing);
          setLoadError(null);
          setActiveIndex(0);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || sequence !== requestSeq.current) return;
          setLoadError(error instanceof Error ? error.message : "成员目录读取失败");
        });
    }, 160);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [accountId, open, query, reloadToken]);

  async function requestDirectoryRefresh(account: string) {
    let stillSyncing = true;
    try {
      const outcome = await syncMembers(account, "focus");
      stillSyncing = outcome.started || outcome.syncing;
      if (mountedRef.current && stillSyncing) setSyncing(true);
    } catch {
      return;
    }
    if (!stillSyncing) return;
    for (let poll = 0; poll < SYNC_POLL_LIMIT; poll += 1) {
      await sleep(SYNC_POLL_MS);
      if (!mountedRef.current) return;
      try {
        const status = await fetchMembers(account, "", { limit: 1 });
        if (!status.syncing) {
          if (mountedRef.current) {
            setSyncing(false);
            setReloadToken((token) => token + 1);
          }
          return;
        }
      } catch {
        if (mountedRef.current) setSyncing(false);
        return;
      }
    }
    if (mountedRef.current) setSyncing(false);
  }

  function choose(member: MemberChoice) {
    setEditing(false);
    setText(member.name);
    onChange(member);
    setOpen(false);
    inputRef.current?.focus();
  }

  function clear() {
    setEditing(false);
    setText("");
    onChange(null);
    setOpen(false);
    inputRef.current?.focus();
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      setActiveIndex((index) => Math.min(index + 1, Math.max(shown.length - 1, 0)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => Math.max(index - 1, 0));
    } else if (event.key === "Enter") {
      const target = shown[activeIndex];
      if (open && target) {
        event.preventDefault();
        choose(target);
      }
    } else if (event.key === "Escape" && open) {
      // First Escape closes the suggestion list; a second one reaches the surrounding dialog.
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }
  }

  return (
    <div className={cn("relative", className)}>
      <input
        ref={inputRef}
        data-testid={testId}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-label={ariaLabel ?? placeholder}
        value={display}
        placeholder={placeholder}
        onFocus={() => {
          setOpen(true);
          if (accountId) void requestDirectoryRefresh(accountId);
        }}
        onBlur={() => {
          window.setTimeout(() => setOpen(false), 140);
        }}
        onChange={(event) => {
          const next = event.target.value;
          setEditing(true);
          setText(next);
          if (value && next !== value.name) onChange(null);
          setOpen(true);
          setActiveIndex(0);
        }}
        onKeyDown={handleKeyDown}
        className={cn(
          "h-8 w-full rounded-md border border-input bg-card pr-7 pl-2.5 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50",
          inputClassName
        )}
      />
      {display.length > 0 && (
        <button
          type="button"
          aria-label="清除选择的成员"
          title="清除"
          tabIndex={-1}
          onMouseDown={(event) => event.preventDefault()}
          onClick={clear}
          className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-sm text-muted-foreground hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      )}
      {open && (
        <div
          id={listId}
          role="listbox"
          data-testid={testId ? `${testId}-list` : undefined}
          className="absolute right-0 z-50 mt-1 max-h-64 w-max min-w-full max-w-[min(30rem,calc(100vw-2rem))] overflow-y-auto rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          {shown.length === 0 && loadError ? (
            <div role="alert" className="px-2 py-1.5 text-2xs text-destructive">
              成员目录读取失败：{loadError}
            </div>
          ) : shown.length === 0 ? (
            <div className="px-2 py-1.5 text-2xs text-muted-foreground">
              {query.length > 0 ? "没有匹配的成员" : "成员目录为空，正在尝试刷新…"}
            </div>
          ) : (
            shown.map((member, index) => (
              <button
                key={member.id}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={index === activeIndex}
                data-testid={testId ? `${testId}-option` : undefined}
                data-member-id={member.id}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => choose(member)}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-sm",
                  index === activeIndex ? "bg-accent text-accent-foreground" : "hover:bg-muted"
                )}
              >
                <span className="min-w-0 flex-1 truncate" title={member.name || member.id}>{member.name || "用户 " + member.id}</span>
                {showCounts && member.count !== undefined && (
                  <span className="shrink-0 font-mono text-3xs whitespace-nowrap text-muted-foreground">{member.count} 条</span>
                )}
              </button>
            ))
          )}
          <div className="mt-1 flex items-center justify-between gap-2 border-t border-border px-2 pt-1 text-2xs text-muted-foreground">
            <span data-testid={testId ? `${testId}-total` : undefined}>共 {total} 人</span>
            {syncing && <span>正在刷新成员目录…</span>}
          </div>
        </div>
      )}
    </div>
  );
}
