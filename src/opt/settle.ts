import { konst, type Func } from "../ir/ir";

export const settleLimitedConstants = (func: Func): boolean => {
  let changed = false;
  for (const block of func.blocks.values()) {
    for (const inst of block.insts) {
      if ((inst.k !== "store" && inst.k !== "storeBatch") || !inst.limits || inst.value.k !== "c") {
        continue;
      }
      const [low, high] = inst.limits;
      const value = inst.value.v;
      const settled = value < low ? low : value > high ? high : value;
      if (settled !== value) {
        inst.value = konst(settled);
        changed = true;
      }
    }
  }
  return changed;
};
