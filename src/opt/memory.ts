import { game } from "../game";
import { pureOps } from "../ic10/semantics";
import { instUses, konst, vref, type Func, type Inst, type Operand } from "../ir/ir";
import { substitute } from "./util";

export const localStackAccess = (i: Inst) => (i.k === "get" || i.k === "put") && i.dev.k === "self" && i.addr.k === "c"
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

const rewriteMemoryGroups = (func: Func, rewrite: (groups: Inst[][]) => Inst[] | undefined): boolean => {
  let changed = false;
  for (const block of func.blocks.values()) {
    const groups: Inst[][] = [];
    let pending: Inst[] = [];
    const result: Inst[] = [];
    const flush = () => {
      const rewritten = rewrite(groups);
      changed ||= !!rewritten;
      result.push(...(rewritten ?? groups.flat()), ...pending);
      groups.length = 0;
      pending = [];
    };
    for (const inst of block.insts) {
      if (localStackAccess(inst) || (inst.k === "op" && reorderable.has(inst.op))) {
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
  return changed;
};

export const reverseMemoryPasses = (func: Func): boolean => rewriteMemoryGroups(func, (groups) => {
  const width = groups[0]?.findIndex((inst) => inst.k !== "get") ?? 0;
  if (width < 2 || groups.length < 2) {
    return undefined;
  }
  const reads = new Set<number>();
  const writes = new Set<number>();
  const defined = new Set<number>();
  const reversed: Inst[][] = [];
  for (const group of groups) {
    if (group.findIndex((inst) => inst.k !== "get") !== width) {
      return undefined;
    }
    for (const inst of group) {
      if (instUses(inst).some((o) => o.k === "v" && defined.has(o.id))) {
        return undefined;
      }
      if ((inst.k === "get" || inst.k === "put") && inst.addr.k === "c") {
        if (writes.has(inst.addr.v) || (inst.k === "put" && reads.has(inst.addr.v))) {
          return undefined;
        }
        (inst.k === "put" ? writes : reads).add(inst.addr.v);
      }
    }
    for (const inst of group) {
      if ("dst" in inst) {
        defined.add(inst.dst);
      }
    }
    reversed.push([...group.slice(0, width).reverse(), ...group.slice(width)]);
  }
  return reversed.reverse().flat();
});

export const fuseMemoryPasses = (func: Func): boolean => {
  const replacements = new Map<number, Operand>();
  rewriteMemoryGroups(func, (groups) => fuse(groups, replacements));
  substitute(func, replacements);
  return replacements.size > 0;
};

export const foldStackAddresses = (func: Func): boolean => {
  let changed = false;
  for (const block of func.blocks.values()) {
    const values = new Map<number, number>();
    for (const inst of block.insts) {
      if (inst.k === "op" && reorderable.has(inst.op)) {
        const args = inst.args.map((o) => o.k === "c" ? o.v : values.get(o.id));
        const op = pureOps[inst.op];
        if (op && args.every((v) => v !== undefined)) {
          values.set(inst.dst, op.eval(args));
        }
      } else if ((inst.k === "get" || inst.k === "put") && inst.dev.k === "self" && inst.addr.k === "v") {
        const address = values.get(inst.addr.id);
        if (address !== undefined && Number.isInteger(address) && address >= 0 && address < game.limits.stack) {
          inst.addr = konst(address);
          changed = true;
        }
      }
    }
  }
  return changed;
};
