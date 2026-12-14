import { stdCatalog, type DocMember, type DocModule } from "../std/docs";
import { arrayFunctionDocs, arrayMethodDocs, builtinDocs } from "./builtins";
import { deviceDocs, deviceId, deviceIndexId, enumDocs, enumId, type GameDeviceDoc, type GameEnumDoc } from "./gamedocs";
import { guides } from "./guides";
import { ic10Docs, ic10Id, ic10IndexId, type Ic10Doc } from "./ic10docs";

export { deviceId, deviceIndexId, enumId, ic10Id, ic10IndexId };

export type DocEntry = { id: string; section: "module" | "member" | "builtin" | "method" | "guide" | "enum" | "device" | "ic10"; title: string; signature?: string; summary: string; markdown: string; module?: string; keywords?: string; externalUrl?: string };

const firstSentence = (text: string): string => /^(.*?[.!?])(\s|$)/.exec(text.replace(/\s+/g, " ").trim())?.[1] ?? text;

export const moduleId = (module: string): string => `std.${module}`;
export const memberId = (module: string, name: string): string => `std.${module}.${name}`;
export const builtinId = (name: string): string => `builtin.${name}`;
export const methodId = (name: string): string => `array.${name}`;
export const guideId = (name: string): string => `guide.${name}`;

const moduleEntry = (m: DocModule): DocEntry => ({ id: moduleId(m.name), section: "module", title: `std.${m.name}`, summary: m.summary, markdown: m.doc, module: m.name });

const memberEntry = (m: DocMember): DocEntry => ({ id: memberId(m.module, m.name), section: "member", title: `${m.module}.${m.name}`, signature: m.signature, summary: m.summary, markdown: m.doc, module: m.module });

const enumEntry = (e: GameEnumDoc): DocEntry => ({ id: enumId(e.name), section: "enum", title: e.name, summary: e.summary, markdown: e.markdown, keywords: e.keywords });

const deviceEntry = (d: GameDeviceDoc): DocEntry => ({ id: deviceId(d.label), section: "device", title: d.label, signature: d.info.prefab, summary: d.summary, markdown: d.markdown, keywords: d.keywords, externalUrl: d.externalUrl });

const deviceIndexEntry: DocEntry = {
  id: deviceIndexId,
  section: "device",
  title: "Device types",
  summary: `All ${deviceDocs.length} device types of the game, with the properties each one can read and write.`,
  markdown: `Every device type of the game (${deviceDocs.length} in total). Each type has its own article — search for its name, for example \`GasSensor\`, or open one from the Device types index in the docs panel. An article lists the prefab and hash, the slots, and the properties the type can read and write with the game's descriptions.`,
  keywords: `device types prefab ${deviceDocs.map((d) => d.label).join(" ")}`,
};

const ic10Entry = (d: Ic10Doc): DocEntry => ({ id: ic10Id(d.name), section: "ic10", title: d.name, signature: d.example, summary: d.summary, markdown: d.markdown, keywords: d.keywords });

const ic10IndexEntry: DocEntry = {
  id: ic10IndexId,
  section: "ic10",
  title: "IC10 instructions",
  summary: `All ${ic10Docs.length} instructions of the IC10 chip, with the game's descriptions.`,
  markdown: [
    `Every instruction of the IC10 chip (${ic10Docs.length} in total), with the description the game itself shows in its IC editor. Hover over an instruction in the IC10 output to see the same text.`,
    "In the operand patterns, `d?` is a device (`d0` to `d5`, or `db` for the IC housing), `r?` a register (`r0` to `r15`, `sp`, `ra`; extra leading `r`s mean indirect addressing), `logicType` and `logicSlotType` name the property to read or write, and `num`, `int` and `str` are a number, an integer and a string. Alternatives are written with `|`, as in `a(r?|num)`: a value described as `a` may be a register or a number.",
  ].join("\n\n"),
  keywords: `ic10 instructions opcodes ${ic10Docs.map((d) => d.name).join(" ")}`,
};

let cached: Map<string, DocEntry> | undefined;

export const docIndex = (): Map<string, DocEntry> => {
  if (!cached) {
    const entries: DocEntry[] = [
      ...guides.map((g): DocEntry => ({ id: guideId(g.id), section: "guide", title: g.title, summary: g.summary, markdown: g.markdown })),
      ...[...builtinDocs, ...arrayFunctionDocs].map((b): DocEntry => ({ id: builtinId(b.name), section: "builtin", title: b.name, signature: b.signature, summary: firstSentence(b.doc.split("\n")[0] ?? ""), markdown: b.doc })),
      ...arrayMethodDocs.map((b): DocEntry => ({ id: methodId(b.name), section: "method", title: b.name === "index" ? "xs[i]" : `.${b.name}`, signature: b.signature, summary: firstSentence(b.doc.split("\n")[0] ?? ""), markdown: b.doc })),
      ...stdCatalog().flatMap((m) => [moduleEntry(m), ...m.members.map(memberEntry)]),
      ...enumDocs.map(enumEntry),
      deviceIndexEntry,
      ...deviceDocs.map(deviceEntry),
      ic10IndexEntry,
      ...ic10Docs.map(ic10Entry),
    ];
    cached = new Map(entries.map((e) => [e.id, e]));
  }
  return cached;
};

export const docEntry = (id: string): DocEntry | undefined => docIndex().get(id);

export const stdModuleNames = (): string[] => stdCatalog().map((m) => m.name);

export const moduleMembers = (module: string): DocMember[] => stdCatalog().find((m) => m.name === module)?.members ?? [];

export const searchDocs = (query: string, limit = 80): DocEntry[] => {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const first = terms[0] ?? "";
  // The device and IC10 indexes are only lists of links; searches point to the individual articles, and the indexes stay reachable from the home page and the breadcrumbs.
  const matches = [...docIndex().values()].filter((e) => e.id !== deviceIndexId && e.id !== ic10IndexId && terms.every((t) => `${e.id} ${e.title} ${e.summary} ${e.keywords ?? ""}`.toLowerCase().includes(t)));
  const rank = (e: DocEntry): number => (e.title.toLowerCase() === first || e.id.toLowerCase().endsWith(`.${first}`) ? 0 : e.title.toLowerCase().includes(first) ? 1 : 2);
  return matches.sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title)).slice(0, limit);
};
