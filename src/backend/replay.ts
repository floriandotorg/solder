import type { ReadFact } from "../game";
import { parseGameNumber } from "../ic10/number";
import { branchConditions, IcError, pureOps, roundHalfEven } from "../ic10/semantics";
import { storeBool } from "../opt/superopt";

export type Knowledge = { facts: Map<string, ReadFact>; limits: Map<string, readonly [number, number]>; overwrites?: boolean };

export type Order = "exact" | "perDevice";

type Term = { key: string; lo: number; hi: number; nan: boolean };
type Value = number | Term;
type Line = { op: string; args: string[] };
type Effect = { device: string; prop: string; value: Value; unchanged: boolean };
type Machine = { lines: Line[]; pc: number; registers: Value[]; held: Map<string, Value> };
type Slice = { effects: Effect[]; memory: Map<number, Value>; pause: string; executed: number };

const REGISTERS = 18;
const STACK_POINTER = 16;
const RETURN_ADDRESS = 17;
const STACK_SIZE = 512;
const PINS = 6;
const TICK_BUDGET = 128;
const COMFORTABLE_BUDGET = 100;
const MAX_TICKS = 2500;
const MAX_CHOICES = 17;
const SINGLE_MAX = 3.4028234663852886e38;
const SWITCHES = new Set(["On", "Open", "Lock", "Activate"]);
const INTEGER_OPS = new Set(["and", "or", "xor", "nor", "not", "srl", "sra", "sll", "sla", "rol", "ror", "ext"]);
const ORDERED: Record<string, string> = { lt: "slt", gt: "sgt", le: "sle", ge: "sge", ltz: "sltz", gtz: "sgtz", lez: "slez", gez: "sgez" };
const NAMED: Record<string, number> = { nan: NaN, pinf: Infinity, ninf: -Infinity };
const FACT_RANGE: Record<ReadFact, [number, number]> = { whole: [0, Infinity], unit: [0, 1], flag: [0, 1], positive: [0, SINGLE_MAX] };

class Unsupported extends Error {}

const unknown = (key: string): Term => ({ key, lo: -Infinity, hi: Infinity, nan: true });

const keyOf = (value: Value): string => (typeof value !== "number" ? value.key : Object.is(value, -0) ? "#-0" : `#${value}`);

const same = (a: Value, b: Value): boolean => keyOf(a) === keyOf(b);

const parseLines = (lines: string[]): Line[] => lines.map((line) => {
  const [op = "", ...args] = line.split(" ");
  return { op, args };
});

const registerNumber = (text: string | undefined, registers: Value[]): number | undefined => {
  if (text === "sp") {
    return STACK_POINTER;
  }
  if (text === "ra") {
    return RETURN_ADDRESS;
  }
  const match = /^(r+)(\d+)$/.exec(text ?? "");
  if (!match?.[1] || match[2] === undefined) {
    return undefined;
  }
  let index = Number(match[2]);
  for (let n = 1; n < match[1].length; ++n) {
    const held = registers[index];
    if (typeof held !== "number") {
      throw new Unsupported();
    }
    index = roundHalfEven(held);
  }
  if (!(index >= 0 && index < REGISTERS)) {
    throw new Unsupported();
  }
  return index;
};

const choice = (text: string | undefined, registers: Value[]): Value | undefined => {
  const index = /^rr(\d+)$/.exec(text ?? "")?.[1];
  const held = index === undefined ? undefined : registers[Number(index)];
  if (held === undefined || typeof held === "number" || held.nan || !Number.isFinite(held.lo) || !(held.hi - held.lo <= MAX_CHOICES)) {
    return undefined;
  }
  const first = roundHalfEven(held.lo);
  const last = roundHalfEven(held.hi);
  if (first < 0 || last >= REGISTERS) {
    throw new Unsupported();
  }
  const options = Array.from({ length: last - first + 1 }, (_, n) => keyOf(registers[first + n] ?? 0));
  return unknown(`rr(${held.key};${first};${options.join(",")})`);
};

const compareRanged = (op: string, args: Value[]): number | undefined => {
  const pure = pureOps[op];
  const ranged = args.filter((value): value is Term => typeof value !== "number");
  const [term] = ranged;
  if (!pure || !term || ranged.length !== 1 || term.nan || !Object.values(ORDERED).includes(op)) {
    return undefined;
  }
  const at = (bound: number): number => pure.eval(args.map((value) => (typeof value === "number" ? value : bound)));
  return at(term.lo) === at(term.hi) ? at(term.lo) : undefined;
};

const apply = (op: string, args: Value[]): Value => {
  const pure = pureOps[op];
  if (!pure || args.length !== pure.arity) {
    throw new Unsupported();
  }
  if (args.every((value) => typeof value === "number")) {
    return pure.eval(args.filter((value) => typeof value === "number"));
  }
  const [first, second, third] = args;
  if (op === "select" && first !== undefined && second !== undefined && third !== undefined) {
    if (typeof first === "number") {
      return first !== 0 ? second : third;
    }
    if (same(second, third)) {
      return second;
    }
  }
  if (INTEGER_OPS.has(op)) {
    throw new Unsupported();
  }
  const decided = compareRanged(op, args);
  if (decided !== undefined) {
    return decided;
  }
  const key = `${op}(${args.map(keyOf).join(",")})`;
  return pure.boolResult ? { key, lo: 0, hi: 1, nan: false } : unknown(key);
};

const runSlice = (machine: Machine, knowledge: Knowledge, order: Order): Slice => {
  const slice: Slice = { effects: [], memory: new Map(), pause: "halt", executed: 0 };
  const { lines, registers } = machine;
  const read = (text: string | undefined): Value => {
    const chosen = choice(text, registers);
    if (chosen) {
      return chosen;
    }
    const register = registerNumber(text, registers);
    if (register !== undefined) {
      return registers[register] ?? 0;
    }
    const literal = text === undefined ? undefined : text in NAMED ? NAMED[text] : /^[-+]?(\d+\.?\d*|\.\d+)$/.test(text) ? parseGameNumber(text) : undefined;
    if (literal === undefined) {
      throw new Unsupported();
    }
    return literal;
  };
  const concrete = (text: string | undefined): number => {
    const value = read(text);
    if (typeof value !== "number") {
      throw new Unsupported();
    }
    return value;
  };
  const write = (text: string | undefined, value: Value): void => {
    const register = registerNumber(text, registers);
    if (register === undefined) {
      throw new Unsupported();
    }
    registers[register] = value;
  };
  const device = (text: string | undefined): string => {
    const match = /^d(r?)(\d+)$/.exec(text ?? "");
    if (text === "db") {
      return text;
    }
    if (!match) {
      throw new Unsupported();
    }
    const pin = match[1] ? roundHalfEven(concrete(`r${match[2]}`)) : Number(match[2]);
    if (!(pin >= 0 && pin < PINS)) {
      throw new Unsupported();
    }
    return `d${pin}`;
  };
  const cell = (address: number): number => {
    if (!(address >= 0 && address < STACK_SIZE)) {
      throw new Unsupported();
    }
    return address;
  };
  const stored = (address: number): Value => slice.memory.get(cell(address)) ?? unknown(`M:${address}`);
  const pointer = (): number => {
    const sp = registers[STACK_POINTER];
    if (typeof sp !== "number") {
      throw new Unsupported();
    }
    return sp;
  };
  const taken = (cond: string, args: Value[]): boolean => {
    const condition = branchConditions[cond];
    if (!condition || args.length !== condition.arity) {
      throw new Unsupported();
    }
    if (args.every((value) => typeof value === "number")) {
      return condition.test(args.filter((value) => typeof value === "number"));
    }
    const decided = ORDERED[cond] ? compareRanged(ORDERED[cond], args) : undefined;
    if (decided === undefined) {
      throw new Unsupported();
    }
    return decided !== 0;
  };
  const jump = (text: string | undefined): number => {
    const target = Number(text);
    if (!Number.isInteger(target) || Object.is(target, -0)) {
      throw new Unsupported();
    }
    return target;
  };
  while (machine.pc < lines.length) {
    const index = machine.pc;
    const { op, args } = lines[index] ?? { op: "", args: [] };
    if (++slice.executed > TICK_BUDGET) {
      throw new Unsupported();
    }
    let next = index + 1;
    const branch = /^b(dse|dns|nan|ltz|gtz|lez|gez|eqz|nez|apz|naz|lt|gt|le|ge|eq|ne|ap|na)(al)?$/.exec(op);
    if (op === "yield") {
      next = -next;
    } else if (op === "sleep") {
      machine.pc = next;
      slice.pause = `sleep ${keyOf(read(args[0]))}`;
      return slice;
    } else if (op === "j" || op === "jal") {
      if (op === "jal") {
        registers[RETURN_ADDRESS] = next;
      }
      next = jump(args[0]);
    } else if (branch?.[1]) {
      if (taken(branch[1], args.slice(0, -1).map(read))) {
        if (branch[2]) {
          registers[RETURN_ADDRESS] = next;
        }
        next = jump(args.at(-1));
      }
    } else if (op === "move") {
      write(args[0], read(args[1]));
    } else if (op === "l") {
      const source = device(args[1]);
      const epoch = order === "exact" ? slice.effects.length : slice.effects.filter((effect) => effect.device === source).length;
      const fact = knowledge.facts.get(`${source} ${args[2]}`);
      const [lo, hi] = fact ? FACT_RANGE[fact] : [-Infinity, Infinity];
      write(args[0], { key: `L:${source}:${args[2]}:${epoch}`, lo, hi, nan: !fact });
    } else if (op === "s") {
      const target = device(args[0]);
      const prop = args[1] ?? "";
      const value = read(args[2]);
      const limits = knowledge.limits.get(`${target} ${prop}`);
      const settled = typeof value !== "number" ? value : SWITCHES.has(prop) ? storeBool(value)
        : limits ? Math.min(Math.max(Math.fround(value), limits[0]), limits[1]) : value;
      const place = `${target} ${prop}`;
      const before = machine.held.get(place);
      slice.effects.push({ device: target, prop, value: settled, unchanged: before !== undefined && same(before, settled) });
      machine.held.set(place, settled);
    } else if (op === "push") {
      slice.memory.set(cell(roundHalfEven(pointer())), read(args[0]));
      registers[STACK_POINTER] = pointer() + 1;
    } else if (op === "pop" || op === "peek") {
      const top = op === "pop" ? pointer() - 1 : pointer();
      registers[STACK_POINTER] = top;
      write(args[0], stored(op === "pop" ? roundHalfEven(top) : roundHalfEven(top) - 1));
    } else if (op === "get" && args[1] === "db") {
      write(args[0], stored(Math.trunc(concrete(args[2]))));
    } else if (op === "put" && args[0] === "db") {
      slice.memory.set(cell(Math.trunc(concrete(args[1]))), read(args[2]));
    } else {
      write(args[0], apply(op, args.slice(1).map(read)));
    }
    if (next < 0) {
      machine.pc = -next;
      slice.pause = "yield";
      return slice;
    }
    machine.pc = next;
  }
  return slice;
};

const sameEffects = (a: Effect[], b: Effect[]): boolean =>
  a.length === b.length && a.every((effect, n) => effect.device === b[n]?.device && effect.prop === b[n]?.prop && same(effect.value, b[n]?.value ?? NaN));

const overwritten = (effects: Effect[], index: number): boolean => {
  const effect = effects[index];
  return !!effect?.unchanged && effects.some((later, n) => n > index && later.device === effect.device && later.prop === effect.prop);
};

const visible = (slice: Slice, overwrites: boolean): Slice =>
  overwrites ? { ...slice, effects: slice.effects.filter((_, n) => !overwritten(slice.effects, n)) } : slice;

const agree = (a: Slice, b: Slice, order: Order): boolean => {
  const devices = order === "exact" ? [undefined] : [...new Set([...a.effects, ...b.effects].map((effect) => effect.device))];
  const of = (slice: Slice, device: string | undefined): Effect[] => slice.effects.filter((effect) => device === undefined || effect.device === device);
  const cells = new Set([...a.memory.keys(), ...b.memory.keys()]);
  const held = (slice: Slice, address: number): Value => slice.memory.get(address) ?? unknown(`M:${address}`);
  return a.pause === b.pause && devices.every((device) => sameEffects(of(a, device), of(b, device))) && [...cells].every((address) => same(held(a, address), held(b, address)))
    && b.executed <= Math.max(a.executed, COMFORTABLE_BUDGET);
};

const settle = (machines: Machine[]): string => {
  const names = new Map<string, Term>();
  const rename = (value: Value): Value => {
    if (typeof value === "number") {
      return value;
    }
    const carried = names.get(value.key) ?? unknown(`C:${names.size}`);
    names.set(value.key, carried);
    return carried;
  };
  for (const machine of machines) {
    machine.registers = machine.registers.map(rename);
    machine.held = new Map([...machine.held].sort(([a], [b]) => (a < b ? -1 : 1)).map(([place, value]) => [place, rename(value)]));
  }
  return machines.map((machine) => `${machine.pc}|${machine.registers.map(keyOf).join(",")}|${[...machine.held].map(([place, value]) => `${place}=${keyOf(value)}`).join(",")}`).join("||");
};

const start = (lines: string[], name: string): Machine => ({
  lines: parseLines(lines),
  pc: 0,
  registers: Array.from({ length: REGISTERS }, (_, n): Value => (n === STACK_POINTER ? 0 : unknown(`I:${name}:${n}`))),
  held: new Map(),
});

export const sameBehaviour = (before: string[], after: string[], knowledge: Knowledge, order: Order = "exact"): boolean => {
  const machines = [start(before, "before"), start(after, "after")];
  const [first, second] = machines;
  if (!first || !second) {
    return false;
  }
  const seen = new Set<string>();
  try {
    for (let tick = 0; tick < MAX_TICKS; ++tick) {
      const state = settle(machines);
      if (seen.has(state)) {
        return true;
      }
      seen.add(state);
      const overwrites = !!knowledge.overwrites;
      if (!agree(visible(runSlice(first, knowledge, order), overwrites), visible(runSlice(second, knowledge, order), overwrites), order)) {
        return false;
      }
    }
  } catch (error) {
    if (error instanceof Unsupported || error instanceof IcError) {
      return false;
    }
    throw error;
  }
  return false;
};

export const tickLengths = (lines: string[]): number[] | undefined => {
  const machine = start(lines, "counted");
  const seen = new Set<string>();
  const lengths: number[] = [];
  try {
    for (let tick = 0; tick < MAX_TICKS; ++tick) {
      const state = settle([machine]);
      if (seen.has(state)) {
        return lengths;
      }
      seen.add(state);
      const slice = runSlice(machine, { facts: new Map(), limits: new Map() }, "exact");
      if (slice.pause !== "yield") {
        return undefined;
      }
      lengths.push(slice.executed);
    }
  } catch (error) {
    if (error instanceof Unsupported || error instanceof IcError) {
      return undefined;
    }
    throw error;
  }
  return undefined;
};
