import { game } from "../game";
import { pureOps } from "../ic10/semantics";
import type { LInst } from "./emit";
import { indirect, num, reg, type MOperand } from "./mir";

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
    case "x":
      return b.k === "x" && a.id === b.id && a.table.length === b.table.length && a.table.every((r, n) => r === b.table[n]);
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
  pops?: Set<LInst>;
  mirror?: { register: number; peak: number; rising: boolean };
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
  const zero = body.find((inst) => {
    const address = stackOutput(inst, indexed);
    return address?.initial === 0 && address.step === 1 && linear(address);
  });
  const last = body.findLast((inst) => stackOutput(inst, indexed));
  if (zero && zero !== last && !body.some((i) => i.target)) {
    const pushes = tryPush(body, indexed, counters, zero);
    if (pushes) {
      return pushes;
    }
  }
  if (!last || (last !== body.at(-1) && body.some((i) => i.target))) {
    return undefined;
  }
  return tryPush(body, indexed, counters, last);
};

const tryPush = (body: LInst[], indexed: Map<MOperand, Counter>, counters: Counter[], last: LInst): Set<LInst> | undefined => {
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

const usePops = (body: LInst[], indexed: Map<MOperand, Counter>, counters: Counter[]): Set<LInst> | undefined => {
  if (body.some((i) => i.target)) {
    return undefined;
  }
  for (const [n, inst] of body.entries()) {
    const [, device, address] = inst.ops;
    if (inst.op !== "get" || device?.k !== "d" || device.text !== "db" || !address) {
      continue;
    }
    const counter = indexed.get(address);
    if (!counter || !linear(counter) || !Number.isInteger(counter.initial) || !Number.isInteger(counter.step)
      || counter.step >= 0 || counter.initial + 1 < -2 * counter.step || counter.initial >= game.limits.stack) {
      continue;
    }
    const reads = body.slice(n, n - counter.step);
    const stream = new Set<Counter>();
    for (const [offset, read] of reads.entries()) {
      const [, dev, addr] = read.ops;
      const next = addr && indexed.get(addr);
      if (read.op !== "get" || dev?.k !== "d" || dev.text !== "db" || !next || !linear(next)
        || next.initial !== counter.initial - offset || next.step !== counter.step) {
        break;
      }
      stream.add(next);
    }
    if (stream.size !== -counter.step || body.some((other, index) => other.ops.some((o) => {
      const value = indexed.get(o);
      return value && stream.has(value) && value.initial !== counter.initial - Math.min(index - n, reads.length - 1);
    }))) {
      continue;
    }
    for (const value of stream) {
      value.register = STACK_POINTER;
      counters.splice(counters.indexOf(value), 1);
    }
    counters.unshift({ initial: counter.initial + 1, step: counter.step, register: STACK_POINTER });
    return new Set(reads);
  }
  return undefined;
};

const continuesCounter = (previous: Loop | undefined, start: number, counter: Counter): boolean => {
  if (!previous || previous.start + previous.count * previous.width !== start) {
    return false;
  }
  const last = previous.counters[0];
  return last !== undefined && !last.stride && last.register === counter.register && valueAt(last, previous.count) === counter.initial;
};

const matchesValues = (counter: Counter, count: number, compute: (n: number) => number): boolean => {
  for (let n = 0; n < count; ++n) {
    if (!Object.is(valueAt(counter, n), compute(n))) {
      return false;
    }
  }
  return true;
};

const squareRootCounter = (counter: Counter, count: number): Counter | undefined => {
  if (!counter.stride) {
    return undefined;
  }
  const initial = Math.sqrt(counter.initial);
  const step = Math.sqrt(counter.initial + counter.step) - initial;
  if (!step || !Number.isInteger(initial * COUNTER_SCALE) || !Number.isInteger(step * COUNTER_SCALE)
    || !matchesValues(counter, count, (n) => (initial + n * step) ** 2)) {
    return undefined;
  }
  return { initial, step, register: counter.stride.register };
};

const mirrored = (code: LInst[], loop: Loop, register: number, incoming: number[][]): Loop | undefined => {
  const { start, count, width, counters } = loop;
  const primary = counters[0];
  if (!primary || counters.length !== 1 || !linear(primary) || primary.register === STACK_POINTER
    || count < 3 || start + (2 * count - 1) * width > code.length) {
    return undefined;
  }
  const body = code.slice(start, start + width);
  if (!body.some(pausesTick) || body.some((i) => i.target)) {
    return undefined;
  }
  for (const length of [2 * count, 2 * count - 1]) {
    const matches = (n: number) => body.every((inst, offset) => {
      const other = code[start + n * width + offset];
      const first = code[start + (length - 1 - n) * width + offset];
      return other && first && !other.target && !incoming[start + n * width + offset]?.length && other.op === inst.op
        && other.ops.length === first.ops.length && other.ops.every((o, index) => {
          const value = first.ops[index];
          return value && same(o, value);
        });
    });
    let n = count;
    while (n < length && matches(n)) {
      ++n;
    }
    if (n === length) {
      const step = Math.abs(primary.step);
      const initial = -(length - 1) * step / 2;
      const peak = primary.initial + (length - 1) * primary.step / 2;
      return {
        ...loop, count: length, counters: [{ initial, step, register }],
        mirror: { register: primary.register, peak, rising: primary.step > 0 },
        overhead: loop.overhead + 2, saved: loop.saved + (length - count) * width - 2,
      };
    }
  }
  return undefined;
};

const foldCounterUse = (loop: Loop, body: LInst[], counter: Counter, primary: Counter): boolean => {
  const { indexed, count, counters } = loop;
  if (counters.some((other) => other !== counter && other !== primary && other.step === counter.step)
    || body.flatMap((i) => i.ops).filter((o) => indexed.get(o) === counter).length !== 1) {
    return false;
  }
  for (const [n, inst] of body.entries()) {
    if (loop.pushes?.has(inst) || loop.pops?.has(inst)) {
      return false;
    }
    const [dest, left, right] = inst.ops;
    if (!dest || !left || !right) {
      continue;
    }
    const reverse = indexed.get(right) === counter;
    const source = reverse ? right : left;
    const literal = reverse ? left : right;
    if (indexed.get(source) !== counter || literal.k !== "n" || literal.text !== undefined || indexed.has(literal)) {
      continue;
    }
    const offset = counter.initial - primary.initial;
    let combined: number;
    if (inst.op === "div" && !reverse && !offset) {
      combined = literal.v * (primary.step / counter.step);
    } else if (counter.step === primary.step && (inst.op === "sub" || inst.op === "add")) {
      combined = inst.op === "sub" ? literal.v - offset : literal.v + offset;
    } else {
      return false;
    }
    if (!Number.isFinite(combined) || Object.is(combined, -0)) {
      return false;
    }
    const op = pureOps[inst.op];
    if (!op) {
      return false;
    }
    const evaluate = (x: number, y: number) => op.eval(reverse ? [y, x] : [x, y]);
    for (let n = 0; n < count; ++n) {
      if (!Object.is(evaluate(valueAt(primary, n), combined), evaluate(valueAt(counter, n), literal.v))) {
        return false;
      }
    }
    const args = [reg(primary.register), num(combined)];
    body[n] = { ...inst, ops: [dest, ...reverse ? args.reverse() : args] };
    return true;
  }
  return false;
};

const emitLoop = (code: LInst[], loop: Loop, previous: Loop | undefined, freePointer: boolean): void => {
  const { start, width, count, counters, indexed } = loop;
  const body = code.slice(start, start + width);
  const primary = counters[0];
  if (!primary) {
    throw new Error("Loop requires a counter");
  }
  const end = start + count * width;
  const restart = code[end];
  const preIncrement = primary.initial === primary.step && counters.length === 1 && primary.register !== STACK_POINTER;
  const canWrap = freePointer && start === 0 && end === code.length - 1
    && restart?.op === "j" && restart.target && !restart.target.yieldFirst && body[0]?.labels.includes(restart.target.label)
    && !body.some((i) => i.target) && body.some(pausesTick) && linear(primary)
    && (primary.initial === 0 || preIncrement) && primary.step > 0 && !loop.mirror;
  const remap = canWrap && counters.length === 1;
  const physical = (index: number) => remap && index === primary.register ? STACK_POINTER : index;
  let control = primary;
  const label = -2 - start;
  const setup: LInst[] = [];
  const offsets: LInst[] = [];
  const updates: LInst[] = [];
  for (const counter of counters) {
    const dest = reg(physical(counter.register));
    const base = linear(counter) ? counters.find((other) => linear(other) && other.step === counter.step) : undefined;
    const root = squareRootCounter(counter, count);
    const scale = counter.step / primary.step;
    const divisor = primary.step / counter.step;
    const proportional = counter !== primary && linear(counter) && linear(primary);
    const squareScale = counter.step / (primary.step * primary.step);
    if (counter.stride && !root && primary.register === STACK_POINTER && primary.initial === 0
      && body.some(pausesTick) && !body.some((i) => i.target)
      && matchesValues(counter, count, (n) => (valueAt(primary, n) ** 2 * squareScale) + counter.initial)) {
      const source = reg(primary.register);
      offsets.push({ op: "mul", ops: [dest, source, source], labels: [] });
      if (squareScale !== 1) {
        offsets.push({ op: "mul", ops: [dest, dest, num(squareScale)], labels: [] });
      }
      if (counter.initial !== 0 || squareScale < 0) {
        offsets.push({ op: "add", ops: [dest, dest, num(counter.initial)], labels: [] });
      }
    } else if (root && linear(primary) && root.step === primary.step) {
      const offset = root.initial - primary.initial;
      const source = offset ? dest : reg(primary.register);
      if (offset) {
        offsets.push({ op: "add", ops: [dest, reg(primary.register), num(offset)], labels: [] });
      }
      offsets.push({ op: "mul", ops: [dest, source, source], labels: [] });
    } else if (root) {
      const source = reg(root.register);
      setup.push({ op: "move", ops: [source, num(root.initial)], labels: [] });
      offsets.push({ op: "mul", ops: [dest, source, source], labels: [] });
      updates.push({ op: "add", ops: [source, source, num(root.step)], labels: [] });
      if (counter === primary) {
        control = root;
      }
    } else if (base && base !== counter) {
      if (base !== primary || !foldCounterUse(loop, body, counter, primary)) {
        offsets.push({ op: "add", ops: [dest, reg(base.register), num(counter.initial - base.initial)], labels: [] });
      }
    } else if (proportional && Number.isSafeInteger(scale)
      && matchesValues(counter, count, (n) => valueAt(primary, n) * scale)) {
      offsets.push({ op: "mul", ops: [dest, reg(primary.register), num(scale)], labels: [] });
    } else if (proportional && Number.isSafeInteger(divisor)
      && matchesValues(counter, count, (n) => valueAt(primary, n) / divisor)) {
      if (!foldCounterUse(loop, body, counter, primary)) {
        offsets.push({ op: "div", ops: [dest, reg(primary.register), num(divisor)], labels: [] });
      }
    } else {
      if (!continuesCounter(previous, start, counter)) {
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
  if (loop.mirror) {
    const { register, peak, rising } = loop.mirror;
    const dest = reg(register);
    offsets.push({ op: "abs", ops: [dest, reg(control.register)], labels: [] });
    offsets.push({ op: rising ? "sub" : "add", ops: [dest, num(peak), dest], labels: [] });
  }
  const circular = canWrap && physical(primary.register) === STACK_POINTER && setup.length === 1;
  if (circular) {
    setup.shift();
    if (preIncrement) {
      offsets.push(...updates.splice(0));
    }
  }
  const replacement: LInst[] = [
    ...setup,
    ...offsets,
    ...body.map((inst, n) => {
      if (loop.pops?.has(inst)) {
        return { op: "pop", ops: inst.ops.slice(0, 1), labels: n === 0 ? [] : inst.labels };
      }
      const push = loop.pushes?.has(inst);
      const operands = push ? inst.ops.slice(2) : inst.ops;
      const ops = operands.map((o): MOperand => {
        const index = indexed.get(o)?.register;
        if (index === undefined) {
          return o;
        }
        return o.k === "d" ? { k: "d", text: `dr${physical(index)}` } : reg(physical(index));
      });
      return { ...inst, op: push ? "push" : inst.op, labels: n === 0 ? [] : inst.labels, ops };
    }),
    ...updates,
    circular
      ? { op: "mod", ops: [reg(STACK_POINTER), reg(STACK_POINTER), num(primary.step * count)], labels: [] }
      : { op: control.step > 0 ? "blt" : "bgt", ops: [reg(control.register), num(valueAt(control, count))], labels: [], target: { label, yieldFirst: false } },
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
  const visit = (n: number, depth = 0): number => {
    if (depth > game.limits.instructionsPerTick) {
      return Infinity;
    }
    const inst = input[n];
    if (!inst || inst.op === "__end") {
      return 0;
    }
    const cached = lengths.get(n);
    if (cached !== undefined) {
      return cached;
    }
    lengths.set(n, Infinity);
    const fallthrough = pausesTick(inst) || inst.op === "j" ? 0 : visit(n + 1, depth + 1);
    const taken = inst.target && !inst.target.yieldFirst ? visit(positions.get(inst.target.label) ?? input.length, depth + 1) : 0;
    const length = 1 + Math.max(fallthrough, taken);
    lengths.set(n, length);
    return length;
  };
  let longest = 0;
  for (const [n, inst] of input.entries()) {
    longest = Math.max(longest, inst.op === "sleep" ? 1 + visit(n + 1) : visit(n));
    if (longest >= game.limits.instructionsPerTick) {
      break;
    }
  }
  return longest;
};

const planLoops = (input: LInst[], alloc: Map<number, number>): LInst[] | undefined => {
  const limit = game.limits.instructionsPerTick;
  if (input.length < 4) {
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
  const physical = (id: number): number => alloc.get(id) ?? id;
  const available = Array.from({ length: 16 }, (_, n) => n).filter((r) => !used.has(r));
  if (available.length === 0) {
    return undefined;
  }
  const code = input.map((i) => ({
    ...i,
    ops: i.ops.map((o) => o.k === "r" ? reg(physical(o.id)) : o.k === "x" ? indirect(physical(o.id), o.table.map(physical)) : { ...o }),
  }));
  const oversized = input.length > game.limits.lines;
  const candidates: Loop[][] = [];
  const selected: Loop[] = [];
  let remaining = budget;
  let start = 0;
  while (start < code.length && remaining >= 3) {
    const first = code[start];
    if (!first) {
      break;
    }
    const options: Loop[] = [];
    let best: Loop | undefined;
    const consider = (loop: Loop) => {
      if (!oversized) {
        options.push(loop);
      } else if (!best || loop.saved > best.saved) {
        best = loop;
      }
    };
    for (let width = 1; width <= game.limits.lines && start + 2 * width <= code.length; ++width) {
      if (best && best.saved >= code.length - start - width) {
        break;
      }
      if (code[start + width]?.op !== first.op) {
        continue;
      }
      const body = code.slice(start, start + width);
      const counters: Counter[] = [];
      const indexed = new Map<MOperand, Counter>();
      let pushes: Set<LInst> | undefined;
      let pops: Set<LInst> | undefined;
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
          if (!pushes) {
            pops = usePops(body, indexed, counters);
          }
        }
        const primary = counters[0];
        const auto = primary?.register === STACK_POINTER;
        if (auto && (primary.initial + count * primary.step > game.limits.stack || primary.initial + count * primary.step < 0)) {
          break;
        }
        const extra = extraRegisters(counters);
        const setup = new Set(counters.map((c) => linear(c) ? c.step : c)).size + extra;
        const perIteration = counters.length + extra + 1 - Number(auto);
        const saved = copy * width - setup - perIteration;
        const pauses = body.some(pausesTick) && !body.some((i) => i.target);
        const overhead = setup + (pauses ? 1 : count) * perIteration;
        if (overhead > remaining) {
          break;
        }
        if (saved > 0) {
          const loop = { start, width, count, saved, overhead, counters, indexed, pushes, pops };
          consider(loop);
          const spare = available[1];
          if (spare !== undefined && pauses && overhead + 2 <= remaining) {
            const folded = mirrored(code, loop, spare, incoming);
            if (folded) {
              consider(folded);
            }
          }
        }
      }
    }
    if (best) {
      selected.push(best);
      remaining -= best.overhead;
      start += best.count * best.width;
    } else {
      if (!oversized) {
        candidates.push(options);
      }
      ++start;
    }
  }
  const loops = oversized ? selected.reverse() : selectLoops(candidates, budget);
  if (!loops.length) {
    return undefined;
  }
  for (const [n, loop] of loops.entries()) {
    emitLoop(code, loop, incoming[loop.start]?.length ? undefined : loops[n + 1], !used.has(STACK_POINTER));
  }
  const first = code[0];
  const [pointer, value] = first?.ops ?? [];
  if (!used.has(STACK_POINTER) && first?.op === "move" && pointer?.k === "r" && pointer.id === STACK_POINTER
    && value?.k === "n" && value.v === 0 && code[1]) {
    const final = loops[0];
    const last = final?.counters[0];
    const balanced = final && last?.register === STACK_POINTER && valueAt(last, final.count) === 0
      && final.start + final.width * final.count === input.length - 1 && !incoming.at(-1)?.length;
    const entries = incoming[0] ?? [];
    const restart = balanced && entries.every((n) => n === input.length - 1) && input.at(-1)?.op === "j";
    const zeroLabels = [...first.labels, ...code[1].labels];
    if ((!entries.length || restart) && !code.some((i) => i.target?.yieldFirst && zeroLabels.includes(i.target.label))) {
      code[1].labels.push(...first.labels);
      code.shift();
    }
  }
  return code;
};

const movable = new Set(["add", "sub", "mul", "div", "max", "min", "abs", "clamp", "round", "lerp"]);

export const rollLoops = (input: LInst[], alloc: Map<number, number>): LInst[] | undefined => {
  const best = planLoops(input, alloc);
  if (input.length > game.limits.lines || input.filter((i) => i.op === "yield").length < 2) {
    return best;
  }
  const earlier: LInst[] = [];
  let changed = false;
  for (const inst of input) {
    let n = earlier.length;
    if (inst.op === "yield" && !inst.labels.length) {
      while (n > 0) {
        const previous = earlier[n - 1];
        if (!previous || previous.labels.length || !movable.has(previous.op)) {
          break;
        }
        --n;
        changed = true;
      }
    }
    earlier.splice(n, 0, inst);
  }
  const alternative = changed ? planLoops(earlier, alloc) : undefined;
  return alternative && alternative.length < (best ?? input).length ? alternative : best;
};
