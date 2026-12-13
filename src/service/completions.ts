import { deviceTypes, game, housingType, prefabHash, shortName, type DeviceInfo } from "../game";
import { arrayFunctionDocs, arrayMethodDocs, builtinDocs } from "./builtins";
import { builtinId, docEntry, enumId, memberId, methodId, moduleId, moduleMembers, stdModuleNames } from "./docindex";
import { deviceDocId, enumVariant, prefabWikiUrl } from "./gamedocs";

export { prefabWikiUrl };

export type CompletionKind = "keyword" | "type" | "property" | "function" | "enum" | "variant" | "variable" | "constant" | "device" | "module";

export type Completion = { label: string; kind: CompletionKind; detail?: string; info?: string; apply?: string; docId?: string; externalUrl?: string };

export type CompletionResult = { from: number; options: Completion[] };

const KEYWORDS = ["fn", "let", "match", "if", "else", "enum", "struct", "impl", "const", "prefab", "device", "devices", "import", "yield", "sleep", "wait", "halt", "and", "or", "not", "true", "false", "self"];

const BATCH_MODES = ["avg", "sum", "min", "max"];
const PINS = ["d0", "d1", "d2", "d3", "d4", "d5", "db"];

export type DeviceDecl = { name: string; type: string; info: DeviceInfo; batch: boolean; pin: boolean };

export type Declarations = {
  prefabs: Map<string, DeviceInfo>;
  devices: Map<string, DeviceDecl>;
  modules: Map<string, string>;
  imported: Map<string, { module: string; member: string }>;
  structs: Map<string, { name: string; type: string }[]>;
  methods: Map<string, { name: string; signature: string; instance: boolean; docId?: string }[]>;
  arrays: Set<string>;
  structVars: Map<string, string>;
  enums: Map<string, string[]>;
  functions: Map<string, string>;
  constants: string[];
  locals: string[];
};

const withoutComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));

const docBefore = (source: string, offset: number): string | undefined => {
  const lines = source.slice(0, offset).split("\n").slice(0, -1);
  const doc: string[] = [];
  for (let line = lines.pop(); line !== undefined && /^\s*\/\/\//.test(line); line = lines.pop()) {
    doc.unshift(line.replace(/^\s*\/\/\/\s?/, ""));
  }
  return doc.length > 0 ? doc.join("\n") : undefined;
};

const propertyList = (body: string, field: string): string[] =>
  [...body.matchAll(new RegExp(`\\b${field}\\s+([A-Za-z_]\\w*(?:\\s*,\\s*[A-Za-z_]\\w*)*)`, "g"))].flatMap((m) => (m[1] ?? "").split(",").map((name) => name.trim()));

const declaredPrefabs = (source: string, text: string): Map<string, DeviceInfo> => {
  const prefabs = new Map<string, DeviceInfo>();
  for (const m of text.matchAll(/\bprefab\s+([A-Za-z_]\w*)\s+"([^"]*)"(?:\s*=\s*(-?\d+))?\s*\{([^}]*)\}?/g)) {
    const [, prefab, name, hash, body] = m;
    if (prefab && name !== undefined && body !== undefined) {
      const info: DeviceInfo = {
        prefab,
        hash: hash === undefined ? prefabHash(prefab) : Number(hash),
        name,
        read: propertyList(body, "read"),
        write: propertyList(body, "write"),
        slots: Number(/\bslots\s+(\d+)/.exec(body)?.[1] ?? 0),
        description: docBefore(source, m.index) ?? "",
      };
      prefabs.set(prefab, info);
      const short = shortName(prefab);
      if (!prefabs.has(short) && !deviceTypes.has(short)) {
        prefabs.set(short, info);
      }
    }
  }
  return prefabs;
};

export const deviceType = (decls: Declarations, name: string): DeviceInfo | undefined => decls.prefabs.get(name) ?? deviceTypes.get(name);

export const declarations = (source: string): Declarations => {
  const text = withoutComments(source);
  const prefabs = declaredPrefabs(source, text);
  const devices = new Map<string, DeviceDecl>([["self", { name: "self", type: "CircuitHousing", info: housingType(), batch: false, pin: false }]]);
  for (const m of text.matchAll(/\b(devices?)\s+([A-Za-z_]\w*)\s*:\s*([A-Za-z_]\w*)(\s+at\s+\w+)?/g)) {
    const [, keyword, name, type, at] = m;
    const info = type === undefined ? undefined : (prefabs.get(type) ?? deviceTypes.get(type));
    if (name && type && info) {
      devices.set(name, { name, type, info, batch: keyword === "devices", pin: Boolean(at) && !/\b(db|self)$/.test(at ?? "") });
    }
  }
  const enums = new Map<string, string[]>();
  for (const m of text.matchAll(/\benum\s+([A-Za-z_]\w*)\s*\{([^}]*)\}?/g)) {
    const [, name, body] = m;
    if (name) {
      enums.set(
        name,
        (body ?? "")
          .split(/[,\n]/)
          .map((v) => /^\s*([A-Za-z_]\w*)/.exec(v)?.[1])
          .filter((v): v is string => v !== undefined),
      );
    }
  }
  const functions = new Map<string, string>();
  for (const m of text.matchAll(/\bfn\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/g)) {
    const [, name, params] = m;
    if (name) {
      functions.set(name, `${name}(${(params ?? "").replace(/\s+/g, " ").trim()})`);
    }
  }
  const constants = [...text.matchAll(/\bconst\s+([A-Za-z_]\w*)/g)].map((m) => m[1]).filter((v): v is string => v !== undefined);
  const locals = new Set<string>();
  for (const m of text.matchAll(/\blet\s+(\(([^)]*)\)|[A-Za-z_]\w*)/g)) {
    for (const name of (m[2] ?? m[1] ?? "").split(",")) {
      const clean = name.trim();
      if (/^[A-Za-z_]\w*$/.test(clean)) {
        locals.add(clean);
      }
    }
  }
  for (const m of text.matchAll(/\bfn\s*(?:[A-Za-z_]\w*)?\s*\(([^)]*)\)/g)) {
    for (const param of (m[1] ?? "").split(",")) {
      const name = /^\s*([A-Za-z_]\w*)/.exec(param)?.[1];
      if (name) {
        locals.add(name);
      }
    }
  }
  const modules = new Map<string, string>();
  const imported = new Map<string, { module: string; member: string }>();
  const known = new Set(stdModuleNames());
  for (const m of text.matchAll(/\bimport\s+std\.(\w+)(?:\.(\w+|\*|\{[^}]*\}?))?(?:\s+as\s+(\w+))?/g)) {
    const [, module, rest, alias] = m;
    if (!module || !known.has(module)) {
      continue;
    }
    const exported = new Set(moduleMembers(module).map((member) => member.name));
    if (rest === undefined) {
      modules.set(alias ?? module, module);
    } else if (rest === "*") {
      exported.forEach((member) => imported.set(member, { module, member }));
    } else if (rest.startsWith("{")) {
      for (const part of rest.slice(1).replace("}", "").split(",")) {
        const [member, as] = part.split(/\s+as\s+/).map((x) => x.trim());
        if (member && exported.has(member)) {
          imported.set(as || member, { module, member });
        }
      }
    } else if (exported.has(rest)) {
      imported.set(alias ?? rest, { module, member: rest });
    }
  }
  const structs = new Map<string, { name: string; type: string }[]>();
  for (const m of text.matchAll(/\bstruct\s+([A-Za-z_]\w*)\s*\{([^}]*)\}?/g)) {
    const [, name, body] = m;
    if (name) {
      structs.set(
        name,
        (body ?? "")
          .split(/[,\n]/)
          .map((f) => /^\s*([A-Za-z_]\w*)\s*(?::\s*(.+?))?\s*$/.exec(f))
          .filter((f): f is RegExpExecArray => f !== null)
          .map((f) => ({ name: f[1] ?? "", type: f[2] ?? "" })),
      );
    }
  }
  const methods = new Map<string, { name: string; signature: string; instance: boolean; docId?: string }[]>();
  for (const m of text.matchAll(/\bimpl\s+([A-Za-z_]\w*)\s*\{/g)) {
    const [, name] = m;
    if (!name || m.index === undefined) {
      continue;
    }
    let depth = 0;
    let end = text.length;
    for (let n = m.index + m[0].length - 1; n < text.length; ++n) {
      if (text[n] === "{") {
        ++depth;
      } else if (text[n] === "}" && --depth === 0) {
        end = n;
        break;
      }
    }
    const body = text.slice(m.index + m[0].length, end);
    const list = methods.get(name) ?? [];
    for (const fn of body.matchAll(/\bfn\s+([A-Za-z_]\w*)\s*\(([^)]*)\)([^={\n]*)/g)) {
      const [, method, params, ret] = fn;
      if (method) {
        list.push({ name: method, signature: `${method}(${(params ?? "").trim()})${(ret ?? "").trim()}`, instance: /^\s*self\b/.test(params ?? "") });
      }
    }
    methods.set(name, list);
  }
  for (const [alias, module] of modules) {
    for (const member of moduleMembers(module)) {
      const [structName, method] = member.name.split(".");
      if (method && structName) {
        const key = `${alias}.${structName}`;
        const list = methods.get(key) ?? [];
        list.push({ name: method, signature: member.signature.replace(/^fn\s+/, ""), instance: /\(\s*self\b/.test(member.signature), docId: memberId(module, member.name) });
        methods.set(key, list);
      }
      if (member.kind === "struct" && !structs.has(`${alias}.${member.name}`)) {
        structs.set(`${alias}.${member.name}`, (/\{([^}]*)\}/.exec(member.signature)?.[1] ?? "").split(",").map((f) => ({ name: f.trim(), type: "num" })).filter((f) => f.name));
      }
    }
  }
  for (const [name, { module, member }] of imported) {
    const struct = moduleMembers(module).find((m) => m.name === member && m.kind === "struct");
    if (struct) {
      structs.set(name, (/\{([^}]*)\}/.exec(struct.signature)?.[1] ?? "").split(",").map((f) => ({ name: f.trim(), type: "num" })).filter((f) => f.name));
      const list = moduleMembers(module)
        .filter((m) => m.name.startsWith(`${member}.`))
        .map((m) => ({ name: m.name.slice(member.length + 1), signature: m.signature.replace(/^fn\s+/, ""), instance: /\(\s*self\b/.test(m.signature), docId: memberId(module, m.name) }));
      methods.set(name, list);
    }
  }
  const arrays = new Set<string>();
  const structVars = new Map<string, string>();
  for (const m of text.matchAll(/\blet\s+([A-Za-z_]\w*)\s*=\s*([^\n]*)/g)) {
    const [, name, value] = m;
    if (!name || value === undefined) {
      continue;
    }
    const constructed = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\s*\(/.exec(value)?.[1];
    if (/^\[/.test(value) || /^(range|repeat)\s*\(/.test(value) || new RegExp(`\\.(${[...ARRAY_RETURNING].join("|")})\\s*\\(`).test(value)) {
      arrays.add(name);
    } else if (constructed && structs.has(constructed)) {
      structVars.set(name, constructed);
    } else if (/\.with\s*\(/.test(value)) {
      const base = /^([A-Za-z_]\w*)\.with/.exec(value)?.[1];
      const struct = base ? structVars.get(base) : undefined;
      if (struct) {
        structVars.set(name, struct);
      }
    }
  }
  for (const m of text.matchAll(/([A-Za-z_]\w*)\s*:\s*(\[|[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)/g)) {
    const [, name, type] = m;
    if (!name || !type) {
      continue;
    }
    if (type === "[") {
      arrays.add(name);
    } else if (structs.has(type)) {
      structVars.set(name, type);
    }
  }
  return { prefabs, devices, modules, imported, structs, methods, arrays, structVars, enums, functions, constants, locals: [...locals] };
};

const logicInfo = (name: string): string | undefined => game.logicDescriptions[name];

const deviceTypeOptions = (decls: Declarations): Completion[] =>
  [...decls.prefabs, ...[...deviceTypes].filter(([label]) => !decls.prefabs.has(label))].map(([label, info]) => ({
    label,
    kind: "type",
    detail: info.name,
    info: info.description || `Prefab \`${info.prefab}\`, hash ${info.hash}.`,
    docId: decls.prefabs.has(label) ? undefined : deviceDocId(label),
    externalUrl: prefabWikiUrl(info),
  }));

const typeOptions = (decls: Declarations): Completion[] => [
  { label: "num", kind: "type", detail: "number" },
  ...[...decls.structs.keys()].map((label): Completion => ({ label, kind: "type", detail: "struct" })),
  { label: "bool", kind: "type", detail: "true or false" },
  ...[...decls.enums.keys()].map((label): Completion => ({ label, kind: "enum", detail: "enum" })),
  ...Object.keys(game.enums).map((label): Completion => ({ label, kind: "enum", detail: "game enum", info: docEntry(enumId(label))?.summary, docId: enumId(label) })),
  ...deviceTypeOptions(decls),
];

const deviceMembers = (device: DeviceDecl, writing: boolean): Completion[] => {
  const readable = new Set(device.info.read);
  const writable = new Set(device.info.write);
  const props = [...new Set([...device.info.read, ...device.info.write])]
    .filter((name) => !writing || writable.has(name))
    .map((label): Completion => ({ label, kind: "property", detail: [readable.has(label) ? "read" : "", writable.has(label) ? "write" : ""].filter(Boolean).join(", "), info: logicInfo(label), docId: enumId("LogicType") }));
  if (writing) {
    return props;
  }
  const extras: Completion[] = [{ label: "slot", kind: "function", detail: "slot(i)", apply: "slot(" }];
  if (device.batch) {
    extras.push({ label: "count", kind: "property", detail: "number on the network" });
  } else {
    extras.push({ label: "mem", kind: "function", detail: "mem(i), memory", apply: "mem(" });
  }
  if (!device.batch && device.info.read.includes("Reagents")) {
    extras.push({ label: "reagent", kind: "function", detail: 'reagent("Iron"), lr', apply: "reagent(" });
  }
  if (device.pin) {
    extras.push({ label: "present", kind: "property", detail: "is the device connected?" });
  }
  return [...props, ...extras];
};

const reagentMembers = (): Completion[] => Object.keys(game.reagentModes).map((label) => ({ label, kind: "property", detail: "reagent", info: enumVariant("ReagentMode", label)?.doc?.replace(/\s+/g, " ").trim() ?? docEntry(enumId("ReagentMode"))?.summary, docId: enumId("ReagentMode") }));

const slotMembers = (): Completion[] => Object.keys(game.logicSlotTypes).map((label) => ({ label, kind: "property", detail: "slot", info: enumVariant("LogicSlotType", label)?.doc?.replace(/\s+/g, " ").trim() ?? docEntry(enumId("LogicSlotType"))?.summary, docId: enumId("LogicSlotType") }));

const BATCH_VARIANTS: Record<string, string> = { avg: "Average", sum: "Sum", min: "Minimum", max: "Maximum" };

const batchModes = (): Completion[] => BATCH_MODES.map((label) => ({ label, kind: "function", detail: "batch mode", info: enumVariant("BatchMode", BATCH_VARIANTS[label] ?? "")?.doc?.replace(/\s+/g, " ").trim() ?? docEntry(enumId("BatchMode"))?.summary, docId: enumId("BatchMode") }));

const memberCompletion = (module: string, name: string, label = name): Completion => {
  const entry = docEntry(memberId(module, name));
  const isConst = /^const\b/.test(entry?.signature ?? "");
  return { label, kind: isConst ? "constant" : "function", detail: entry?.signature?.replace(/^(fn|const)\s+/, "") ?? "", info: entry?.markdown, docId: entry?.id };
};

const moduleCompletions = (module: string): Completion[] => moduleMembers(module).map((m) => memberCompletion(module, m.name));

const moduleListCompletions = (): Completion[] =>
  stdModuleNames().map((name) => {
    const entry = docEntry(moduleId(name));
    return { label: name, kind: "module", detail: entry?.summary ?? "", info: entry?.markdown, docId: entry?.id };
  });

const builtinCompletions = (): Completion[] => [...builtinDocs, ...arrayFunctionDocs].map((b) => ({ label: b.name, kind: "function", detail: b.signature, info: b.doc, docId: builtinId(b.name) }));

const ARRAY_RETURNING = new Set(["map", "filter", "reverse", "take", "drop", "append", "prepend", "concat", "set", "zip", "withIndex", "sort", "range", "repeat"]);

const arrayMethodCompletions = (): Completion[] =>
  arrayMethodDocs
    .filter((d) => d.name !== "index")
    .map((d) => ({ label: d.name, kind: d.name === "length" ? "property" : "function", detail: d.signature.replace(/^xs\./, ""), info: d.doc, docId: methodId(d.name) }));

const methodCompletions = (list: { name: string; signature: string; docId?: string }[]): Completion[] =>
  list.map((m) => {
    const entry = m.docId ? docEntry(m.docId) : undefined;
    return { label: m.name, kind: "function", detail: m.signature, info: entry?.markdown, docId: m.docId };
  });

const structFieldCompletions = (fields: { name: string; type: string }[], methods: { name: string; signature: string; instance: boolean; docId?: string }[] = []): Completion[] => [
  ...fields.map((f): Completion => ({ label: f.name, kind: "property", detail: f.type || "field" })),
  ...methodCompletions(methods.filter((m) => m.instance)),
  { label: "with", kind: "function", detail: "with(field: value, ...)", info: "A copy with some fields changed, e.g. `p.with(x: 3)`." },
];

type ValueKind = { k: "array" } | { k: "struct"; name: string };

const expressionKind = (before: string, decls: Declarations): ValueKind | undefined => {
  const text = before.replace(/\s*\.\s*$/, "");
  if (text.endsWith("]")) {
    return { k: "array" };
  }
  if (text.endsWith(")")) {
    let depth = 0;
    for (let n = text.length - 1; n >= 0; --n) {
      if (text[n] === ")") {
        ++depth;
      } else if (text[n] === "(" && --depth === 0) {
        const callee = /([A-Za-z_]\w*)\s*$/.exec(text.slice(0, n))?.[1];
        if (callee && ARRAY_RETURNING.has(callee)) {
          return { k: "array" };
        }
        const qualified = /([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\s*$/.exec(text.slice(0, n))?.[1];
        if (qualified && decls.structs.has(qualified)) {
          return { k: "struct", name: qualified };
        }
        if (callee && decls.structs.has(callee)) {
          return { k: "struct", name: callee };
        }
        return undefined;
      }
    }
    return undefined;
  }
  const name = /([A-Za-z_]\w*)$/.exec(text)?.[1];
  if (!name) {
    return undefined;
  }
  if (decls.arrays.has(name)) {
    return { k: "array" };
  }
  const struct = decls.structVars.get(name);
  return struct ? { k: "struct", name: struct } : undefined;
};

const memberChain = /([A-Za-z_]\w*)((?:\s*\.\s*(?:(?:slot|reagent)\s*\([^()]*\)|[A-Za-z_]\w*))*)\s*\.\s*$/;

const members = (before: string, after: string, decls: Declarations): Completion[] | undefined => {
  const kind = expressionKind(before, decls);
  if (kind?.k === "array") {
    return arrayMethodCompletions();
  }
  if (kind?.k === "struct") {
    return structFieldCompletions(decls.structs.get(kind.name) ?? [], decls.methods.get(kind.name));
  }
  const typeName = /([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\s*\.\s*$/.exec(before)?.[1];
  if (typeName && decls.methods.has(typeName) && decls.structs.has(typeName)) {
    return methodCompletions(decls.methods.get(typeName) ?? []);
  }
  const m = memberChain.exec(before);
  if (!m?.[1]) {
    return undefined;
  }
  const root = m[1];
  const steps = [...(m[2] ?? "").matchAll(/\.\s*(?:(slot|reagent)\s*\([^()]*\)|([A-Za-z_]\w*))/g)].map((s) => (s[1] ? `${s[1]}()` : s[2] ?? ""));
  const module = decls.modules.get(root);
  if (module && steps.length === 0) {
    return moduleCompletions(module);
  }
  const userEnum = decls.enums.get(root);
  if (userEnum && steps.length === 0) {
    return userEnum.map((label) => ({ label, kind: "variant", detail: root }));
  }
  const gameEnum = game.enums[root];
  if (gameEnum && steps.length === 0) {
    return Object.entries(gameEnum).map(([label, value]) => ({ label, kind: "variant", detail: `${root} = ${value}`, info: docEntry(enumId(root))?.summary, docId: enumId(root) }));
  }
  const device = decls.devices.get(root);
  if (!device) {
    return deviceType(decls, root) && steps.length === 0 ? [{ label: "hash", kind: "constant", detail: "prefab hash" }] : undefined;
  }
  const writing = /^\s*\w*\s*<-/.test(after);
  if (steps.length === 0) {
    return deviceMembers(device, writing);
  }
  if (steps.length === 1 && steps[0] === "slot()") {
    return slotMembers();
  }
  if (steps.length === 1 && steps[0] === "reagent()") {
    return reagentMembers();
  }
  if (device.batch && (steps.length === 1 || (steps.length === 2 && steps[0] === "slot()")) && !writing) {
    return batchModes();
  }
  return undefined;
};

const general = (decls: Declarations): Completion[] => {
  const seen = new Set<string>();
  const options: Completion[] = [];
  const add = (c: Completion): void => {
    if (!seen.has(c.label)) {
      seen.add(c.label);
      options.push(c);
    }
  };
  decls.locals.forEach((label) => add({ label, kind: "variable" }));
  decls.devices.forEach((d) => add({ label: d.name, kind: "device", detail: d.batch ? `all ${d.type}` : d.type }));
  decls.constants.forEach((label) => add({ label, kind: "constant" }));
  decls.imported.forEach(({ module, member }, label) => add(memberCompletion(module, member, label)));
  decls.modules.forEach((module, label) => {
    const entry = docEntry(moduleId(module));
    add({ label, kind: "module", detail: `std.${module}`, info: entry?.markdown, docId: entry?.id });
  });
  decls.functions.forEach((detail, label) => add({ label, kind: "function", detail }));
  decls.structs.forEach((fields, name) => add({ label: name, kind: "type", detail: `struct ${name}(${fields.map((f) => f.name).join(", ")})` }));
  decls.enums.forEach((variants, name) => {
    add({ label: name, kind: "enum", detail: "enum" });
    variants.forEach((label) => add({ label, kind: "variant", detail: name }));
  });
  KEYWORDS.forEach((label) => add({ label, kind: "keyword" }));
  builtinCompletions().forEach(add);
  Object.keys(game.enums).forEach((label) => add({ label, kind: "enum", detail: "game enum", info: docEntry(enumId(label))?.summary, docId: enumId(label) }));
  return options;
};

const insideCommentOrString = (line: string): boolean => {
  let quoted = false;
  for (let n = 0; n < line.length; ++n) {
    if (line[n] === '"') {
      quoted = !quoted;
    } else if (!quoted && line.startsWith("//", n)) {
      return true;
    }
  }
  return quoted;
};

export const completeAt = (source: string, offset: number): CompletionResult | undefined => {
  const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
  const lineEnd = source.indexOf("\n", offset);
  const line = source.slice(lineStart, offset);
  if (insideCommentOrString(line)) {
    return undefined;
  }
  const word = /[A-Za-z_]\w*$/.exec(line)?.[0] ?? "";
  if (/(^|[^\w.])\d[\w.]*$/.test(line) && word === "") {
    return undefined;
  }
  const from = offset - word.length;
  const before = source.slice(0, from);
  const after = source.slice(offset, lineEnd < 0 ? undefined : lineEnd);
  const decls = declarations(source);
  if (/\bimport\s+$/.test(before)) {
    return { from, options: [{ label: "std", kind: "module", detail: "standard library" }] };
  }
  if (/\bimport\s+std\.$/.test(before)) {
    return { from, options: moduleListCompletions() };
  }
  const importMember = /\bimport\s+std\.(\w+)\.(?:\{[^}]*)?$/.exec(before);
  if (importMember?.[1]) {
    return { from, options: moduleCompletions(importMember[1]) };
  }
  if (/\bdevices?\s+[A-Za-z_]\w*\s*:\s*$/.test(before)) {
    return { from, options: deviceTypeOptions(decls) };
  }
  if (/\bdevices?\s+[A-Za-z_]\w*\s*:\s*\w+\s+at\s+$/.test(before)) {
    return { from, options: PINS.map((label) => ({ label, kind: "constant", detail: label === "db" ? "IC housing" : "pin" })) };
  }
  if (/\.\s*$/.test(before)) {
    const options = members(before, after, decls);
    return options ? { from, options } : undefined;
  }
  if (/(\bfn\s*\w*\s*\([^)]*|\))\s*:\s*$/.test(before)) {
    return { from, options: typeOptions(decls) };
  }
  return { from, options: general(decls) };
};
