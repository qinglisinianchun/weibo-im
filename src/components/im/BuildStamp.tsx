"use client";

import React, { useEffect, useState } from "react";
import { version } from "../../../package.json";
import { buttonVariants } from "@/components/ui/button";
import type { HealthResponse } from "@/types/api";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { DiagnosticsDialog } from "./DiagnosticsDialog";

/**
 * Which build is this window actually running.
 *
 * Two copies of the app that look identical is not a hypothetical: an older bundle sitting in
 * /Applications kept answering on the fixed port, a whole review round was spent looking at it,
 * and nothing on screen could have revealed that. The stamp reads `/api/desktop/health`, so it
 * describes the server this window is talking to rather than whatever was compiled into the
 * page — which is the only version that can be wrong in a way worth catching.
 */

function formatStamp(iso: string | null | undefined): string | null {
  if (!iso) {
    return null;
  }
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) {
    return null;
  }
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

export function BuildStamp({ contactsErrorCode }: { contactsErrorCode?: string | null }) {
  const [health, setHealth] = useState<HealthResponse | null>(null);

  useEffect(() => {
    const aborter = new AbortController();
    fetch("/api/desktop/health", { signal: aborter.signal })
      .then((response) => (response.ok ? (response.json() as Promise<HealthResponse>) : null))
      .then((payload) => {
        if (payload?.service === "weibo-im-desktop") {
          setHealth(payload);
        }
      })
      .catch(() => {
        // A stamp is not worth an error state; an absent one already says "unknown build".
      });
    return () => {
      aborter.abort();
    };
  }, []);


  const packaged = health && health.revision !== "development";
  const shortRevision = packaged ? health.revision.slice(0, 7) : "dev";
  const builtAt = formatStamp(health?.builtAt);
  const commitAt = formatStamp(health?.commitAt);

  const summary = packaged
    ? [shortRevision, builtAt && `构建 ${builtAt}`].filter(Boolean).join(" · ")
    : "开发模式";

  const issue = new URL("https://github.com/someblue/weibo-im/issues/new");
  issue.searchParams.set("template", "bug_report.yml");
  const appVersion = health?.version ?? version;
  const details = [`Weibo IM ${appVersion}`];
  details.push(`Build: ${health?.buildId ?? "未知"}`, `Revision: ${health?.revision ?? "未知"}`,
    `系统: ${health?.system ?? "未知"}`, `CPU: ${health?.architecture ?? "未知"}`);
  if (contactsErrorCode && ["SESSION_EXPIRED", "SESSION_MISSING", "UPSTREAM_TIMEOUT", "PROTOCOL_ERROR", "UPSTREAM_BUSINESS_ERROR", "UPSTREAM_ERROR"].includes(contactsErrorCode)) {
    details.push(`Contacts: ${contactsErrorCode}`);
  }
  const diagnostics = details.join("\n");
  issue.searchParams.set("diagnostics", diagnostics);

  return <>
    {health ? <Tooltip>
      <TooltipTrigger
        render={
          <p
            data-testid="build-stamp"
            data-revision={health.revision}
            className="mr-auto self-center font-mono text-3xs text-muted-foreground select-text"
          />
        }
      >
        版本 {appVersion} · {summary}
      </TooltipTrigger>
      <TooltipContent side="top" className="font-mono text-3xs">
        <span className="flex flex-col gap-0.5">
          <span>commit {shortRevision}</span>
          {commitAt && <span>提交 {commitAt}</span>}
          {builtAt && <span>构建 {builtAt}</span>}
          <span>build {health.buildId}</span>
        </span>
      </TooltipContent>
    </Tooltip> : <span className="mr-auto self-center font-mono text-3xs text-muted-foreground">版本 {appVersion}</span>}
    <DiagnosticsDialog summary={diagnostics} />
    <a href={issue.href} target="_blank" rel="noopener noreferrer" className={buttonVariants({ size: "sm", variant: "ghost" })}>
      反馈问题 ↗
    </a>
  </>;
}
