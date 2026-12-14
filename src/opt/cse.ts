import { pureOps } from "../ic10/semantics";
import { devKey, operandKey, predecessors, sameOperand, vref, type BatchRef, type Func, type Inst, type Operand } from "../ir/ir";
import { dominators } from "./dominators";
import { substitute } from "./util";

const batchKey = (b: BatchRef): string => `${operandKey(b.hash)}/${b.name ? operandKey(b.name) : ""}`;

const pureKey = (inst: Extract<Inst, { k: "op" }>): string => {
  const keys = inst.args.map(operandKey);
  if (pureOps[inst.op]?.commutative) {
    keys.sort();
  }
  return `${inst.op}(${keys.join(",")})`;
};

type LoadEntry = { key: string; device: string; dst: number };

const loadKey = (inst: Inst): { key: string; device: string } | undefined => {
  switch (inst.k) {
    case "load":
      return { key: `l:${devKey(inst.dev)}:${operandKey(inst.prop)}`, device: devKey(inst.dev) };
    case "loadSlot":
      return { key: `ls:${devKey(inst.dev)}:${operandKey(inst.slot)}:${operandKey(inst.prop)}`, device: devKey(inst.dev) };
    case "loadReagent":
      return { key: `lr:${devKey(inst.dev)}:${operandKey(inst.mode)}:${operandKey(inst.hash)}`, device: devKey(inst.dev) };
    case "loadBatch":
      return { key: `lb:${batchKey(inst.batch)}:${operandKey(inst.prop)}:${operandKey(inst.mode)}`, device: "*batch" };
    case "loadBatchSlot":
      return { key: `lbs:${batchKey(inst.batch)}:${operandKey(inst.slot)}:${operandKey(inst.prop)}:${operandKey(inst.mode)}`, device: "*batch" };
    case "devSet":
      return { key: `dse:${devKey(inst.dev)}`, device: "*presence" };
    case "get":
      return { key: `get:${devKey(inst.dev)}:${operandKey(inst.addr)}`, device: `mem:${devKey(inst.dev)}` };
    default:
      return undefined;
  }
};

const killLoads = (inst: Inst, loads: LoadEntry[]): LoadEntry[] => {
  switch (inst.k) {
    case "store":
    case "storeSlot": {
      if (inst.dev.k === "ref") {
        return loads.filter((l) => l.device.startsWith("mem:") || l.device === "*presence");
      }
      const target = devKey(inst.dev);
      return loads.filter((l) => l.device !== target && !l.device.startsWith("id") && l.device !== "*batch");
    }
    case "storeBatch":
    case "storeBatchSlot":
      return loads.filter((l) => l.device.startsWith("mem:") || l.device === "*presence");
    case "put":
      return loads.filter((l) => !l.device.startsWith("mem:"));
    case "yield":
    case "sleep":
      return [];
    default:
      return loads;
  }
};

export const commonSubexpressions = (func: Func): boolean => {
  const dom = dominators(func);
  const preds = predecessors(func);
  const replacements = new Map<number, Operand>();
  let changed = false;
  const walk = (blockId: number, pure: Map<string, number>, inheritedLoads: LoadEntry[]): void => {
    const block = func.block(blockId);
    const { term } = block;
    if (term.k === "branch" && term.then.block !== term.else.block && !term.then.args.length && !term.else.args.length
      && preds.get(term.then.block)?.length === 1 && preds.get(term.else.block)?.length === 1) {
      const left = func.block(term.then.block);
      const right = func.block(term.else.block);
      const first = left.insts[0];
      const other = right.insts[0];
      if (left !== block && right !== block && left.id !== func.entry && right.id !== func.entry
        && first?.k === "op" && other?.k === "op" && first.op === other.op
        && first.args.every((o, n) => other.args[n] && sameOperand(o, other.args[n]))) {
        block.insts.push(first);
        left.insts.shift();
        changed = true;
      }
    }
    const scope = new Map(pure);
    let loads = inheritedLoads;
    const resolve = (o: Operand): Operand => (o.k === "v" ? (replacements.get(o.id) ?? o) : o);
    block.insts = block.insts.filter((original) => {
      const inst: Inst = original.k === "op" ? { ...original, args: original.args.map(resolve) } : original;
      if (inst.k === "op") {
        const key = pureKey(inst);
        const existing = scope.get(key);
        if (existing !== undefined) {
          replacements.set(inst.dst, vref(existing));
          changed = true;
          return false;
        }
        scope.set(key, inst.dst);
        return true;
      }
      const lk = loadKey(inst);
      if (lk && "dst" in inst) {
        const hit = loads.find((l) => l.key === lk.key);
        if (hit) {
          replacements.set(inst.dst, vref(hit.dst));
          changed = true;
          return false;
        }
        loads = [...loads, { ...lk, dst: inst.dst }];
        return true;
      }
      loads = killLoads(inst, loads);
      return true;
    });
    for (const child of dom.children.get(blockId) ?? []) {
      const singlePred = (preds.get(child) ?? []).length === 1;
      walk(child, scope, singlePred ? loads : []);
    }
  };
  walk(func.entry, new Map(), []);
  substitute(func, replacements);
  return changed;
};
