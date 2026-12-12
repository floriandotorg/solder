import { parse } from "../lang/parser";
import { stdModules } from ".";

export type DocMember = { module: string; name: string; kind: "fn" | "const" | "struct"; signature: string; summary: string; doc: string };

export type DocModule = { name: string; summary: string; doc: string; members: DocMember[] };

const docLines = (lines: string[], end: number, marker: string): string[] => {
  const collected: string[] = [];
  for (let n = end - 1; n >= 0; --n) {
    const line = lines[n]?.trim() ?? "";
    if (!line.startsWith(marker)) {
      break;
    }
    collected.unshift(line.slice(marker.length).replace(/^ /, ""));
  }
  return collected;
};

export const summaryOf = (doc: string): string => {
  const paragraph = doc.split(/\n\s*\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
  const sentence = /^(.*?[.!?])(\s|$)/.exec(paragraph)?.[1];
  return sentence ?? paragraph;
};

const fnHeader = (source: string, from: number): string => {
  let depth = 0;
  for (let n = from; n < source.length; ++n) {
    const ch = source[n];
    if (ch === "(") {
      ++depth;
    } else if (ch === ")") {
      --depth;
    } else if (depth === 0 && (ch === "{" || (ch === "=" && source[n + 1] !== "=" && source[n + 1] !== ">"))) {
      return source.slice(from, n).replace(/\s+/g, " ").trim();
    }
  }
  return source.slice(from).trim();
};

const offsetOfLine = (source: string, line: number): number => {
  let offset = 0;
  for (let n = 1; n < line; ++n) {
    offset = source.indexOf("\n", offset) + 1;
  }
  return offset;
};

const moduleDoc = (name: string, source: string): DocModule => {
  const lines = source.split("\n");
  const moduleLines: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("//!")) {
      break;
    }
    moduleLines.push(line.slice(3).replace(/^ /, ""));
  }
  const members: DocMember[] = [];
  const items = parse(source, `std/${name}.solder`).items.flatMap((item) => (item.k === "impl" ? item.fns.map((fn) => ({ ...fn, name: `${item.name}.${fn.name}` })) : [item]));
  for (const item of items) {
    if (item.k !== "fn" && item.k !== "const" && item.k !== "struct") {
      continue;
    }
    const doc = docLines(lines, item.span.line - 1, "///").join("\n").trim();
    if (!doc) {
      continue;
    }
    const lineText = lines[item.span.line - 1] ?? "";
    const signature = item.k === "fn" ? fnHeader(source, offsetOfLine(source, item.span.line) + lineText.indexOf("fn")) : item.k === "struct" ? `struct ${item.name} { ${item.fields.map((f) => f.name).join(", ")} }` : lineText.trim();
    members.push({ module: name, name: item.name, kind: item.k === "struct" ? "struct" : item.k, signature, summary: summaryOf(doc), doc });
  }
  const doc = moduleLines.join("\n").trim();
  return { name, summary: summaryOf(doc), doc, members };
};

let cached: DocModule[] | undefined;

export const stdCatalog = (): DocModule[] => {
  cached ??= Object.entries(stdModules)
    .map(([name, source]) => moduleDoc(name, source))
    .sort((a, b) => a.name.localeCompare(b.name));
  return cached;
};

export const codeBlocks = (doc: string): string[] => [...doc.matchAll(/```solder\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
