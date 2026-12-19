import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/**
 * The one place a wire timestamp becomes a `Date`.
 *
 * Upstream spells a time three ways — unix seconds, unix milliseconds, and a date string — and the
 * dense layout now needs three different renderings of the same instant (clock, day label, day
 * key). Parsing once here is what keeps those three from drifting apart. Returns `null` for
 * anything unparseable, so a caller can decide whether to echo the raw value or say nothing.
 */
export function parseTimeInput(timeInput?: number | string): Date | null {
  if (!timeInput) return null;
  let date: Date;

  if (typeof timeInput === "number") {
    date = new Date(timeInput > 1e11 ? timeInput : timeInput * 1000);
  } else if (!isNaN(Number(timeInput)) && !timeInput.includes(":") && !timeInput.includes("-") && !timeInput.includes("/")) {
    const num = Number(timeInput);
    date = new Date(num > 1e11 ? num : num * 1000);
  } else {
    date = new Date(timeInput);
  }

  return isNaN(date.getTime()) ? null : date;
}

function daysAgo(date: Date, now: Date): number {
  // Compare local calendar dates even across DST and year boundaries.
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return (day(now) - day(date)) / 86_400_000;
}

function clockTime(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function monthDay(date: Date): string {
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function historyDay(date: Date, now: Date): string {
  const distance = daysAgo(date, now);
  if (distance === 0) return "今天";
  if (distance === 1) return "昨天";
  if (distance === 2) return "星期" + "日一二三四五六"[date.getDay()];
  return date.getFullYear() === now.getFullYear() ? monthDay(date) : `${date.getFullYear()}-${monthDay(date)}`;
}

export function formatSmartTime(timeInput?: number | string): string {
  const date = parseTimeInput(timeInput);
  if (!date) return timeInput ? String(timeInput) : "";
  const now = new Date();
  const label = historyDay(date, now);
  if (label === "今天") return clockTime(date);
  if (label === "昨天") return label + clockTime(date);
  if (date.getFullYear() !== now.getFullYear() && daysAgo(date, now) !== 2) return label;
  return `${label} ${clockTime(date)}`;
}

export function formatConversationTime(timeInput?: number | string): string {
  const date = parseTimeInput(timeInput);
  if (!date) return timeInput ? String(timeInput) : "";
  const now = new Date();
  const distance = daysAgo(date, now);
  if (distance === 0) return clockTime(date);
  if (distance === 1) return "昨天";
  return date.getFullYear() === now.getFullYear()
    ? monthDay(date)
    : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

/**
 * The local calendar day a timestamp falls on, `2026-09-17`.
 *
 * Grouping compares these strings rather than raw offsets: "the same day" is a local-calendar
 * question, so two messages 30 seconds apart across midnight have to land in different groups.
 * Empty string for an unparseable value — an unknown day never equals another unknown day, which
 * is what keeps a timestamp-less row from silently joining the run above it.
 */
export function dayKeyOf(timeInput?: number | string): string {
  const date = parseTimeInput(timeInput);
  if (!date) return "";
  return (
    String(date.getFullYear()) +
    "-" +
    String(date.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(date.getDate()).padStart(2, "0")
  );
}

export function formatDayLabel(timeInput?: number | string): string {
  const date = parseTimeInput(timeInput);
  return date ? historyDay(date, new Date()) : "";
}
