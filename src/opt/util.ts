import { mapInstUses, mapTermUses, type Func, type Operand } from "../ir/ir";

export const substitute = (func: Func, replacements: Map<number, Operand>): void => {
  if (replacements.size === 0) {
    return;
  }
  const resolve = (o: Operand): Operand => {
    let current = o;
    for (let n = 0; n < 1000 && current.k === "v"; ++n) {
      const next = replacements.get(current.id);
      if (!next) {
        break;
      }
      current = next;
    }
    return current;
  };
  for (const block of func.blocks.values()) {
    block.insts = block.insts.map((inst) => mapInstUses(inst, resolve));
    block.term = mapTermUses(block.term, resolve);
  }
};
