import { game } from "../game";
import type { LInst } from "./emit";
import { num, reg, type MOperand } from "./mir";

const counterValue = (op: string, position: number, operand: MOperand): number | undefined => {
  if (operand.k === "d" && /^d\d+$/.test(operand.text)) {
    return Number(operand.text.slice(1));
  }
  if (operand.k !== "n" || operand.text !== undefined || !Number.isInteger(operand.v) || Object.is(operand.v, -0) || Math.abs(operand.v) > 2 ** 31) {
    return undefined;
  }
  if (position === 2 && ["get", "ls", "s", "put", "slt", "sle", "sgt", "sge", "seq", "sne"].includes(op)) {
    return operand.v;
  }
  if (position === 1 && (op === "put" || op === "ss")) {
    return operand.v;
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

const STACK_POINTER = 16;

type Counter = { initial: number; step: number; register: number };
type Loop = {
  start: number;
  width: number;
  count: number;
  saved: number;
  overhead: number;
  counters: Counter[];
  indexed: Map<MOperand, Counter>;
};

const matchCounter = (
  op: string, position: number, o: MOperand, next: MOperand, copy: number,
  counters: Counter[], indexed: Map<MOperand, Counter>, available: number[],
): boolean => {
  const value = counterValue(op, position, o);
  const nextValue = counterValue(op, position, next);
  if (value === undefined || nextValue === undefined) {
    return false;
  }
  if (copy === 1) {
    const step = nextValue - value;
    let counter = counters.find((c) => c.initial === value && c.step === step);
    if (!counter) {
      const register = available[counters.length];
      if (register === undefined || step === 0) {
        return false;
      }
      counter = { initial: value, step, register };
      counters.push(counter);
    }
    indexed.set(o, counter);
  }
  const counter = indexed.get(o);
  return counter !== undefined && nextValue === value + copy * counter.step;
};

const useStackPointer = (last: LInst | undefined, indexed: Map<MOperand, Counter>, counters: Counter[]): void => {
  const [device, address] = last?.ops ?? [];
  if (last?.op !== "put" || device?.k !== "d" || device.text !== "db" || !address) {
    return;
  }
  const output = indexed.get(address);
  if (output?.step !== 1 || output.initial < 0 || output.initial + 2 > game.limits.stack) {
    return;
  }
  output.register = STACK_POINTER;
  counters.splice(counters.indexOf(output), 1);
  counters.unshift(output);
};

const emitLoop = (code: LInst[], loop: Loop): void => {
  const { start, width, count, counters, indexed } = loop;
  const body = code.slice(start, start + width);
  const primary = counters[0];
  if (!primary) {
    throw new Error("Loop requires a counter");
  }
  const { initial, step, register } = primary;
  const r = reg(register);
  const label = -2 - start;
  const setup: LInst[] = [];
  const offsets: LInst[] = [];
  const updates: LInst[] = [];
  for (const counter of counters) {
    const dest = reg(counter.register);
    const base = counters.find((other) => other.step === counter.step);
    if (base && base !== counter) {
      offsets.push({ op: "add", ops: [dest, reg(base.register), num(counter.initial - base.initial)], labels: [] });
    } else {
      setup.push({ op: "move", ops: [dest, num(counter.initial)], labels: [] });
      if (counter.register !== STACK_POINTER) {
        updates.push({ op: "add", ops: [dest, dest, num(counter.step)], labels: [] });
      }
    }
  }
  const replacement: LInst[] = [
    ...setup,
    ...offsets,
    ...body.map((inst, n) => {
      const push = register === STACK_POINTER && n === width - 1;
      const operands = push ? inst.ops.slice(2) : inst.ops;
      const ops = operands.map((o): MOperand => {
        const index = indexed.get(o)?.register;
        if (index === undefined) {
          return o;
        }
        return o.k === "d" ? { k: "d", text: `dr${index}` } : reg(index);
      });
      return { ...inst, op: push ? "push" : inst.op, labels: n === 0 ? [] : inst.labels, ops };
    }),
    ...updates,
    { op: step > 0 ? "blt" : "bgt", ops: [r, num(initial + count * step)], labels: [], target: { label, yieldFirst: false } },
  ];
  replacement[0]?.labels.push(...(body[0]?.labels ?? []));
  replacement[setup.length]?.labels.push(label);
  code.splice(start, count * width, ...replacement);
};

type Plan = { saved: number; loops: Loop[] };

const selectLoops = (candidates: Loop[][], budget: number): Loop[] => {
  const cache = new Map<number, Plan>();
  const best = (start: number, remaining: number): Plan => {
    const key = start * (budget + 1) + remaining;
    const cached = cache.get(key);
    if (cached) {
      return cached;
    }
    const options = candidates[start];
    if (!options) {
      return { saved: 0, loops: [] };
    }
    let plan = best(start + 1, remaining);
    for (const loop of options) {
      if (loop.overhead > remaining) {
        continue;
      }
      const rest = best(start + loop.count * loop.width, remaining - loop.overhead);
      const saved = loop.saved + rest.saved;
      if (saved > plan.saved) {
        plan = { saved, loops: [...rest.loops, loop] };
      }
    }
    cache.set(key, plan);
    return plan;
  };
  return best(0, budget).loops;
};

export const rollLoops = (input: LInst[], alloc: Map<number, number>): LInst[] | undefined => {
  const limit = game.limits.instructionsPerTick;
  if (input.length < 4 || input.length + 3 > limit || !input.some((i) => i.ops.some((o, n) => counterValue(i.op, n, o) !== undefined))) {
    return undefined;
  }
  const positions = new Map<number, number>();
  input.forEach((i, n) => i.labels.forEach((l) => positions.set(l, n)));
  const incoming = input.map((): number[] => []);
  input.forEach((inst, n) => {
    if (inst.target) {
      incoming[positions.get(inst.target.label) ?? input.length]?.push(n);
    }
  });
  const externalEntry = (line: number, start: number, width: number) =>
    incoming[line]?.some((from) => from < start || from >= start + width);
  const localBranch = (inst: LInst, start: number, width: number): number | undefined => {
    if (!inst.target || inst.target.yieldFirst) {
      return undefined;
    }
    const offset = (positions.get(inst.target.label) ?? -1) - start;
    return offset > 0 && offset < width ? offset : undefined;
  };
  for (const [n, inst] of input.entries()) {
    if (inst.target && !inst.target.yieldFirst && (positions.get(inst.target.label) ?? input.length) <= n) {
      if (input[n - 1]?.op !== "yield" || incoming[n]?.length) {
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
  const candidates = code.map((): Loop[] => []);
  for (const [start, first] of code.entries()) {
    for (let width = 1; start + 2 * width <= code.length; ++width) {
      if (code[start + width]?.op !== first.op) {
        continue;
      }
      const body = code.slice(start, start + width);
      const counters: Counter[] = [];
      const indexed = new Map<MOperand, Counter>();
      for (let copy = 1; start + (copy + 1) * width <= code.length; ++copy) {
        const nextStart = start + copy * width;
        const matches = body.every((inst, n) => {
          const other = code[nextStart + n];
          if (!other || other.op !== inst.op || other.ops.length !== inst.ops.length || ["sleep", "yield", "__end"].includes(inst.op)) {
            return false;
          }
          if (externalEntry(nextStart + n, nextStart, width) || (n > 0 && externalEntry(start + n, start, width))) {
            return false;
          }
          if (inst.target || other.target) {
            const offset = localBranch(inst, start, width);
            if (offset === undefined || offset <= n || offset !== localBranch(other, nextStart, width)) {
              return false;
            }
          }
          return inst.ops.every((o, position) => {
            const next = other.ops[position];
            if (!next || next.k !== o.k) {
              return false;
            }
            if (same(o, next)) {
              return !indexed.has(o);
            }
            return matchCounter(inst.op, position, o, next, copy, counters, indexed, available);
          });
        });
        if (!matches || counters.length === 0) {
          break;
        }
        const count = copy + 1;
        if (copy === 1 && !used.has(STACK_POINTER)) {
          useStackPointer(body.at(-1), indexed, counters);
        }
        const primary = counters[0];
        const push = primary?.register === STACK_POINTER;
        if (push && primary.initial + count > game.limits.stack) {
          break;
        }
        const setup = new Set(counters.map((c) => c.step)).size;
        const perIteration = counters.length + 1 - Number(push);
        const saved = copy * width - setup - perIteration;
        const overhead = setup + count * perIteration;
        if (input.length + overhead > limit) {
          break;
        }
        if (saved > 0) {
          candidates[start]?.push({ start, width, count, saved, overhead, counters, indexed });
        }
      }
    }
  }
  if (!candidates.some((options) => options.length)) {
    return undefined;
  }
  for (const loop of selectLoops(candidates, limit - input.length)) {
    emitLoop(code, loop);
  }
  return code;
};
