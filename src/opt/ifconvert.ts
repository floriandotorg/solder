import { isLoad, predecessors, sameOperand, vref, type Block, type DeviceRef, type Edge, type Func, type Inst, type Operand } from "../ir/ir";

export type SpeculationPolicy = { unsafeDevices: Set<string> };

const deviceKey = (dev: DeviceRef): string | undefined => (dev.k === "pin" ? `d${dev.pin}` : undefined);

const speculatable = (inst: Inst, policy: SpeculationPolicy): boolean => {
  if (inst.k === "op") {
    return true;
  }
  if (!isLoad(inst) || inst.k === "get") {
    return false;
  }
  if ("dev" in inst) {
    const key = deviceKey(inst.dev);
    return key !== undefined && !policy.unsafeDevices.has(key);
  }
  return true;
};

type Arm = { insts: Inst[]; final: Edge; removable?: number };

const armOf = (func: Func, edge: Edge, from: number, preds: Map<number, number[]>, policy: SpeculationPolicy): Arm | undefined => {
  const target = func.block(edge.block);
  const single = (preds.get(target.id) ?? []).length === 1 && (preds.get(target.id) ?? [])[0] === from;
  if (single && target.params.length === 0 && target.term.k === "jump" && target.insts.every((i) => speculatable(i, policy))) {
    const mapping = new Map<number, Operand>();
    target.params.forEach((p, n) => {
      const arg = edge.args[n];
      if (arg) {
        mapping.set(p, arg);
      }
    });
    const map = (o: Operand): Operand => (o.k === "v" ? (mapping.get(o.id) ?? o) : o);
    const final = target.term.edge;
    return { insts: target.insts, final: { block: final.block, args: final.args.map(map) }, removable: target.id };
  }
  return { insts: [], final: edge };
};

export const ifConversionCandidates = (func: Func, policy: SpeculationPolicy): number[] => {
  const preds = predecessors(func);
  const result: number[] = [];
  for (const block of func.blocks.values()) {
    const t = block.term;
    if (t.k !== "branch") {
      continue;
    }
    const a = armOf(func, t.then, block.id, preds, policy);
    const b = armOf(func, t.else, block.id, preds, policy);
    if (a && b && a.final.block === b.final.block && (a.removable !== undefined || b.removable !== undefined || a.final.block === t.then.block)) {
      result.push(block.id);
    }
  }
  return result;
};

export const ifConvert = (func: Func, blockId: number, policy: SpeculationPolicy): boolean => {
  const block = func.blocks.get(blockId);
  const t = block?.term;
  if (!block || t?.k !== "branch") {
    return false;
  }
  const preds = predecessors(func);
  const a = armOf(func, t.then, block.id, preds, policy);
  const b = armOf(func, t.else, block.id, preds, policy);
  if (!a || !b || a.final.block !== b.final.block) {
    return false;
  }
  const join = func.block(a.final.block);
  block.insts.push(...a.insts, ...b.insts);
  const args = join.params.map((_, n): Operand => {
    const x = a.final.args[n] ?? { k: "c", v: 0 };
    const y = b.final.args[n] ?? { k: "c", v: 0 };
    if (sameOperand(x, y)) {
      return x;
    }
    const dst = func.newVar();
    block.insts.push({ k: "op", op: "select", dst, args: [t.cond, x, y] });
    return vref(dst);
  });
  block.term = { k: "jump", edge: { block: join.id, args } };
  for (const id of [a.removable, b.removable]) {
    if (id !== undefined && id !== join.id) {
      func.blocks.delete(id);
    }
  }
  return true;
};

export const hoistArmCandidates = (func: Func, policy: SpeculationPolicy): { block: number; side: "then" | "else" }[] => {
  const preds = predecessors(func);
  const result: { block: number; side: "then" | "else" }[] = [];
  for (const block of func.blocks.values()) {
    const t = block.term;
    if (t.k !== "branch") {
      continue;
    }
    for (const side of ["then", "else"] as const) {
      const edge = t[side];
      const target = func.block(edge.block);
      const only = preds.get(target.id) ?? [];
      if (only.length === 1 && target.insts.length > 0 && target.params.length === 0 && target.insts.every((i) => speculatable(i, policy))) {
        result.push({ block: block.id, side });
      }
    }
  }
  return result;
};

export const hoistArm = (func: Func, blockId: number, side: "then" | "else"): boolean => {
  const block = func.blocks.get(blockId);
  const t = block?.term;
  if (!block || t?.k !== "branch") {
    return false;
  }
  const target = func.block(t[side].block);
  if (target.params.length > 0) {
    return false;
  }
  block.insts.push(...target.insts);
  target.insts = [];
  return true;
};

export const sinkYields = (func: Func): boolean => {
  let changed = false;
  for (const block of func.blocks.values()) {
    const result: Inst[] = [];
    let pending: Inst[] = [];
    for (const inst of block.insts) {
      if (inst.k === "yield") {
        pending.push(inst);
      } else if ((inst.k === "op" || inst.k === "rand") && pending.length > 0) {
        result.push(inst);
        changed = true;
      } else {
        result.push(...pending, inst);
        pending = [];
      }
    }
    result.push(...pending);
    block.insts = result;
  }
  return changed;
};

export const integerVars = (func: Func): Set<number> => {
  const ints = new Set<number>();
  const isInt = (o: Operand | undefined): boolean => o !== undefined && (o.k === "c" ? Number.isInteger(o.v) && Math.abs(o.v) < 2 ** 40 : ints.has(o.id));
  const incoming = new Map<number, Operand[]>();
  for (const block of func.blocks.values()) {
    const t = block.term;
    const edges = t.k === "jump" ? [t.edge] : t.k === "branch" ? [t.then, t.else] : [];
    for (const edge of edges) {
      func.blocks.get(edge.block)?.params.forEach((p, n) => {
        const arg = edge.args[n];
        if (arg) {
          incoming.set(p, [...(incoming.get(p) ?? []), arg]);
        }
      });
    }
    for (const inst of block.insts) {
      if (inst.k === "op") {
        ints.add(inst.dst);
      }
    }
  }
  for (const p of incoming.keys()) {
    ints.add(p);
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const block of func.blocks.values()) {
      for (const inst of block.insts) {
        if (inst.k !== "op" || !ints.has(inst.dst)) {
          continue;
        }
        const [a, b] = inst.args;
        let ok: boolean;
        switch (inst.op) {
          case "add":
          case "sub":
          case "max":
          case "min":
          case "move":
          case "abs":
            ok = inst.args.every(isInt);
            break;
          case "mod":
            ok = isInt(a) && isInt(b);
            break;
          case "floor":
          case "ceil":
          case "round":
          case "trunc":
          case "sgn":
            ok = true;
            break;
          case "select":
            ok = isInt(inst.args[1]) && isInt(inst.args[2]);
            break;
          default:
            ok = ["slt", "sgt", "sle", "sge", "seq", "sne", "seqz", "snez", "sltz", "sgtz", "slez", "sgez", "sap", "sna", "snan", "snanz"].includes(inst.op);
        }
        if (!ok) {
          ints.delete(inst.dst);
          changed = true;
        }
      }
    }
    for (const [p, sources] of incoming) {
      if (ints.has(p) && !sources.every((s) => (s.k === "v" && s.id === p) || isInt(s))) {
        ints.delete(p);
        changed = true;
      }
    }
  }
  return ints;
};

const COMPARES = new Set(["slt", "sgt", "sle", "sge", "seq", "sne"]);

export const rebaseCompares = (func: Func): boolean => {
  const ints = integerVars(func);
  let changed = false;
  for (const block of func.blocks.values()) {
    for (const cmp of block.insts) {
      if (cmp.k !== "op" || !COMPARES.has(cmp.op)) {
        continue;
      }
      const [x, k] = cmp.args;
      if (x?.k !== "v" || k?.k !== "c" || !ints.has(x.id) || !Number.isInteger(k.v)) {
        continue;
      }
      const step = block.insts.find((i): i is Extract<Inst, { k: "op" }> => i.k === "op" && (i.op === "add" || i.op === "sub") && i.args[0]?.k === "v" && i.args[0].id === x.id && i.args[1]?.k === "c" && Number.isInteger(i.args[1].v));
      const delta = step?.args[1];
      if (!step || delta?.k !== "c") {
        continue;
      }
      const offset = step.op === "add" ? delta.v : -delta.v;
      cmp.args = [vref(step.dst), { k: "c", v: k.v + offset }];
      const stepIndex = block.insts.indexOf(step);
      const cmpIndex = block.insts.indexOf(cmp);
      if (stepIndex > cmpIndex) {
        block.insts.splice(stepIndex, 1);
        block.insts.splice(cmpIndex, 0, step);
      }
      changed = true;
    }
  }
  return changed;
};

export const yieldDistributionCandidates = (func: Func): number[] =>
  [...func.blocks.values()].filter((b) => b.term.k === "branch" && b.insts[b.insts.length - 1]?.k === "yield").map((b) => b.id);

export const distributeYield = (func: Func, blockId: number): boolean => {
  const block = func.blocks.get(blockId);
  const t = block?.term;
  if (!block || t?.k !== "branch" || block.insts[block.insts.length - 1]?.k !== "yield") {
    return false;
  }
  block.insts.pop();
  const wrap = (edge: Edge): Edge => {
    const pause = func.newBlock();
    pause.insts.push({ k: "yield" });
    pause.term = { k: "jump", edge };
    return { block: pause.id, args: [] };
  };
  block.term = { k: "branch", cond: t.cond, then: wrap(t.then), else: wrap(t.else) };
  return true;
};

type StoreInst = Extract<Inst, { k: "store" | "storeBatch" }>;

const storeTarget = (inst: Inst): string | undefined => {
  if (inst.k === "store" && inst.prop.k === "c") {
    const dev = inst.dev.k === "pin" ? `d${inst.dev.pin}` : inst.dev.k === "self" ? "db" : inst.dev.id.k === "c" ? `id${inst.dev.id.v}` : undefined;
    return dev === undefined ? undefined : `s:${dev}:${inst.prop.v}`;
  }
  if (inst.k === "storeBatch" && inst.prop.k === "c" && inst.batch.hash.k === "c" && (!inst.batch.name || inst.batch.name.k === "c")) {
    return `sb:${inst.batch.hash.v}:${inst.batch.name?.k === "c" ? inst.batch.name.v : ""}:${inst.prop.v}`;
  }
  return undefined;
};

const sinkableStore = (insts: Inst[]): { index: number; key: string } | undefined => {
  for (let n = insts.length - 1; n >= 0; --n) {
    const inst = insts[n];
    if (!inst) {
      continue;
    }
    if (inst.k === "op") {
      continue;
    }
    const key = storeTarget(inst);
    return key === undefined ? undefined : { index: n, key };
  }
  return undefined;
};

const sinkArms = (func: Func, blockId: number): { then: Block; else: Block; join: number } | undefined => {
  const block = func.blocks.get(blockId);
  const t = block?.term;
  if (!block || t?.k !== "branch" || t.then.block === t.else.block) {
    return undefined;
  }
  const preds = predecessors(func);
  const arm = (id: number): Block | undefined => {
    const b = func.blocks.get(id);
    return b && b.params.length === 0 && (preds.get(id) ?? []).length === 1 && b.term.k === "jump" ? b : undefined;
  };
  const a = arm(t.then.block);
  const b = arm(t.else.block);
  if (!a || !b || a.term.k !== "jump" || b.term.k !== "jump" || a.term.edge.block !== b.term.edge.block) {
    return undefined;
  }
  return { then: a, else: b, join: a.term.edge.block };
};

export const storeSinkCandidates = (func: Func): number[] =>
  [...func.blocks.values()]
    .filter((block) => {
      const arms = sinkArms(func, block.id);
      if (!arms) {
        return false;
      }
      const x = sinkableStore(arms.then.insts);
      const y = sinkableStore(arms.else.insts);
      return x !== undefined && x.key === y?.key;
    })
    .map((b) => b.id);

export const sinkStore = (func: Func, blockId: number): boolean => {
  const arms = sinkArms(func, blockId);
  if (!arms || arms.then.term.k !== "jump" || arms.else.term.k !== "jump") {
    return false;
  }
  const x = sinkableStore(arms.then.insts);
  const y = sinkableStore(arms.else.insts);
  if (!x || !y || x.key !== y.key) {
    return false;
  }
  const storeA = arms.then.insts[x.index];
  const storeB = arms.else.insts[y.index];
  if (!storeA || !storeB || (storeA.k !== "store" && storeA.k !== "storeBatch") || (storeB.k !== "store" && storeB.k !== "storeBatch")) {
    return false;
  }
  const join = func.block(arms.join);
  const value = func.newVar();
  const forwarded = join.params.map(() => func.newVar());
  const merged = func.newBlock([value, ...forwarded]);
  const sunk: StoreInst = { ...storeA, value: vref(value) };
  merged.insts.push(sunk);
  merged.term = { k: "jump", edge: { block: join.id, args: forwarded.map(vref) } };
  const redirect = (armBlock: Block, store: StoreInst, index: number): void => {
    if (armBlock.term.k !== "jump") {
      return;
    }
    armBlock.insts.splice(index, 1);
    armBlock.term = { k: "jump", edge: { block: merged.id, args: [store.value, ...armBlock.term.edge.args] } };
  };
  redirect(arms.then, storeA, x.index);
  redirect(arms.else, storeB, y.index);
  return true;
};
