import { game } from "../game";
import { pureOps } from "../ic10/semantics";
import type { LInst } from "./emit";
import { num, reg, type MOperand } from "./mir";

const COUNTER_SCALE = 2 ** 20;
const MAX_COUNTER = 2 ** 31;

const counterValue = (op: string, position: number, operand: MOperand): number | undefined => {
  if (operand.k === "d" && /^d\d+$/.test(operand.text)) {
    return Number(operand.text.slice(1));
  }
  if (operand.k !== "n" || operand.text !== undefined || !Number.isInteger(operand.v * COUNTER_SCALE) || Object.is(operand.v, -0) || Math.abs(operand.v) > MAX_COUNTER) {
    return undefined;
  }
  if ((position > 0 && pureOps[op]) || (position === 0 && op === "sleep")) {
    return operand.v;
  }
  if (position === 2 && ["get", "ls", "s", "put"].includes(op)) {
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

type Counter = {
  initial: number;
  step: number;
  register: number;
  ratio?: number;
  stride?: { register: number; delta: number };
};

const linear = (counter: Counter): boolean => !counter.ratio && !counter.stride;
const extraRegisters = (counters: Counter[]): number => counters.filter((c) => c.stride).length;

type Loop = {
  start: number;
  width: number;
  count: number;
  saved: number;
  overhead: number;
  counters: Counter[];
  pushes?: Set<LInst>;
  indexed: Map<MOperand, Counter>;
};

const valueAt = ({ initial, step, ratio, stride }: Counter, n: number): number => {
  if (ratio) {
    return initial * ratio ** n;
  }
  return initial + n * step + n * (n - 1) / 2 * (stride?.delta ?? 0);
};

const multiplier = (initial: number, next: number, third: number | undefined): number | undefined => {
  const ratio = next / initial;
  if (initial > 0 && ratio > 0 && ratio !== 1 && ratio === 2 ** Math.round(Math.log2(ratio)) && initial * ratio === next && next * ratio === third) {
    return ratio;
  }
  return undefined;
};

const matchCounter = (
  op: string, position: number, o: MOperand, next: MOperand, copy: number,
  following: LInst | undefined, fourth: LInst | undefined,
  counters: Counter[], indexed: Map<MOperand, Counter>, available: number[],
): boolean => {
  const value = counterValue(op, position, o);
  const nextValue = counterValue(op, position, next);
  if (value === undefined || nextValue === undefined) {
    return false;
  }
  if (copy === 1) {
    const step = nextValue - value;
    const at = (inst: LInst | undefined) => {
      const operand = inst?.ops[position];
      return operand && inst?.op === op ? counterValue(op, position, operand) : undefined;
    };
    const third = at(following);
    const ratio = multiplier(value, nextValue, third);
    const change = third === undefined ? 0 : third - nextValue - step;
    const delta = !ratio && step * change > 0 && at(fourth) === value + 3 * (step + change) ? change : undefined;
    let counter = counters.find((c) => c.initial === value && c.step === step && c.ratio === ratio && c.stride?.delta === delta);
    if (!counter) {
      const index = counters.length + extraRegisters(counters);
      const register = available[index];
      if (register === undefined || step === 0) {
        return false;
      }
      counter = { initial: value, step, register, ratio };
      if (delta !== undefined) {
        const stride = available[index + 1];
        if (stride === undefined) {
          return false;
        }
        counter.stride = { register: stride, delta };
      }
      counters.push(counter);
    }
    indexed.set(o, counter);
  }
  const counter = indexed.get(o);
  return counter !== undefined && nextValue === valueAt(counter, copy);
};

const stackOutput = (inst: LInst, indexed: Map<MOperand, Counter>): Counter | undefined => {
  const [device, address] = inst.ops;
  if (inst.op === "put" && device?.k === "d" && device.text === "db" && address) {
    return indexed.get(address);
  }
  return undefined;
};

const useStackPointer = (body: LInst[], indexed: Map<MOperand, Counter>, counters: Counter[]): Set<LInst> | undefined => {
  const last = body.findLast((inst) => stackOutput(inst, indexed));
  if (!last || (last !== body.at(-1) && body.some((i) => i.target))) {
    return undefined;
  }
  const output = stackOutput(last, indexed);
  if (!output || !linear(output) || !Number.isInteger(output.initial) || !Number.isInteger(output.step) || output.step < 1 || output.step > body.length) {
    return undefined;
  }
  const writes = output.step === 1 ? [last] : body.filter((i) => stackOutput(i, indexed));
  if (writes.length !== output.step || (writes.length > 1 && body.some((i) => i.target))) {
    return undefined;
  }
  const base = output.initial + 1 - writes.length;
  if (base < 0 || base + 2 * writes.length > game.limits.stack) {
    return undefined;
  }
  const stream = new Set<Counter>();
  for (const [n, inst] of writes.entries()) {
    const counter = stackOutput(inst, indexed);
    if (!counter || !linear(counter) || counter.initial !== base + n || counter.step !== writes.length) {
      return undefined;
    }
    stream.add(counter);
  }
  let address = base;
  for (const inst of body) {
    for (const operand of inst.ops) {
      const counter = indexed.get(operand);
      if (counter && stream.has(counter) && counter.initial !== address) {
        return undefined;
      }
    }
    if (writes.includes(inst)) {
      ++address;
    }
  }
  for (const counter of stream) {
    counter.register = STACK_POINTER;
    counters.splice(counters.indexOf(counter), 1);
  }
  counters.unshift({ initial: base, step: writes.length, register: STACK_POINTER });
  return new Set(writes);
};

const continuesCounter = (previous: Loop | undefined, start: number, counter: Counter): boolean => {
  if (!previous || previous.start + previous.count * previous.width !== start) {
    return false;
  }
  const last = previous.counters[0];
  return last !== undefined && last.register === counter.register && valueAt(last, previous.count) === counter.initial;
};

const emitLoop = (code: LInst[], loop: Loop, previous: Loop | undefined): void => {
  const { start, width, count, counters, indexed } = loop;
  const body = code.slice(start, start + width);
  const primary = counters[0];
  if (!primary) {
    throw new Error("Loop requires a counter");
  }
  const { step, register } = primary;
  const r = reg(register);
  const label = -2 - start;
  const setup: LInst[] = [];
  const offsets: LInst[] = [];
  const updates: LInst[] = [];
  for (const counter of counters) {
    const dest = reg(counter.register);
    const base = linear(counter) ? counters.find((other) => linear(other) && other.step === counter.step) : undefined;
    if (base && base !== counter) {
      offsets.push({ op: "add", ops: [dest, reg(base.register), num(counter.initial - base.initial)], labels: [] });
    } else {
      if (body[0]?.labels.length || !continuesCounter(previous, start, counter)) {
        setup.push({ op: "move", ops: [dest, num(counter.initial)], labels: [] });
      }
      if (counter.stride) {
        const stride = reg(counter.stride.register);
        setup.push({ op: "move", ops: [stride, num(counter.step)], labels: [] });
        updates.push({ op: "add", ops: [dest, dest, stride], labels: [] });
        updates.push({ op: "add", ops: [stride, stride, num(counter.stride.delta)], labels: [] });
      } else if (counter.register !== STACK_POINTER) {
        updates.push({ op: counter.ratio ? "mul" : "add", ops: [dest, dest, num(counter.ratio ?? counter.step)], labels: [] });
      }
    }
  }
  const replacement: LInst[] = [
    ...setup,
    ...offsets,
    ...body.map((inst, n) => {
      const push = loop.pushes?.has(inst);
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
    { op: step > 0 ? "blt" : "bgt", ops: [r, num(valueAt(primary, count))], labels: [], target: { label, yieldFirst: false } },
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

const pausesTick = (inst: LInst): boolean => inst.op === "yield" || inst.op === "sleep";

const longestTick = (input: LInst[], positions: Map<number, number>): number => {
  const lengths = new Map<number, number>();
  const visit = (n: number): number => {
    const inst = input[n];
    if (!inst || inst.op === "__end") {
      return 0;
    }
    const cached = lengths.get(n);
    if (cached !== undefined) {
      return cached;
    }
    lengths.set(n, Infinity);
    const fallthrough = pausesTick(inst) || inst.op === "j" ? 0 : visit(n + 1);
    const taken = inst.target && !inst.target.yieldFirst ? visit(positions.get(inst.target.label) ?? input.length) : 0;
    const length = 1 + Math.max(fallthrough, taken);
    lengths.set(n, length);
    return length;
  };
  return Math.max(...input.map((inst, n) => inst.op === "sleep" ? 1 + visit(n + 1) : visit(n)));
};

export const rollLoops = (input: LInst[], alloc: Map<number, number>): LInst[] | undefined => {
  const limit = game.limits.instructionsPerTick;
  if (input.length < 4 || input.length > game.limits.lines) {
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
  const budget = limit - longestTick(input, positions);
  if (budget < 3) {
    return undefined;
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
      let pushes: Set<LInst> | undefined;
      for (let copy = 1; start + (copy + 1) * width <= code.length; ++copy) {
        const nextStart = start + copy * width;
        const matches = body.every((inst, n) => {
          const other = code[nextStart + n];
          if (!other || other.op !== inst.op || other.ops.length !== inst.ops.length || inst.op === "__end") {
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
            return matchCounter(inst.op, position, o, next, copy,
              code[start + 2 * width + n], code[start + 3 * width + n], counters, indexed, available);
          });
        });
        if (!matches) {
          break;
        }
        if (counters.length === 0) {
          const register = available[0];
          if (register === undefined) {
            break;
          }
          counters.push({ register, initial: 0, step: 1 });
        }
        const count = copy + 1;
        if (copy === 1 && !used.has(STACK_POINTER)) {
          pushes = useStackPointer(body, indexed, counters);
        }
        const primary = counters[0];
        const push = primary?.register === STACK_POINTER;
        if (push && primary.initial + count * primary.step > game.limits.stack) {
          break;
        }
        const extra = extraRegisters(counters);
        const setup = new Set(counters.map((c) => linear(c) ? c.step : c)).size + extra;
        const perIteration = counters.length + extra + 1 - Number(push);
        const saved = copy * width - setup - perIteration;
        const pauses = body.some(pausesTick) && !body.some((i) => i.target);
        const overhead = setup + (pauses ? 1 : count) * perIteration;
        if (overhead > budget) {
          break;
        }
        if (saved > 0) {
          candidates[start]?.push({ start, width, count, saved, overhead, counters, indexed, pushes });
        }
      }
    }
  }
  if (!candidates.some((options) => options.length)) {
    return undefined;
  }
  const loops = selectLoops(candidates, budget);
  for (const [n, loop] of loops.entries()) {
    emitLoop(code, loop, loops[n + 1]);
  }
  return code;
};
