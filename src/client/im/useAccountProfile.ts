"use client";

import { useEffect, useState } from "react";
import type { AccountProfileResponse } from "@/types/api";

export function useAccountProfile(accountId: string) {
  const [result, setResult] = useState<AccountProfileResponse | null>(null);

  // Drop the previous identity before React commits a frame for the new account.
  if (result && result.accountId !== accountId) {
    setResult(null);
  }

  useEffect(() => {
    if (!accountId) return;
    const aborter = new AbortController();
    void fetch("/api/weibo/profile", { signal: aborter.signal, cache: "no-store" })
      .then(response => response.ok ? response.json() as Promise<AccountProfileResponse> : null)
      .then(payload => {
        if (!aborter.signal.aborted && payload?.ok && payload.accountId === accountId) {
          setResult(payload);
        }
      })
      .catch(() => {
        // Conversations remain usable when profile lookup is unavailable.
      });
    return () => aborter.abort();
  }, [accountId]);

  return result?.accountId === accountId ? result.profile : null;
}
