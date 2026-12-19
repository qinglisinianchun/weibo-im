import { describe, expect, it } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentMarkdown } from "@/components/agent/AgentMarkdown";

/**
 * Agent output is not trusted content: it is whatever a local ACP adapter chose to emit, which
 * in turn may be repeating text it read out of a Weibo conversation. These tests pin down what
 * `AgentMarkdown` is allowed to put in the DOM, so a Streamdown upgrade that loosens its
 * sanitising pipeline fails here rather than in a user's desktop window.
 *
 * They render through `react-dom/server`, which produces exactly the markup React would commit
 * to the DOM — no browser needed. `tests/e2e/agent-panel.spec.ts` covers the same payload in a
 * real page and additionally asserts that nothing executed.
 */

function render(markdown: string): string {
  return renderToStaticMarkup(React.createElement(AgentMarkdown, { content: markdown }));
}

describe("AgentMarkdown rendering", () => {
  it("renders the Markdown constructs the transcript relies on", () => {
    const html = render(
      [
        "## 小结",
        "",
        "有 **两点** 需要确认，命令是 `weibo-im messages`：",
        "",
        "- 报名表",
        "- 场地押金",
        "",
        "```bash",
        "weibo-im messages --limit 200",
        "```",
        "",
        "| 话题 | 消息数 |",
        "| --- | --- |",
        "| 线下活动 | 128 |",
        "",
        "> 先发报名表。",
        "",
        "见 [说明](https://example.com/activity)。",
      ].join("\n")
    );

    expect(html).toContain("<h2");
    expect(html).toContain("<li");
    expect(html).toContain("<pre");
    expect(html).toContain("<table");
    expect(html).toContain("<blockquote");
    // Emphasis keeps its element rather than collapsing into a styled span.
    expect(html).toContain("<strong");
    expect(html).toContain("两点</strong>");
    // The syntax characters are consumed by the parser, never shown literally.
    expect(html).not.toContain("**");
    expect(html).not.toContain("## 小结");
  });

  it("opens links in a new context and never leaks the referrer", () => {
    const html = render("见 [说明](https://example.com/activity)。");

    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('href="https://example.com/activity"');
  });

  it("keeps code fences literal instead of parsing what is inside them", () => {
    const html = render(["```html", '<div class="x">kept</div>', "```"].join("\n"));

    expect(html).toContain("&lt;div class=&quot;x&quot;&gt;kept&lt;/div&gt;");
    expect(html).not.toContain('<div class="x">kept</div>');
  });
});

describe("AgentMarkdown safety", () => {
  it("never emits executable markup for raw HTML", () => {
    const html = render(
      [
        "<script>window.agentXssExecuted = true;</script>",
        "",
        '<img src="x" onerror="window.agentXssExecuted = true">',
        "",
        "<iframe src=\"https://evil.example.com\"></iframe>",
        "",
        "<svg onload=alert(1)></svg>",
        "",
        '<div onclick="window.agentXssExecuted = true">块</div>',
        "",
        '<p style="position:fixed;inset:0">覆盖层</p>',
      ].join("\n")
    );

    // Raw HTML is turned into text before it can ever become an element.
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<iframe/i);
    expect(html).not.toMatch(/<svg/i);
    expect(html).not.toMatch(/<img/i);
    // No real tag carries an event handler; the ones below only survive as escaped text.
    expect(html).not.toMatch(/<[a-z]+[^>]*\son[a-z]+=/i);
    // The payload is still readable as text, so nothing the agent said silently disappears.
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("onerror=");
    expect(html).toContain("覆盖层");
  });

  it("blocks dangerous URL schemes in Markdown links", () => {
    const html = render(
      [
        "[a](javascript:alert(1))",
        "",
        "[b](JaVaScRiPt:alert(1))",
        "",
        "[c](vbscript:msgbox(1))",
        "",
        "[d](data:text/html;base64,PHNjcmlwdD4=)",
      ].join("\n")
    );

    expect(html).not.toMatch(/href="\s*javascript:/i);
    expect(html).not.toMatch(/href="\s*vbscript:/i);
    expect(html).not.toMatch(/href="\s*data:/i);
    // Each one degrades to an inert marker rather than silently vanishing.
    expect(html.match(/\[blocked\]/g)).toHaveLength(4);
  });

  it("keeps an element the sanitiser would otherwise delete along with its attributes", () => {
    // The server injects this tag into every prompt; adapters echo it back. Parsing it as HTML
    // would drop the element and take the conversation binding with it.
    const html = render('echo: <weibo-im-context conversation="group:101" kind="group" />');

    expect(html).toContain("group:101");
    expect(html).toContain("weibo-im-context");
  });
});
