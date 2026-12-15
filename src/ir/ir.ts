import type { ReadFact } from "../game";

export type Operand = { k: "c"; v: number } | { k: "v"; id: number };

export const konst = (v: number): Operand => ({ k: "c", v });
export const vref = (id: number): Operand => ({ k: "v", id });

export type DeviceRef = { k: "pin"; pin: number } | { k: "self" } | { k: "ref"; id: Operand };
export type BatchRef = { hash: Operand; name?: Operand };

export type Inst =
  | { k: "op"; op: string; dst: number; args: Operand[] }
  | { k: "rand"; dst: number }
  | { k: "load"; dst: number; dev: DeviceRef; prop: Operand; fact?: ReadFact }
  | { k: "loadSlot"; dst: number; dev: DeviceRef; slot: Operand; prop: Operand }
  | { k: "loadReagent"; dst: number; dev: DeviceRef; mode: Operand; hash: Operand }
  | { k: "loadBatch"; dst: number; batch: BatchRef; prop: Operand; mode: Operand }
  | { k: "loadBatchSlot"; dst: number; batch: BatchRef; slot: Operand; prop: Operand; mode: Operand }
  | { k: "devSet"; dst: number; dev: DeviceRef }
  | { k: "get"; dst: number; dev: DeviceRef; addr: Operand }
  | { k: "store"; dev: DeviceRef; prop: Operand; value: Operand; limits?: readonly [number, number] }
  | { k: "storeSlot"; dev: DeviceRef; slot: Operand; prop: Operand; value: Operand }
  | { k: "storeBatch"; batch: BatchRef; prop: Operand; value: Operand; limits?: readonly [number, number] }
  | { k: "storeBatchSlot"; batch: BatchRef; slot: Operand; prop: Operand; value: Operand }
  | { k: "put"; dev: DeviceRef; addr: Operand; value: Operand }
  | { k: "yield" }
  | { k: "sleep"; seconds: Operand };

export type Edge = { block: number; args: Operand[] };

export type Term = { k: "jump"; edge: Edge } | { k: "branch"; cond: Operand; then: Edge; else: Edge } | { k: "halt" };

export type Block = { id: number; params: number[]; insts: Inst[]; term: Term };

export class Func {
  readonly blocks = new Map<number, Block>();
  entry = 0;
  private varCounter = -1;
  private blockCounter = -1;

  newVar(): number {
    return ++this.varCounter;
  }

  newBlock(params: number[] = []): Block {
    const block: Block = { id: ++this.blockCounter, params, insts: [], term: { k: "halt" } };
    this.blocks.set(block.id, block);
    return block;
  }

  syncCounters(other: Func): void {
    this.varCounter = other.varCounter;
    this.blockCounter = other.blockCounter;
  }

  block(id: number): Block {
    const block = this.blocks.get(id);
    if (!block) {
      throw new Error(`missing block ${id}`);
    }
    return block;
  }
}

export const instDst = (inst: Inst): number | undefined => ("dst" in inst ? inst.dst : undefined);

export const devOperands = (dev: DeviceRef): Operand[] => (dev.k === "ref" ? [dev.id] : []);
export const batchOperands = (batch: BatchRef): Operand[] => (batch.name ? [batch.hash, batch.name] : [batch.hash]);

export const instUses = (inst: Inst): Operand[] => {
  switch (inst.k) {
    case "op":
      return inst.args;
    case "rand":
    case "yield":
      return [];
    case "load":
      return [...devOperands(inst.dev), inst.prop];
    case "loadSlot":
      return [...devOperands(inst.dev), inst.slot, inst.prop];
    case "loadReagent":
      return [...devOperands(inst.dev), inst.mode, inst.hash];
    case "loadBatch":
      return [...batchOperands(inst.batch), inst.prop, inst.mode];
    case "loadBatchSlot":
      return [...batchOperands(inst.batch), inst.slot, inst.prop, inst.mode];
    case "devSet":
      return devOperands(inst.dev);
    case "get":
      return [...devOperands(inst.dev), inst.addr];
    case "store":
      return [...devOperands(inst.dev), inst.prop, inst.value];
    case "storeSlot":
      return [...devOperands(inst.dev), inst.slot, inst.prop, inst.value];
    case "storeBatch":
      return [...batchOperands(inst.batch), inst.prop, inst.value];
    case "storeBatchSlot":
      return [...batchOperands(inst.batch), inst.slot, inst.prop, inst.value];
    case "put":
      return [...devOperands(inst.dev), inst.addr, inst.value];
    case "sleep":
      return [inst.seconds];
  }
};

const mapDev = (dev: DeviceRef, f: (o: Operand) => Operand): DeviceRef => (dev.k === "ref" ? { k: "ref", id: f(dev.id) } : dev);
const mapBatch = (batch: BatchRef, f: (o: Operand) => Operand): BatchRef => ({ hash: f(batch.hash), name: batch.name ? f(batch.name) : undefined });

export const mapInstUses = (inst: Inst, f: (o: Operand) => Operand): Inst => {
  switch (inst.k) {
    case "op":
      return { ...inst, args: inst.args.map(f) };
    case "rand":
    case "yield":
      return inst;
    case "load":
      return { ...inst, dev: mapDev(inst.dev, f), prop: f(inst.prop) };
    case "loadSlot":
      return { ...inst, dev: mapDev(inst.dev, f), slot: f(inst.slot), prop: f(inst.prop) };
    case "loadReagent":
      return { ...inst, dev: mapDev(inst.dev, f), mode: f(inst.mode), hash: f(inst.hash) };
    case "loadBatch":
      return { ...inst, batch: mapBatch(inst.batch, f), prop: f(inst.prop), mode: f(inst.mode) };
    case "loadBatchSlot":
      return { ...inst, batch: mapBatch(inst.batch, f), slot: f(inst.slot), prop: f(inst.prop), mode: f(inst.mode) };
    case "devSet":
      return { ...inst, dev: mapDev(inst.dev, f) };
    case "get":
      return { ...inst, dev: mapDev(inst.dev, f), addr: f(inst.addr) };
    case "store":
      return { ...inst, dev: mapDev(inst.dev, f), prop: f(inst.prop), value: f(inst.value) };
    case "storeSlot":
      return { ...inst, dev: mapDev(inst.dev, f), slot: f(inst.slot), prop: f(inst.prop), value: f(inst.value) };
    case "storeBatch":
      return { ...inst, batch: mapBatch(inst.batch, f), prop: f(inst.prop), value: f(inst.value) };
    case "storeBatchSlot":
      return { ...inst, batch: mapBatch(inst.batch, f), slot: f(inst.slot), prop: f(inst.prop), value: f(inst.value) };
    case "put":
      return { ...inst, dev: mapDev(inst.dev, f), addr: f(inst.addr), value: f(inst.value) };
    case "sleep":
      return { ...inst, seconds: f(inst.seconds) };
  }
};

export const termEdges = (term: Term): Edge[] => {
  switch (term.k) {
    case "jump":
      return [term.edge];
    case "branch":
      return [term.then, term.else];
    case "halt":
      return [];
  }
};

export const termUses = (term: Term): Operand[] => [...(term.k === "branch" ? [term.cond] : []), ...termEdges(term).flatMap((e) => e.args)];

export const useCounts = (func: Func): Map<number, number> => {
  const counts = new Map<number, number>();
  for (const block of func.blocks.values()) {
    for (const o of [...block.insts.flatMap(instUses), ...termUses(block.term)]) {
      if (o.k === "v") {
        counts.set(o.id, (counts.get(o.id) ?? 0) + 1);
      }
    }
  }
  return counts;
};

export const mapTermUses = (term: Term, f: (o: Operand) => Operand): Term => {
  const edge = (e: Edge): Edge => ({ block: e.block, args: e.args.map(f) });
  switch (term.k) {
    case "jump":
      return { k: "jump", edge: edge(term.edge) };
    case "branch":
      return { k: "branch", cond: f(term.cond), then: edge(term.then), else: edge(term.else) };
    case "halt":
      return term;
  }
};

export const isPure = (inst: Inst): boolean => inst.k === "op";

export const isLoad = (inst: Inst): boolean => inst.k === "load" || inst.k === "loadSlot" || inst.k === "loadReagent" || inst.k === "loadBatch" || inst.k === "loadBatchSlot" || inst.k === "devSet" || inst.k === "get";

export const hasSideEffect = (inst: Inst): boolean => !isPure(inst) && !isLoad(inst) && inst.k !== "rand";

export const sameOperand = (a: Operand, b: Operand): boolean => (a.k === "c" && b.k === "c" ? Object.is(a.v, b.v) || (Number.isNaN(a.v) && Number.isNaN(b.v)) : a.k === "v" && b.k === "v" && a.id === b.id);

export const operandKey = (o: Operand): string => (o.k === "c" ? `#${o.v}` : `%${o.id}`);

export const devKey = (dev: DeviceRef): string => (dev.k === "pin" ? `d${dev.pin}` : dev.k === "self" ? "db" : `id${operandKey(dev.id)}`);

export const successors = (block: Block): number[] => termEdges(block.term).map((e) => e.block);

export const predecessors = (func: Func): Map<number, number[]> => {
  const preds = new Map<number, number[]>();
  for (const block of func.blocks.values()) {
    preds.set(block.id, preds.get(block.id) ?? []);
    for (const s of successors(block)) {
      preds.set(s, [...(preds.get(s) ?? []), block.id]);
    }
  }
  return preds;
};

export const reversePostorder = (func: Func): number[] => {
  const seen = new Set<number>();
  const order: number[] = [];
  const visit = (id: number): void => {
    const stack: [number, number][] = [[id, 0]];
    seen.add(id);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (!top) {
        break;
      }
      const succ = successors(func.block(top[0]));
      if (top[1] < succ.length) {
        const s = succ[top[1]++];
        if (s !== undefined && !seen.has(s)) {
          seen.add(s);
          stack.push([s, 0]);
        }
      } else {
        order.push(top[0]);
        stack.pop();
      }
    }
  };
  visit(func.entry);
  return order.reverse();
};

const formatOperand = (o: Operand): string => (o.k === "c" ? String(o.v) : `%${o.id}`);
const formatDev = (d: DeviceRef): string => (d.k === "ref" ? `id(${formatOperand(d.id)})` : devKey(d));

export const formatFunc = (func: Func): string => {
  const lines: string[] = [];
  for (const id of reversePostorder(func)) {
    const block = func.block(id);
    lines.push(`b${id}(${block.params.map((p) => `%${p}`).join(", ")}):`);
    for (const inst of block.insts) {
      const dst = instDst(inst);
      const head = dst === undefined ? "  " : `  %${dst} = `;
      const dev = "dev" in inst ? ` ${formatDev(inst.dev)}` : "";
      lines.push(`${head}${inst.k === "op" ? inst.op : inst.k}${dev} ${instUses(inst).map(formatOperand).join(" ")}`);
    }
    const edge = (e: Edge): string => `b${e.block}(${e.args.map(formatOperand).join(", ")})`;
    const t = block.term;
    lines.push(t.k === "jump" ? `  jump ${edge(t.edge)}` : t.k === "branch" ? `  branch ${formatOperand(t.cond)} ${edge(t.then)} ${edge(t.else)}` : "  halt");
  }
  return lines.join("\n");
};
