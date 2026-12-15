import { pureOps } from "../ic10/semantics";
import { instUses, type Block, type Func, type Inst, type Operand } from "../ir/ir";

const selfEdge = (block: Block): Operand[] | undefined => {
  const edges = block.term.k === "jump" ? [block.term.edge] : block.term.k === "branch" ? [block.term.then, block.term.else] : [];
  const own = edges.filter((edge) => edge.block === block.id);
  return own.length === 1 ? own[0]?.args : undefined;
};

const movable = (inst: Inst): inst is Extract<Inst, { k: "op" }> => inst.k === "op" && !!pureOps[inst.op];

const usesFirst = (block: Block, first: boolean): boolean => {
  const args = selfEdge(block);
  if (!args || block.params.length < 2) {
    return false;
  }
  const defined = new Map(block.insts.flatMap((inst, n) => ("dst" in inst ? [[inst.dst, n] as const] : [])));
  const carried = args.flatMap((arg, n) => (arg.k === "v" && arg.id !== block.params[n] && movable(block.insts[defined.get(arg.id) ?? -1] ?? { k: "yield" }) ? [arg.id] : []));
  const [fresh] = carried;
  if (carried.length !== 1 || fresh === undefined) {
    return false;
  }
  const start = defined.get(fresh) ?? 0;
  const late = new Set<number>([fresh]);
  const early: Inst[] = [];
  const rest: Inst[] = [];
  for (const inst of block.insts.slice(start)) {
    const waits = !movable(inst) || inst.dst === fresh || instUses(inst).some((o) => o.k === "v" && late.has(o.id));
    if (waits) {
      if ("dst" in inst) {
        late.add(inst.dst);
      }
      rest.push(inst);
    } else {
      early.push(inst);
    }
  }
  const params = new Set(block.params);
  const usedLate = new Set(rest.flatMap(instUses).flatMap((o) => (o.k === "v" && params.has(o.id) ? [o.id] : [])));
  if (early.length === 0 || usedLate.size > 0) {
    return false;
  }
  const free = new Set(block.params);
  const leading = first ? early.filter((inst) => {
    const independent = instUses(inst).every((o) => o.k === "c" || free.has(o.id));
    if (independent && "dst" in inst) {
      free.add(inst.dst);
    }
    return independent;
  }) : [];
  block.insts = [...leading, ...block.insts.slice(0, start), ...early.filter((inst) => !leading.includes(inst)), ...rest];
  return !first || leading.length > 0;
};

export const shiftCarriedValues = (func: Func, first: boolean): boolean => [...func.blocks.values()].map((block) => usesFirst(block, first)).some(Boolean);
