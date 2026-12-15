import { konst, useCounts, type Func, type Inst, type Operand } from "../ir/ir";
import { substitute } from "./util";
import { valueRanges, type Range } from "./ranges";

type Op = Extract<Inst, { k: "op" }>;

const numeric = (o: Operand | undefined): number | undefined => (o?.k === "c" && Number.isFinite(o.v) ? o.v : undefined);

export const blendScaledSums = (func: Func): boolean => {
  const defs = new Map<number, Op>();
  const candidates: Op[] = [];
  for (const block of func.blocks.values()) {
    for (const inst of block.insts) {
      if (inst.k === "op") {
        defs.set(inst.dst, inst);
        if (inst.op === "add" || inst.op === "sgt" || inst.op === "sge") {
          candidates.push(inst);
        }
      }
    }
  }
  if (![...defs.values()].some((inst) => inst.op === "max" || inst.op === "clamp")) {
    return false;
  }
  const uses = useCounts(func);
  let ranges: Map<number, Range> | undefined;
  const within = (o: Operand, lo: number, hi: number): boolean => {
    if (o.k === "c") {
      return o.v >= lo && o.v <= hi;
    }
    ranges ??= valueRanges(func);
    const range = ranges.get(o.id);
    return !!range && range.lo >= lo && range.hi <= hi;
  };
  const definition = (o: Operand | undefined): Op | undefined => (o?.k === "v" ? defs.get(o.id) : undefined);
  const floored = (o: Operand | undefined): { value: Operand; floor: number } | undefined => {
    const def = definition(o);
    const [a, b] = def?.op === "max" ? def.args : [];
    const floor = numeric(a) ?? numeric(b);
    const value = numeric(a) === undefined ? a : b;
    return floor !== undefined && value && numeric(value) === undefined ? { value, floor } : undefined;
  };
  let changed = false;
  for (const inst of candidates) {
    const [first, second] = inst.args;
    if (inst.op !== "add") {
      const limit = numeric(second);
      const lower = floored(first);
      if (lower && limit !== undefined && (inst.op === "sgt" ? limit >= lower.floor : limit > lower.floor)) {
        inst.args = [lower.value, konst(limit)];
        changed = true;
      }
      const bounded = definition(first);
      const [inner, low, high] = bounded?.op === "clamp" ? bounded.args.map(numeric) : [];
      const source = bounded?.args[0];
      const inside = low !== undefined && high !== undefined && limit !== undefined && (inst.op === "sgt" ? low <= limit && limit < high : low < limit && limit <= high);
      if (inside && inner === undefined && source) {
        inst.args = [source, konst(limit)];
        changed = true;
      }
      continue;
    }
    for (const [fixed, scaled] of [[first, second], [second, first]]) {
      const base = numeric(fixed);
      const product = definition(scaled);
      if (base === undefined || scaled?.k !== "v" || product?.op !== "mul" || uses.get(scaled.id) !== 1) {
        continue;
      }
      const [x, y] = product.args;
      const factor = numeric(x) ?? numeric(y);
      const weight = numeric(x) === undefined ? x : y;
      if (factor === undefined || !weight || numeric(weight) !== undefined) {
        continue;
      }
      const end = base + factor;
      if (!Number.isFinite(end) || !Object.is(end - base, factor)) {
        continue;
      }
      const lower = floored(weight);
      const clamped = definition(weight);
      const [inner, low, high] = clamped?.op === "clamp" ? clamped.args : [];
      const source = lower && lower.floor === 0 && within(lower.value, -Infinity, 1) ? lower.value
        : inner && numeric(low) === 0 && numeric(high) === 1 ? inner
          : within(weight, 0, 1) ? weight : undefined;
      if (!source) {
        continue;
      }
      inst.op = "lerp";
      inst.args = [konst(base), konst(end), source];
      changed = true;
      break;
    }
  }
  return changed;
};

const ROUNDS = new Set(["round", "floor", "ceil", "trunc", "abs"]);

export const foldWholeReads = (func: Func): boolean => {
  const whole = new Set<number>();
  for (const block of func.blocks.values()) {
    for (const inst of block.insts) {
      if (inst.k === "load" && inst.fact === "whole") {
        whole.add(inst.dst);
      }
    }
  }
  if (whole.size === 0) {
    return false;
  }
  const is = (o: Operand | undefined): o is Extract<Operand, { k: "v" }> => o?.k === "v" && whole.has(o.id);
  const replacements = new Map<number, Operand>();
  for (const block of func.blocks.values()) {
    block.insts = block.insts.filter((inst) => {
      if (inst.k !== "op") {
        return true;
      }
      const [a, b] = inst.args;
      const kept = ROUNDS.has(inst.op) && is(a) ? a
        : inst.op === "max" && is(a) && (numeric(b) ?? 1) <= 0 ? a
          : inst.op === "max" && is(b) && (numeric(a) ?? 1) <= 0 ? b : undefined;
      if (!kept) {
        return true;
      }
      replacements.set(inst.dst, kept);
      return false;
    });
  }
  substitute(func, replacements);
  return replacements.size > 0;
};

export const dropDeviceClamps = (func: Func): boolean => {
  const defs = new Map<number, Op>();
  for (const block of func.blocks.values()) {
    for (const inst of block.insts) {
      if (inst.k === "op") {
        defs.set(inst.dst, inst);
      }
    }
  }
  const unclamped = (value: Operand, [low, high]: readonly [number, number]): Operand | undefined => {
    const def = value.k === "v" ? defs.get(value.id) : undefined;
    const [a, b, c] = def?.args ?? [];
    if (!def || !a) {
      return undefined;
    }
    if (def.op === "clamp" && (numeric(b) ?? Infinity) <= low && (numeric(c) ?? -Infinity) >= high) {
      return a;
    }
    const bound = numeric(a) ?? numeric(b);
    const inner = numeric(a) === undefined ? a : b;
    const loose = def.op === "max" ? (bound ?? Infinity) <= low : def.op === "min" ? (bound ?? -Infinity) >= high : false;
    return loose && inner?.k === "v" ? inner : undefined;
  };
  let changed = false;
  for (const block of func.blocks.values()) {
    for (const inst of block.insts) {
      if ((inst.k !== "store" && inst.k !== "storeBatch") || !inst.limits) {
        continue;
      }
      for (let inner = unclamped(inst.value, inst.limits); inner; inner = unclamped(inst.value, inst.limits)) {
        inst.value = inner;
        changed = true;
      }
    }
  }
  return changed;
};

export const dropSettledLimits = (func: Func): boolean => {
  const limits = [...func.blocks.values()].flatMap((block) => block.insts.flatMap((inst) => (inst.k === "op" && (inst.op === "max" || inst.op === "min") ? [inst] : [])));
  if (limits.length === 0) {
    return false;
  }
  const ranges = valueRanges(func);
  const replacements = new Map<number, Operand>();
  for (const inst of limits) {
    const [first, second] = inst.args;
    const value = first?.k === "v" ? first : second?.k === "v" ? second : undefined;
    const bound = numeric(first?.k === "c" ? first : second);
    const range = value ? ranges.get(value.id) : undefined;
    if (!value || bound === undefined || !range || range.nan || first?.k === second?.k) {
      continue;
    }
    const leading = first?.k === "c";
    const settled = inst.op === "max" ? (leading ? range.lo >= bound : range.lo > bound) : leading ? range.hi <= bound : range.hi < bound;
    if (settled) {
      replacements.set(inst.dst, value);
    }
  }
  if (replacements.size === 0) {
    return false;
  }
  for (const block of func.blocks.values()) {
    block.insts = block.insts.filter((inst) => !("dst" in inst) || !replacements.has(inst.dst));
  }
  substitute(func, replacements);
  return true;
};
