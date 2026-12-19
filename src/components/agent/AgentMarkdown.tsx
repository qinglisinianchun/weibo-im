"use client";

import React from "react";
import { Streamdown, defaultRemarkPlugins, type Components } from "streamdown";
import { cn } from "@/lib/utils";
import type { ConversationKey } from "@/types/api";

/**
 * Markdown for agent output.
 *
 * The transcript arrives token by token, so a plain `react-markdown` would re-parse a document
 * whose last fence, emphasis or table row is still half-written and flicker between readings.
 * Streamdown is built for that case: it splits the text into blocks and repairs the trailing
 * incomplete construct (`remend`) before rendering, and it ships the sanitising rehype pipeline
 * that text produced by an agent needs.
 *
 * Only agent-authored text goes through here. What the user typed stays literal text — a prompt
 * is not a document, and parsing it would silently swallow `*`, `_` and `#`.
 */

interface AgentMarkdownProps {
  content: string;
  /** `thinking` runs one step smaller and muted, matching the collapsed reasoning block. */
  variant?: "message" | "thinking";
  className?: string;
  onOpenMessage?: OpenAgentMessage;
}

export type OpenAgentMessage = (key: ConversationKey, messageId: string) => void;

/** The subset of mdast this file walks; pulling in `@types/mdast` for two fields is not worth it. */
interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  url?: string;
}

const BLOCK_CONTAINERS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);
const MESSAGE_LINK_PATTERN = /^(?:weibo-im:\/\/message\/|#weibo-im-message\/)(group|dm):([0-9]{1,32})\/([0-9]{1,32})$/;

function messageReference(url: string) {
  const match = MESSAGE_LINK_PATTERN.exec(url);
  if (!match) return null;
  const key: ConversationKey = match[1] === "group" ? `group:${match[2]}` : `dm:${match[2]}`;
  return { key, messageId: match[3] };
}

/**
 * Renders raw HTML as literal text instead of parsing it.
 *
 * Streamdown's default pipeline does parse raw HTML (`rehype-raw`) and then sanitises it
 * (`rehype-sanitize` + `rehype-harden`), which is safe — `<script>` is dropped, `on*` and
 * `style` attributes are stripped — but it is also lossy: an unknown element is removed along
 * with everything it carried in attributes. Agent replies quote tags as prose (the server's own
 * `<weibo-im-context conversation="group:101" />` binding is echoed back verbatim), and silently
 * deleting them loses content the reader needs.
 *
 * Turning every raw-HTML node into text keeps that content visible, and removes the raw-HTML
 * attack surface entirely rather than relying on the sanitiser to stay exhaustive. Fenced and
 * inline code are separate mdast nodes, so they are untouched and still show real markup.
 */
function remarkLiteralHtml() {
  return (tree: MarkdownNode) => {
    const walk = (node: MarkdownNode) => {
      if (node.type === "link" && node.url) {
        const source = messageReference(node.url);
        if (source) node.url = `#weibo-im-message/${source.key}/${source.messageId}`;
      }
      if (!node.children) {
        return;
      }
      const blockLevel = BLOCK_CONTAINERS.has(node.type);
      node.children = node.children.map((child) => {
        if (child.type !== "html") {
          walk(child);
          return child;
        }
        const text: MarkdownNode = { type: "text", value: child.value ?? "" };
        // A block-level `html` node stands where a paragraph would; keeping it bare would drop
        // it out of the block rhythm the wrapper's spacing is built on.
        return blockLevel ? { type: "paragraph", children: [text] } : text;
      });
    };
    walk(tree);
  };
}

const markdownComponents: Components = {
  // Streamdown paints `**bold**` as `<span class="font-semibold">`, which reads as plain text to
  // assistive tech. The element is restored; every other renderer is left as the package ships.
  // Only `className` and `children` are forwarded: the rest of what Streamdown hands a renderer
  // is its own hast bookkeeping, and `strong` carries no Markdown attributes of its own.
  strong: function AgentMarkdownStrong({ className, children }) {
    return <strong className={cn("font-semibold", className)}>{children}</strong>;
  },
};

// `remarkPlugins` replaces Streamdown's own list rather than extending it, so GFM (tables, task
// lists, strikethrough) has to be carried over explicitly.
const remarkPlugins = [...Object.values(defaultRemarkPlugins), remarkLiteralHtml];

export function AgentMarkdown({ content, variant = "message", className, onOpenMessage }: AgentMarkdownProps) {
  const components = React.useMemo<Components>(() => {
    if (!onOpenMessage) return markdownComponents;
    return {
      ...markdownComponents,
      a: function AgentAnswerLink({ href, children }) {
        const source = typeof href === "string" ? messageReference(href) : null;
        if (source) {
          return (
            <button
              type="button"
              className="font-medium text-primary underline-offset-3 hover:underline focus-visible:outline-ring"
              onClick={() => onOpenMessage(source.key, source.messageId)}
            >
              {children}
            </button>
          );
        }
        return <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-3">{children}</a>;
      },
    };
  }, [onOpenMessage]);
  return (
    // The typographic scale lives in `globals.css` under `[data-agent-markdown]`: Streamdown's
    // own classes are written for a full-width page, and retuning them in one place beats
    // re-implementing a dozen renderers through the `components` prop.
    <div data-agent-markdown={variant} className={cn("min-w-0", className)}>
      <Streamdown
        components={components}
        remarkPlugins={remarkPlugins}
        // A sidebar this narrow has no room for copy / download / fullscreen affordances, and the
        // syntax highlighter is an optional plugin we deliberately do not install.
        controls={false}
        lineNumbers={false}
        // Link safety would render every link as a button behind an English confirmation modal.
        // The plain anchor Streamdown falls back to already opens with
        // `target="_blank" rel="noopener noreferrer"`, and unsafe URL schemes never reach it.
        linkSafety={{ enabled: false }}
        codeBlockMaxHeight={220}
        // A table renders in full and the reader scrolls the transcript instead (S-45). Streamdown
        // caps it at 300px by default and writes the cap as an inline `max-height`, so this is the
        // only way to lift it; `globals.css` neutralises the inline value as well, because
        // Streamdown still emits one for any value it does not recognise as "no cap".
        tableMaxHeight="none"
      >
        {content}
      </Streamdown>
    </div>
  );
}
