import { game } from "../game";
import { pureOps } from "../ic10/semantics";
import type { LInst } from "./emit";
import { dead, positionsOf, TRAPPING, withinBudget } from "./epilogue";
import { indirect, num, reg, type MOperand } from "./mir";

const STACK_POINTER = 16;
const GENERAL_REGISTERS = 16;
const MAX_VALUES = 64;
const MAX_COMBINATIONS = 512;
const MAX_WIDTH = 32;

type Sets = Map<number, number[]>;
type Known = Map<number, number>;
type Cell = { line: number; address: number; stores: boolean; value?: number };

const isPointer = (o: MOperand | undefined): boolean => o?.k === "r" && o.id === STACK_POINTER;

const onStack = (o: MOperand | undefined): boolean => o?.k === "d" && o.text === "db";

const integer = (o: MOperand | undefined): o is { k: "n"; v: number } => o?.k === "n" && o.text === undefined && Number.isInteger(o.v);

const computes = (inst: LInst): boolean => {
  const operation = pureOps[inst.op];
  return !!operation && !inst.target && inst.ops[0]?.k === "r" && inst.ops.length === operation.arity + 1 && inst.ops.every((o) => o.k === "r" || o.k === "n");
};

const steady = (inst: LInst): boolean => computes(inst) && !TRAPPING.has(inst.op);

const constantMove = (inst: LInst | undefined): boolean => inst?.op === "move" && !inst.target && inst.ops[0]?.k === "r" && integer(inst.ops[1]);

const apply = (inst: LInst, inputs: number[]): number | undefined => {
  try {
    return pureOps[inst.op]?.eval(inputs);
  } catch {
    return undefined;
  }
};

const known = (o: MOperand | undefined, state: Known): number | undefined => (o?.k === "n" ? o.v : o?.k === "r" ? state.get(o.id) : undefined);

const compute = (inst: LInst, state: Known): number | undefined => {
  const inputs = inst.ops.slice(1).map((o) => known(o, state));
  return inputs.every((value) => value !== undefined) ? apply(inst, inputs.map((value) => value ?? NaN)) : undefined;
};

const transfer = (inst: LInst, state: Sets): Sets => {
  const next = new Map(state);
  const [dest] = inst.ops;
  if (dest?.k === "x") {
    return new Map();
  }
  if (inst.target) {
    if (inst.op.endsWith("al")) {
      next.delete(17);
    }
    return next;
  }
  if (inst.op === "push" || inst.op === "pop") {
    const pointer = state.get(STACK_POINTER);
    next.delete(STACK_POINTER);
    if (pointer) {
      next.set(STACK_POINTER, pointer.map((value) => value + (inst.op === "push" ? 1 : -1)));
    }
  }
  if (dest?.k !== "r" || inst.op === "push") {
    return next;
  }
  next.delete(dest.id);
  if (!computes(inst)) {
    return next;
  }
  let rows: number[][] = [[]];
  for (const o of inst.ops.slice(1)) {
    const values = o.k === "n" ? [o.v] : o.k === "r" ? state.get(o.id) : undefined;
    rows = values ? rows.flatMap((row) => values.map((value) => [...row, value])) : [];
    if (!values || rows.length > MAX_COMBINATIONS) {
      return next;
    }
  }
  const results: number[] = [];
  for (const row of rows) {
    const value = apply(inst, row);
    if (value === undefined) {
      return next;
    }
    if (!results.some((other) => Object.is(other, value))) {
      results.push(value);
    }
  }
  if (results.length <= MAX_VALUES) {
    next.set(dest.id, results);
  }
  return next;
};

const merge = (a: Sets | undefined, b: Sets): Sets => {
  if (!a) {
    return b;
  }
  const merged: Sets = new Map();
  for (const [register, values] of a) {
    const other = b.get(register);
    const union = other ? [...values, ...other.filter((value) => !values.some((known) => Object.is(known, value)))] : undefined;
    if (union && union.length <= MAX_VALUES) {
      merged.set(register, union);
    }
  }
  return merged;
};

const sameSets = (a: Sets, b: Sets): boolean => a.size === b.size && [...a].every(([register, values]) => b.get(register)?.length === values.length);

const valueSets = (code: LInst[]): (Sets | undefined)[] | undefined => {
  if (code.some((inst) => !inst.target && /^(j|b)/.test(inst.op) && inst.op !== "__end")) {
    return undefined;
  }
  const positions = positionsOf(code);
  const states: (Sets | undefined)[] = code.map(() => undefined);
  states[0] = new Map([[STACK_POINTER, [0]]]);
  const pending = [0];
  while (pending.length > 0) {
    const line = pending.pop() ?? 0;
    const inst = code[line];
    const state = states[line];
    if (!inst || !state || inst.op === "__end") {
      continue;
    }
    const after = transfer(inst, state);
    const successors = [...(inst.target ? [positions.get(inst.target.label) ?? code.length] : []), ...(inst.op === "j" || inst.op === "jal" ? [] : [line + 1])];
    for (const next of successors) {
      if (next >= code.length) {
        continue;
      }
      const previous = states[next];
      const merged = merge(previous, after);
      if (!previous || !sameSets(previous, merged)) {
        states[next] = merged;
        pending.push(next);
      }
    }
  }
  return states;
};

const registersOf = (o: MOperand): number[] => {
  if (o.k === "r") {
    return [o.id];
  }
  if (o.k === "x") {
    return [o.id, ...o.table];
  }
  const pin = o.k === "d" ? /^dr(\d+)$/.exec(o.text)?.[1] : undefined;
  return pin === undefined ? [] : [Number(pin)];
};

const destination = (inst: LInst): number | undefined => {
  const [dest] = inst.ops;
  return dest?.k === "r" && (computes(inst) || inst.op === "pop" || inst.op === "peek" || inst.op === "get") ? dest.id : undefined;
};

const sources = (inst: LInst): number[] => {
  const operands = destination(inst) === undefined ? inst.ops : inst.ops.slice(1);
  return [...operands.flatMap(registersOf), ...(inst.op === "pop" || inst.op === "peek" ? [STACK_POINTER] : [])];
};

const spareRegister = (code: LInst[]): number | undefined => {
  const mentioned = new Set(code.flatMap((inst) => inst.ops.flatMap(registersOf)));
  return Array.from({ length: GENERAL_REGISTERS }, (_, register) => register).find((register) => !mentioned.has(register));
};

const combinationsOf = (registers: number[], state: Sets): Known[] | undefined => {
  let rows: Known[] = [new Map()];
  for (const register of registers) {
    const values = state.get(register);
    rows = values ? rows.flatMap((row) => values.map((value) => new Map([...row, [register, value]]))) : [];
    if (!values || rows.length > MAX_COMBINATIONS) {
      return undefined;
    }
  }
  return rows;
};

const fits = (steps: LInst[], input: number, register: number, expected: number[], inputs: number[]): boolean =>
  inputs.every((value, n) => {
    const state: Known = new Map([[input, value]]);
    for (const step of steps) {
      const result = compute(step, state);
      if (result === undefined) {
        return false;
      }
      state.set(register, result);
    }
    return Object.is(state.get(register), expected[n]);
  });

const derive = (input: number, register: number, inputs: number[], expected: number[], stride: number): LInst[] | undefined => {
  const [first, second] = [inputs[0] ?? NaN, inputs[1] ?? NaN];
  const [target, next] = [expected[0] ?? NaN, expected[1] ?? NaN];
  const slope = (next - target) / (second - first);
  const top = Math.max(...inputs);
  const mask = 2 ** Math.ceil(Math.log2(top + 1)) - stride;
  const source = reg(input);
  const dest = reg(register);
  const single = (op: string, ...ops: MOperand[]): LInst[] => [{ op, ops: [dest, ...ops], labels: [] }];
  const scaled = (op: string, factor: number): LInst[] => {
    const head = single(op, source, num(factor));
    const head0 = head[0];
    const offset = head0 ? target - (apply(head0, [first, factor]) ?? NaN) : NaN;
    return offset ? [...head, ...single("add", dest, num(offset))] : head;
  };
  const options: LInst[][] = [
    single("add", source, num(target - first)),
    single("sub", num(target + first), source),
    ...(stride > 0 && Number.isInteger(Math.log2(stride)) && mask > 0 ? [single("and", source, num(mask))] : []),
    scaled("mul", slope),
    scaled("div", 1 / slope),
  ];
  return options
    .filter((steps) => steps.every((step) => step.ops.every((o) => o.k !== "n" || Number.isFinite(o.v))))
    .sort((a, b) => a.length - b.length)
    .find((steps) => fits(steps, input, register, expected, inputs));
};

const rotateAt = (code: LInst[], positions: Map<number, number>, back: number, states: () => (Sets | undefined)[]): LInst[] | undefined => {
  const branch = code[back];
  const top = branch?.target && !branch.target.yieldFirst ? positions.get(branch.target.label) : undefined;
  if (!branch?.target || top === undefined || top >= back || branch.labels.length || !isPointer(branch.ops[0])
    || !((branch.op === "bgtz" && branch.ops.length === 1) || ((branch.op === "bgt" || branch.op === "bne") && branch.ops.length === 2 && integer(branch.ops[1]) && branch.ops[1].v === 0))) {
    return undefined;
  }
  const labels = code[top]?.labels ?? [];
  const body = code.slice(top, back);
  if (code.some((inst, n) => n !== back && inst.target && labels.includes(inst.target.label))
    || body.some((inst, n) => (n > 0 && inst.labels.length) || !(steady(inst) || ((inst.op === "pop" || inst.op === "peek") && inst.ops[0]?.k === "r")
      || (inst.op === "get" && onStack(inst.ops[1])) || (inst.op === "put" && onStack(inst.ops[0])))
      || destination(inst) === STACK_POINTER || inst.ops.some((o) => o.k === "x" || (o.k === "d" && o.text !== "db")))) {
    return undefined;
  }
  let first = top;
  while (first > 0 && constantMove(code[first - 1]) && (first === top || !code[first]?.labels.length)) {
    --first;
  }
  const setup = code.slice(first, top);
  const initial: Known = new Map(setup.flatMap((inst): [number, number][] => {
    const [dest, value] = inst.ops;
    return dest?.k === "r" && value?.k === "n" ? [[dest.id, value.v]] : [];
  }));
  const size = initial.get(STACK_POINTER);
  const stride = body.filter((inst) => inst.op === "pop").length;
  const count = size === undefined ? 0 : size / stride;
  if (size === undefined || !stride || !Number.isInteger(count) || count < 2 || size > game.limits.stack) {
    return undefined;
  }
  const written = new Set(body.flatMap((inst) => destination(inst) ?? []));
  const counters = new Map<number, LInst>();
  const defined = new Set<number>();
  for (const [n, inst] of body.entries()) {
    for (const register of sources(inst)) {
      if (register === STACK_POINTER || !written.has(register) || defined.has(register) || counters.has(register)) {
        continue;
      }
      const writers = body.filter((other) => destination(other) === register);
      const [update] = writers;
      const step = update?.ops[2];
      const at = update ? body.indexOf(update) : -1;
      if (writers.length !== 1 || !update || update.op !== "add" || update.ops[1]?.k !== "r" || update.ops[1].id !== register || step?.k !== "n"
        || !initial.has(register) || body.slice(at + 1).some((other) => sources(other).includes(register)) || at < n) {
        return undefined;
      }
      counters.set(register, update);
    }
    const dest = destination(inst);
    if (dest !== undefined) {
      defined.add(dest);
    }
  }
  const cells: Cell[][] = [];
  const starts: Known[] = [];
  const state: Known = new Map(initial);
  for (let iteration = 0; iteration < count; ++iteration) {
    starts.push(new Map(state));
    const accesses: Cell[] = [];
    for (const [line, inst] of body.entries()) {
      const pointer = state.get(STACK_POINTER) ?? NaN;
      const address = inst.op === "pop" || inst.op === "peek" ? pointer - 1 : inst.op === "get" ? known(inst.ops[2], state) : inst.op === "put" ? known(inst.ops[1], state) : undefined;
      if (inst.op === "pop") {
        state.set(STACK_POINTER, pointer - 1);
      }
      if (!computes(inst)) {
        if (address === undefined || !Number.isInteger(address) || address < 0 || address >= game.limits.stack) {
          return undefined;
        }
        const value = inst.ops[2];
        accesses.push({ line, address, stores: inst.op === "put", value: inst.op === "put" && value?.k === "r" ? value.id : undefined });
      }
      const dest = destination(inst);
      if (dest !== undefined) {
        const result = computes(inst) ? compute(inst, state) : undefined;
        if (result === undefined) {
          state.delete(dest);
        } else {
          state.set(dest, result);
        }
      }
    }
    if (state.get(STACK_POINTER) !== size - stride * (iteration + 1)) {
      return undefined;
    }
    cells.push(accesses);
  }
  const independent = cells.every((accesses, a) => cells.every((others, b) => a === b
    || accesses.every((cell) => !cell.stores || others.every((other) => other.address !== cell.address))));
  let end = back + 1;
  while (computes(code[end] ?? { op: "", ops: [], labels: [] }) && !code[end]?.labels.length) {
    ++end;
  }
  const readBack = code[end];
  const result = readBack?.ops[0];
  const chain = code.slice(back + 1, end);
  const entry = independent && readBack?.op === "get" ? states()[first] : undefined;
  if (!independent || !readBack || readBack.op !== "get" || readBack.labels.length || !onStack(readBack.ops[1]) || result?.k !== "r" || !entry) {
    return undefined;
  }
  const local = new Set<number>();
  const free = new Set<number>();
  for (const inst of [...chain, readBack]) {
    sources(inst).filter((register) => !local.has(register)).forEach((register) => free.add(register));
    const dest = destination(inst);
    if (dest !== undefined) {
      local.add(dest);
    }
  }
  const inputs = [...free];
  const rows = combinationsOf(inputs, entry);
  if (!rows || inputs.some((register) => written.has(register) || initial.has(register) || register === STACK_POINTER)) {
    return undefined;
  }
  let stored: number | undefined;
  const finals: number[] = [];
  for (const row of rows) {
    const values = new Map(row);
    for (const inst of chain) {
      const value = compute(inst, values);
      const dest = destination(inst);
      if (value === undefined || dest === undefined) {
        return undefined;
      }
      values.set(dest, value);
    }
    const address = known(readBack.ops[2], values);
    const owners = cells.flatMap((accesses, iteration) => (accesses.some((cell) => cell.stores && cell.address === address) ? [iteration] : []));
    const [owner] = owners;
    const accesses = owner === undefined ? undefined : cells[owner];
    const last = accesses?.findLast((cell) => cell.stores && cell.address === address);
    if (owner === undefined || owners.length !== 1 || last?.value === undefined || (stored !== undefined && stored !== last.value)
      || body.slice(last.line + 1).some((inst) => destination(inst) === last.value)) {
      return undefined;
    }
    stored = last.value;
    finals.push(size - stride * (owner + 1));
  }
  if (stored === undefined || stored === STACK_POINTER || counters.has(stored)) {
    return undefined;
  }
  const spare = spareRegister(code);
  let prepare: LInst[] = [];
  let bound: MOperand | undefined;
  for (const input of inputs) {
    const values = rows.map((row) => row.get(input) ?? NaN);
    if (values.every((value, n) => Object.is(value, finals[n]))) {
      bound = reg(input);
      prepare = [];
      break;
    }
    const steps = spare === undefined ? undefined : derive(input, spare, values, finals, stride);
    if (spare !== undefined && steps && (!bound || steps.length < prepare.length)) {
      bound = reg(spare);
      prepare = steps;
    }
  }
  if (!bound || code.some((inst) => inst.ops[0]?.k === "x")) {
    return undefined;
  }
  const pointers = starts.map((start) => start.get(STACK_POINTER) ?? NaN);
  const recomputed: LInst[] = [];
  for (const register of counters.keys()) {
    const steps = derive(STACK_POINTER, register, pointers, starts.map((start) => start.get(register) ?? NaN), 0);
    if (!steps) {
      return undefined;
    }
    recomputed.push(...steps);
  }
  const sp = reg(STACK_POINTER);
  const kept = setup.filter((inst) => {
    const [dest] = inst.ops;
    return dest?.k === "r" && dest.id !== STACK_POINTER && !counters.has(dest.id);
  });
  const opening = [...kept, ...prepare, { op: "move", ops: [sp, bound], labels: [] }].map((inst, n) => ({ ...inst, labels: n === 0 ? code[first]?.labels ?? [] : [] }));
  const updates = new Set(counters.values());
  const closing: LInst[] = stored === result.id ? [] : [{ op: "move", ops: [result, reg(stored)], labels: [] }];
  const rotated: LInst[] = [
    ...code.slice(0, first),
    ...opening,
    { op: "select", ops: [sp, sp, sp, num(size)], labels },
    ...recomputed,
    ...body.filter((inst) => !updates.has(inst)).map((inst) => ({ ...inst, labels: [] })),
    { ...branch, op: "bne", ops: [sp, bound], labels: [] },
    ...closing,
    ...code.slice(end + 1),
  ];
  const exit = first + opening.length + 1 + recomputed.length + body.length - updates.size + 1;
  const after = exit + closing.length;
  const clobbered = [...written, ...counters.keys(), ...local, STACK_POINTER].filter((register) => register !== result.id);
  if (rotated.length >= code.length || !clobbered.every((register) => dead(rotated, register, after)) || !withinBudget(code, rotated, [{ top, back, times: count }, { top: first + opening.length, back: exit - 1, times: count }])) {
    return undefined;
  }
  return rotated;
};

export const rotateLoop = (code: LInst[]): LInst[] | undefined => {
  if (!code.some((inst) => inst.op === "get" && onStack(inst.ops[1])) || !code.some((inst) => inst.op === "pop")) {
    return undefined;
  }
  let states: (Sets | undefined)[] | undefined;
  const lazyStates = (): (Sets | undefined)[] => {
    states ??= valueSets(code) ?? [];
    return states;
  };
  const positions = positionsOf(code);
  for (const back of code.keys()) {
    const rotated = rotateAt(code, positions, back, lazyStates);
    if (rotated) {
      return rotated;
    }
  }
  return undefined;
};

const physicalCode = (code: LInst[], alloc: Map<number, number>): LInst[] =>
  code.map((inst) => ({ ...inst, ops: inst.ops.map((o) => {
    const physical = (id: number): number => alloc.get(id) ?? id;
    return o.k === "r" ? reg(physical(o.id)) : o.k === "x" ? indirect(physical(o.id), o.table.map(physical)) : o;
  }) }));

const shapeMatches = (a: LInst | undefined, b: LInst | undefined): boolean =>
  !!a && !!b && a.op === b.op && a.ops.length === b.ops.length && a.ops.every((o, n) => {
    const other = b.ops[n];
    return (o.k === "r" && other?.k === "r" && o.id === other.id) || (o.k === "d" && other?.k === "d" && o.text === other.text)
      || (o.k === "n" && other?.k === "n" && o.text === other.text);
  });

const copyable = (inst: LInst): boolean => !inst.target && (steady(inst)
  || (inst.op === "get" && inst.ops[0]?.k === "r" && onStack(inst.ops[1]) && integer(inst.ops[2]))
  || (inst.op === "put" && onStack(inst.ops[0]) && integer(inst.ops[1]) && (inst.ops[2]?.k === "r" || inst.ops[2]?.k === "n")));

const independentCopies = (copies: LInst[][]): boolean => {
  const written = new Set(copies.flat().flatMap((inst) => destination(inst) ?? []));
  const cells = copies.map((copy) => copy.flatMap((inst): Cell[] => {
    const address = inst.op === "get" ? inst.ops[2] : inst.op === "put" ? inst.ops[1] : undefined;
    return address?.k === "n" ? [{ line: 0, address: address.v, stores: inst.op === "put" }] : [];
  }));
  const registersLocal = copies.every((copy) => {
    const defined = new Set<number>();
    return copy.every((inst) => {
      const local = sources(inst).every((register) => !written.has(register) || defined.has(register));
      const dest = destination(inst);
      if (dest !== undefined) {
        defined.add(dest);
      }
      return local;
    });
  });
  return registersLocal && cells.every((accesses, a) => cells.every((others, b) => a === b
    || accesses.every((cell) => !cell.stores || others.every((other) => other.address !== cell.address))));
};

export const reverseCopies = (code: LInst[], alloc: Map<number, number>): LInst[] | undefined => {
  const physical = physicalCode(code, alloc);
  for (const [at, readBack] of physical.entries()) {
    if (readBack.op !== "get" || !onStack(readBack.ops[1]) || readBack.ops[2]?.k !== "r") {
      continue;
    }
    let chain = at;
    while (chain > 0 && computes(physical[chain - 1] ?? readBack) && !physical[chain]?.labels.length) {
      --chain;
    }
    for (let end = at; end >= chain; --end) {
      let best: { width: number; count: number } | undefined;
      for (let width = 1; width <= MAX_WIDTH && 2 * width <= end; ++width) {
        let count = 1;
        while ((count + 1) * width <= end && physical.slice(end - (count + 1) * width, end - count * width).every((inst, n) => shapeMatches(inst, physical[end - width + n]))) {
          ++count;
        }
        if (count >= 2 && (!best || count * width > best.count * best.width)) {
          best = { width, count };
        }
      }
      if (!best) {
        continue;
      }
      const { width, count } = best;
      const start = end - width * count;
      const run = physical.slice(start, end);
      const copies = Array.from({ length: count }, (_, n) => run.slice(n * width, (n + 1) * width));
      const written = new Set(run.flatMap((inst) => destination(inst) ?? []));
      if (run.some((inst, n) => !copyable(inst) || (n > 0 && inst.labels.length)) || !independentCopies(copies)
        || [...written].some((register) => !dead(physical, register, end))) {
        continue;
      }
      const reversed = Array.from({ length: count }, (_, n) => code.slice(end - (n + 1) * width, end - n * width)).flat()
        .map((inst, n) => ({ ...inst, labels: n === 0 ? code[start]?.labels ?? [] : [] }));
      return [...code.slice(0, start), ...reversed, ...code.slice(end)];
    }
  }
  return undefined;
};
