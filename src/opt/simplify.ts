import { instUses, predecessors, reversePostorder, sameOperand, termEdges, termUses, type Block, type Edge, type Func, type Operand } from "../ir/ir";
import { substitute } from "./util";

const removeUnreachable = (func: Func): boolean => {
  const reachable = new Set(reversePostorder(func));
  let changed = false;
  for (const id of [...func.blocks.keys()]) {
    if (!reachable.has(id)) {
      func.blocks.delete(id);
      changed = true;
    }
  }
  return changed;
};

const foldBranches = (func: Func): boolean => {
  let changed = false;
  for (const block of func.blocks.values()) {
    const t = block.term;
    if (t.k !== "branch") {
      continue;
    }
    if (t.cond.k === "c") {
      block.term = { k: "jump", edge: t.cond.v !== 0 ? t.then : t.else };
      changed = true;
    } else if (t.then.block === t.else.block && t.then.args.every((a, n) => {
      const b = t.else.args[n];
      return b !== undefined && sameOperand(a, b);
    })) {
      block.term = { k: "jump", edge: t.then };
      changed = true;
    }
  }
  return changed;
};

const incomingEdges = (func: Func, target: number): Edge[] => [...func.blocks.values()].flatMap((b) => termEdges(b.term).filter((e) => e.block === target));

const simplifyParams = (func: Func): boolean => {
  let changed = false;
  for (const block of func.blocks.values()) {
    if (block.params.length === 0 || block.id === func.entry) {
      continue;
    }
    const edges = incomingEdges(func, block.id);
    const keep: boolean[] = block.params.map(() => true);
    const replacements = new Map<number, Operand>();
    block.params.forEach((param, n) => {
      let unique: Operand | undefined;
      let ok = true;
      for (const edge of edges) {
        const arg = edge.args[n];
        if (!arg || (arg.k === "v" && arg.id === param)) {
          continue;
        }
        if (!unique) {
          unique = arg;
        } else if (!sameOperand(unique, arg)) {
          ok = false;
          break;
        }
      }
      if (ok && unique) {
        replacements.set(param, unique);
        keep[n] = false;
      }
    });
    if (replacements.size === 0) {
      continue;
    }
    block.params = block.params.filter((_, n) => keep[n]);
    for (const edge of edges) {
      edge.args = edge.args.filter((_, n) => keep[n]);
    }
    substitute(func, replacements);
    changed = true;
  }
  return changed;
};

const mergeBlocks = (func: Func): boolean => {
  let changed = false;
  for (;;) {
    const preds = predecessors(func);
    let merged = false;
    for (const block of func.blocks.values()) {
      if (block.term.k !== "jump") {
        continue;
      }
      const target = func.block(block.term.edge.block);
      if (target.id === block.id || target.id === func.entry || (preds.get(target.id) ?? []).length !== 1) {
        continue;
      }
      const replacements = new Map<number, Operand>();
      const args = block.term.edge.args;
      target.params.forEach((p, n) => {
        const arg = args[n];
        if (arg) {
          replacements.set(p, arg);
        }
      });
      block.insts.push(...target.insts);
      block.term = target.term;
      func.blocks.delete(target.id);
      substitute(func, replacements);
      merged = true;
      changed = true;
      break;
    }
    if (!merged) {
      return changed;
    }
  }
};

const paramsUsedOutside = (func: Func, block: Block): boolean => {
  if (block.params.length === 0) {
    return false;
  }
  const params = new Set(block.params);
  for (const other of func.blocks.values()) {
    if (other === block) {
      continue;
    }
    for (const o of [...other.insts.flatMap(instUses), ...termUses(other.term)]) {
      if (o.k === "v" && params.has(o.id)) {
        return true;
      }
    }
  }
  return false;
};

const threadJumps = (func: Func): boolean => {
  let changed = false;
  for (const block of func.blocks.values()) {
    for (const edge of termEdges(block.term)) {
      for (let guard = 0; guard < 64; ++guard) {
        const target: Block = func.block(edge.block);
        if (target.insts.length > 0 || target.term.k !== "jump" || target.id === func.entry || target.term.edge.block === target.id || paramsUsedOutside(func, target)) {
          break;
        }
        const mapping = new Map<number, Operand>();
        target.params.forEach((p, n) => {
          const arg = edge.args[n];
          if (arg) {
            mapping.set(p, arg);
          }
        });
        const next = target.term.edge;
        edge.block = next.block;
        edge.args = next.args.map((a) => (a.k === "v" ? (mapping.get(a.id) ?? a) : a));
        changed = true;
      }
    }
  }
  return changed;
};

export const simplifyCfg = (func: Func): boolean => {
  let changed = false;
  for (let round = 0; round < 100; ++round) {
    const step = [removeUnreachable(func), foldBranches(func), threadJumps(func), removeUnreachable(func), simplifyParams(func), mergeBlocks(func)].some(Boolean);
    if (!step) {
      break;
    }
    changed = true;
  }
  return changed;
};
