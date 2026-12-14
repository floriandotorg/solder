import { game } from "../game";
import { pureOps } from "../ic10/semantics";
import { instUses, konst, termUses, vref, type Func, type Inst, type Operand } from "../ir/ir";
import { valueSets } from "./fold";
import { substitute } from "./util";

export const CLAMPED_PROPS = new Set(["On", "Open", "Lock", "Activate"].map((n) => game.logicTypes[n]));

export const storeBool = (v: number): number => (Number.isNaN(v) ? NaN : Math.trunc(Math.min(Math.max(Math.fround(v), 0), 1)));

export const UNARY = ["abs", "sgn", "seqz", "snez", "sltz", "sgtz", "slez", "sgez", "floor", "ceil", "round", "trunc", "sqrt", "not"];
export const BINARY = ["add", "sub", "mul", "div", "mod", "max", "min", "slt", "sgt", "sle", "sge", "seq", "sne", "and", "or", "xor", "pow", "sll", "sra"];
export const TERNARY = ["clamp", "lerp"];
const MAX_ASSIGNMENTS = 64;

const evaluate = (op: string, args: number[]): number | undefined => {
  try {
    return pureOps[op]?.eval(args);
  } catch {
    return undefined;
  }
};

type Vector = number[];
type Source = { operand: Operand; values: Vector };
export type Found = { cost: number; op?: string; args: Operand[]; first?: { op: string; args: Operand[] } };

const equalTarget = (values: (number | undefined)[], target: Vector, clamp: boolean): boolean =>
  values.length === target.length &&
  values.every((v, n) => {
    const t = target[n];
    if (v === undefined || t === undefined) {
      return false;
    }
    const a = clamp ? storeBool(v) : v;
    return Object.is(a, t) || a === t;
  });

type IndexedArg = { source: number } | { constant: number } | { intermediate: true };
type IndexedFound = { cost: number; op?: string; args: IndexedArg[]; first?: { op: string; args: IndexedArg[] } };

const INTERMEDIATE = -1000000;

const searchCache = new Map<string, IndexedFound | null>();

export const searchFunction = (sources: Source[], target: Vector, pool: number[], clamp: boolean, maxCost = 1): Found | undefined => {
  const key = `${clamp ? "c" : "x"}${maxCost}|${target.join(",")}|${pool.join(",")}|${sources.map((src) => src.values.join(",")).join(";")}`;
  let indexed = searchCache.get(key);
  if (indexed === undefined) {
    const indexedSources = sources.map((src, n): Source => ({ operand: { k: "v", id: -1 - n }, values: src.values }));
    const found = searchUncached(indexedSources, target, pool, clamp, maxCost >= 2);
    const toIndexed = (a: Operand): IndexedArg => (a.k === "c" ? { constant: a.v } : a.id === INTERMEDIATE ? { intermediate: true } : { source: -1 - a.id });
    indexed = found
      ? { cost: found.cost, op: found.op, args: found.args.map(toIndexed), first: found.first ? { op: found.first.op, args: found.first.args.map(toIndexed) } : undefined }
      : null;
    if (searchCache.size > 50000) {
      searchCache.clear();
    }
    searchCache.set(key, indexed);
  }
  if (!indexed) {
    return undefined;
  }
  const fromIndexed = (a: IndexedArg): Operand => ("constant" in a ? konst(a.constant) : "intermediate" in a ? { k: "v", id: INTERMEDIATE } : (sources[a.source]?.operand ?? konst(NaN)));
  return {
    cost: indexed.cost,
    op: indexed.op,
    args: indexed.args.map(fromIndexed),
    first: indexed.first ? { op: indexed.first.op, args: indexed.first.args.map(fromIndexed) } : undefined,
  };
};

const TABLE_BITS = 53;

export const packedTable = (positions: Vector, target: Vector, clamp: boolean): { table: number; width: number } | undefined => {
  const fields = target.map((t) => (clamp ? storeBool(t) : t));
  const valid = (v: number): boolean => Number.isInteger(v) && v >= 0 && !Object.is(v, -0);
  if (positions.length !== fields.length || !positions.every(valid) || !fields.every(valid)) {
    return undefined;
  }
  const width = Math.max(1, ...fields.map((t) => t.toString(2).length));
  const bits = new Map<number, number>();
  for (const [n, position] of positions.entries()) {
    const field = fields[n] ?? 0;
    if (position + width > TABLE_BITS) {
      return undefined;
    }
    for (let k = 0; k < width; ++k) {
      const bit = Math.floor(field / 2 ** k) % 2;
      if ((bits.get(position + k) ?? bit) !== bit) {
        return undefined;
      }
      bits.set(position + k, bit);
    }
  }
  const table = [...bits].reduce((sum, [position, bit]) => sum + bit * 2 ** position, 0);
  return positions.every((position, n) => evaluate("ext", [table, position, width]) === fields[n]) ? { table, width } : undefined;
};

const oneStep = (sources: Source[], constants: Source[]): { op: string; args: Source[]; values: Vector }[] => {
  const result: { op: string; args: Source[]; values: Vector }[] = [];
  const seen = new Set<string>(sources.map((s) => s.values.join(",")));
  const push = (op: string, args: Source[]): void => {
    const values: number[] = [];
    for (let n = 0; n < (args[0]?.values.length ?? 0); ++n) {
      const v = evaluate(op, args.map((a) => a.values[n] ?? NaN));
      if (v === undefined || !Number.isFinite(v)) {
        return;
      }
      values.push(v);
    }
    const key = values.join(",");
    if (!seen.has(key)) {
      seen.add(key);
      result.push({ op, args, values });
    }
  };
  for (const op of UNARY) {
    for (const s of sources) {
      push(op, [s]);
    }
  }
  const operands = [...sources, ...constants];
  for (const op of BINARY) {
    for (const a of operands) {
      for (const b of operands) {
        if (a.operand.k === "c" && b.operand.k === "c") {
          continue;
        }
        push(op, [a, b]);
      }
    }
  }
  return result;
};

const twoSteps = (sources: Source[], target: Vector, constants: Source[], clamp: boolean): Found | undefined => {
  if (sources.length !== 1) {
    return undefined;
  }
  const others = [...sources, ...constants];
  for (const first of oneStep(sources, constants)) {
    const intermediate: Source = { operand: { k: "v", id: INTERMEDIATE }, values: first.values };
    const hit = (values: (number | undefined)[]): boolean => equalTarget(values, target, clamp);
    const finish = (op: string, args: Source[]): Found => ({ cost: 2, op, args: args.map((a) => a.operand), first: { op: first.op, args: first.args.map((a) => a.operand) } });
    if (hit(intermediate.values)) {
      return { cost: 1, op: first.op, args: first.args.map((a) => a.operand) };
    }
    for (const op of UNARY) {
      if (hit(intermediate.values.map((v) => evaluate(op, [v])))) {
        return finish(op, [intermediate]);
      }
    }
    for (const op of BINARY) {
      for (const other of others) {
        if (hit(intermediate.values.map((v, n) => evaluate(op, [v, other.values[n] ?? NaN])))) {
          return finish(op, [intermediate, other]);
        }
        if (hit(intermediate.values.map((v, n) => evaluate(op, [other.values[n] ?? NaN, v])))) {
          return finish(op, [other, intermediate]);
        }
      }
    }
    const packed = packedTable(intermediate.values, target, clamp);
    if (packed) {
      const literal = (v: number): Source => ({ operand: konst(v), values: target.map(() => v) });
      return finish("ext", [literal(packed.table), intermediate, literal(packed.width)]);
    }
  }
  return undefined;
};

const searchUncached = (sources: Source[], target: Vector, pool: number[], clamp: boolean, deeper = true): Found | undefined => {
  for (const s of sources) {
    if (equalTarget(s.values, target, clamp)) {
      return { cost: 0, args: [s.operand] };
    }
  }
  const first = target[0];
  if (first !== undefined && target.every((t) => Object.is(t, first))) {
    return { cost: 0, args: [konst(first)] };
  }
  const constants: Source[] = pool.map((c) => ({ operand: konst(c), values: target.map(() => c) }));
  for (const op of UNARY) {
    for (const s of sources) {
      if (equalTarget(s.values.map((v) => evaluate(op, [v])), target, clamp)) {
        return { cost: 1, op, args: [s.operand] };
      }
    }
  }
  const operands = [...sources, ...constants];
  for (const op of BINARY) {
    for (const a of operands) {
      for (const b of operands) {
        if (a.operand.k === "c" && b.operand.k === "c") {
          continue;
        }
        if (equalTarget(a.values.map((v, n) => evaluate(op, [v, b.values[n] ?? NaN])), target, clamp)) {
          return { cost: 1, op, args: [a.operand, b.operand] };
        }
      }
    }
  }
  const small = [...sources, ...constants.slice(0, 10)];
  for (const op of TERNARY) {
    for (const a of small) {
      for (const b of small) {
        for (const c of small) {
          if (a.operand.k === "c" && b.operand.k === "c" && c.operand.k === "c") {
            continue;
          }
          if (equalTarget(a.values.map((v, n) => evaluate(op, [v, b.values[n] ?? NaN, c.values[n] ?? NaN])), target, clamp)) {
            return { cost: 1, op, args: [a.operand, b.operand, c.operand] };
          }
        }
      }
    }
  }
  for (const cond of sources) {
    for (const a of operands) {
      for (const b of operands) {
        if (equalTarget(cond.values.map((c, n) => (c !== 0 ? a.values[n] : b.values[n])), target, clamp)) {
          return { cost: 1, op: "select", args: [cond.operand, a.operand, b.operand] };
        }
      }
    }
  }
  for (const position of sources) {
    const packed = packedTable(position.values, target, clamp);
    if (packed) {
      return { cost: 1, op: "ext", args: [konst(packed.table), position.operand, konst(packed.width)] };
    }
  }
  return deeper ? twoSteps(sources, target, constants, clamp) : undefined;
};

type Def = Extract<Inst, { k: "op" }>;

type Tree = { exclusive: Def[]; shared: number[]; leaves: number[] };

const analyzeTree = (root: number, defs: Map<number, Def>, uses: Map<number, number>): Tree => {
  const exclusive: Def[] = [];
  const shared = new Set<number>();
  const leaves = new Set<number>();
  const seen = new Set<number>();
  const visit = (id: number, owned: boolean): void => {
    if (seen.has(id)) {
      return;
    }
    seen.add(id);
    const def = defs.get(id);
    if (!def) {
      leaves.add(id);
      return;
    }
    const stillOwned = owned && (id === root || (uses.get(id) ?? 0) === 1);
    if (stillOwned) {
      exclusive.push(def);
    } else {
      shared.add(id);
    }
    for (const a of def.args) {
      if (a.k === "v") {
        visit(a.id, stillOwned);
      }
    }
  };
  visit(root, true);
  return { exclusive, shared: [...shared], leaves: [...leaves] };
};

const assignments = (leaves: number[], sets: Map<number, Set<number> | null>): Map<number, number>[] | undefined => {
  let result: Map<number, number>[] = [new Map()];
  for (const leaf of leaves) {
    const set = sets.get(leaf);
    if (!set || set.size === 0) {
      return undefined;
    }
    const next: Map<number, number>[] = [];
    for (const partial of result) {
      for (const v of set) {
        next.push(new Map([...partial, [leaf, v]]));
      }
    }
    if (next.length > MAX_ASSIGNMENTS) {
      return undefined;
    }
    result = next;
  }
  return result;
};

const evaluateNode = (id: number, defs: Map<number, Def>, env: Map<number, number>, memo: Map<number, number | undefined>): number | undefined => {
  const known = env.get(id);
  if (known !== undefined) {
    return known;
  }
  if (memo.has(id)) {
    return memo.get(id);
  }
  const def = defs.get(id);
  if (!def) {
    return undefined;
  }
  const args = def.args.map((a) => (a.k === "c" ? a.v : evaluateNode(a.id, defs, env, memo)));
  const result = args.some((a) => a === undefined) ? undefined : evaluate(def.op, args.map((a) => a ?? NaN));
  memo.set(id, result);
  return result;
};

const constantPool = (func: Func, target: number[]): number[] => {
  const pool = new Set<number>([0, 1, -1, 2, 0.5, ...target]);
  for (const block of func.blocks.values()) {
    for (const o of [...block.insts.flatMap(instUses), ...termUses(block.term)]) {
      if (o.k === "c" && Number.isFinite(o.v) && Math.abs(o.v) < 1e6 && pool.size < 24) {
        pool.add(o.v);
      }
    }
  }
  return [...pool].filter((v) => Number.isFinite(v));
};

export const superoptimizeFinite = (func: Func): boolean => {
  const sets = valueSets(func);
  const defs = new Map<number, Def>();
  const uses = new Map<number, number>();
  const definedIn = new Map<number, number>();
  for (const block of func.blocks.values()) {
    block.params.forEach((p) => definedIn.set(p, block.id));
    for (const inst of block.insts) {
      if (inst.k === "op") {
        defs.set(inst.dst, inst);
      }
      if ("dst" in inst) {
        definedIn.set(inst.dst, block.id);
      }
      for (const o of instUses(inst)) {
        if (o.k === "v") {
          uses.set(o.id, (uses.get(o.id) ?? 0) + 1);
        }
      }
    }
    for (const o of termUses(block.term)) {
      if (o.k === "v") {
        uses.set(o.id, (uses.get(o.id) ?? 0) + 1);
      }
    }
  }
  const attempt = (rootId: number, clamp: boolean, available: Set<number>): Found | undefined => {
    const tree = analyzeTree(rootId, defs, uses);
    if (tree.exclusive.length === 0 || tree.leaves.length === 0 || tree.leaves.length > 2) {
      return undefined;
    }
    const envs = assignments(tree.leaves, sets);
    if (!envs) {
      return undefined;
    }
    const memos = envs.map(() => new Map<number, number | undefined>());
    const raw = envs.map((env, n) => evaluateNode(rootId, defs, env, memos[n] ?? new Map()));
    if (raw.some((r) => r === undefined)) {
      return undefined;
    }
    const target = raw.map((r) => (clamp ? storeBool(r ?? NaN) : (r ?? NaN)));
    const sourceIds = [...tree.leaves, ...tree.shared].filter((id) => available.has(id));
    const sources: Source[] = sourceIds.map((id) => ({ operand: vref(id), values: envs.map((env, n) => evaluateNode(id, defs, env, memos[n] ?? new Map()) ?? NaN) }));
    const found = searchFunction(sources, target, constantPool(func, target), clamp, Math.min(2, tree.exclusive.length - 1));
    return found && found.cost < tree.exclusive.length ? found : undefined;
  };
  const materialize = (found: Found): { insts: Inst[]; result: Operand } => {
    if (!found.op) {
      return { insts: [], result: found.args[0] ?? konst(0) };
    }
    const insts: Inst[] = [];
    let args = found.args;
    if (found.first) {
      const middle = func.newVar();
      insts.push({ k: "op", op: found.first.op, dst: middle, args: found.first.args });
      args = args.map((a) => (a.k === "v" && a.id === INTERMEDIATE ? vref(middle) : a));
    }
    const dst = func.newVar();
    insts.push({ k: "op", op: found.op, dst, args });
    return { insts, result: vref(dst) };
  };
  let changed = false;
  const replacements = new Map<number, Operand>();
  for (const block of func.blocks.values()) {
    const available = new Set<number>([...definedIn].filter(([, b]) => b !== block.id).map(([id]) => id));
    block.params.forEach((p) => available.add(p));
    const rewritten: Inst[] = [];
    for (const inst of block.insts) {
      if (inst.k === "op" && (uses.get(inst.dst) ?? 0) > 0 && !replacements.has(inst.dst)) {
        const found = attempt(inst.dst, false, available);
        if (found) {
          const built = materialize(found);
          rewritten.push(...built.insts, inst);
          replacements.set(inst.dst, built.result);
          changed = true;
          if ("dst" in inst) {
            available.add(inst.dst);
          }
          continue;
        }
      }
      const value = "value" in inst ? inst.value : undefined;
      const isStore = inst.k === "store" || inst.k === "storeBatch";
      if (value?.k === "v" && isStore && inst.prop.k === "c" && CLAMPED_PROPS.has(inst.prop.v) && (uses.get(value.id) ?? 0) === 1 && defs.has(value.id)) {
        const found = attempt(value.id, true, available);
        if (found) {
          const built = materialize(found);
          rewritten.push(...built.insts, { ...inst, value: built.result });
          changed = true;
          continue;
        }
      }
      rewritten.push(inst);
      if ("dst" in inst) {
        available.add(inst.dst);
      }
    }
    block.insts = rewritten;
  }
  substitute(func, replacements);
  return changed;
};
