"use client";

import { createContext } from "react";

export const DownloadScope = createContext("");

type SavedFile = { filename: string; byteLength: number; selected?: boolean };
type DownloadUpdate =
  | { state: "downloading" }
  | { state: "idle" }
  | { state: "saved"; file: SavedFile }
  | { state: "failed"; error: string };
type Listener = (update: DownloadUpdate) => void;

// Only in-flight work outlives its views. A later mount must check the file on disk again.
const pending = new Set<string>();
const listeners = new Map<string, Set<Listener>>();

export function observeDownload(key: string, listener: Listener) {
  const observers = listeners.get(key) ?? new Set<Listener>();
  listeners.set(key, observers);
  observers.add(listener);
  if (pending.has(key)) listener({ state: "downloading" });
  return () => {
    observers.delete(listener);
    if (!observers.size) listeners.delete(key);
  };
}

export async function startDownload(key: string, save: () => Promise<SavedFile | null>) {
  if (pending.has(key)) return;
  pending.add(key);
  listeners.get(key)?.forEach(notify => notify({ state: "downloading" }));
  let result: DownloadUpdate;
  try {
    const file = await save();
    result = file ? { state: "saved", file } : { state: "idle" };
  } catch (cause) {
    result = { state: "failed", error: cause instanceof Error ? cause.message : "文件下载失败，请稍后重试" };
  }
  pending.delete(key);
  listeners.get(key)?.forEach(notify => notify(result));
}
