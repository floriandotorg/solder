import { instUses, konst, vref, type Edge, type Func, type Operand } from "../ir/ir";

const variable = (o: Operand | undefined, id: number | undefined) => o?.k === "v" && o.id === id;
const constant = (o: Operand | undefined, value: number) => o?.k === "c" && Object.is(o.v, value);

const phase = (func: Func, edge: Edge) => {
  const block = func.block(edge.block);
  const duration = edge.args[0];
  const [counter] = block.params;
  const [step, compare, pause] = block.insts.slice(-3);
  const { term } = block;
  if (duration?.k !== "c" || !Number.isSafeInteger(duration.v) || duration.v <= 0
    || block.params.length !== 1 || counter === undefined || pause?.k !== "yield"
    || step?.k !== "op" || step.op !== "sub" || !variable(step.args[0], counter) || !constant(step.args[1], 1)
    || compare?.k !== "op" || compare.op !== "sgt" || !variable(compare.args[0], step.dst) || !constant(compare.args[1], 0)
    || term.k !== "branch" || !variable(term.cond, compare.dst)
    || term.then.block !== block.id || !variable(term.then.args[0], step.dst)) {
    return undefined;
  }
  return { duration: duration.v, outputs: block.insts.slice(0, -3), next: term.else, counter, block };
};

export const mergePeriodicOutputs = (func: Func): boolean => {
  const entry = func.block(func.entry);
  if (func.blocks.size !== 3 || entry.insts.length || entry.term.k !== "jump") {
    return false;
  }
  const first = phase(func, entry.term.edge);
  const second = first && phase(func, first.next);
  if (!first || !second || second.block === first.block || second.next.block !== first.block.id
    || !constant(second.next.args[0], first.duration) || first.outputs.length !== second.outputs.length
    || !first.outputs.length || first.outputs.length > 32) {
    return false;
  }
  const period = first.duration + second.duration;
  if (!Number.isSafeInteger(period)) {
    return false;
  }
  const { block, counter } = first;
  const flag = func.newVar();
  const next = func.newVar();
  const wrapped = func.newVar();
  const insts: typeof block.insts = [{ k: "op", op: "slt", dst: flag, args: [vref(counter), konst(first.duration)] }];
  for (const [n, a] of first.outputs.entries()) {
    const b = second.outputs[n];
    if (!("value" in a) || !b || !("value" in b) || [...instUses(a), ...instUses(b)].some((o) => o.k !== "c" || !Number.isFinite(o.v) || Object.is(o.v, -0))
      || a.value.k !== "c" || b.value.k !== "c"
      || JSON.stringify({ ...a, value: null }) !== JSON.stringify({ ...b, value: null })) {
      return false;
    }
    const dst = func.newVar();
    insts.push({ k: "op", op: "select", dst, args: [vref(flag), a.value, b.value] }, { ...a, value: vref(dst) });
  }
  insts.push(
    { k: "op", op: "add", dst: next, args: [vref(counter), konst(1)] },
    { k: "op", op: "mod", dst: wrapped, args: [vref(next), konst(period)] },
    { k: "yield" },
  );
  entry.term.edge.args = [konst(0)];
  block.insts = insts;
  block.term = { k: "jump", edge: { block: block.id, args: [vref(wrapped)] } };
  func.blocks.delete(second.block.id);
  return true;
};
