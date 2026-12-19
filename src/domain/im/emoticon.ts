/**
 * Inline emoticons encoded by the Weibo IM API.
 *
 * With `convert_emoji=1`, the upstream body still contains tokens such as
 * `[/ee809b.png]`. The official web IM turns every token matching this shape into an image from
 * the expression CDN, keeping the surrounding text in the same paragraph.
 */

import { getWeiboEmotionUrl } from "./weibo-emotions";

const WEIBO_EMOTICON_BASE_URL =
  "https://img.t.sinajs.cn/t4/appstyle/expression/emimage/";

const INLINE_TOKEN = /\[\/([0-9a-z]+\.png)\]|\[([^\[\]\s/]+)\]|https?:\/\/[^\s<>"'【】「」（），。！？；、\[\]]+|(?<![A-Za-z0-9_.%+@-])@([\p{L}\p{M}\d_·-]+)/giu;

export type MessageTextRun =
  | { kind: "text"; text: string }
  | { kind: "link"; text: string; url: string; label?: string }
  | { kind: "emoticon"; marker: string; url: string };

/** Splits the body without changing the source text searched and copied by the reader. */
export function parseMessageTextRuns(text: string, knownNames: readonly string[] = []): MessageTextRun[] {
  const runs: MessageTextRun[] = [];
  let textStart = 0;

  for (const match of text.matchAll(INLINE_TOKEN)) {
    const [source, image, emotion, nickname] = match;
    let run: MessageTextRun;
    let consumed = source.length;
    if (image) {
      run = { kind: "emoticon", marker: source, url: WEIBO_EMOTICON_BASE_URL + image };
    } else if (emotion) {
      const url = getWeiboEmotionUrl(emotion);
      if (!url) continue;
      run = { kind: "emoticon", marker: source, url };
    } else if (nickname) {
      if (nickname === "全体成员" || nickname === "所有人") continue;
      // A nickname can run straight into a Chinese sentence. The pane supplies known names
      // longest first; an ASCII continuation remains part of a potentially longer handle.
      const name = knownNames.find(known => nickname.startsWith(known) &&
        (known.length === nickname.length || /^\p{Script=Han}/u.test(nickname.slice(known.length)))) ?? nickname;
      run = { kind: "link", text: "@" + name, url: "https://weibo.com/n/" + encodeURIComponent(name) };
      consumed = name.length + 1;
    } else {
      const url = source.replace(/[.,;:!?]+$/, "").replace(/\)+$/, (closing) => {
        const opens = source.split("(").length - 1;
        const closes = source.split(")").length - 1;
        return closing.slice(0, Math.max(0, closing.length - Math.max(0, closes - opens)));
      });
      if (!URL.canParse(url)) continue;
      run = { kind: "link", text: url, url };
      consumed = url.length;
    }
    const markerStart = match.index;
    if (markerStart > textStart) {
      runs.push({ kind: "text", text: text.slice(textStart, markerStart) });
    }

    runs.push(run);
    textStart = markerStart + consumed;
  }

  if (textStart < text.length) {
    runs.push({ kind: "text", text: text.slice(textStart) });
  }

  // Keeping an unrecognised body as one text run makes the fallback exact, including brackets,
  // slashes, newlines and spacing.
  return runs.length > 0 ? runs : [{ kind: "text", text }];
}

