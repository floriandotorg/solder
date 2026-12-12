import { deviceTypes, game, housingType, type DeviceInfo } from "../game";

export type CompletionKind = "keyword" | "type" | "property" | "function" | "enum" | "variant" | "variable" | "constant" | "device";

export type Completion = { label: string; kind: CompletionKind; detail?: string; info?: string; apply?: string };

export type CompletionResult = { from: number; options: Completion[] };

const KEYWORDS = ["fn", "let", "match", "if", "else", "enum", "const", "device", "devices", "yield", "sleep", "wait", "halt", "and", "or", "not", "true", "false", "self"];

const BUILTINS: Record<string, string> = {
  abs: "abs(x)",
  sqrt: "sqrt(x)",
  round: "round(x)",
  trunc: "trunc(x)",
  ceil: "ceil(x)",
  floor: "floor(x)",
  exp: "exp(x)",
  log: "log(x)",
  sin: "sin(x)",
  cos: "cos(x)",
  tan: "tan(x)",
  asin: "asin(x)",
  acos: "acos(x)",
  atan: "atan(x)",
  atan2: "atan2(y, x)",
  pow: "pow(x, y)",
  sgn: "sgn(x)",
  min: "min(a, b, ...)",
  max: "max(a, b, ...)",
  clamp: "clamp(x, lo, hi)",
  lerp: "lerp(a, b, t)",
  isnan: "isnan(x)",
  approx: "approx(a, b, eps)",
  rand: "rand()",
  num: "num(enum oder bool)",
  bits: "bits(...)",
  hash: 'hash("PrefabName")',
  str: 'str("TEXT")',
};

const BATCH_MODES = ["avg", "sum", "min", "max"];
const PINS = ["d0", "d1", "d2", "d3", "d4", "d5", "db"];

type DeviceDecl = { name: string; type: string; info: DeviceInfo; batch: boolean; pin: boolean };

type Declarations = {
  devices: Map<string, DeviceDecl>;
  enums: Map<string, string[]>;
  functions: Map<string, string>;
  constants: string[];
  locals: string[];
};

const withoutComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));

const declarations = (source: string): Declarations => {
  const text = withoutComments(source);
  const devices = new Map<string, DeviceDecl>([["self", { name: "self", type: "CircuitHousing", info: housingType(), batch: false, pin: false }]]);
  for (const m of text.matchAll(/\b(devices?)\s+([A-Za-z_]\w*)\s*:\s*([A-Za-z_]\w*)(\s+at\s+\w+)?/g)) {
    const [, keyword, name, type, at] = m;
    const info = type === undefined ? undefined : deviceTypes.get(type);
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
  return { devices, enums, functions, constants, locals: [...locals] };
};

const logicInfo = (name: string): string | undefined => game.logicDescriptions[name];

const deviceTypeOptions = (): Completion[] =>
  [...deviceTypes].map(([label, info]) => ({ label, kind: "type", detail: info.name, info: info.description || undefined }));

const typeOptions = (decls: Declarations): Completion[] => [
  { label: "num", kind: "type", detail: "Zahl" },
  { label: "bool", kind: "type", detail: "Wahrheitswert" },
  ...[...decls.enums.keys()].map((label): Completion => ({ label, kind: "enum", detail: "Enum" })),
  ...Object.keys(game.enums).map((label): Completion => ({ label, kind: "enum", detail: "Spiel-Enum" })),
  ...deviceTypeOptions(),
];

const deviceMembers = (device: DeviceDecl, writing: boolean): Completion[] => {
  const readable = new Set(device.info.read);
  const writable = new Set(device.info.write);
  const props = [...new Set([...device.info.read, ...device.info.write])]
    .filter((name) => !writing || writable.has(name))
    .map((label): Completion => ({ label, kind: "property", detail: [readable.has(label) ? "lesen" : "", writable.has(label) ? "schreiben" : ""].filter(Boolean).join(", "), info: logicInfo(label) }));
  if (writing) {
    return props;
  }
  const extras: Completion[] = [{ label: "slot", kind: "function", detail: "slot(i)", apply: "slot(" }];
  if (device.batch) {
    extras.push({ label: "count", kind: "property", detail: "Anzahl im Netz" });
  } else {
    extras.push({ label: "mem", kind: "function", detail: "mem(i), Speicher", apply: "mem(" });
  }
  if (device.pin) {
    extras.push({ label: "present", kind: "property", detail: "Gerät angeschlossen?" });
  }
  return [...props, ...extras];
};

const slotMembers = (): Completion[] => Object.keys(game.logicSlotTypes).map((label) => ({ label, kind: "property", detail: "Slot" }));

const batchModes = (): Completion[] => BATCH_MODES.map((label) => ({ label, kind: "function", detail: "Batch-Modus" }));

const memberChain = /([A-Za-z_]\w*)((?:\s*\.\s*(?:slot\s*\([^()]*\)|[A-Za-z_]\w*))*)\s*\.\s*$/;

const members = (before: string, after: string, decls: Declarations): Completion[] | undefined => {
  const m = memberChain.exec(before);
  if (!m?.[1]) {
    return undefined;
  }
  const root = m[1];
  const steps = [...(m[2] ?? "").matchAll(/\.\s*(slot\s*\([^()]*\)|[A-Za-z_]\w*)/g)].map((s) => (s[1]?.startsWith("slot") ? "slot()" : s[1] ?? ""));
  const userEnum = decls.enums.get(root);
  if (userEnum && steps.length === 0) {
    return userEnum.map((label) => ({ label, kind: "variant", detail: root }));
  }
  const gameEnum = game.enums[root];
  if (gameEnum && steps.length === 0) {
    return Object.entries(gameEnum).map(([label, value]) => ({ label, kind: "variant", detail: `${root} = ${value}` }));
  }
  const device = decls.devices.get(root);
  if (!device) {
    return deviceTypes.has(root) && steps.length === 0 ? [{ label: "hash", kind: "constant", detail: "Prefab-Hash" }] : undefined;
  }
  const writing = /^\s*\w*\s*<-/.test(after);
  if (steps.length === 0) {
    return deviceMembers(device, writing);
  }
  if (steps.length === 1 && steps[0] === "slot()") {
    return slotMembers();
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
  decls.devices.forEach((d) => add({ label: d.name, kind: "device", detail: d.batch ? `alle ${d.type}` : d.type }));
  decls.constants.forEach((label) => add({ label, kind: "constant" }));
  decls.functions.forEach((detail, label) => add({ label, kind: "function", detail }));
  decls.enums.forEach((variants, name) => {
    add({ label: name, kind: "enum", detail: "Enum" });
    variants.forEach((label) => add({ label, kind: "variant", detail: name }));
  });
  KEYWORDS.forEach((label) => add({ label, kind: "keyword" }));
  Object.entries(BUILTINS).forEach(([label, detail]) => add({ label, kind: "function", detail }));
  Object.keys(game.enums).forEach((label) => add({ label, kind: "enum", detail: "Spiel-Enum" }));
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
  if (/\d[\w.]*$/.test(line) && word === "") {
    return undefined;
  }
  const from = offset - word.length;
  const before = source.slice(0, from);
  const after = source.slice(offset, lineEnd < 0 ? undefined : lineEnd);
  const decls = declarations(source);
  if (/\bdevices?\s+[A-Za-z_]\w*\s*:\s*$/.test(before)) {
    return { from, options: deviceTypeOptions() };
  }
  if (/\bdevices?\s+[A-Za-z_]\w*\s*:\s*\w+\s+at\s+$/.test(before)) {
    return { from, options: PINS.map((label) => ({ label, kind: "constant", detail: label === "db" ? "IC-Gehäuse" : "Pin" })) };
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
