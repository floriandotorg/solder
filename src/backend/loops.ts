import { game } from "../game";
import type { LInst } from "./emit";
import { num, reg, type MOperand } from "./mir";

const indexOf = (op: string, position: number, operand: MOperand): number | undefined => {
  if (operand.k === "d" && /^d\d+$/.test(operand.text)) {
    return Number(operand.text.slice(1));
  }
  if (operand.k === "n" && operand.text === undefined && Number.isSafeInteger(operand.v) && operand.v >= 0 && operand.v < game.limits.stack) {
    if ((position === 2 && (op === "get" || op === "ls")) || (position === 1 && (op === "put" || op === "ss"))) {
      return operand.v;
    }
  }
  return undefined;
};

const same = (a: MOperand, b: MOperand): boolean => {
  switch (a.k) {
    case "r":
      return b.k === "r" && a.id === b.id;
    case "d":
      return b.k === "d" && a.text === b.text;
    case "n":
      return b.k === "n" && Object.is(a.v, b.v) && a.text === b.text;
  }
};

type Loop = { start: number; width: number; count: number; saved: number; counters: Map<number, number>; indexed: Map<MOperand, number> };

const emitLoop = (code: LInst[], loop: Loop): LInst[] => {
  const { start, width, count, counters, indexed } = loop;
  const body = code.slice(start, start + width);
  const [primary, ...offsets] = counters;
  if (!primary) {
    throw new Error("Loop requires a counter");
  }
  const [initial, counter] = primary;
  const r = reg(counter);
  const label = -2;
  const replacement: LInst[] = [
    { op: "move", ops: [r, num(initial)], labels: body[0]?.labels ?? [] },
    ...offsets.map(([base, dest]) => ({ op: "add", ops: [reg(dest), r, num(base - initial)], labels: [] })),
    ...body.map((inst) => ({
      op: inst.op,
      labels: [],
      ops: inst.ops.map((o): MOperand => {
        const index = indexed.get(o);
        if (index === undefined) {
          return o;
        }
        return o.k === "d" ? { k: "d", text: `dr${index}` } : reg(index);
      }),
    })),
    { op: "add", ops: [r, r, num(1)], labels: [] },
    { op: "blt", ops: [r, num(initial + count)], labels: [], target: { label, yieldFirst: false } },
  ];
  replacement[1]?.labels.push(label);
  code.splice(start, count * width, ...replacement);
  return code;
};

export const rollLoops = (input: LInst[], alloc: Map<number, number>): LInst[] | undefined => {
  const limit = game.limits.instructionsPerTick;
  if (input.length < 5 || input.length + 5 > limit || !input.some((i) => i.ops.some((o, n) => indexOf(i.op, n, o) !== undefined))) {
    return undefined;
  }
  const refs = new Set(input.flatMap((i) => i.target ? [i.target.label] : []));
  const targeted = (i: LInst) => i.labels.some((l) => refs.has(l));
  const positions = new Map<number, number>();
  input.forEach((i, n) => i.labels.forEach((l) => positions.set(l, n)));
  for (const [n, inst] of input.entries()) {
    if (inst.target && !inst.target.yieldFirst && (positions.get(inst.target.label) ?? input.length) <= n) {
      if (input[n - 1]?.op !== "yield" || targeted(inst)) {
        return undefined;
      }
    }
  }
  const used = new Set(alloc.values());
  const available = Array.from({ length: 16 }, (_, n) => n).filter((r) => !used.has(r));
  if (available.length === 0) {
    return undefined;
  }
  const code = input.map((i) => ({
    ...i,
    ops: i.ops.map((o) => o.k === "r" ? reg(alloc.get(o.id) ?? o.id) : { ...o }),
  }));
  let best: Loop | undefined;
  for (const [start, first] of code.entries()) {
    for (let width = 1; start + 2 * width <= code.length; ++width) {
      if (code[start + width]?.op !== first.op) {
        continue;
      }
      const body = code.slice(start, start + width);
      const counters = new Map<number, number>();
      const indexed = new Map<MOperand, number>();
      for (let copy = 1; start + (copy + 1) * width <= code.length; ++copy) {
        const matches = body.every((inst, n) => {
          const other = code[start + copy * width + n];
          if (!other || other.op !== inst.op || other.ops.length !== inst.ops.length || inst.target || other.target || ["sleep", "yield", "__end"].includes(inst.op)) {
            return false;
          }
          if (targeted(other) || (n > 0 && targeted(inst))) {
            return false;
          }
          return inst.ops.every((o, position) => {
            const next = other.ops[position];
            if (!next || next.k !== o.k) {
              return false;
            }
            if (same(o, next)) {
              return !indexed.has(o);
            }
            const value = indexOf(inst.op, position, o);
            if (value === undefined || indexOf(inst.op, position, next) !== value + copy) {
              return false;
            }
            if (copy === 1) {
              const counter = counters.get(value) ?? available[counters.size];
              if (counter === undefined) {
                return false;
              }
              counters.set(value, counter);
              indexed.set(o, counter);
            }
            return indexed.has(o);
          });
        });
        if (!matches || counters.size === 0) {
          break;
        }
        const count = copy + 1;
        const saved = copy * width - counters.size - 2;
        if (input.length + 1 + count * (counters.size + 1) > limit) {
          break;
        }
        if (saved > (best?.saved ?? 0)) {
          best = { start, width, count, saved, counters, indexed };
        }
      }
    }
  }
  return best ? emitLoop(code, best) : undefined;
};
