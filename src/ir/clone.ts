import { Func, type Block, type Inst, type Term } from "./ir";

const cloneInst = (inst: Inst): Inst => structuredClone(inst);
const cloneTerm = (term: Term): Term => structuredClone(term);

export const cloneFunc = (func: Func): Func => {
  const copy = new Func();
  copy.entry = func.entry;
  copy.syncCounters(func);
  for (const block of func.blocks.values()) {
    const cloned: Block = { id: block.id, params: [...block.params], insts: block.insts.map(cloneInst), term: cloneTerm(block.term) };
    copy.blocks.set(block.id, cloned);
  }
  return copy;
};
