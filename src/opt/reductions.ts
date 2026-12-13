import { booleanVars } from "./fold";
import { konst, sameOperand, useCounts, vref, type Func, type Inst, type Operand } from "../ir/ir";

const safe = new Set(["abs", "add", "sub", "mul", "div", "min", "max", "clamp", "select", "sgt", "slt", "sge", "sle", "seq", "sne"]);

const stream = (func: Func, loads: Inst[], ops: Inst[]): Inst[] | undefined => {
  const lanes = loads.map((load) => [load]);
  const laneOf = new Map<number, number>();
  loads.forEach((load, n) => {
    if (load.k === "load") {
      laneOf.set(load.dst, n);
    }
  });
  const setup: Inst[] = [];
  const sums = new Map<number, number>();
  const rest: Inst[] = [];
  for (const inst of ops) {
    if (inst.k !== "op") {
      return undefined;
    }
    const ids = inst.args.flatMap((o) => o.k === "v" ? [o.id] : []);
    const [a, b] = ids;
    const lane = a === undefined ? undefined : laneOf.get(a);
    if (lane !== undefined && ids.every((id) => laneOf.get(id) === lane)) {
      lanes[lane]?.push(inst);
      laneOf.set(inst.dst, lane);
      continue;
    }
    if (inst.op === "add" && a !== undefined && b !== undefined) {
      const n = laneOf.get(b);
      if (n === 1 && lane === 0) {
        const zero = func.newVar();
        const first = func.newVar();
        setup.push({ k: "op", op: "mul", dst: zero, args: [konst(0), konst(-1)] });
        lanes[0]?.push({ k: "op", op: "add", dst: first, args: [vref(zero), vref(a)] });
        lanes[1]?.push({ ...inst, args: [vref(first), vref(b)] });
        sums.set(inst.dst, 1);
        continue;
      }
      if (n !== undefined && n >= 2 && sums.get(a) === n - 1) {
        lanes[n]?.push(inst);
        sums.set(inst.dst, n);
        continue;
      }
    }
    rest.push(inst);
  }
  if (![...sums.values()].includes(loads.length - 1)) {
    return undefined;
  }
  return [...setup, ...lanes.flat(), ...rest];
};

export const streamReductions = (func: Func): boolean => {
  const bools = booleanVars(func);
  for (const block of func.blocks.values()) {
    const insts = block.insts;
    for (let n = 0; n < insts.length; ++n) {
      const first = insts[n];
      if (first?.k !== "load" || first.dev.k !== "pin" || first.prop.k !== "c") {
        continue;
      }
      let end = n + 1;
      while (end < insts.length) {
        const load = insts[end];
        if (load?.k !== "load" || load.dev.k !== "pin" || load.prop.k !== "c" || load.prop.v !== first.prop.v) {
          break;
        }
        ++end;
      }
      const loads = insts.slice(n, end);
      if (loads.length < 3) {
        continue;
      }
      const start = end;
      while (end < insts.length) {
        const op = insts[end];
        if (op?.k !== "op" || !(safe.has(op.op) || ((op.op === "and" || op.op === "or") && bools.has(op.dst)))) {
          break;
        }
        ++end;
      }
      const result = stream(func, loads, insts.slice(start, end));
      if (result) {
        insts.splice(n, end - n, ...result);
        return true;
      }
    }
  }
  return false;
};

export const guardFilteredAverages = (func: Func): boolean => {
  const bools = booleanVars(func);
  const uses = useCounts(func);
  let changed = false;
  for (const block of func.blocks.values()) {
    const { term } = block;
    if (term.k !== "branch" || term.then.block !== term.else.block || term.then.args.length !== 1
      || term.else.args.length !== 1 || term.else.args[0]?.k !== "c" || !Object.is(term.else.args[0].v, 0)) {
      continue;
    }
    const defs = new Map(block.insts.flatMap((i) => i.k === "op" ? [[i.dst, i] as const] : []));
    const def = (o: Operand | undefined) => o?.k === "v" ? defs.get(o.id) : undefined;
    const test = def(term.cond);
    const div = def(term.then.args[0]);
    const count = test?.args[0];
    if (test?.op !== "sgt" || test.args[1]?.k !== "c" || test.args[1].v !== 0 || !count
      || div?.op !== "div" || uses.get(div.dst) !== 1 || !div.args[1] || !sameOperand(count, div.args[1])) {
      continue;
    }
    const pairs = [[div.args[0], count]];
    const seen = new Set<number>();
    let valid = true;
    while (pairs.length) {
      const [sum, amount] = pairs.pop() ?? [];
      const value = def(sum);
      const size = def(amount);
      if (value?.op === "add" && size?.op === "add" && !seen.has(value.dst)) {
        seen.add(value.dst);
        pairs.push([value.args[0], size.args[0]], [value.args[1], size.args[1]]);
      } else if (value?.op !== "select" || amount?.k !== "v" || !bools.has(amount.id)
        || !value.args[0] || !sameOperand(value.args[0], amount)
        || value.args[2]?.k !== "c" || !Object.is(value.args[2].v, 0)) {
        valid = false;
        break;
      }
    }
    if (valid && div.args[0]) {
      const dst = func.newVar();
      block.insts.splice(block.insts.indexOf(div), 0, { k: "op", op: "max", dst, args: [count, konst(1)] });
      div.args = [div.args[0], vref(dst)];
      block.term = { k: "jump", edge: term.then };
      changed = true;
    }
  }
  return changed;
};
