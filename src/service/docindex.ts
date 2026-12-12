import { stdCatalog, type DocMember, type DocModule } from "../std/docs";
import { arrayFunctionDocs, arrayMethodDocs, builtinDocs } from "./builtins";
import { guides } from "./guides";

export type DocEntry = { id: string; section: "module" | "member" | "builtin" | "method" | "guide"; title: string; signature?: string; summary: string; markdown: string; module?: string };

const firstSentence = (text: string): string => /^(.*?[.!?])(\s|$)/.exec(text.replace(/\s+/g, " ").trim())?.[1] ?? text;

export const moduleId = (module: string): string => `std.${module}`;
export const memberId = (module: string, name: string): string => `std.${module}.${name}`;
export const builtinId = (name: string): string => `builtin.${name}`;
export const methodId = (name: string): string => `array.${name}`;
export const guideId = (name: string): string => `guide.${name}`;

const moduleEntry = (m: DocModule): DocEntry => ({ id: moduleId(m.name), section: "module", title: `std.${m.name}`, summary: m.summary, markdown: m.doc, module: m.name });

const memberEntry = (m: DocMember): DocEntry => ({ id: memberId(m.module, m.name), section: "member", title: `${m.module}.${m.name}`, signature: m.signature, summary: m.summary, markdown: m.doc, module: m.module });

let cached: Map<string, DocEntry> | undefined;

export const docIndex = (): Map<string, DocEntry> => {
  if (!cached) {
    const entries: DocEntry[] = [
      ...guides.map((g): DocEntry => ({ id: guideId(g.id), section: "guide", title: g.title, summary: g.summary, markdown: g.markdown })),
      ...[...builtinDocs, ...arrayFunctionDocs].map((b): DocEntry => ({ id: builtinId(b.name), section: "builtin", title: b.name, signature: b.signature, summary: firstSentence(b.doc.split("\n")[0] ?? ""), markdown: b.doc })),
      ...arrayMethodDocs.map((b): DocEntry => ({ id: methodId(b.name), section: "method", title: b.name === "index" ? "xs[i]" : `.${b.name}`, signature: b.signature, summary: firstSentence(b.doc.split("\n")[0] ?? ""), markdown: b.doc })),
      ...stdCatalog().flatMap((m) => [moduleEntry(m), ...m.members.map(memberEntry)]),
    ];
    cached = new Map(entries.map((e) => [e.id, e]));
  }
  return cached;
};

export const docEntry = (id: string): DocEntry | undefined => docIndex().get(id);

export const stdModuleNames = (): string[] => stdCatalog().map((m) => m.name);

export const moduleMembers = (module: string): DocMember[] => stdCatalog().find((m) => m.name === module)?.members ?? [];
