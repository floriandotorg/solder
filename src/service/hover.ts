import { game } from "../game";
import { stdModules } from "../std";
import { sourceSymbols } from "./symbols";
import { arrayFunctionDocs, arrayMethodDocs, builtinDocs } from "./builtins";
import { declarations, deviceType, prefabWikiUrl } from "./completions";
import { builtinId, docEntry, guideId, memberId, methodId, moduleId } from "./docindex";
import { deviceDocId, enumId, enumInfo, enumVariant } from "./gamedocs";
import { ic10Id, ic10Instruction } from "./ic10docs";

export type Hover = { from: number; to: number; title: string; signature?: string; markdown: string; docId?: string; externalUrl?: string };

const BUILTIN_NAMES = new Set([...builtinDocs, ...arrayFunctionDocs].map((b) => b.name));
const ARRAY_METHOD_NAMES = new Set(arrayMethodDocs.map((b) => b.name));

const fromEntry = (id: string, from: number, to: number): Hover | undefined => {
  const entry = docEntry(id);
  return entry ? { from, to, title: entry.title, signature: entry.signature, markdown: entry.markdown, docId: entry.id } : undefined;
};

let cached: { source: string; symbols: ReturnType<typeof sourceSymbols> } | undefined;

const libraryConstants = new Map<string, ReturnType<typeof sourceSymbols>["globals"]>();

const memberHover = (module: string, name: string, from: number, to: number): Hover | undefined => {
  const entry = fromEntry(memberId(module, name), from, to);
  const source = stdModules[module];
  if (!entry?.signature?.startsWith("const ") || !source) {
    return entry;
  }
  let constants = libraryConstants.get(module);
  if (!constants) {
    constants = sourceSymbols(source).globals;
    libraryConstants.set(module, constants);
  }
  const info = constants.get(name);
  return info ? { ...entry, signature: info.signature, markdown: info.markdown } : entry;
};

export const hoverAt = (source: string, offset: number): Hover | undefined => {
  const isWord = (ch: string | undefined): boolean => ch !== undefined && /\w/.test(ch);
  let from = offset;
  let to = offset;
  while (from > 0 && isWord(source[from - 1])) {
    --from;
  }
  while (isWord(source[to])) {
    ++to;
  }
  const word = source.slice(from, to);
  if (!/^[A-Za-z_]\w*$/.test(word)) {
    return undefined;
  }
  const lineStart = source.lastIndexOf("\n", from - 1) + 1;
  const before = source.slice(lineStart, from);
  const after = source.slice(to);
  const decls = declarations(source);
  const importPath = /\bimport\s+std\.(?:(\w+)\.(?:\{[^}]*)?)?$/.exec(before);
  if (importPath) {
    return importPath[1] ? memberHover(importPath[1], word, from, to) : fromEntry(moduleId(word), from, to);
  }
  if (/[)\]]\s*\.\s*$/.test(before) && ARRAY_METHOD_NAMES.has(word)) {
    return fromEntry(methodId(word), from, to);
  }
  const qualifier = /([A-Za-z_]\w*)\s*\.\s*$/.exec(before)?.[1];
  if (cached?.source !== source) {
    cached = { source, symbols: sourceSymbols(source) };
  }
  const { globals, locals } = cached.symbols;
  const symbol = locals.get(from) ?? globals.get(qualifier ? `${qualifier}.${word}` : word);
  if (symbol) {
    return { from, to, ...symbol };
  }
  if (qualifier) {
    const module = decls.modules.get(qualifier);
    if (module) {
      return memberHover(module, word, from, to);
    }
    const struct = decls.structVars.get(qualifier) ?? (decls.structs.has(qualifier) ? qualifier : undefined);
    const method = struct ? decls.methods.get(struct)?.find((m) => m.name === word) : undefined;
    if (method) {
      return method.docId ? fromEntry(method.docId, from, to) : { from, to, title: `${struct}.${word}`, signature: `fn ${method.signature}`, markdown: method.instance ? "A method of this struct." : "A function of this struct." };
    }
    const variant = enumVariant(qualifier, word);
    if (variant && enumInfo(qualifier) && !decls.enums.has(qualifier) && !decls.devices.has(qualifier) && !decls.structVars.has(qualifier)) {
      return { from, to, title: `${qualifier}.${word}`, markdown: variant.doc ? variant.doc.replace(/\s+/g, " ").trim() : `A value of the game enum \`${qualifier}\` (= ${variant.value}).`, docId: enumId(qualifier) };
    }
    const device = decls.devices.get(qualifier);
    const description = game.logicDescriptions[word];
    if (!device && ARRAY_METHOD_NAMES.has(word)) {
      return fromEntry(methodId(word), from, to);
    }
    if (device && description !== undefined) {
      const access = [device.info.read.includes(word) ? "read" : "", device.info.write.includes(word) ? "write" : ""].filter(Boolean).join(" and ");
      return { from, to, title: `${qualifier}.${word}`, signature: access ? `${device.type}: ${access}` : undefined, markdown: description, docId: enumId("LogicType") };
    }
    return undefined;
  }
  if (/^\s*\.\s*\w/.test(after) && decls.modules.has(word)) {
    return fromEntry(moduleId(decls.modules.get(word) ?? word), from, to);
  }
  const imported = decls.imported.get(word);
  if (imported) {
    return memberHover(imported.module, imported.member, from, to);
  }
  const module = decls.modules.get(word);
  if (module) {
    return fromEntry(moduleId(module), from, to);
  }
  if (BUILTIN_NAMES.has(word) && /^\s*\(/.test(after)) {
    return fromEntry(builtinId(word), from, to);
  }
  if (word === "bool" || word === "num") {
    const markdown = word === "num" ? "A 64-bit floating-point number." : "A boolean value: `true` or `false`.";
    return { from, to, title: word, markdown, docId: guideId("values") };
  }
  const builtinEnum = enumInfo(word);
  if (builtinEnum && !decls.enums.has(word)) {
    const entry = docEntry(enumId(word));
    if (entry) {
      const members = builtinEnum.variants.slice(0, 12).map((variant) => `${variant.name} = ${variant.value}`);
      if (members.length < builtinEnum.variants.length) {
        members.push("...");
      }
      return { from, to, title: word, signature: `enum ${word} { ${members.join(", ")} }`, markdown: entry.summary, docId: entry.id };
    }
  }
  const device = deviceType(decls, word);
  if (device) {
    return { from, to, title: word, signature: device.name, markdown: device.description || `Prefab \`${device.prefab}\`, hash ${device.hash}.`, docId: decls.prefabs.has(word) ? undefined : deviceDocId(word), externalUrl: prefabWikiUrl(device) };
  }
  return undefined;
};

/** Hover over the mnemonic at the start of an IC10 line (the first word of the line). */
export const ic10HoverAt = (source: string, offset: number): Hover | undefined => {
  const isWord = (ch: string | undefined): boolean => ch !== undefined && /\w/.test(ch);
  let from = offset;
  let to = offset;
  while (from > 0 && isWord(source[from - 1])) {
    --from;
  }
  while (isWord(source[to])) {
    ++to;
  }
  const word = source.slice(from, to);
  if (!/^[A-Za-z_]\w*$/.test(word)) {
    return undefined;
  }
  const lineStart = source.lastIndexOf("\n", from - 1) + 1;
  if (source.slice(lineStart, from).trim() !== "") {
    return undefined;
  }
  const instruction = ic10Instruction(word);
  return instruction ? { from, to, title: instruction.name, signature: instruction.example, markdown: instruction.description, docId: ic10Id(instruction.name) } : undefined;
};
