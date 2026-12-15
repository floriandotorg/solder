import { game } from "../game";
import { netMax, netMin, pureOps } from "../ic10/semantics";
import { konst, termEdges, useCounts, vref, type Block, type Func, type Inst, type Operand } from "../ir/ir";
import { localStackAccess } from "./memory";
import { nanFreeOperand, nanFreeVars } from "./ranges";
import { substitute } from "./util";

export const BOOL_OPS = new Set(Object.entries(pureOps).filter(([, op]) => op.boolResult).map(([name]) => name));

const SLOT_VALUES = new Map<number | undefined, number[]>([
  [game.logicSlotTypes.Occupied, [0, 1]],
  [game.logicSlotTypes.SortingClass, Object.values(game.enums.SortingClass ?? {})],
]);

const typedSlotValues = (func: Func): (inst: Inst) => number[] | undefined => {
  let written: Operand[] | undefined;
  return (inst) => {
    const values = inst.k === "loadSlot" && inst.prop.k === "c" ? SLOT_VALUES.get(inst.prop.v) : undefined;
    if (inst.k !== "loadSlot" || !values?.length) {
      return undefined;
    }
    written ??= [...func.blocks.values()].flatMap((block) =>
      block.insts.flatMap((i) => (i.k === "storeSlot" || i.k === "storeBatchSlot" ? [i.prop] : [])));
    return written.some((prop) => prop.k !== "c" || (inst.prop.k === "c" && prop.v === inst.prop.v)) ? undefined : values;
  };
};

export const booleanVars = (func: Func): Set<number> => {
  const bools = new Set<number>();
  const isBool = (o: Operand | undefined): boolean => o !== undefined && (o.k === "c" ? o.v === 0 || o.v === 1 : bools.has(o.id));
  const sourcesById = new Map<number, Operand[]>();
  for (const block of func.blocks.values()) {
    const stack = new Map<number, Operand>();
    for (const inst of block.insts) {
      if (inst.k === "put" && localStackAccess(inst) && inst.addr.k === "c") {
        stack.set(inst.addr.v, inst.value);
      } else if (inst.k === "put" || inst.k === "yield" || inst.k === "sleep") {
        stack.clear();
      } else if (inst.k === "get" && localStackAccess(inst) && inst.addr.k === "c") {
        const value = stack.get(inst.addr.v);
        if (value) {
          sourcesById.set(inst.dst, [value]);
        }
      }
    }
    for (const edge of termEdges(block.term)) {
      const target = func.blocks.get(edge.block);
      target?.params.forEach((p, n) => {
        const arg = edge.args[n];
        if (arg) {
          sourcesById.set(p, [...(sourcesById.get(p) ?? []), arg]);
        }
      });
    }
  }
  for (const id of sourcesById.keys()) {
    bools.add(id);
  }
  const slots = typedSlotValues(func);
  for (const block of func.blocks.values()) {
    for (const inst of block.insts) {
      if (inst.k === "op" || inst.k === "devSet" || (inst.k === "loadSlot" && slots(inst)?.every((v) => v === 0 || v === 1))) {
        bools.add(inst.dst);
      }
    }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const block of func.blocks.values()) {
      for (const inst of block.insts) {
        if (inst.k === "devSet" || inst.k !== "op" || !bools.has(inst.dst)) {
          continue;
        }
        const args = inst.args;
        let result: boolean;
        if (BOOL_OPS.has(inst.op) || (inst.op === "ext" && isConst(args[2], 1))) {
          result = true;
        } else if (["and", "or", "xor", "min", "max", "mul"].includes(inst.op)) {
          result = args.every(isBool);
        } else if (inst.op === "select") {
          result = isBool(args[1]) && isBool(args[2]);
        } else if (inst.op === "move" || inst.op === "abs") {
          result = isBool(args[0]);
        } else {
          result = false;
        }
        if (!result) {
          bools.delete(inst.dst);
          changed = true;
        }
      }
    }
    for (const [param, sources] of sourcesById) {
      if (bools.has(param) && !sources.every((s) => (s.k === "v" && s.id === param) || isBool(s))) {
        bools.delete(param);
        changed = true;
      }
    }
  }
  return bools;
};

const sameOperand = (x: Operand | undefined, y: Operand): boolean => x !== undefined && x.k === y.k && (x.k === "c" ? y.k === "c" && Object.is(x.v, y.v) : y.k === "v" && x.id === y.id);

const isConst = (o: Operand | undefined, v: number): boolean => o?.k === "c" && o.v === v;

export const valueSets = (func: Func, limit = 12): Map<number, Set<number> | null> => {
  const sets = new Map<number, Set<number> | null>();
  const of = (o: Operand | undefined): Set<number> | null => {
    if (o === undefined) {
      return null;
    }
    if (o.k === "c") {
      return new Set([o.v]);
    }
    const known = sets.get(o.id);
    return known === undefined ? new Set() : known;
  };
  const incoming = new Map<number, Operand[]>();
  const defs: Extract<Inst, { k: "op" }>[] = [];
  const slots = typedSlotValues(func);
  for (const block of func.blocks.values()) {
    for (const edge of termEdges(block.term)) {
      func.blocks.get(edge.block)?.params.forEach((p, n) => {
        const arg = edge.args[n];
        if (arg) {
          incoming.set(p, [...(incoming.get(p) ?? []), arg]);
        }
      });
    }
    for (const inst of block.insts) {
      if (inst.k === "op") {
        defs.push(inst);
      } else if ("dst" in inst) {
        const typed = slots(inst);
        sets.set(inst.dst, inst.k === "devSet" ? new Set([0, 1]) : typed ? new Set(typed) : null);
      }
    }
  }
  const union = (parts: (Set<number> | null)[]): Set<number> | null => {
    const result = new Set<number>();
    for (const part of parts) {
      if (part === null) {
        return null;
      }
      for (const v of part) {
        result.add(v);
      }
    }
    return result.size > limit ? null : result;
  };
  const opDefs = new Map(defs.map((d) => [d.dst, d]));
  const leavesOf = (id: number, depth: number, acc: Set<number>): boolean => {
    const def = opDefs.get(id);
    if (!def) {
      acc.add(id);
      return true;
    }
    if (depth > 6) {
      return false;
    }
    return def.args.every((a) => a.k === "c" || leavesOf(a.id, depth + 1, acc));
  };
  const evalAt = (id: number, leaf: number, value: number, memo: Map<number, number | undefined>): number | undefined => {
    if (id === leaf) {
      return value;
    }
    if (memo.has(id)) {
      return memo.get(id);
    }
    const def = opDefs.get(id);
    const pure = def ? pureOps[def.op] : undefined;
    if (!def || !pure) {
      return undefined;
    }
    const args = def.args.map((a) => (a.k === "c" ? a.v : evalAt(a.id, leaf, value, memo)));
    let result: number | undefined;
    try {
      result = args.some((a) => a === undefined) ? undefined : pure.eval(args.map((a) => a ?? NaN));
    } catch {
      result = undefined;
    }
    memo.set(id, result);
    return result;
  };
  const pointwise = (inst: Extract<Inst, { k: "op" }>): Set<number> | null | undefined => {
    const leaves = new Set<number>();
    if (!leavesOf(inst.dst, 0, leaves) || leaves.size !== 1) {
      return undefined;
    }
    const [leaf] = [...leaves];
    const domain = leaf === undefined ? undefined : sets.get(leaf);
    if (leaf === undefined || !domain) {
      return undefined;
    }
    const result = new Set<number>();
    for (const v of domain) {
      const r = evalAt(inst.dst, leaf, v, new Map());
      if (r === undefined) {
        return null;
      }
      result.add(r);
    }
    return result.size > limit ? null : result;
  };
  const same = (a: Set<number> | null | undefined, b: Set<number> | null): boolean => (a === null || b === null ? a === b : a !== undefined && a.size === b.size && [...b].every((v) => a.has(v)));
  for (let round = 0; ; ++round) {
    let changed = false;
    const widen = round >= limit + 4;
    const update = (id: number, next: Set<number> | null): void => {
      const current = sets.get(id);
      if (widen && current === null) {
        return;
      }
      if (!same(current, next)) {
        sets.set(id, widen ? null : next);
        changed = true;
      }
    };
    for (const inst of defs) {
      let next: Set<number> | null;
      const exact = pointwise(inst);
      if (exact !== undefined) {
        next = exact;
      } else if (inst.op === "select") {
        next = union([of(inst.args[1]), of(inst.args[2])]);
      } else if (BOOL_OPS.has(inst.op)) {
        next = new Set([0, 1]);
      } else {
        const inputs = inst.args.map(of);
        const pure = pureOps[inst.op];
        if (!pure || inputs.some((i) => i === null) || inputs.reduce((acc, i) => acc * (i?.size ?? 1), 1) > 64) {
          next = null;
        } else {
          next = new Set<number>();
          const combine = (index: number, values: number[]): void => {
            if (index === inputs.length) {
              try {
                next?.add(pure.eval(values));
              } catch {
                next = null;
              }
              return;
            }
            for (const v of inputs[index] ?? []) {
              combine(index + 1, [...values, v]);
            }
          };
          combine(0, []);
          if (next && next.size > limit) {
            next = null;
          }
        }
      }
      update(inst.dst, next);
    }
    for (const [param, sources] of incoming) {
      update(param, union(sources.filter((src) => !(src.k === "v" && src.id === param)).map(of)));
    }
    if (!changed) {
      break;
    }
  }
  return sets;
};

const INVERTED: Record<string, string> = { slt: "sge", sge: "slt", sgt: "sle", sle: "sgt", seq: "sne", sne: "seq", seqz: "snez", snez: "seqz", sltz: "sgez", sgez: "sltz", sgtz: "slez", slez: "sgtz" };

type Rewrite = { replace: Operand } | { inst: Inst } | { insts: Inst[] } | undefined;

type FoldContext = { uses: Map<number, number>; bools: Set<number>; sets: Map<number, Set<number> | null>; defs: Map<number, Extract<Inst, { k: "op" }>>; fresh: () => number; nanFree: () => Set<number> };

const ORDERED = new Set(["slt", "sge", "sgt", "sle", "sltz", "sgez", "sgtz", "slez"]);

const hasExactInverse = (def: Extract<Inst, { k: "op" }>, nanFree: () => Set<number>): boolean =>
  !ORDERED.has(def.op) || def.args.every((o) => nanFreeOperand(o, nanFree()));

const distributeOverSelect = (inst: Extract<Inst, { k: "op" }>, ctx: FoldContext): Rewrite => {
  const pure = pureOps[inst.op];
  if (!pure || inst.op === "select") {
    return undefined;
  }
  const index = inst.args.findIndex((a) => a.k === "v" && ctx.defs.get(a.id)?.op === "select");
  const selected = index >= 0 ? inst.args[index] : undefined;
  const sel = selected?.k === "v" ? ctx.defs.get(selected.id) : undefined;
  if (!sel || inst.args.some((a, n) => n !== index && a.k !== "c")) {
    return undefined;
  }
  const [cond, x, y] = sel.args;
  if (!cond || !x || !y) {
    return undefined;
  }
  const evalSide = (side: Operand): Operand | undefined => {
    const args = inst.args.map((a, n) => (n === index ? side : a));
    if (args.every((a) => a.k === "c")) {
      try {
        return konst(pure.eval(args.map((a) => (a.k === "c" ? a.v : NaN))));
      } catch {
        return undefined;
      }
    }
    if (side.k === "v") {
      const set = ctx.sets.get(side.id);
      if (set && set.size > 0 && inst.args.every((arg, n) => n === index || arg.k === "c")) {
        const results = new Set<number>();
        for (const v of set) {
          try {
            results.add(pure.eval(inst.args.map((arg, n) => (n === index ? v : arg.k === "c" ? arg.v : NaN))));
          } catch {
            return undefined;
          }
        }
        const [only] = [...results];
        if (results.size === 1 && only !== undefined) {
          return konst(only);
        }
      }
    }
    return undefined;
  };
  const a = evalSide(x);
  const b = evalSide(y);
  if (!a || !b) {
    return undefined;
  }
  return { inst: { k: "op", op: "select", dst: inst.dst, args: [cond, a, b] } };
};

type Bound = { value: Operand; upper: boolean; strict: boolean; limit: number };

const BOUND_SHAPES: Record<string, { upper: boolean; strict: boolean; zero?: boolean }> = {
  slt: { upper: true, strict: true },
  sle: { upper: true, strict: false },
  sgt: { upper: false, strict: true },
  sge: { upper: false, strict: false },
  sltz: { upper: true, strict: true, zero: true },
  slez: { upper: true, strict: false, zero: true },
  sgtz: { upper: false, strict: true, zero: true },
  sgez: { upper: false, strict: false, zero: true },
};

export const comparisonBound = (def: Extract<Inst, { k: "op" }> | undefined): Bound | undefined => {
  const shape = def ? BOUND_SHAPES[def.op] : undefined;
  if (!def || !shape) {
    return undefined;
  }
  const [x, y] = def.args;
  if (shape.zero) {
    return x ? { value: x, upper: shape.upper, strict: shape.strict, limit: 0 } : undefined;
  }
  if (x?.k === "v" && y?.k === "c") {
    return { value: x, upper: shape.upper, strict: shape.strict, limit: y.v };
  }
  if (x?.k === "c" && y?.k === "v") {
    return { value: y, upper: !shape.upper, strict: shape.strict, limit: x.v };
  }
  return undefined;
};

const implies = (p: Operand | undefined, q: Operand | undefined, ctx: FoldContext): boolean => {
  const a = comparisonBound(p?.k === "v" ? ctx.defs.get(p.id) : undefined);
  const b = comparisonBound(q?.k === "v" ? ctx.defs.get(q.id) : undefined);
  if (!a || !b || a.upper !== b.upper || !sameOperand(a.value, b.value)) {
    return false;
  }
  const tighter = a.upper ? a.limit < b.limit : a.limit > b.limit;
  return tighter || (a.limit === b.limit && (a.strict || !b.strict));
};

const hysteresisSelect = (inst: Extract<Inst, { k: "op" }>, ctx: FoldContext, isBool: (o: Operand | undefined) => boolean): Rewrite => {
  const inner = inst.op === "or" ? "and" : "or";
  for (const [outer, nested] of [inst.args, [...inst.args].reverse()]) {
    const def = nested?.k === "v" ? ctx.defs.get(nested.id) : undefined;
    if (!outer || !isBool(outer) || def?.op !== inner) {
      continue;
    }
    for (const [flag, compare] of [def.args, [...def.args].reverse()]) {
      if (!flag || !compare || !isBool(flag)) {
        continue;
      }
      if (inst.op === "or" && implies(outer, compare, ctx)) {
        return { inst: { k: "op", op: "select", dst: inst.dst, args: [flag, compare, outer] } };
      }
      if (inst.op === "and" && implies(compare, outer, ctx)) {
        return { inst: { k: "op", op: "select", dst: inst.dst, args: [flag, outer, compare] } };
      }
    }
  }
  return undefined;
};

const clampActiveState = (state: Operand, active: Operand, ctx: FoldContext): Extract<Inst, { k: "op" }> | undefined => {
  const arms = active.k === "v" ? ctx.defs.get(active.id) : undefined;
  if (state.k !== "v" || arms?.op !== "select" || ctx.uses.get(arms.dst) !== 1) {
    return undefined;
  }
  const [flag, yes, no] = arms.args;
  const test = flag?.k === "v" ? ctx.defs.get(flag.id) : undefined;
  if (!yes || !no || test?.op !== "seq" || !sameOperand(test.args[0], state) || test.args[1]?.k !== "c") {
    return undefined;
  }
  const key = test.args[1].v;
  const low = key < 0 ? yes : no;
  const high = key < 0 ? no : yes;
  const values = (o: Operand) => o.k === "c" ? [o.v] : ctx.sets.get(o.id);
  const domain = values(state);
  const lows = values(low);
  const highs = values(high);
  if (!domain || !lows || !highs) {
    return undefined;
  }
  for (const x of domain) {
    if (x === 0) {
      continue;
    }
    for (const a of lows) {
      for (const b of highs) {
        const expected = (x === key) === (low === yes) ? a : b;
        if (!Object.is(netMin(netMax(x, a), b), expected)) {
          return undefined;
        }
      }
    }
  }
  const dst = ctx.fresh();
  return { k: "op", op: "clamp", dst, args: [state, low, high] };
};

const truthUnderGuard = (test: Extract<Inst, { k: "op" }>, guard: Operand, arm: number, ctx: FoldContext, isBool: (o: Operand | undefined) => boolean): Operand | undefined => {
  const [subject, key] = test.args;
  const picked = subject?.k === "v" ? ctx.defs.get(subject.id) : undefined;
  const taken = picked?.args[arm + 1];
  const compared = test.op === "snez" ? konst(0) : key;
  const differs = test.op === "snez" || test.op === "sne";
  if (!subject || !taken || compared?.k !== "c" || picked?.op !== "select" || !sameOperand(picked.args[0], guard) || (!differs && test.op !== "seq")) {
    return undefined;
  }
  if (taken.k === "c") {
    return konst((taken.v === compared.v) === differs ? 0 : 1);
  }
  return (differs ? compared.v === 0 : compared.v === 1 && isBool(taken)) ? subject : undefined;
};

const simplifyOp = (inst: Extract<Inst, { k: "op" }>, ctx: FoldContext): Rewrite => {
  const bools = ctx.bools;
  const [a, b, c] = inst.args;
  const isBool = (o: Operand | undefined): boolean => o !== undefined && (o.k === "c" ? o.v === 0 || o.v === 1 : bools.has(o.id));
  const op = (name: string, args: Operand[]): Rewrite => ({ inst: { k: "op", op: name, dst: inst.dst, args } });
  if (inst.args.every((x) => x.k === "c")) {
    const pure = pureOps[inst.op];
    if (pure) {
      try {
        return { replace: konst(pure.eval(inst.args.map((x) => (x.k === "c" ? x.v : NaN)))) };
      } catch {
        return undefined;
      }
    }
  }
  if (inst.op === "floor" && a?.k === "v") {
    const div = ctx.defs.get(a.id);
    const [value, divisor] = div?.args ?? [];
    if (div?.op === "div" && value?.k === "v" && divisor?.k === "c") {
      const shift = Math.log2(divisor.v);
      const domain = ctx.sets.get(value.id);
      if (shift > 0 && shift <= 52 && Number.isInteger(shift) && divisor.v === 2 ** shift
        && domain?.size && [...domain].every(Number.isSafeInteger)) {
        return op("sra", [value, konst(shift)]);
      }
    }
  }
  const distributed = distributeOverSelect(inst, ctx);
  if (distributed) {
    return distributed;
  }
  if ((inst.op === "seq" || inst.op === "sne") && a?.k === "v" && b?.k === "c") {
    const set = ctx.sets.get(a.id);
    if (set && !set.has(b.v)) {
      return { replace: konst(inst.op === "seq" ? 0 : 1) };
    }
  }
  if (inst.op === "select" && a?.k === "v" && isConst(b, 0) && c && isBool(c)) {
    const def = ctx.defs.get(a.id);
    const inverse = def ? INVERTED[def.op] : undefined;
    if (def && inverse && (ctx.uses.get(a.id) === 1 || def.op === "seq" || def.op === "sne") && hasExactInverse(def, ctx.nanFree)) {
      const negated = ctx.fresh();
      return { insts: [{ k: "op", op: inverse, dst: negated, args: def.args }, { k: "op", op: "and", dst: inst.dst, args: [{ k: "v", id: negated }, c] }] };
    }
  }
  switch (inst.op) {
    case "move":
      return a ? { replace: a } : undefined;
    case "add":
      if (isConst(b, 0) && a) {
        return { replace: a };
      }
      if (isConst(a, 0) && b) {
        return { replace: b };
      }
      return undefined;
    case "sub":
      return isConst(b, 0) && a ? { replace: a } : undefined;
    case "mul":
      if (isConst(b, 1) && a) {
        return { replace: a };
      }
      if (isConst(a, 1) && b) {
        return { replace: b };
      }
      return undefined;
    case "div":
      return isConst(b, 1) && a ? { replace: a } : undefined;
    case "select":
      if (a?.k === "c" && b && c) {
        return { replace: a.v !== 0 ? b : c };
      }
      if (b && c && b.k === c.k && (b.k === "c" ? c.k === "c" && Object.is(b.v, c.v) : c.k === "v" && b.id === c.id)) {
        return { replace: b };
      }
      if (a && isBool(a) && isConst(b, 1) && isConst(c, 0)) {
        return { replace: a };
      }
      if (a && isBool(a) && isConst(b, 0) && isConst(c, 1)) {
        return op("seqz", [a]);
      }
      if (a && isBool(a) && isConst(c, 0) && b && isBool(b)) {
        return op("and", [a, b]);
      }
      if (a && isBool(a) && isConst(b, 1) && c && isBool(c)) {
        return op("or", [a, c]);
      }
      if (a?.k === "v" && b && c) {
        const negation = ctx.defs.get(a.id);
        const [flag] = negation?.args ?? [];
        if (flag && (negation?.op === "seqz" || negation?.op === "snez")) {
          return op("select", negation.op === "seqz" ? [flag, c, b] : [flag, b, c]);
        }
      }
      if (a && b && c) {
        const clamped = clampActiveState(a, b, ctx);
        if (clamped) {
          return { insts: [clamped, { ...inst, args: [a, vref(clamped.dst), c] }] };
        }
        for (const [n, arm] of [b, c].entries()) {
          if (arm.k !== "v" || ctx.uses.get(arm.id) !== 1) {
            continue;
          }
          const inner = ctx.defs.get(arm.id);
          const cond = inner?.args[0];
          if (inner?.op === "select" && cond && isBool(a) && isBool(cond)
            && sameOperand(inner.args[2 - n], n === 0 ? c : b)) {
            const dst = ctx.fresh();
            return { insts: [
              { k: "op", op: n === 0 ? "and" : "or", dst, args: [a, cond] },
              { ...inst, args: [vref(dst), ...inner.args.slice(1)] },
            ] };
          }
          const choice = cond?.k === "v" ? ctx.defs.get(cond.id) : undefined;
          const known = choice?.args[n + 1];
          if (inner?.op === "select" && choice?.op === "select" && sameOperand(choice.args[0], a) && known
            && (known.k === "c" || ctx.uses.get(choice.dst) === 1)) {
            const dst = ctx.fresh();
            return { insts: [
              { ...inner, dst, args: [known, ...inner.args.slice(1)] },
              { ...inst, args: n === 0 ? [a, vref(dst), c] : [a, b, vref(dst)] },
            ] };
          }
          const guarded = inner?.op === "select" && choice ? truthUnderGuard(choice, a, n, ctx, isBool) : undefined;
          if (inner && guarded) {
            const dst = ctx.fresh();
            return { insts: [
              { ...inner, dst, args: [guarded, ...inner.args.slice(1)] },
              { ...inst, args: n === 0 ? [a, vref(dst), c] : [a, b, vref(dst)] },
            ] };
          }
        }
      }
      if (a?.k === "v" && b?.k === "v" && c) {
        const inner = ctx.defs.get(b.id);
        if (inner?.op === "select" && sameOperand(inner.args[0], a) && inner.args[1]) {
          return op("select", [a, inner.args[1], c]);
        }
      }
      if (a?.k === "v" && c?.k === "v" && b) {
        const inner = ctx.defs.get(c.id);
        if (inner?.op === "select" && sameOperand(inner.args[0], a) && inner.args[2]) {
          return op("select", [a, b, inner.args[2]]);
        }
      }
      return undefined;
    case "and":
      if (a?.k === "v" && b?.k === "v" && ctx.uses.get(a.id) === 1 && ctx.uses.get(b.id) === 1) {
        const first = comparisonBound(ctx.defs.get(a.id));
        const second = comparisonBound(ctx.defs.get(b.id));
        if (first && second && first.upper === second.upper && first.strict === second.strict && first.limit === second.limit) {
          const dst = ctx.fresh();
          const compare = first.upper ? (first.strict ? "slt" : "sle") : (first.strict ? "sgt" : "sge");
          return { insts: [
            { k: "op", op: first.upper ? "max" : "min", dst, args: [first.value, second.value] },
            { ...inst, op: compare, args: [vref(dst), konst(first.limit)] },
          ] };
        }
      }
      if ((isConst(a, 0) || isConst(b, 0)) && a && b) {
        return { replace: konst(0) };
      }
      if (isConst(b, 1) && isBool(a) && a) {
        return { replace: a };
      }
      if (isConst(a, 1) && isBool(b) && b) {
        return { replace: b };
      }
      for (const [value, mask] of [[a, b], [b, a]]) {
        if (value?.k !== "v" || mask?.k !== "c" || mask.v <= 0) {
          continue;
        }
        const shift = ctx.defs.get(value.id);
        const [source, start] = shift?.args ?? [];
        const width = Math.log2(mask.v + 1);
        if ((shift?.op === "sra" || shift?.op === "srl") && source && start?.k === "c"
          && Number.isInteger(start.v) && start.v >= 0 && start.v + width <= 53
          && Number.isInteger(width) && mask.v === 2 ** width - 1) {
          return op("ext", [source, start, konst(width)]);
        }
      }
      return hysteresisSelect(inst, ctx, isBool);
    case "or":
      if (isConst(b, 0) && isBool(a) && a) {
        return { replace: a };
      }
      if (isConst(a, 0) && isBool(b) && b) {
        return { replace: b };
      }
      if ((isConst(a, 1) && isBool(b)) || (isConst(b, 1) && isBool(a))) {
        return { replace: konst(1) };
      }
      return hysteresisSelect(inst, ctx, isBool);
    case "sne":
      if (isConst(b, 0) && isBool(a) && a) {
        return { replace: a };
      }
      return undefined;
    case "seq":
      if (isConst(b, 1) && isBool(a) && a) {
        return { replace: a };
      }
      if (isConst(b, 0) && a) {
        return op("seqz", [a]);
      }
      if (isConst(a, 0) && b) {
        return op("seqz", [b]);
      }
      return undefined;
    case "snez":
      return isBool(a) && a ? { replace: a } : undefined;
    default:
      return undefined;
  }
};

const wrappedCounter = (func: Func, defs: FoldContext["defs"], block: Block, param: number, limit: number): boolean => {
  const index = block.params.indexOf(param);
  if (index < 0 || !Number.isSafeInteger(limit) || limit <= 0) {
    return false;
  }
  let initialized = false;
  for (const source of func.blocks.values()) {
    for (const edge of termEdges(source.term)) {
      if (edge.block !== block.id) {
        continue;
      }
      const input = edge.args[index];
      if (input?.k === "c" && input.v >= 0 && input.v < limit) {
        initialized = true;
        continue;
      }
      const mod = input?.k === "v" ? defs.get(input.id) : undefined;
      if (mod?.op !== "mod" || !isConst(mod.args[1], limit) || mod.args[0]?.k !== "v") {
        return false;
      }
      const step = defs.get(mod.args[0].id);
      if (step?.op !== "add" || !step.args.every((o) => o.k === "v" ? o.id === param : o.v >= 0 && Number.isSafeInteger(o.v))) {
        return false;
      }
    }
  }
  return initialized;
};

export const foldConstants = (func: Func, preserveIdentities = false): boolean => {
  let changed = false;
  for (let round = 0; round < 50; ++round) {
    const bools = booleanVars(func);
    const replacements = new Map<number, Operand>();
    const defs = new Map<number, Extract<Inst, { k: "op" }>>();
    const hasFloor = [...func.blocks.values()].some((block) => block.insts.some((i) => i.k === "op" && i.op === "floor"));
    const sets = valueSets(func, hasFloor ? 32 : 12);
    const uses = useCounts(func);
    let nanFree: Set<number> | undefined;
    const ctx: FoldContext = { uses, bools, sets, defs, fresh: () => func.newVar(), nanFree: () => (nanFree ??= nanFreeVars(func)) };
    for (const block of func.blocks.values()) {
      for (const inst of block.insts) {
        if (inst.k === "op") {
          defs.set(inst.dst, inst);
        }
      }
    }
    let rewrote = false;
    for (const block of func.blocks.values()) {
      block.insts = block.insts.flatMap((inst): Inst[] => {
        if (inst.k !== "op") {
          return [inst];
        }
        const [value, limit] = inst.args;
        if (inst.op === "mod" && value?.k === "v" && limit?.k === "c"
          && wrappedCounter(func, defs, block, value.id, limit.v)) {
          replacements.set(inst.dst, value);
          return [];
        }
        const doubleNot = inst.op === "seqz" && inst.args[0]?.k === "v" ? defs.get(inst.args[0].id) : undefined;
        if (doubleNot?.op === "seqz" && doubleNot.args[0] && bools.has(doubleNot.args[0].k === "v" ? doubleNot.args[0].id : -1)) {
          replacements.set(inst.dst, doubleNot.args[0]);
          return [];
        }
        if (preserveIdentities && ["add", "sub", "mul", "div"].includes(inst.op) && inst.args.some((o) => o.k === "v")) {
          return [inst];
        }
        const rewrite = simplifyOp(inst, ctx);
        if (!rewrite) {
          return [inst];
        }
        rewrote = true;
        if ("replace" in rewrite) {
          replacements.set(inst.dst, rewrite.replace);
          return [];
        }
        return "insts" in rewrite ? rewrite.insts : [rewrite.inst];
      });
    }
    substitute(func, replacements);
    if (!rewrote && replacements.size === 0) {
      break;
    }
    changed = true;
  }
  return changed;
};

export const shareInvertedSelects = (func: Func): boolean => {
  if (![...func.blocks.values()].some((b) => b.insts.some((i) => i.k === "op" && i.op === "seqz"))) {
    return false;
  }
  const uses = useCounts(func);
  let nanFree: Set<number> | undefined;
  for (const block of func.blocks.values()) {
    for (const inst of block.insts) {
      if (inst.k !== "op" || inst.op !== "seqz" || inst.args[0]?.k !== "v") {
        continue;
      }
      const flag = inst.args[0];
      const test = block.insts.find((i) => i.k === "op" && i.dst === flag.id);
      if (test?.k !== "op") {
        continue;
      }
      const inverse = INVERTED[test.op];
      const selects = block.insts.filter((i) => i.k === "op" && i.op === "select" && sameOperand(i.args[0], flag));
      if (!inverse || !selects.length || selects.length + 1 !== uses.get(flag.id)
        || !hasExactInverse(test, () => (nanFree ??= nanFreeVars(func)))) {
        continue;
      }
      test.op = inverse;
      for (const select of selects) {
        if (select.k === "op") {
          select.args = [flag, ...select.args.slice(1).reverse()];
        }
      }
      block.insts = block.insts.filter((i) => i !== inst);
      substitute(func, new Map([[inst.dst, flag]]));
      return true;
    }
  }
  return false;
};
