import { thresholdTest } from "../backend/ladder";
import { vref, type Func, type Inst, type Operand } from "../ir/ir";

type Write = Extract<Inst, { k: "store" | "storeBatch" }>;

const constantWrite = (inst: Inst | undefined): (Write & { value: Extract<Operand, { k: "c" }> }) | undefined =>
  (inst?.k === "store" || inst?.k === "storeBatch") && inst.value.k === "c" ? { ...inst, value: inst.value } : undefined;

const sameTarget = (a: Write, b: Write): boolean => JSON.stringify({ ...a, value: 0 }) === JSON.stringify({ ...b, value: 0 });

export const mergeExclusiveWrites = (func: Func): boolean => {
  const predecessors = new Map<number, number>();
  const defs = new Map<number, Inst>();
  for (const block of func.blocks.values()) {
    const { term } = block;
    for (const target of term.k === "jump" ? [term.edge.block] : term.k === "branch" ? [term.then.block, term.else.block] : []) {
      predecessors.set(target, (predecessors.get(target) ?? 0) + 1);
    }
    for (const inst of block.insts) {
      if (inst.k === "op") {
        defs.set(inst.dst, inst);
      }
    }
  }
  const owned = (id: number): boolean => predecessors.get(id) === 1 && func.block(id).params.length === 0;
  for (const first of func.blocks.values()) {
    const outer = first.term;
    if (outer.k !== "branch" || outer.cond.k !== "v" || outer.then.args.length || outer.else.args.length || outer.then.block === outer.else.block) {
      continue;
    }
    const taken = func.block(outer.then.block);
    const second = func.block(outer.else.block);
    const inner = second.term;
    if (inner.k !== "branch" || inner.cond.k !== "v" || inner.then.args.length || inner.else.args.length || taken.term.k !== "jump" || taken.term.edge.args.length) {
      continue;
    }
    const nested = func.block(inner.then.block);
    const one = constantWrite(taken.insts[0]);
    const other = constantWrite(nested.insts[0]);
    const low = thresholdTest(defs.get(outer.cond.id));
    const high = thresholdTest(defs.get(inner.cond.id));
    if (!one || !other || !low || !high || taken.insts.length !== 1 || nested.insts.length !== 1 || !sameTarget(one, other)
      || ![taken.id, second.id, nested.id].every(owned) || !second.insts.every((inst) => inst.k === "op")
      || nested.term.k !== "jump" || nested.term.edge.args.length || nested.term.edge.block !== inner.else.block
      || low.x !== high.x || low.below === high.below) {
      continue;
    }
    const [under, over] = low.below ? [low, high] : [high, low];
    const apart = under.limit < over.limit || (under.limit === over.limit && (under.strict || over.strict));
    const value = one.value.v === 1 && other.value.v === 0 ? outer.cond : one.value.v === 0 && other.value.v === 1 ? inner.cond : undefined;
    if (!apart || !value) {
      continue;
    }
    const neither = func.newVar();
    const write = func.newBlock();
    const split = func.newBlock();
    write.insts = [{ ...one, value: vref(value.id) }];
    write.term = { k: "jump", edge: { block: split.id, args: [] } };
    split.term = { k: "branch", cond: outer.cond, then: taken.term.edge, else: inner.else };
    first.insts.push(...second.insts, { k: "op", op: "seq", dst: neither, args: [outer.cond, inner.cond] });
    first.term = { k: "branch", cond: vref(neither), then: { block: split.id, args: [] }, else: { block: write.id, args: [] } };
    for (const id of [taken.id, second.id, nested.id]) {
      func.blocks.delete(id);
    }
    return true;
  }
  return false;
};
