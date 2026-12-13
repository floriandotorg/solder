import { highlightCode, type Highlighter } from "@lezer/highlight";
import type { Language } from "@codemirror/language";
import { ic10, solder, solderHighlighter } from "./languages";

export const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const inline = (text: string): string =>
  escapeHtml(text)
    .replace(/`([^`]+)`/g, (_, code: string) => `<code>${code}</code>`)
    .replace(/\*\*([^*]+)\*\*/g, (_, bold: string) => `<strong>${bold}</strong>`)
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, (_, lead: string, em: string) => `${lead}<em>${em}</em>`)
    .replace(/\[\[(read|write)\]\]/g, (_, kind: string) => `<span class="doc-badge doc-badge-${kind}">${kind}</span>`);

const highlightWith = (language: Language, code: string, highlighter: Highlighter = solderHighlighter): string => {
  let html = "";
  highlightCode(
    code,
    language.parser.parse(code),
    highlighter,
    (text, classes) => {
      html += classes ? `<span class="${classes}">${escapeHtml(text)}</span>` : escapeHtml(text);
    },
    () => {
      html += "\n";
    },
  );
  return html;
};

export const highlightSolder = (code: string, highlighter: Highlighter = solderHighlighter): string => highlightWith(solder, code, highlighter);

const codeBlock = (code: string, language: string): string => {
  const body = language === "solder" || language === "" ? highlightSolder(code) : language === "ic10" ? highlightWith(ic10, code) : escapeHtml(code);
  return `<pre class="doc-code"><code>${body}</code></pre>`;
};

export const renderMarkdown = (markdown: string): string => {
  const lines = markdown.split("\n");
  const html: string[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  const flushParagraph = (): void => {
    if (paragraph.length) {
      html.push(`<p>${inline(paragraph.join(" "))}</p>`);
      paragraph = [];
    }
  };
  const flushList = (): void => {
    if (list.length) {
      html.push(`<ul>${list.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`);
      list = [];
    }
  };
  for (let n = 0; n < lines.length; ++n) {
    const line = lines[n] ?? "";
    const fence = /^```(\w*)\s*$/.exec(line);
    if (fence) {
      flushParagraph();
      flushList();
      const code: string[] = [];
      for (++n; n < lines.length && !/^```\s*$/.test(lines[n] ?? ""); ++n) {
        code.push(lines[n] ?? "");
      }
      html.push(codeBlock(code.join("\n"), fence[1] ?? ""));
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      const level = Math.min(6, (heading[1]?.length ?? 1) + 2);
      html.push(`<h${level}>${inline(heading[2] ?? "")}</h${level}>`);
      continue;
    }
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (item) {
      flushParagraph();
      list.push(item[1] ?? "");
      continue;
    }
    if (line.trim() === "") {
      flushParagraph();
      flushList();
      continue;
    }
    if (list.length && /^\s+/.test(line)) {
      list[list.length - 1] += ` ${line.trim()}`;
      continue;
    }
    flushList();
    paragraph.push(line.trim());
  }
  flushParagraph();
  flushList();
  return html.join("\n");
};
