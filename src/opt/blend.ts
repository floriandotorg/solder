import { konst, useCounts, type Func, type Inst, type Operand } from "../ir/ir";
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
