import { pureOps } from "../ic10/semantics";
import { termEdges, type Func, type Inst, type Operand } from "../ir/ir";

export type Range = { lo: number; hi: number; nan: boolean };

const TOP: Range = { lo: -Infinity, hi: Infinity, nan: true };
const SINGLE_MAX = 3.4028234663852886e38;
const UNREACHED: Range = { lo: Infinity, hi: -Infinity, nan: false };
const BOOLEAN: Range = { lo: 0, hi: 1, nan: false };
const INTEGER: Range = { lo: -(2 ** 53), hi: 2 ** 53, nan: false };
const WIDEN_AFTER = 6;

const BITWISE = new Set(["and", "or", "xor", "nor", "not", "srl", "sra", "sll", "sla", "rol", "ror", "ext"]);
const ROUNDING = new Set(["floor", "ceil", "trunc", "round"]);

const hasNumbers = (r: Range): boolean => r.lo <= r.hi;
const unreached = (r: Range): boolean => !hasNumbers(r) && !r.nan;
const hasInfinity = (r: Range): boolean => r.lo === -Infinity || r.hi === Infinity;
const hasZero = (r: Range): boolean => r.lo <= 0 && r.hi >= 0;
const isBoolean = (r: Range): boolean => !r.nan && r.lo >= 0 && r.hi <= 1;
const lower = (v: number): number => (Number.isNaN(v) ? -Infinity : v);
const upper = (v: number): number => (Number.isNaN(v) ? Infinity : v);

const constant = (v: number): Range => (Number.isNaN(v) ? { ...UNREACHED, nan: true } : { lo: v, hi: v, nan: false });

const join = (a: Range, b: Range): Range => ({ lo: Math.min(a.lo, b.lo), hi: Math.max(a.hi, b.hi), nan: a.nan || b.nan });

const negate = (a: Range): Range => ({ lo: -a.hi, hi: -a.lo, nan: a.nan });

const add = (a: Range, b: Range): Range => ({
  lo: lower(a.lo + b.lo),
  hi: upper(a.hi + b.hi),
  nan: a.nan || b.nan || (a.hi === Infinity && b.lo === -Infinity) || (a.lo === -Infinity && b.hi === Infinity),
});

const multiply = (a: Range, b: Range): Range => {
  const products = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi].map((v) => (Number.isNaN(v) ? 0 : v));
  return {
    lo: Math.min(...products),
    hi: Math.max(...products),
    nan: a.nan || b.nan || (hasZero(a) && hasInfinity(b)) || (hasZero(b) && hasInfinity(a)),
  };
};

const divide = (a: Range, b: Range): Range => {
  const nan = a.nan || b.nan || (hasZero(a) && hasZero(b)) || (hasInfinity(a) && hasInfinity(b));
  if (hasZero(b)) {
    return { lo: -Infinity, hi: Infinity, nan };
  }
  const quotients = [a.lo / b.lo, a.lo / b.hi, a.hi / b.lo, a.hi / b.hi].map((v) => (Number.isNaN(v) ? 0 : v));
  return { lo: Math.min(...quotients), hi: Math.max(...quotients), nan };
};

const minimum = (a: Range, b: Range): Range => ({ lo: Math.min(a.lo, b.lo), hi: Math.min(a.hi, b.hi), nan: a.nan || b.nan });
const maximum = (a: Range, b: Range): Range => ({ lo: Math.max(a.lo, b.lo), hi: Math.max(a.hi, b.hi), nan: a.nan || b.nan });

const absolute = (a: Range): Range => {
  if (a.lo >= 0) {
    return a;
  }
  if (a.hi <= 0) {
    return negate(a);
  }
  return { lo: 0, hi: Math.max(-a.lo, a.hi), nan: a.nan };
};

const unitInterval = (t: Range): Range => ({ lo: Math.min(Math.max(t.lo, 0), 1), hi: Math.min(Math.max(t.hi, 0), 1), nan: t.nan });

const transfer = (op: string, args: Range[]): Range => {
  if (args.some(unreached)) {
    return UNREACHED;
  }
  if (pureOps[op]?.boolResult) {
    return BOOLEAN;
  }
  if (BITWISE.has(op)) {
    return ["and", "or", "xor"].includes(op) && args.every(isBoolean) ? BOOLEAN : INTEGER;
  }
  if (op === "sgn") {
    return { lo: -1, hi: 1, nan: false };
  }
  if (!args.every(hasNumbers)) {
    return TOP;
  }
  const [a, b, c] = args;
  if (!a) {
    return TOP;
  }
  if (op === "move") {
    return a;
  }
  if (op === "abs") {
    return absolute(a);
  }
  if (ROUNDING.has(op)) {
    const round = pureOps[op];
    return round ? { lo: round.eval([a.lo]), hi: round.eval([a.hi]), nan: a.nan } : TOP;
  }
  if (op === "sqrt") {
    return { lo: Math.sqrt(Math.max(a.lo, 0)), hi: Math.sqrt(Math.max(a.hi, 0)), nan: a.nan || a.lo < 0 };
  }
  if (op === "exp") {
    return { lo: 0, hi: Infinity, nan: a.nan };
  }
  if (op === "log") {
    return { lo: -Infinity, hi: Infinity, nan: a.nan || a.lo < 0 };
  }
  if (op === "sin" || op === "cos") {
    return { lo: -1, hi: 1, nan: a.nan || hasInfinity(a) };
  }
  if (op === "atan") {
    return { lo: -2, hi: 2, nan: a.nan };
  }
  if (!b) {
    return TOP;
  }
  switch (op) {
    case "add":
      return add(a, b);
    case "sub":
      return add(a, negate(b));
    case "mul":
      return multiply(a, b);
    case "div":
      return divide(a, b);
    case "min":
      return minimum(a, b);
    case "max":
      return maximum(a, b);
    case "mod":
      return b.lo === b.hi && b.lo > 0 && Number.isFinite(b.lo) && !b.nan ? { lo: 0, hi: b.lo, nan: a.nan || hasInfinity(a) } : TOP;
    case "pow": {
      const base = a.lo === a.hi && a.lo > 0 && Number.isFinite(a.lo) && !a.nan ? a.lo : undefined;
      if (base === undefined || b.nan) {
        return TOP;
      }
      const ends = [Math.pow(base, b.lo), Math.pow(base, b.hi)];
      return { lo: Math.min(...ends), hi: Math.max(...ends), nan: false };
    }
  }
  if (!c) {
    return TOP;
  }
  switch (op) {
    case "select":
      return join(b, c);
    case "clamp":
      return minimum(maximum(a, b), c);
    case "lerp":
      return add(a, multiply(add(b, negate(a)), unitInterval(c)));
  }
  return TOP;
};

type Op = Extract<Inst, { k: "op" }>;

const MAX_TABLE_CELLS = 64;

const tableRead = (inst: Op, defs: Map<number, Op>, of: (o: Operand | undefined) => Range): Range | undefined => {
  const [source, start, length] = inst.args;
  if (inst.op !== "ext" || source?.k !== "c" || start?.k !== "v" || length?.k !== "c") {
    return undefined;
  }
  const shifted = defs.get(start.id);
  const [cell, shift] = shifted?.op === "sll" ? shifted.args : [];
  const scaled = cell !== undefined && shift?.k === "c";
  const index = of(scaled ? cell : start);
  if (unreached(index)) {
    return UNREACHED;
  }
  const stride = scaled ? 2 ** shift.v : 1;
  if (!hasNumbers(index) || index.lo < 0 || index.hi - index.lo >= MAX_TABLE_CELLS || (index.nan && !scaled)) {
    return undefined;
  }
  const positions = [...(index.nan ? [0] : []), ...Array.from({ length: Math.trunc(index.hi) - Math.trunc(index.lo) + 1 }, (_, n) => (Math.trunc(index.lo) + n) * stride)];
  try {
    const fields = positions.map((position) => pureOps.ext?.eval([source.v, position, length.v]) ?? NaN);
    return { lo: Math.min(...fields), hi: Math.max(...fields), nan: fields.some(Number.isNaN) };
  } catch {
    return undefined;
  }
};

const defined = (inst: Inst, of: (o: Operand | undefined) => Range, defs: Map<number, Op>): Range => {
  switch (inst.k) {
    case "op":
      return tableRead(inst, defs, of) ?? transfer(inst.op, inst.args.map(of));
    case "rand":
    case "devSet":
      return BOOLEAN;
    case "load":
      return inst.fact === "whole" ? { lo: 0, hi: Infinity, nan: false } : inst.fact === "unit" || inst.fact === "flag" ? { lo: 0, hi: 1, nan: false } : inst.fact === "positive" ? { lo: 0, hi: SINGLE_MAX, nan: false } : TOP;
    default:
      return TOP;
  }
};

export const valueRanges = (func: Func): Map<number, Range> => {
  const ranges = new Map<number, Range>();
  const of = (o: Operand | undefined): Range => (o === undefined ? TOP : o.k === "c" ? constant(o.v) : (ranges.get(o.id) ?? UNREACHED));
  const defs = new Map([...func.blocks.values()].flatMap((block) => block.insts.flatMap((inst): [number, Op][] => (inst.k === "op" ? [[inst.dst, inst]] : []))));
  for (let round = 0; ; ++round) {
    let changed = false;
    const update = (id: number, next: Range): void => {
      const current = ranges.get(id) ?? UNREACHED;
      const merged = join(current, next);
      if (round >= WIDEN_AFTER && hasNumbers(current)) {
        merged.lo = merged.lo < current.lo ? -Infinity : merged.lo;
        merged.hi = merged.hi > current.hi ? Infinity : merged.hi;
      }
      if (merged.lo !== current.lo || merged.hi !== current.hi || merged.nan !== current.nan || !ranges.has(id)) {
        ranges.set(id, merged);
        changed = true;
      }
    };
    for (const block of func.blocks.values()) {
      for (const inst of block.insts) {
        if ("dst" in inst) {
          update(inst.dst, defined(inst, of, defs));
        }
      }
      for (const edge of termEdges(block.term)) {
        func.blocks.get(edge.block)?.params.forEach((p, n) => update(p, of(edge.args[n])));
      }
    }
    if (!changed) {
      break;
    }
  }
  return ranges;
};

export const nanFreeVars = (func: Func): Set<number> => new Set([...valueRanges(func)].filter(([, r]) => !r.nan).map(([id]) => id));

export const nanFreeOperand = (o: Operand | undefined, nanFree: Set<number>): boolean =>
  o !== undefined && (o.k === "c" ? !Number.isNaN(o.v) : nanFree.has(o.id));
