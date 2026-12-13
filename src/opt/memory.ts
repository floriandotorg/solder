import { game } from "../game";
import { instUses, vref, type Func, type Inst, type Operand } from "../ir/ir";
import { substitute } from "./util";

const local = (i: Inst) => (i.k === "get" || i.k === "put") && i.dev.k === "self" && i.addr.k === "c"
  && Number.isInteger(i.addr.v) && i.addr.v >= 0 && i.addr.v < game.limits.stack;

const reorderable = new Set(["abs", "add", "sub", "mul", "div", "min", "max", "clamp", "round"]);

const fuse = (groups: Inst[][], replacements: Map<number, Operand>): Inst[] | undefined => {
  const count = groups.length / 2;
  if (!Number.isInteger(count) || count < 2) {
    return undefined;
  }
  const combined: Inst[][] = [];
  const reads = new Set<number>();
  const writes = new Set<number>();
  const definitions = new Set<number>();
  for (let n = 1; n <= count; ++n) {
    const first = groups[count - n];
    const second = groups[groups.length - n];
    if (!first || !second) {
      return undefined;
    }
    for (const inst of second) {
      if (instUses(inst).some((o) => o.k === "v" && definitions.has(o.id))) {
        return undefined;
      }
      if ((inst.k === "get" || inst.k === "put") && inst.addr.k === "c"
        && (writes.has(inst.addr.v) || (inst.k === "put" && reads.has(inst.addr.v)))) {
        return undefined;
      }
    }
    for (const inst of first) {
      if ("dst" in inst) {
        definitions.add(inst.dst);
      }
      if ((inst.k === "get" || inst.k === "put") && inst.addr.k === "c") {
        (inst.k === "put" ? writes : reads).add(inst.addr.v);
      }
    }
    combined.unshift([...first, ...second]);
  }
  const before = replacements.size;
  const result: Inst[] = [];
  for (const pair of combined) {
    const known = new Map<number, Operand>();
    for (const inst of pair) {
      if (inst.k === "put" && inst.addr.k === "c") {
        known.set(inst.addr.v, inst.value);
      } else if (inst.k === "get" && inst.addr.k === "c") {
        const value = known.get(inst.addr.v);
        if (value) {
          replacements.set(inst.dst, value);
          continue;
        }
        known.set(inst.addr.v, vref(inst.dst));
      }
      result.push(inst);
    }
  }
  return replacements.size > before ? result : undefined;
};

export const fuseMemoryPasses = (func: Func): boolean => {
  const replacements = new Map<number, Operand>();
  for (const block of func.blocks.values()) {
    const groups: Inst[][] = [];
    let pending: Inst[] = [];
    const result: Inst[] = [];
    const flush = () => {
      result.push(...(fuse(groups, replacements) ?? groups.flat()), ...pending);
      groups.length = 0;
      pending = [];
    };
    for (const inst of block.insts) {
      if (local(inst) || (inst.k === "op" && reorderable.has(inst.op))) {
        pending.push(inst);
        if (inst.k === "put") {
          groups.push(pending);
          pending = [];
        }
      } else {
        flush();
        result.push(inst);
      }
    }
    flush();
    block.insts = result;
  }
  substitute(func, replacements);
  return replacements.size > 0;
};
