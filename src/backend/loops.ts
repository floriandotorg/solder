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

const followsPushes = (loop: Loop, body: LInst[], counter: Counter, primary: Counter): boolean => {
  const { indexed, pushes } = loop;
  if (!pushes?.size || loop.pops?.size || primary.register !== STACK_POINTER || primary.step !== pushes.size) {
    return false;
  }
  const uses: MOperand[] = [];
  let pushed = 0;
  for (const inst of body) {
    for (const o of inst.ops) {
      if (indexed.get(o) !== counter) {
        continue;
      }
      if (pushes.has(inst) || primary.initial + pushed !== counter.initial) {
        return false;
      }
      uses.push(o);
    }
    pushed += Number(pushes.has(inst));
  }
  for (const o of uses) {
    indexed.set(o, primary);
  }
  return uses.length > 0;
};

const used = (alloc: Map<number, number>, register: number): boolean => [...alloc.values()].includes(register);

export const mentions = (o: MOperand | undefined, register: number): boolean =>
  o !== undefined && (o.k === "r" ? o.id === register : o.k === "x" ? o.id === register || o.table.includes(register) : o.k === "d" && o.text === `dr${register}`);

const REGISTER_LOADS = new Set(["l", "lb", "lbn", "ls", "lbs", "lbns", "ld", "lr", "get", "pop", "peek", "move"]);

const overwrites = (inst: LInst, register: number): boolean => {
  const [dest, ...sources] = inst.ops;
  return dest?.k === "r" && dest.id === register && !inst.target && (!!pureOps[inst.op] || REGISTER_LOADS.has(inst.op))
    && !sources.some((o) => mentions(o, register));
};

const WHOLE_LIMIT = 2 ** 52;
const ROUNDINGS = new Set(["round", "floor", "ceil", "trunc"]);

type Bounds = { lo: number; hi: number; negativeZero: boolean };

const spansZero = (range: Bounds): boolean => range.lo <= 0 && range.hi >= 0;

const wholeBounds = (code: LInst[], entered: (line: number) => boolean, register: number, before: number, depth = 0): Bounds | undefined => {
  let line = before - 1;
  while (line >= 0 && !mentions(code[line]?.ops[0], register)) {
    --line;
  }
  const inst = code[line];
  const [dest, ...sources] = inst?.ops ?? [];
  if (!inst || depth > 8 || register >= STACK_POINTER || dest?.k !== "r" || inst.target || code.slice(line + 1, before + 1).some((_, n) => entered(line + 1 + n))) {
    return undefined;
  }
  const whole = (o: MOperand | undefined): Bounds | undefined => {
    if (o?.k === "n") {
      return o.text === undefined && Number.isInteger(o.v) ? { lo: o.v, hi: o.v, negativeZero: Object.is(o.v, -0) } : undefined;
    }
    return o?.k === "r" ? wholeBounds(code, entered, o.id, line, depth + 1) : undefined;
  };
  const [first, second, third] = sources;
  if (inst.op === "l") {
    return inst.fact === "whole" && first?.k === "d" && /^d(\d+|b)$/.test(first.text) ? { lo: 0, hi: Infinity, negativeZero: false } : undefined;
  }
  if (ROUNDINGS.has(inst.op)) {
    return { lo: -Infinity, hi: Infinity, negativeZero: true };
  }
  const a = whole(first);
  const b = whole(second);
  if (inst.op === "move") {
    return a;
  }
  if (!a || !b) {
    return undefined;
  }
  switch (inst.op) {
    case "clamp": {
      const c = whole(third);
      return c && second?.k === "n" && third?.k === "n" && b.lo <= c.lo ? { lo: b.lo, hi: c.hi, negativeZero: a.negativeZero && b.lo < 0 && c.hi > 0 } : undefined;
    }
    case "add":
      return { lo: a.lo + b.lo, hi: a.hi + b.hi, negativeZero: a.negativeZero && b.negativeZero };
    case "sub":
      return { lo: a.lo - b.hi, hi: a.hi - b.lo, negativeZero: a.negativeZero };
    case "mul": {
      const products = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
      const negativeZero = a.negativeZero || b.negativeZero || ((a.lo < 0 || b.lo < 0) && (spansZero(a) || spansZero(b)));
      return products.some(Number.isNaN) ? { lo: -Infinity, hi: Infinity, negativeZero } : { lo: Math.min(...products), hi: Math.max(...products), negativeZero };
    }
    case "max":
      return { lo: Math.max(a.lo, b.lo), hi: Math.max(a.hi, b.hi), negativeZero: a.negativeZero || b.negativeZero };
    case "min":
      return { lo: Math.min(a.lo, b.lo), hi: Math.min(a.hi, b.hi), negativeZero: a.negativeZero || b.negativeZero };
    default:
      return undefined;
  }
};

export const deadFrom = (code: LInst[], register: number, from: number): boolean => {
  const positions = new Map<number, number>();
  code.forEach((inst, n) => inst.labels.forEach((label) => positions.set(label, n)));
  const seen = new Set<number>();
  const pending = [from];
  while (pending.length > 0) {
    const line = pending.pop() ?? code.length;
    const inst = code[line];
    if (!inst || inst.op === "__end" || seen.has(line)) {
      continue;
    }
    seen.add(line);
    if (overwrites(inst, register)) {
      continue;
    }
    if (inst.ops.some((o) => mentions(o, register))) {
      return false;
    }
    if (inst.target) {
      pending.push(positions.get(inst.target.label) ?? code.length);
    }
    if (inst.op !== "j") {
      pending.push(line + 1);
    }
  }
  return true;
};

const walkBase = (code: LInst[], loop: Loop, body: LInst[], counter: Counter, entered: (line: number) => boolean): LInst | undefined => {
  const { indexed, start, width, count } = loop;
  const at = body.findIndex((inst) => inst.ops.some((o) => indexed.get(o) === counter));
  const sum = body[at];
  const [dest, left, right] = sum?.ops ?? [];
  const base = left && indexed.get(left) === counter ? right : left;
  if (!sum || sum.op !== "add" || sum.ops.length !== 3 || dest?.k !== "r" || base?.k !== "r" || base.id === dest.id || indexed.has(base)
    || !linear(counter) || counter.initial !== 0 || !Number.isInteger(counter.step) || loop.mirror || body.some((inst) => inst.target)
    || body.flatMap((inst) => inst.ops).filter((o) => indexed.get(o) === counter).length !== 1
    || body.some((inst) => mentions(inst.ops[0], base.id) || inst.ops.some((o) => o.k !== "r" && mentions(o, base.id)))) {
    return undefined;
  }
  const bounds = wholeBounds(code, entered, base.id, start);
  const reach = count * Math.abs(counter.step);
  if (!bounds || bounds.negativeZero || Math.max(Math.abs(bounds.lo), Math.abs(bounds.hi)) + reach > WHOLE_LIMIT || !deadFrom(code, base.id, start + count * width)) {
    return undefined;
  }
  const renamed = new Map<LInst, MOperand[]>();
  const redefined = body.slice(at + 1).find((inst) => {
    const ops = inst.ops.map((o, n) => (n > 0 && o.k === "r" && o.id === dest.id ? base : o));
    renamed.set(inst, ops);
    return ops.some((o) => mentions(o, dest.id));
  });
  const next = body[at + 1];
  if (!redefined || !next || !overwrites({ ...redefined, ops: renamed.get(redefined) ?? [] }, dest.id)) {
    return undefined;
  }
  for (const [inst, ops] of renamed) {
    inst.ops = ops;
  }
  next.labels = [...sum.labels, ...next.labels];
  body.splice(at, 1);
  return { op: "add", ops: [base, base, num(counter.step)], labels: [] };
};

const emitLoop = (code: LInst[], loop: Loop, previous: Loop | undefined, freePointer: boolean, entered: (line: number) => boolean): void => {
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
      if (base !== primary || !(followsPushes(loop, body, counter, primary) || foldCounterUse(loop, body, counter, primary))) {
        const walk = walkBase(code, loop, body, counter, entered);
        if (walk) {
          updates.push(walk);
        } else {
          offsets.push({ op: "add", ops: [dest, reg(base.register), num(counter.initial - base.initial)], labels: [] });
        }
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
    emitLoop(code, loop, incoming[loop.start]?.length ? undefined : loops[n + 1], !used.has(STACK_POINTER), (line) => !!incoming[line]?.length);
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

const MAX_WRAPPED_SAMPLE = 16;

const wrapFinalSample = (input: LInst[], alloc: Map<number, number>, planned: LInst[] | undefined): LInst[] | undefined => {
  const limit = (planned ?? input).length;
  const end = input.at(-1)?.op === "__end" ? input.length - 1 : input.length;
  const restart = input[end - 1];
  const entry = restart?.op === "j" && !restart.target?.yieldFirst ? restart.target?.label : undefined;
  if (!restart || entry === undefined || !input[0]?.labels.includes(entry) || used(alloc, STACK_POINTER)
    || input.some((inst, n) => n < end - 1 && (inst.target || (n > 0 && inst.labels.includes(entry))))) {
    return undefined;
  }
  for (let width = 1; width <= MAX_WRAPPED_SAMPLE && 3 * width < end; ++width) {
    const split = end - 1 - width;
    const sample = input.slice(split, end - 1);
    if (!sample.some(pausesTick) || sample.some((inst, n) => inst.op !== input[n]?.op || inst.ops.length !== input[n]?.ops.length)) {
      continue;
    }
    const leftover = planned?.slice(-1 - width, -1) ?? [];
    if (leftover.length !== width || leftover.some((inst, n) => inst.target || inst.op !== sample[n]?.op
      || inst.ops.some((o, position) => {
        const original = sample[n]?.ops[position];
        return o.k === "n" && !(original?.k === "n" && Object.is(o.v, original.v));
      }))) {
      continue;
    }
    const label = -1 - input.length - width;
    const rotated = [...sample, ...input.slice(0, split)].map((inst, n) => ({ ...inst, labels: n === 0 ? [label] : [] }));
    const plan = planLoops([...rotated, { ...restart, labels: [], target: { label, yieldFirst: false } }], alloc);
    if (!plan || plan.length > limit) {
      continue;
    }
    const [setup, increment, branch, jump] = [plan[0], ...plan.slice(-3)];
    const body = plan.slice(1, -3);
    const [counter, zero] = setup?.ops ?? [];
    const [, , step] = increment?.ops ?? [];
    const [, bound] = branch?.ops ?? [];
    const isCounter = (o: MOperand | undefined): boolean => o?.k === "r" && counter?.k === "r" && o.id === counter.id;
    if (!setup || !increment || !branch || !jump || !body[0] || setup.op !== "move" || counter?.k !== "r" || zero?.k !== "n" || !Object.is(zero.v, 0)
      || increment.op !== "add" || !isCounter(increment.ops[0]) || !isCounter(increment.ops[1]) || step?.k !== "n" || !(step.v > 0)
      || branch.op !== "blt" || !isCounter(branch.ops[0]) || bound?.k !== "n" || !Number.isInteger(bound.v / step.v)
      || !branch.target || branch.target.yieldFirst || !body[0].labels.includes(branch.target.label)
      || jump.op !== "j" || !jump.target || jump.target.yieldFirst || !setup.labels.includes(jump.target.label)
      || !body.some(pausesTick)
      || body.some((inst) => inst.target || isCounter(inst.ops[0]) || inst.ops.some((o) => o.k === "x" || (o.k === "d" && /^dr/.test(o.text))))) {
      continue;
    }
    const pointer = reg(STACK_POINTER);
    return [
      { op: "add", ops: [pointer, pointer, step], labels: [jump.target.label] },
      { op: "mod", ops: [pointer, pointer, bound], labels: [] },
      ...body.map((inst) => ({ ...inst, labels: [], ops: inst.ops.map((o) => (isCounter(o) ? pointer : o)) })),
      jump,
    ];
  }
  return undefined;
};

const wrapMirror = (plan: LInst[] | undefined, alloc: Map<number, number>): LInst[] | undefined => {
  if (!plan || used(alloc, STACK_POINTER)) {
    return undefined;
  }
  const [setup, magnitude, fold] = plan;
  const [increment, branch, jump] = plan.slice(-3);
  const body = plan.slice(3, -3);
  const [counter, initial] = setup?.ops ?? [];
  const [value, peak] = fold?.ops ?? [];
  const [, , step] = increment?.ops ?? [];
  const [, bound] = branch?.ops ?? [];
  const is = (o: MOperand | undefined, register: MOperand | undefined): boolean => o?.k === "r" && register?.k === "r" && o.id === register.id;
  if (!setup || !magnitude || !fold || !increment || !branch || !jump || !body.some(pausesTick)
    || setup.op !== "move" || counter?.k !== "r" || initial?.k !== "n" || !(initial.v < 0)
    || magnitude.op !== "abs" || value?.k !== "r" || !is(magnitude.ops[0], value) || !is(magnitude.ops[1], counter)
    || fold.op !== "sub" || peak?.k !== "n" || !is(fold.ops[2], value)
    || increment.op !== "add" || !is(increment.ops[0], counter) || !is(increment.ops[1], counter) || step?.k !== "n" || !(step.v > 0)
    || branch.op !== "blt" || !is(branch.ops[0], counter) || bound?.k !== "n"
    || !branch.target || branch.target.yieldFirst || !magnitude.labels.includes(branch.target.label)
    || jump.op !== "j" || !jump.target || jump.target.yieldFirst || !setup.labels.includes(jump.target.label)
    || body.some((inst) => inst.target || inst.ops.some((o) => is(o, counter) || o.k === "x" || (o.k === "d" && /^dr/.test(o.text))))) {
    return undefined;
  }
  const turn = peak.v - initial.v + step.v;
  let pointer = 0;
  let count = 0;
  for (let position = initial.v; position < bound.v; position += step.v) {
    pointer += step.v;
    if (++count > game.limits.stack || !Object.is(peak.v - Math.abs(position), Math.min(turn - pointer, pointer))) {
      return undefined;
    }
  }
  if (count < 2) {
    return undefined;
  }
  const sp = reg(STACK_POINTER);
  return [
    { op: "add", ops: [sp, sp, step], labels: [jump.target.label] },
    { op: "sub", ops: [value, num(turn), sp], labels: [] },
    { op: "min", ops: [value, value, sp], labels: [] },
    ...body.map((inst) => ({ ...inst, labels: [] })),
    { op: "mod", ops: [sp, sp, num(pointer)], labels: [] },
    jump,
  ];
};

const WRITES = new Set(["s", "sb", "sbn", "sd", "ss", "sbs"]);
const OBSERVABLE = new Set([...WRITES, "push", "pop", "put", "poke", "putd", "clr", "clrd", "sleep", "yield", "hcf", "jal"]);

const wrapFinalWrites = (plan: LInst[] | undefined, alloc: Map<number, number>): LInst[] | undefined => {
  if (!plan || used(alloc, STACK_POINTER)) {
    return undefined;
  }
  const control = plan.findIndex((inst, n) => n > 1 && (inst.op === "blt" || inst.op === "bgt") && plan[n - 1]?.op === "add");
  const [setup, increment, branch, jump] = [plan[0], plan[control - 1], plan[control], plan.at(-1)];
  const body = plan.slice(1, control - 1);
  const trail = plan.slice(control + 1, -1);
  const [counter, initial] = setup?.ops ?? [];
  const [, , step] = increment?.ops ?? [];
  const [, bound] = branch?.ops ?? [];
  const is = (o: MOperand | undefined, register: MOperand | undefined): boolean => o?.k === "r" && register?.k === "r" && o.id === register.id;
  const pause = body.at(-1);
  if (control < 3 || !setup || !increment || !branch || !jump || !pause || !pausesTick(pause) || trail.length < 2
    || setup.op !== "move" || counter?.k !== "r" || initial?.k !== "n"
    || !is(increment.ops[0], counter) || !is(increment.ops[1], counter) || step?.k !== "n" || !step.v
    || !is(branch.ops[0], counter) || bound?.k !== "n" || (branch.op === "blt") !== (step.v > 0)
    || !branch.target || branch.target.yieldFirst || !body[0]?.labels.includes(branch.target.label)
    || jump.op !== "j" || !jump.target || jump.target.yieldFirst || !setup.labels.includes(jump.target.label)
    || [...body, ...trail].some((inst) => inst.target || is(inst.ops[0], counter) || inst.ops.some((o) => o.k === "x" || (o.k === "d" && /^dr/.test(o.text))))) {
    return undefined;
  }
  const stores = body.filter((inst) => WRITES.has(inst.op));
  const finals = trail.slice(0, -1);
  const last = trail.at(-1);
  const sameTarget = (a: LInst, b: LInst): boolean => a.op === b.op && a.ops.length === b.ops.length && a.ops.slice(0, -1).every((o, n) => {
    const other = b.ops[n];
    return !!other && same(o, other);
  });
  if (!last || last.op !== pause.op || last.ops.length !== pause.ops.length || !last.ops.every((o, n) => pause.ops[n] && same(o, pause.ops[n]))
    || body.filter((inst) => OBSERVABLE.has(inst.op)).length !== stores.length + 1 || stores.length !== finals.length || !stores.length
    || stores.some((inst, n) => {
      const final = finals[n];
      return !final || !sameTarget(inst, final) || inst.ops.at(-1)?.k !== "r" || final.ops.at(-1)?.k !== "n";
    })) {
    return undefined;
  }
  const stride = Math.abs(step.v);
  const base = step.v > 0 ? initial.v - stride : initial.v + stride;
  let pointer = 0;
  let count = 0;
  for (let value = initial.v; step.v > 0 ? value < bound.v : value > bound.v; value += step.v) {
    pointer += stride;
    if (++count > game.limits.stack || !Object.is(value, step.v > 0 ? pointer + base : base - pointer)) {
      return undefined;
    }
  }
  const period = pointer + stride;
  if (count < 2 || period % stride !== 0 || 3 + Number(base !== 0 || step.v < 0) + body.length + stores.length >= plan.length) {
    return undefined;
  }
  const sp = reg(STACK_POINTER);
  const direct = step.v > 0 && base === 0;
  const offset: LInst[] = direct ? [] : [{ op: step.v > 0 ? "add" : "sub", ops: step.v > 0 ? [counter, sp, num(base)] : [counter, num(base), sp], labels: [] }];
  return [
    { op: "add", ops: [sp, sp, num(stride)], labels: [jump.target.label] },
    { op: "mod", ops: [sp, sp, num(period)], labels: [] },
    ...offset,
    ...body.flatMap((inst): LInst[] => {
      const renamed = { ...inst, labels: [], ops: inst.ops.map((o) => (direct && is(o, counter) ? sp : o)) };
      const value = inst.ops.at(-1);
      const final = finals[stores.indexOf(inst)]?.ops.at(-1);
      return value && final ? [{ op: "select", ops: [value, sp, value, final], labels: [] }, renamed] : [renamed];
    }),
    jump,
  ];
};

type Wrap = { register: number; step: number; start: number; last: number; period: number };

const wrapThrough = (register: number, values: number[], step: number): Wrap | undefined => {
  const [initial, last] = [values[0], values.at(-1)];
  const mod = pureOps.mod;
  if (initial === undefined || last === undefined || !mod) {
    return undefined;
  }
  const period = Math.abs(last + step + step - initial);
  for (const start of [initial - step, last + step]) {
    let value = start;
    const follows = period > 0 && Number.isFinite(period) && values.every((expected) => {
      value = mod.eval([value + step, period]);
      return Object.is(value, expected) && value !== start;
    });
    if (follows && Object.is(mod.eval([value + step, period]), start)) {
      return { register, step, start, last, period };
    }
  }
  return undefined;
};

const wrapGuardedTick = (plan: LInst[] | undefined, alloc: Map<number, number>): LInst[] | undefined => {
  if (!plan || used(alloc, STACK_POINTER)) {
    return undefined;
  }
  const [entry, jump] = [plan[0], plan.at(-1)];
  const control = plan.findIndex((inst) => inst.target);
  const branch = plan[control];
  const top = plan.findIndex((inst) => !!branch?.target && inst.labels.includes(branch.target.label));
  const [controller, bound] = branch?.ops ?? [];
  if (!entry || !jump || !branch?.target || branch === jump || plan.filter((inst) => inst.target).length !== 2
    || jump.op !== "j" || !jump.target || jump.target.yieldFirst || !entry.labels.includes(jump.target.label)
    || (branch.op !== "blt" && branch.op !== "bgt") || branch.target.yieldFirst || top < 1 || top >= control
    || controller?.k !== "r" || bound?.k !== "n" || bound.text !== undefined
    || plan.some((inst) => inst.ops.some((o) => o.k === "x" || (o.k === "d" && /^dr/.test(o.text))))) {
    return undefined;
  }
  const opening = plan.findIndex(pausesTick);
  const lead = opening < top ? plan.slice(0, opening + 1) : [];
  const head = plan.slice(lead.length, top);
  const trail = plan.slice(control + 1, -1);
  const once = lead.length ? lead : trail;
  const finals = once.slice(0, -1);
  const steps = head.filter((inst) => !(inst.ops[0]?.k === "r" && inst.ops[0].id === STACK_POINTER)).length;
  const loop = plan.slice(top, control);
  const body = loop.slice(0, loop.length - steps);
  const updates = loop.slice(loop.length - steps);
  const pauseAt = body.findIndex(pausesTick);
  const before = body.slice(0, pauseAt);
  const after = body.slice(pauseAt + 1);
  const literal = (o: MOperand | undefined): number | undefined => (o?.k === "n" && o.text === undefined ? o.v : undefined);
  const sameTarget = (a: LInst, b: LInst): boolean => a.op === b.op && a.ops.length === b.ops.length && a.ops.slice(0, -1).every((o, n) => {
    const other = b.ops[n];
    return !!other && same(o, other);
  });
  const sampled = (inst: LInst): boolean => (WRITES.has(inst.op) ? finals.some((final) => sameTarget(inst, final)) : !!pureOps[inst.op] && inst.ops[0]?.k === "r");
  const from = before.findIndex((inst) => !sampled(inst));
  const to = before.findLastIndex((inst) => !sampled(inst));
  const split = after.length > 0;
  const extra = split ? after : before.slice(from, to + 1);
  const sample = split ? before : [...before.slice(0, from), ...before.slice(to + 1)];
  const pushes = extra.filter((inst) => inst.op === "push").length;
  const pointed = head.length > steps;
  if (!steps || head.length > steps + 1 || pauseAt < 1 || body[pauseAt]?.op !== "yield" || once.at(-1)?.op !== "yield" || !finals.length
    || (lead.length > 0 && (split || trail.length > 0)) || split !== from < 0 || !extra.length
    || [...after, ...updates].some(pausesTick) || extra.some((inst) => inst.op === "pop" || inst.op === "peek") || pointed !== pushes > 0) {
    return undefined;
  }
  const initials = new Map<number, number>();
  for (const setup of head) {
    const [target, value] = setup.ops;
    const initial = literal(value);
    if (setup.op !== "move" || target?.k !== "r" || initial === undefined || initials.has(target.id) || (target.id === STACK_POINTER && initial !== 0)) {
      return undefined;
    }
    initials.set(target.id, initial);
  }
  const stepOf = new Map<number, number>();
  for (const update of updates) {
    const [target, source, amount] = update.ops;
    const step = literal(amount);
    if (update.op !== "add" || target?.k !== "r" || source?.k !== "r" || source.id !== target.id || !step
      || target.id === STACK_POINTER || !initials.has(target.id) || stepOf.has(target.id)) {
      return undefined;
    }
    stepOf.set(target.id, step);
  }
  const selfContained = (code: LInst[]): boolean => {
    const defined = new Set<number>();
    return code.every((inst) => {
      const [target] = inst.ops;
      const writes = target?.k === "r" && !WRITES.has(inst.op) && inst.op !== "push" && inst.op !== "poke" ? target.id : undefined;
      const valid = !(writes !== undefined && (initials.has(writes) || writes === STACK_POINTER))
        && inst.ops.every((o, n) => o.k !== "r" || (n === 0 && writes !== undefined) || initials.has(o.id) || defined.has(o.id));
      if (writes !== undefined) {
        defined.add(writes);
      }
      return valid;
    });
  };
  if (stepOf.size !== steps || !(stepOf.has(controller.id) || (pointed && controller.id === STACK_POINTER))
    || !selfContained(sample) || !selfContained(split ? [...sample, ...extra] : before)) {
    return undefined;
  }
  const histories = new Map([...stepOf.keys()].map((register): [number, number[]] => [register, []]));
  const current = new Map(initials);
  let count = 0;
  for (let n = 0; n < game.limits.stack && !count; ++n) {
    for (const [register, step] of stepOf) {
      const value = current.get(register) ?? NaN;
      histories.get(register)?.push(value);
      current.set(register, value + step);
    }
    current.set(STACK_POINTER, (n + 1) * pushes);
    const value = current.get(controller.id) ?? NaN;
    if (!(branch.op === "blt" ? value < bound.v : value > bound.v)) {
      count = n + 1;
    }
  }
  const wraps: Wrap[] = [];
  for (const [register, step] of stepOf) {
    const wrap = wrapThrough(register, histories.get(register) ?? [], step);
    if (!wrap) {
      return undefined;
    }
    wraps.push(wrap);
  }
  const [guard] = wraps;
  const known = new Map<number, number>([[STACK_POINTER, 0], ...wraps.map((wrap): [number, number] => [wrap.register, wrap.start])]);
  const resolve = (o: MOperand | undefined): number | undefined => (o?.k === "r" ? known.get(o.id) : literal(o));
  let stored = 0;
  for (const inst of sample) {
    const [target, ...sources] = inst.ops;
    const operation = pureOps[inst.op];
    if (WRITES.has(inst.op)) {
      const final = finals[stored++];
      const value = resolve(inst.ops.at(-1));
      if (!final || !sameTarget(inst, final) || value === undefined || !Object.is(value, literal(final.ops.at(-1)))) {
        return undefined;
      }
    } else if (operation && target?.k === "r") {
      const values = sources.map(resolve).filter((value) => value !== undefined);
      if (values.length === sources.length && values.length === operation.arity) {
        known.set(target.id, operation.eval(values));
      } else {
        known.delete(target.id);
      }
    }
  }
  if (!guard || !count || stored !== finals.length) {
    return undefined;
  }
  const next = Math.min(0, ...plan.flatMap((inst) => inst.labels)) - 1;
  const skip = next - 1;
  const sp = reg(STACK_POINTER);
  const labelled = (inst: LInst, label: number): LInst => ({ ...inst, labels: [...inst.labels, label] });
  const advance: LInst[] = [
    ...wraps.flatMap(({ register, step, period }): LInst[] => [
      { op: "add", ops: [reg(register), reg(register), num(step)], labels: [] },
      { op: "mod", ops: [reg(register), reg(register), num(period)], labels: [] },
    ]),
    ...(pushes ? [{ op: "mod", ops: [sp, sp, num(count * pushes)], labels: [] }] : []),
  ];
  const restart: LInst = { ...jump, labels: [], target: { label: next, yieldFirst: true } };
  const test: LInst = { op: "beq", ops: [reg(guard.register), num(guard.start)], labels: [], target: { label: skip, yieldFirst: false } };
  const front = split ? [] : [...advance, ...before.slice(0, from)];
  const back = split ? [...advance, ...sample, restart] : [...before.slice(to + 1), restart];
  const tick = [...front, test, ...extra, ...back.map((inst, n) => (n === 0 ? labelled(inst, skip) : inst))].map((inst, n) => (n === 0 ? labelled(inst, next) : inst));
  const result: LInst[] = [
    ...wraps.map(({ register, start, last }, n) => ({ op: "move", ops: [reg(register), num(lead.length ? last : start)], labels: n === 0 ? entry.labels : [] })),
    ...tick,
  ];
  return result.length < plan.length && result.length <= game.limits.instructionsPerTick ? result : undefined;
};

const drainPointer = (plan: LInst[] | undefined): LInst[] | undefined => {
  const [reset, jump] = [plan?.[0], plan?.at(-1)];
  const isPointer = (o: MOperand | undefined): boolean => o?.k === "r" && o.id === STACK_POINTER;
  const zero = (o: MOperand | undefined): boolean => o?.k === "n" && Object.is(o.v, 0) && o.text === undefined;
  if (!plan || !reset || !jump || reset.op !== "move" || !isPointer(reset.ops[0]) || !zero(reset.ops[1])
    || jump.op !== "j" || !jump.target || jump.target.yieldFirst || !reset.labels.includes(jump.target.label)
    || plan.some((inst) => inst !== jump && inst.target && reset.labels.includes(inst.target.label))) {
    return undefined;
  }
  const fill = plan.findIndex((inst) => inst.op === "blt" && isPointer(inst.ops[0]));
  const [filled, setup, step, drain] = [plan[fill], plan[fill + 1], plan.at(-3), plan.at(-2)];
  const first = plan.slice(1, fill);
  const second = plan.slice(fill + 2, -3);
  const [counter, start] = setup?.ops ?? [];
  const [, size] = filled?.ops ?? [];
  const is = (o: MOperand | undefined): boolean => o?.k === "r" && counter?.k === "r" && o.id === counter.id;
  const pushes = first.filter((inst) => inst.op === "push").length;
  const touches = (inst: LInst): boolean => ["push", "pop", "peek"].includes(inst.op) || inst.ops.some((o) => isPointer(o) || o.k === "x" || (o.k === "d" && /^dr/.test(o.text)));
  if (fill < 2 || !filled?.target || filled.target.yieldFirst || !first[0]?.labels.includes(filled.target.label) || size?.k !== "n"
    || !pushes || !Number.isInteger(size.v / pushes) || first.some((inst) => inst.target || (inst.op !== "push" && touches(inst)))
    || !setup || setup.op !== "move" || counter?.k !== "r" || isPointer(counter) || !zero(start)
    || !step || step.op !== "add" || !is(step.ops[0]) || !is(step.ops[1]) || step.ops[2]?.k !== "n" || step.ops[2].v !== 1
    || !drain || drain.op !== "blt" || !is(drain.ops[0]) || !drain.ops[1] || !same(drain.ops[1], size)
    || !drain.target || drain.target.yieldFirst || !second[0]?.labels.includes(drain.target.label)
    || second.some((inst) => inst.target || touches(inst) || is(inst.ops[0]))) {
    return undefined;
  }
  const sp = reg(STACK_POINTER);
  const [entry, ...rest] = first;
  return [
    { ...entry, labels: [...entry.labels, ...reset.labels] },
    ...rest,
    filled,
    { op: "sub", ops: [counter, size, sp], labels: [...setup.labels, ...(second[0]?.labels ?? [])] },
    ...second.map((inst, n) => (n === 0 ? { ...inst, labels: [] } : inst)),
    { op: "sub", ops: [sp, sp, num(1)], labels: step.labels },
    { ...drain, op: "bgtz", ops: [sp] },
    jump,
  ];
};

const doubleState = (plan: LInst[] | undefined): LInst[] | undefined => {
  const isPointer = (o: MOperand | undefined): boolean => o?.k === "r" && o.id === STACK_POINTER;
  const literal = (o: MOperand | undefined, value: number): boolean => o?.k === "n" && o.v === value && o.text === undefined;
  const steps = (inst: LInst | undefined): boolean => inst?.op === "add" && isPointer(inst.ops[0]) && isPointer(inst.ops[1]) && literal(inst.ops[2], 1);
  const jump = plan?.at(-1);
  const wrap = plan?.at(-2);
  const first = plan?.[0];
  const period = wrap?.ops[2];
  if (!plan || !first || !jump || jump.op !== "j" || !jump.target || jump.target.yieldFirst || !first.labels.includes(jump.target.label)
    || wrap?.op !== "mod" || !isPointer(wrap.ops[0]) || !isPointer(wrap.ops[1]) || period?.k !== "n"
    || !Number.isInteger(period.v) || period.v < 2 || period.v > 50) {
    return undefined;
  }
  const leading = steps(first);
  const body = leading ? plan.slice(1, -3) : plan.slice(0, -4);
  if (plan.at(leading ? -3 : -4)?.op !== "yield" || (!leading && !steps(plan.at(-3)))) {
    return undefined;
  }
  const touches = (inst: LInst): boolean => ["push", "pop", "peek"].includes(inst.op) || inst.ops.some((o) => isPointer(o) || o.k === "x" || (o.k === "d" && /^dr/.test(o.text)));
  const at = body.findIndex(touches);
  const power = body[at];
  const [state, base, exponent] = power?.ops ?? [];
  const mentions = (inst: LInst): boolean => inst.ops.some((o) => o.k === "r" && state?.k === "r" && o.id === state.id);
  if (!power || state?.k !== "r" || isPointer(state) || !isPointer(exponent) || power.ops.length !== 3
    || !((power.op === "sll" && literal(base, 1)) || (power.op === "pow" && literal(base, 2)))
    || body.some((inst, n) => inst.target || pausesTick(inst) || (n !== at && touches(inst)) || (n < at && mentions(inst))
      || (n > at && inst.ops[0]?.k === "r" && inst.ops[0].id === state.id && !["s", "sb", "sbn", "sd", "ss", "push", "put", "poke"].includes(inst.op)))) {
    return undefined;
  }
  const label = jump.target.label;
  const rest = body.filter((inst) => inst !== power).map((inst) => ({ ...inst, labels: inst.labels.filter((l) => l !== label) }));
  const [entry, ...others] = rest;
  if (!entry) {
    return undefined;
  }
  const double: LInst = { op: "mul", ops: [state, state, num(2)], labels: [] };
  const reduce: LInst = { op: "mod", ops: [state, state, num(leading ? 2 ** (period.v + 1) - 2 : 2 ** period.v - 1)], labels: [] };
  const setup: LInst = { op: "move", ops: [state, num(1)], labels: [] };
  const restart: LInst = { ...jump, target: { label, yieldFirst: true } };
  return leading
    ? [setup, { ...double, labels: [label] }, reduce, ...rest, restart]
    : [setup, { ...entry, labels: [...entry.labels, label] }, ...others, double, reduce, restart];
};

const LOADS = new Set(["l", "lb", "lbn", "ls", "lbs", "lbns"]);

const yieldOnWrap = (plan: LInst[] | undefined, alloc: Map<number, number>): LInst[] | undefined => {
  if (!plan || plan.length < 6) {
    return undefined;
  }
  const [branch, pause, jump] = plan.slice(-3);
  const entry = plan[0];
  const top = plan.findIndex((inst) => !!branch?.target && inst.labels.includes(branch.target.label));
  const [control, bound] = branch?.ops ?? [];
  if (!entry || !branch || !pause || !jump || branch.op !== "blt" || !branch.target || branch.target.yieldFirst || top < 1
    || pause.op !== "yield" || jump.op !== "j" || !jump.target || jump.target.yieldFirst || !entry.labels.includes(jump.target.label)
    || control?.k !== "r" || bound?.k !== "n" || bound.text !== undefined) {
    return undefined;
  }
  const head = plan.slice(0, top);
  const body = plan.slice(top, -3);
  const inside = new Set(body.flatMap((inst) => inst.labels));
  const sp = reg(STACK_POINTER);
  const pointer = control.id === STACK_POINTER;
  const is = (o: MOperand | undefined, id: number): boolean => o?.k === "r" && o.id === id;
  const defines = (inst: LInst, id: number): boolean => is(inst.ops[0], id) && !WRITES.has(inst.op) && inst.op !== "push" && !inst.target;
  const mentionsPointer = (inst: LInst): boolean => ["push", "pop", "peek"].includes(inst.op) || inst.ops.some((o) => is(o, STACK_POINTER) || (o.k === "d" && o.text === "dr16"));
  const selects = (o: MOperand, id: number): boolean => o.k === "x" && (o.id === id || o.table.includes(id));
  if ((!pointer && plan.some((inst) => inst.ops.some((o) => selects(o, control.id) || selects(o, STACK_POINTER))))
    || body.some((inst) => pausesTick(inst) || (inst.target && (inst.target.yieldFirst || !inside.has(inst.target.label))))
    || head.some((inst) => inst.target || pausesTick(inst))
    || (!pointer && (used(alloc, STACK_POINTER) || plan.some(mentionsPointer)))) {
    return undefined;
  }
  const setups = head.filter((inst) => inst.op === "move" && inst.ops[1]?.k === "n" && inst.ops[1].text === undefined);
  const prefix = head.filter((inst) => !setups.includes(inst));
  const written = new Set(body.filter((inst) => WRITES.has(inst.op)).flatMap((inst) => inst.ops.slice(0, -1).flatMap((o) => (o.k === "n" ? [o.text ?? String(o.v)] : []))));
  if (prefix.some((inst) => !(LOADS.has(inst.op) || pureOps[inst.op]) || inst.ops[0]?.k !== "r"
    || inst.ops.slice(1).some((o) => o.k === "n" && written.has(o.text ?? String(o.v)))
    || body.some((other) => inst.ops[0]?.k === "r" && defines(other, inst.ops[0].id)))) {
    return undefined;
  }
  const initialOf = (id: number): number | undefined => {
    const found = setups.filter((inst) => is(inst.ops[0], id));
    const [value] = found.map((inst) => inst.ops[1]);
    return found.length === 1 && value?.k === "n" ? value.v : undefined;
  };
  const stepOf = (id: number): { inst?: LInst; step: number } | undefined => {
    const writes = body.filter((inst) => defines(inst, id));
    const [inst] = writes;
    const amount = inst?.ops[2];
    if (id === STACK_POINTER) {
      const pushes = body.filter((other) => other.op === "push").length;
      return writes.length || body.some((other) => other.op === "pop" || other.op === "peek") || !pushes ? undefined : { step: pushes };
    }
    return writes.length === 1 && inst?.op === "add" && is(inst.ops[1], id) && amount?.k === "n" && amount.text === undefined && amount.v > 0
      ? { inst, step: amount.v } : undefined;
  };
  const start = initialOf(control.id);
  const stride = stepOf(control.id);
  if (start === undefined || !stride || (start !== 0 && (start !== stride.step || pointer))) {
    return undefined;
  }
  const count = (bound.v - start) / stride.step;
  const leading = start !== 0;
  const others = setups.filter((inst) => !is(inst.ops[0], control.id));
  const trailing = new Set<LInst>(stride.inst ? [stride.inst] : []);
  const derived: LInst[] = [];
  for (const setup of others) {
    const [target, initial] = setup.ops;
    const second = target?.k === "r" ? stepOf(target.id) : undefined;
    if (leading || target?.k !== "r" || initial?.k !== "n" || !second?.inst || target.id === STACK_POINTER) {
      return undefined;
    }
    const ratio = second.step / stride.step;
    let expected = initial.v;
    let position = 0;
    for (let n = 0; n < count; ++n) {
      if (!Object.is(expected, position * ratio + initial.v)) {
        return undefined;
      }
      expected += second.step;
      position += stride.step;
    }
    trailing.add(second.inst);
    derived.push(...(ratio === 1 ? [] : [{ op: "mul", ops: [target, sp, num(ratio)], labels: [] }]),
      { op: "add", ops: [target, ratio === 1 ? sp : target, initial], labels: [] });
  }
  const steps = body.slice(body.length - trailing.size);
  const work = body.slice(0, body.length - trailing.size);
  if (!Number.isInteger(count) || count < 2 || steps.some((inst) => !trailing.has(inst) || inst.labels.some((l) => inside.has(l) && body.some((other) => other.target?.label === l)))
    || count * (prefix.length + derived.length + work.length + 4) > game.limits.instructionsPerTick) {
    return undefined;
  }
  const rename = (inst: LInst): LInst => (pointer ? inst : {
    ...inst,
    ops: inst.ops.map((o) => (is(o, control.id) ? sp : o.k === "d" && o.text === `dr${control.id}` ? { k: "d", text: "dr16" } : o)),
  });
  const next = Math.min(0, ...plan.flatMap((inst) => inst.labels)) - 1;
  const advance: LInst = { op: "add", ops: [sp, sp, num(stride.step)], labels: [] };
  const last = start + (count - 1) * stride.step;
  const loop = [
    ...prefix,
    ...(leading ? [advance] : []),
    ...derived,
    ...work.map(rename),
    ...(leading || pointer ? [] : [advance]),
    { op: "mod", ops: [sp, sp, num(leading ? last : bound.v)], labels: [] },
    { op: "beqz", ops: [sp], labels: [], target: { label: next, yieldFirst: true } },
    { ...jump, labels: [next] },
  ].map((inst, n) => (n === 0 ? { ...inst, labels: [...new Set([...inst.labels, jump.target?.label ?? next])] } : inst));
  return loop.length < plan.length ? loop : undefined;
};

export const rollLoops = (input: LInst[], alloc: Map<number, number>): LInst[] | undefined => {
  const counted = planLoops(input, alloc);
  const planned = drainPointer(counted) ?? counted;
  const sampled = wrapFinalSample(input, alloc, planned) ?? planned;
  const guarded = wrapGuardedTick(sampled, alloc) ?? sampled;
  const wrapped = wrapFinalWrites(guarded, alloc) ?? guarded;
  const mirrored = wrapMirror(wrapped, alloc) ?? wrapped;
  const doubled = doubleState(mirrored) ?? mirrored;
  const best = yieldOnWrap(doubled, alloc) ?? doubled;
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
