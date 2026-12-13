import { renderToString } from "katex";
import { escapeHtml, renderMarkdown } from "./markdown";

const code = /^```[^\n]*\n[\s\S]*?(?:^```[ \t]*$|(?![\s\S]))|`[^`\n]+`/;
const displayMath = /\$\$[^`]+?\$\$|\\\[[^`]+?\\\]/;
const inlineMath = /\\\([^`\n]+?\\\)|(?<!\$)\$(?![\s$])(?:\\.|[^`$\\\n])+?(?<!\s)\$(?![\d$])/;
const codeOrFormula = new RegExp([code, /\\\$/, displayMath, inlineMath].map((pattern) => pattern.source).join("|"), "gm");

const renderFormula = (source: string): string => {
  const displayMode = source.startsWith("$$") || source.startsWith("\\[");
  const width = source.startsWith("$") && !displayMode ? 1 : 2;
  try {
    return renderToString(source.slice(width, -width), { displayMode, trust: false, maxSize: 10 });
  } catch {
    return escapeHtml(source);
  }
};

export const renderAgentMarkdown = (markdown: string): string => {
  const formulas: string[] = [];
  const text = markdown.replaceAll("\0", "�").replace(codeOrFormula, (source) => {
    if (source.startsWith("`") || source === "\\$") {
      return source;
    }
    formulas.push(renderFormula(source));
    return `\0${formulas.length - 1}\0`;
  });
  return renderMarkdown(text).replace(/\0(\d+)\0/g, (_, index: string) => formulas[Number(index)] ?? "");
};
