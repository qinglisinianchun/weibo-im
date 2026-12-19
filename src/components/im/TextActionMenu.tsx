"use client";

import { ContextMenu } from "@base-ui/react/context-menu";
import { useRef, useState, type ReactElement, type ReactNode } from "react";
import { MessageActionMenu, menuItemStyle } from "./MessageActionMenu";

export function TextActionMenu({ trigger, text, children, label = "消息操作" }: {
  trigger: ReactElement; text?: string; children?: ReactNode; label?: string;
}) {
  const beforeContext = useRef<{ range: Range; text: string } | null | undefined>(undefined);
  const [selection, setSelection] = useState("");
  const [whole, setWhole] = useState("");
  const [link, setLink] = useState<HTMLAnchorElement | null>(null);
  const [error, setError] = useState("");
  function selectedRange(row: HTMLElement) {
    const current = window.getSelection();
    if (!current || current.isCollapsed || !current.rangeCount) return null;
    const range = current.getRangeAt(0);
    return row.contains(range.commonAncestorContainer) ? range : null;
  }
  function captureContext(row: HTMLElement, target: EventTarget, pointer: boolean) {
    const prior = beforeContext.current;
    beforeContext.current = undefined;
    // WebKit selects the word under a secondary click between mousedown and contextmenu.
    const current = window.getSelection();
    const existing = selectedRange(row);
    if (pointer && prior !== undefined) {
      if (existing) {
        current?.removeAllRanges();
        if (prior) current?.addRange(prior.range);
      }
      setSelection(prior?.text ?? "");
    } else {
      setSelection(existing ? current?.toString() ?? "" : "");
    }
    setWhole(text ?? row.innerText.trim());
    setLink(target instanceof Element ? target.closest<HTMLAnchorElement>('a[href][target="_blank"]') : null);
    setError("");
  }
  async function copy(value: string) {
    try { await navigator.clipboard.writeText(value); }
    catch { setError("复制失败，请选择消息文字后复制。"); }
  }
  return <>
    <MessageActionMenu label={label} trigger={trigger} triggerProps={{ tabIndex: 0, onMouseDownCapture: event => {
      if (event.button === 2 || (event.button === 0 && event.ctrlKey)) {
        const range = selectedRange(event.currentTarget);
        const atSelection = range && Array.from(range.getClientRects()).some(rect =>
          event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom);
        beforeContext.current = atSelection ? { range: range.cloneRange(), text: window.getSelection()?.toString() ?? "" } : null;
      } else beforeContext.current = undefined;
    }, onContextMenuCapture: event => captureContext(event.currentTarget, event.target, event.nativeEvent.isTrusted),
      onTouchStartCapture: event => captureContext(event.currentTarget, event.target, false) }}>
      {link && <>
        <ContextMenu.Item className={menuItemStyle} onClick={() => link.click()}>打开链接</ContextMenu.Item>
        <ContextMenu.Item className={menuItemStyle} onClick={() => void copy(link.href)}>复制链接地址</ContextMenu.Item>
      </>}
      {selection && <ContextMenu.Item className={menuItemStyle} onClick={() => void copy(selection)}>复制所选文字</ContextMenu.Item>}
      {whole && <ContextMenu.Item className={menuItemStyle} onClick={() => void copy(whole)}>复制消息文字</ContextMenu.Item>}
      {children}
    </MessageActionMenu>
    {error && <p role="alert" className="text-center text-xs text-destructive">{error}</p>}
  </>;
}
