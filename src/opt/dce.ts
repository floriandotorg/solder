import { hasSideEffect, instDst, instUses, termEdges, type Func, type Inst, type Operand } from "../ir/ir";

export const eliminateDeadCode = (func: Func): boolean => {
  const defs = new Map<number, Inst>();
  const paramOwner = new Map<number, { block: number; index: number }>();
  for (const block of func.blocks.values()) {
    block.params.forEach((p, index) => paramOwner.set(p, { block: block.id, index }));
    for (const inst of block.insts) {
      const dst = instDst(inst);
      if (dst !== undefined) {
        defs.set(dst, inst);
      }
    }
  }
  const incoming = new Map<number, Operand[]>();
  for (const block of func.blocks.values()) {
    for (const edge of termEdges(block.term)) {
      const target = func.blocks.get(edge.block);
      target?.params.forEach((p, n) => {
        const arg = edge.args[n];
        if (arg) {
          incoming.set(p, [...(incoming.get(p) ?? []), arg]);
        }
      });
    }
  }
  const live = new Set<number>();
  const work: number[] = [];
  const mark = (o: Operand): void => {
    if (o.k === "v" && !live.has(o.id)) {
      live.add(o.id);
      work.push(o.id);
    }
  };
  for (const block of func.blocks.values()) {
    for (const inst of block.insts) {
      if (hasSideEffect(inst)) {
        instUses(inst).forEach(mark);
      }
    }
    if (block.term.k === "branch") {
      mark(block.term.cond);
    }
  }
  while (work.length > 0) {
    const id = work.pop();
    if (id === undefined) {
      break;
    }
    const def = defs.get(id);
    if (def) {
      instUses(def).forEach(mark);
    }
    if (paramOwner.has(id)) {
      (incoming.get(id) ?? []).forEach(mark);
    }
  }
  let changed = false;
  for (const block of func.blocks.values()) {
    const before = block.insts.length;
    block.insts = block.insts.filter((inst) => {
      const dst = instDst(inst);
      return hasSideEffect(inst) || dst === undefined || live.has(dst);
    });
    changed ||= before !== block.insts.length;
    if (block.params.some((p) => !live.has(p))) {
      const keep = block.params.map((p) => live.has(p));
      block.params = block.params.filter((_, n) => keep[n]);
      for (const other of func.blocks.values()) {
        for (const edge of termEdges(other.term)) {
          if (edge.block === block.id) {
            edge.args = edge.args.filter((_, n) => keep[n]);
          }
        }
      }
      changed = true;
    }
  }
  return changed;
};
