import { cloneFunc } from "./ir/clone";
import { streamReductions } from "./opt/reductions";
import { foldStackAddresses, hoistStackWrites, negateConstantFactors } from "./opt/memory";
import { generate, type Generated } from "./backend/generate";
import { formatFunc, instUses, termUses, type Func } from "./ir/ir";
import { game, hashSource } from "./game";
import { CompileError, type Expr, type Pattern, type Program } from "./lang/ast";
import { parse } from "./lang/parser";
import { DEFAULT_LEVEL, experimental, withLevel, type Level } from "./level";
import { repeatsFreely, withoutPause } from "./opt/budget";
import { refineListing } from "./backend/listing";
import { settleLimitedConstants } from "./opt/settle";
import { shiftCarriedValues } from "./opt/carry";
import { advanceCyclicStates } from "./opt/states";
import { splitStates } from "./opt/onehot";
import { mirrorBands } from "./opt/mirror";
import { lowerProgram, type EnumEncoding } from "./lower/lower";
import type { DeviceVal } from "./lower/values";
import { blendScaledSums, dropDeviceClamps, dropSettledLimits, foldWholeReads } from "./opt/blend";
import { commonSubexpressions } from "./opt/cse";
import { eliminateDeadCode } from "./opt/dce";
import { simplifyCfg } from "./opt/simplify";
import { beamSearch, optimizeIr, type SearchOptions } from "./search";

export { optimizeIr } from "./search";

export type CompileOptions = { optimize?: boolean; level?: Level; search?: Partial<SearchOptions>; encodings?: boolean; effort?: number };

export type CompileResult = { code: string; lines: number; ir: string; encoding: EnumEncoding; explored: number };

const DEFAULT_SEARCH: SearchOptions = { width: 6, patience: 3, maxDepth: 40, maxExplored: 4000 };
const QUICK_SEARCH: SearchOptions = { width: 1, patience: 2, maxDepth: 20, maxExplored: 400 };

const buildCache = new WeakMap<Program, Map<string, { func: Func; result: Generated; explored: number }>>();

const encodingKey = (encoding: EnumEncoding | undefined, search: SearchOptions): string =>
  `${search.width}/${search.patience}/${search.maxDepth}|${[...(encoding ?? new Map())].map(([k, v]) => `${k}:${[...v].map(([a, b]) => `${a}=${b}`).join(",")}`).join(";")}`;

const build = (program: Program, encoding: EnumEncoding | undefined, search: SearchOptions): { func: Func; result: Generated; explored: number } => {
  let cache = buildCache.get(program);
  if (!cache) {
    cache = new Map();
    buildCache.set(program, cache);
  }
  const key = encodingKey(encoding, search);
  const hit = cache.get(key);
  if (hit) {
    return { ...hit, explored: 0 };
  }
  const result = buildUncached(program, encoding, search);
  cache.set(key, result);
  return result;
};

const buildUncached = (program: Program, encoding: EnumEncoding | undefined, search: SearchOptions, flags?: (func: Func) => boolean): { func: Func; result: Generated; explored: number } => {
  const lowered = lowerProgram(program, encoding);
  if (flags) {
    simplifyCfg(lowered.func);
  }
  if (flags && !flags(lowered.func)) {
    throw new CompileError("no state to split");
  }
  optimizeIr(lowered.func);
  let best = beamSearch(lowered.func, { unsafeDevices: lowered.presenceChecked }, search);
  const remaining = () => best.explored < (search.maxExplored ?? Infinity);
  const measure = (func: Func, mode: "source" | "scheduled" | "identities" | "stream") => {
    if (!remaining()) {
      return;
    }
    ++best.explored;
    try {
      const result = generate(func, true, mode === "source", mode === "stream");
      if ((mode === "identities" || result.rolled) && betterResult(result, best.result)) {
        best = { func, result, explored: best.explored };
      }
    } catch (error) {
      if (!(error instanceof CompileError)) {
        throw error;
      }
    }
  };
  if (remaining() && [...best.func.blocks.values()].some((b) => b.insts.some((i, n) =>
    i.k === "load" && b.insts[n + 1]?.k === "load" && b.insts[n + 2]?.k === "load"))) {
    const streamed = cloneFunc(best.func);
    if (streamReductions(streamed)) {
      measure(streamed, "stream");
    }
  }
  const repeatedPauses = [...lowered.func.blocks.values()].some((block) =>
    block.insts.filter((i) => i.k === "yield" || i.k === "sleep").length >= 3);
  if (remaining() && (repeatedPauses || best.result.lines.length > game.limits.lines)) {
    const { func } = lowerProgram(program, encoding);
    simplifyCfg(func);
    const hasConstantOps = [...func.blocks.values()].some((block) =>
      block.insts.some((i) => i.k === "op" && i.args.every((o) => o.k === "c")));
    if (hasConstantOps) {
      const original = cloneFunc(func);
      const shared = commonSubexpressions(func);
      blendScaledSums(func);
      foldWholeReads(func);
      dropDeviceClamps(func);
      dropSettledLimits(func);
      eliminateDeadCode(func);
      measure(func, "source");
      measure(func, "scheduled");
      const early = cloneFunc(func);
      if ([negateConstantFactors(early), hoistStackWrites(early)].some(Boolean)) {
        eliminateDeadCode(early);
        measure(early, "source");
        measure(early, "scheduled");
      }
      if (shared) {
        eliminateDeadCode(original);
        measure(original, "source");
      }
      if (remaining()) {
        const indexed = cloneFunc(func);
        if (foldStackAddresses(indexed)) {
          eliminateDeadCode(indexed);
          measure(indexed, "source");
          measure(indexed, "scheduled");
        }
      }
    }
  }
  if (remaining() && best.result.rolled && [...lowered.func.blocks.values()].some((block) =>
    block.insts.filter((i) => i.k === "op" && ["add", "sub", "mul", "div"].includes(i.op)).length >= 3)) {
    const { func } = lowerProgram(program, encoding);
    optimizeIr(func, true);
    measure(func, "identities");
  }
  for (const first of [false, true]) {
    const shifted = cloneFunc(best.func);
    if (shiftCarriedValues(shifted, first)) {
      const result = generate(shifted);
      if (betterResult(result, best.result)) {
        best = { func: shifted, result, explored: best.explored + 1 };
        break;
      }
    }
  }
  for (const origin of new Set([best.func, lowered.func])) {
    const cyclic = cloneFunc(origin);
    if (!advanceCyclicStates(cyclic)) {
      continue;
    }
    try {
      const result = generate(cyclic);
      if (result.lines.length < best.result.lines.length) {
        best = { func: cyclic, result, explored: best.explored + 1 };
      }
    } catch (error) {
      if (!(error instanceof CompileError)) {
        throw error;
      }
    }
  }
  const settled = cloneFunc(best.func);
  if (settleLimitedConstants(settled)) {
    optimizeIr(settled);
    const result = attemptGenerate(settled);
    if (result && betterResult(result, best.result)) {
      best = { func: settled, result, explored: best.explored + 1 };
    }
  }
  const refined = refineListing(best.result.lines, lowered.devices);
  if (refined) {
    best = { ...best, result: { ...best.result, lines: refined, chars: refined.reduce((sum, line) => sum + line.length + 1, 0) } };
  }
  if (experimental() && repeatsFreely(best.func, lowered.devices)) {
    const lines = withoutPause(best.result.lines);
    if (lines) {
      best = { ...best, result: { ...best.result, lines, chars: lines.reduce((sum, line) => sum + line.length + 1, 0) } };
    }
  }
  return best;
};

const attemptGenerate = (func: Func): Generated | undefined => {
  try {
    return generate(func);
  } catch (error) {
    if (error instanceof CompileError) {
      return undefined;
    }
    throw error;
  }
};

const integerConstants = (func: Func): number[] => {
  const values = new Set<number>();
  for (const block of func.blocks.values()) {
    for (const o of [...block.insts.flatMap(instUses), ...termUses(block.term)]) {
      if (o.k === "c" && Number.isInteger(o.v) && Math.abs(o.v) <= 64) {
        values.add(o.v);
      }
    }
  }
  return [...values];
};

const walkExprs = (program: Program, visit: (e: Expr) => void): void => {
  const expr = (e: Expr | undefined): void => {
    if (!e) {
      return;
    }
    visit(e);
    switch (e.k) {
      case "field":
        expr(e.target);
        return;
      case "call":
        expr(e.callee);
        e.args.forEach(expr);
        return;
      case "unary":
        expr(e.operand);
        return;
      case "binary":
        expr(e.left);
        expr(e.right);
        return;
      case "if":
        expr(e.cond);
        expr(e.then);
        expr(e.else);
        return;
      case "match":
        expr(e.subject);
        e.arms.forEach((a) => {
          expr(a.guard);
          expr(a.body);
        });
        return;
      case "block":
        e.stmts.forEach((s) => {
          if (s.k === "let" || s.k === "assign") {
            expr(s.value);
            if (s.k === "assign") {
              expr(s.target);
            }
          } else if (s.k === "sleep") {
            expr(s.seconds);
          } else if (s.k === "wait") {
            expr(s.cond);
          } else if (s.k === "expr") {
            expr(s.expr);
          }
        });
        expr(e.result);
        return;
      case "lambda":
        expr(e.body);
        return;
      case "tuple":
        e.items.forEach(expr);
        return;
      default:
        return;
    }
  };
  for (const item of program.items) {
    if (item.k === "fn") {
      expr(item.body);
    } else if (item.k === "const") {
      expr(item.value);
    }
  }
};

const constantOf = (e: Expr): number | undefined => {
  if (e.k === "num") {
    return e.value;
  }
  if (e.k === "field" && e.target.k === "name") {
    return game.enums[e.target.name]?.[e.name];
  }
  if (e.k === "block" && e.stmts.length === 0 && e.result) {
    return constantOf(e.result);
  }
  return undefined;
};

const encodingProposals = (program: Program, enums: { name: string; variants: string[] }[]): EnumEncoding[] => {
  const proposals: EnumEncoding[] = [];
  walkExprs(program, (e) => {
    if (e.k !== "match") {
      return;
    }
    const mapping = new Map<string, number>();
    const variantsOf = (p: Pattern): string[] => (p.k === "name" || p.k === "qualified" ? [p.name] : p.k === "or" ? p.alts.flatMap(variantsOf) : []);
    for (const arm of e.arms) {
      const value = constantOf(arm.body);
      if (value === undefined || arm.guard) {
        return;
      }
      for (const v of variantsOf(arm.pattern)) {
        mapping.set(v, value);
      }
    }
    const target = enums.find((en) => en.variants.every((v) => mapping.has(v)) && en.variants.length === mapping.size);
    if (target && new Set(mapping.values()).size === mapping.size) {
      proposals.push(new Map([[target.name, mapping]]));
    }
  });
  return proposals;
};

const encodingSearch = (program: Program, search: SearchOptions, maxBuilds: number): { encoding: EnumEncoding; result: Generated; func: Func; explored: number } => {
  const base = lowerProgram(program);
  const free = base.enums.filter((e) => !base.observedEnums.has(e.name) && e.variants.length > 1);
  const encoding: EnumEncoding = new Map(base.enums.map((e) => [e.name, new Map(e.variants.map((v, n) => [v, e.values[n] ?? n]))]));
  const quick = QUICK_SEARCH;
  let best = build(program, encoding, quick);
  let explored = best.explored;
  if (free.length === 0) {
    const full = build(program, encoding, search);
    return { encoding, ...full, explored: explored + full.explored };
  }
  const constants = integerConstants(base.func);
  for (const proposal of encodingProposals(program, free)) {
    const trial = new Map([...encoding].map(([k, v]) => [k, new Map(v)]));
    for (const [k, v] of proposal) {
      trial.set(k, v);
    }
    const result = build(program, trial, quick);
    explored += result.explored;
    if (betterResult(result.result, best.result)) {
      best = result;
      for (const [k, v] of trial) {
        encoding.set(k, v);
      }
    }
  }
  const cloneEncoding = (e: EnumEncoding): EnumEncoding => new Map([...e].map(([k, v]) => [k, new Map(v)]));
  let builds = 0;
  const exhausted = (): boolean => builds >= maxBuilds;
  for (let round = 0; round < 8 && !exhausted(); ++round) {
    let improvedEncoding: EnumEncoding | undefined;
    let improvedResult = best;
    for (const e of free) {
      const palette = [...new Set([...Array.from({ length: e.variants.length + 3 }, (_, n) => n - 1), ...constants.filter((c) => c >= -2 && c <= 12)])];
      const current = encoding.get(e.name) ?? new Map<string, number>();
      for (const variant of e.variants) {
        for (const value of palette) {
          if (exhausted()) {
            break;
          }
          ++builds;
          const taken = [...current].some(([v, x]) => v !== variant && x === value);
          if (taken || current.get(variant) === value) {
            const other = [...current].find(([v, x]) => v !== variant && x === value);
            if (!other) {
              continue;
            }
            const trial = cloneEncoding(encoding);
            const map = trial.get(e.name);
            const mine = current.get(variant);
            if (!map || mine === undefined) {
              continue;
            }
            map.set(other[0], mine);
            map.set(variant, value);
            const result = build(program, trial, quick);
            explored += result.explored;
            if (betterResult(result.result, improvedResult.result)) {
              improvedEncoding = trial;
              improvedResult = result;
            }
            continue;
          }
          const trial = cloneEncoding(encoding);
          trial.get(e.name)?.set(variant, value);
          const result = build(program, trial, quick);
          explored += result.explored;
          if (betterResult(result.result, improvedResult.result)) {
            improvedEncoding = trial;
            improvedResult = result;
          }
        }
      }
    }
    if (!improvedEncoding) {
      break;
    }
    for (const [k, v] of improvedEncoding) {
      encoding.set(k, v);
    }
    best = improvedResult;
  }
  const full = build(program, encoding, search);
  let chosen = betterResult(full.result, best.result) || full.result.lines.length === best.result.lines.length ? full : best;
  for (const { name, variants } of free) {
    const [neutral, negative, positive] = variants;
    if (variants.length !== 3 || !neutral || !negative || !positive || exhausted()) {
      continue;
    }
    const trial = cloneEncoding(encoding);
    const signed = new Map([[neutral, 0], [negative, -1], [positive, 1]]);
    trial.set(name, signed);
    ++builds;
    const candidate = build(program, trial, search);
    explored += candidate.explored;
    if (betterResult(candidate.result, chosen.result)) {
      encoding.set(name, signed);
      chosen = candidate;
    }
  }
  return { encoding, ...chosen, explored: explored + full.explored };
};

const hashCall = (token: string): string | undefined => {
  if (!/^-?\d+$/.test(token)) {
    return undefined;
  }
  const text = hashSource(Number(token));
  return text !== undefined && /^[\x20-\x7e]*$/.test(text) && !text.includes('"') ? `HASH("${text}")` : undefined;
};

const nameHashes = (lines: string[]): string[] => {
  const named = lines.map((line) => {
    let length = line.length;
    return line
      .split(" ")
      .map((token) => {
        const call = hashCall(token);
        if (!call || length + call.length - token.length > game.limits.lineLength) {
          return token;
        }
        length += call.length - token.length;
        return call;
      })
      .join(" ");
  });
  return named.join("\n").length <= game.limits.fileSize ? named : lines;
};

const betterResult = (a: Generated, b: Generated): boolean => a.lines.length < b.lines.length || (a.lines.length === b.lines.length && a.chars < b.chars);

const RESERVED = /^(r+\d+|dr*\d+|sp|ra|db|start|end|step\d+)$/;

const nameDevices = (lines: string[], devices: DeviceVal[]): string[] => {
  const taken = new Set(lines.flatMap((line) => line.split(" ")));
  const pins = new Map<string, string>();
  for (const device of devices) {
    const { binding, label } = device;
    if (binding.k === "pin" && /^[A-Za-z_]\w*$/.test(label) && !RESERVED.test(label) && !taken.has(label) && ![...pins.values()].includes(label)) {
      pins.set(`d${binding.pin}`, label);
    }
  }
  const named = lines.map((line) => line.split(" ").map((token) => pins.get(token) ?? token).join(" "));
  return [...[...pins].map(([pin, label]) => `alias ${label} ${pin}`), ...named];
};

const withFlags = (program: Program, search: SearchOptions, flags: (func: Func) => boolean): { func: Func; result: Generated; explored: number } | undefined => {
  try {
    return buildUncached(program, undefined, search, flags);
  } catch (error) {
    if (error instanceof CompileError) {
      return undefined;
    }
    throw error;
  }
};

const compileReadable = (program: Program): CompileResult => {
  const lowered = lowerProgram(program);
  simplifyCfg(lowered.func);
  const lines = nameDevices(nameHashes(generate(lowered.func, false).lines), lowered.devices);
  return { code: lines.join("\n"), lines: lines.length, ir: formatFunc(lowered.func), encoding: new Map(), explored: 1 };
};

export const compile = (source: string, options: CompileOptions = {}): CompileResult => {
  const program = parse(source);
  const level = options.optimize === false ? 0 : options.level ?? DEFAULT_LEVEL;
  if (level === 0) {
    return compileReadable(program);
  }
  return withLevel(level, () => {
    const search = { ...DEFAULT_SEARCH, ...options.search };
    const found = options.encodings === false ? { encoding: new Map(), ...build(program, undefined, search) } : encodingSearch(program, search, options.effort ?? 120);
    const result = [splitStates, mirrorBands].reduce((best, flags) => {
      const split = withFlags(program, search, flags);
      return split && betterResult(split.result, best.result) ? { ...best, ...split } : best;
    }, found);
    return { code: nameHashes(result.result.lines).join("\n"), lines: result.result.lines.length, ir: formatFunc(result.func), encoding: result.encoding, explored: result.explored };
  });
};
