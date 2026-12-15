import type { ReadFact } from "../game";
import { pureOps } from "../ic10/semantics";
import { experimental } from "../level";
import { END, type LInst } from "./emit";
import type { MOperand } from "./mir";

const POINTER = 16;
const LINK = 17;
const SPREAD_LIMIT = 16;
const LABEL_BASE = 3_000_000_000;

type Jump = { line: number; pause: boolean };
type Line = { op: string; ops: MOperand[]; target?: Jump; fact?: ReadFact };

const REGISTER_WRITES = new Set(["move", "l", "lb", "lbn", "ls", "lbs", "lbns", "ld", "lr", "get", "pop", "peek", "rand", "sdse", "sdns"]);
const SILENT = new Set(["s", "sb", "sbn", "sbs", "ss", "sd", "put", "poke", "push", "yield", "sleep", "clr", "hcf", "j"]);
const PAUSES = new Set(["yield", "sleep"]);

const writesFirst = (op: string): boolean => REGISTER_WRITES.has(op) || !!pureOps[op];

const isBranch = (line: Line): boolean => !!line.target && line.op !== "j";

const known = (line: Line): boolean =>
  (writesFirst(line.op) && line.ops[0]?.k === "r") || SILENT.has(line.op) || (isBranch(line) && line.op.startsWith("b") && !line.op.endsWith("al"));

const flatten = (code: LInst[]): Line[] | undefined => {
  const real = code.filter((inst) => inst.op !== "__end");
  const positions = new Map<number, number>();
  let index = 0;
  for (const inst of code) {
    for (const label of inst.labels) {
      positions.set(label, index);
    }
    if (inst.op !== "__end") {
      ++index;
    }
  }
  const lines: Line[] = [];
  for (const inst of real) {
    const line = inst.target?.label === END ? real.length : inst.target ? positions.get(inst.target.label) : undefined;
    if (inst.target && line === undefined) {
      return undefined;
    }
    lines.push({
      op: inst.op,
      ops: inst.ops,
      ...(inst.target && line !== undefined ? { target: { line, pause: inst.target.yieldFirst } } : {}),
      ...(inst.fact ? { fact: inst.fact } : {}),
    });
  }
  return lines;
};

const unflatten = (lines: Line[]): LInst[] => {
  const targets = new Set(lines.flatMap((line) => (line.target ? [line.target.line] : [])));
  const code: LInst[] = lines.map((line, n) => ({
    op: line.op,
    ops: line.ops,
    labels: targets.has(n) ? [LABEL_BASE + n] : [],
    ...(line.target ? { target: { label: LABEL_BASE + line.target.line, yieldFirst: line.target.pause } } : {}),
    ...(line.fact ? { fact: line.fact } : {}),
  }));
  if (targets.has(lines.length)) {
    code.push({ op: "__end", ops: [], labels: [LABEL_BASE + lines.length] });
  }
  return code;
};

const registerOf = (o: MOperand | undefined): number | undefined => {
  if (o?.k === "r") {
    return o.id;
  }
  const match = o?.k === "d" ? /^dr(\d+)$/.exec(o.text) : undefined;
  return match ? Number(match[1]) : undefined;
};

const plain = (lines: Line[]): boolean =>
  lines.every((line) => known(line) && line.ops.every((o) => o.k !== "x" && !(o.k === "d" && /^dr+\d+$/.test(o.text))));

const readsOf = (line: Line): number[] => {
  const operands = writesFirst(line.op) ? line.ops.slice(1) : line.ops;
  const implicit = ["push", "pop", "peek"].includes(line.op) ? [POINTER] : [];
  return [...operands.flatMap((o) => {
    const r = registerOf(o);
    return r === undefined ? [] : [r];
  }), ...implicit];
};

const writesOf = (line: Line): number[] => {
  const first = writesFirst(line.op) ? registerOf(line.ops[0]) : undefined;
  const implicit = line.op === "push" || line.op === "pop" ? [POINTER] : [];
  return [...(first === undefined ? [] : [first]), ...implicit];
};

const successors = (lines: Line[], n: number): number[] => {
  const line = lines[n];
  if (!line) {
    return [];
  }
  const next = line.op === "j" ? [] : [n + 1];
  return [...(line.target ? [line.target.line] : []), ...next].filter((m) => m < lines.length);
};

const liveness = (lines: Line[]): number[] => {
  const live = lines.map(() => 0);
  const masks = lines.map((line) => ({
    reads: readsOf(line).reduce((acc, r) => acc | (1 << r), 0),
    writes: writesOf(line).reduce((acc, r) => acc | (1 << r), 0),
  }));
  const next = lines.map((_, n) => successors(lines, n));
  for (let changed = true; changed;) {
    changed = false;
    for (let n = lines.length - 1; n >= 0; --n) {
      const out = (next[n] ?? []).reduce((acc, m) => acc | (live[m] ?? 0), 0);
      const { reads, writes } = masks[n] ?? { reads: 0, writes: 0 };
      const value = reads | (out & ~writes);
      if (value !== live[n]) {
        live[n] = value;
        changed = true;
      }
    }
  }
  return live;
};

const liveAfter = (lines: Line[], live: number[], n: number): number => successors(lines, n).reduce((acc, m) => acc | (live[m] ?? 0), 0);

const targeted = (lines: Line[]): Map<number, number[]> => {
  const result = new Map<number, number[]>();
  lines.forEach((line, n) => {
    if (line.target) {
      result.set(line.target.line, [...(result.get(line.target.line) ?? []), n]);
    }
  });
  return result;
};

const mentioned = (lines: Line[]): Set<number> =>
  new Set(lines.flatMap((line) => line.ops.flatMap((o) => {
    const r = registerOf(o);
    return r === undefined ? [] : [r];
  })));

const renameRegister = (lines: Line[], from: number, to: number): Line[] =>
  lines.map((line) => ({ ...line, ops: line.ops.map((o) => (o.k === "r" && o.id === from ? { k: "r", id: to } : o)) }));

const literal = (o: MOperand | undefined): number | undefined => (o?.k === "n" && o.text === undefined ? o.v : undefined);

const ARITHMETIC: Record<string, (a: number, b: number) => number> = {
  add: (a, b) => a + b,
  sub: (a, b) => a - b,
  mul: (a, b) => a * b,
};

const TESTS: Record<string, (a: number, b: number) => boolean> = {
  lt: (a, b) => a < b,
  gt: (a, b) => a > b,
  le: (a, b) => a <= b,
  ge: (a, b) => a >= b,
  eq: (a, b) => a === b,
  ne: (a, b) => a !== b,
};

const branchTaken = (line: Line, value: (o: MOperand | undefined) => number | undefined): boolean | undefined => {
  const zero = line.op.endsWith("z");
  const test = TESTS[line.op.slice(1, zero ? -1 : undefined)];
  const [a, b] = line.ops;
  const left = value(a);
  const right = zero ? 0 : value(b);
  if (!test || line.ops.length !== (zero ? 1 : 2) || left === undefined || right === undefined) {
    return undefined;
  }
  return test(left, right);
};

type Machine = { values: Map<number, number>; cells: Map<number, number> };

const evaluate = (machine: Machine, o: MOperand | undefined): number | undefined => {
  const r = o?.k === "r" ? o.id : undefined;
  return r === undefined ? literal(o) : machine.values.get(r);
};

const address = (machine: Machine, o: MOperand | undefined): number | undefined => {
  const value = evaluate(machine, o);
  return value !== undefined && Number.isInteger(value) && value >= 0 && value < 512 ? value : undefined;
};

const forget = (machine: Machine, register: number): void => {
  machine.values.delete(register);
  for (const [cell, holder] of machine.cells) {
    if (holder === register) {
      machine.cells.delete(cell);
    }
  }
};

const ownMemory = (o: MOperand | undefined): boolean => o?.k === "d" && o.text === "db";

const store = (machine: Machine, cell: number | undefined, value: MOperand | undefined): void => {
  if (cell === undefined) {
    machine.cells.clear();
    return;
  }
  const holder = value?.k === "r" ? value.id : undefined;
  if (holder === undefined) {
    machine.cells.delete(cell);
  } else {
    machine.cells.set(cell, holder);
  }
};

const step = (machine: Machine, line: Line): boolean => {
  const [first, second, third] = line.ops;
  const pointer = machine.values.get(POINTER);
  if (PAUSES.has(line.op) || line.target?.pause) {
    machine.cells.clear();
  }
  switch (line.op) {
    case "push":
      if (pointer === undefined) {
        return false;
      }
      store(machine, address(machine, { k: "n", v: pointer }), first);
      machine.values.set(POINTER, pointer + 1);
      return true;
    case "pop":
      if (pointer === undefined || first?.k !== "r") {
        return false;
      }
      machine.values.set(POINTER, pointer - 1);
      forget(machine, first.id);
      return true;
    case "put":
      if (ownMemory(first)) {
        store(machine, address(machine, second), third);
      }
      return true;
    case "poke":
      store(machine, address(machine, first), second);
      return true;
    case "clr":
      if (ownMemory(first)) {
        machine.cells.clear();
      }
      return true;
  }
  if (writesFirst(line.op) && first?.k === "x") {
    for (const register of first.table) {
      forget(machine, register);
    }
    return first.table.every((register) => register < POINTER);
  }
  const written = writesFirst(line.op) ? registerOf(first) : undefined;
  if (written === undefined) {
    return true;
  }
  const a = evaluate(machine, second);
  const b = evaluate(machine, third);
  const compute = ARITHMETIC[line.op];
  const result = line.op === "move" ? a : compute && a !== undefined && b !== undefined && line.ops.length === 3 ? compute(a, b) : undefined;
  forget(machine, written);
  if (result !== undefined && Number.isFinite(result)) {
    machine.values.set(written, result);
  }
  return true;
};

type Loop = { head: number; exit: number; start: number };

const entryPointer = (lines: Line[], head: number, jumps: Map<number, number[]>): number | undefined => {
  for (let n = head - 1; n >= 0; --n) {
    const line = lines[n];
    if (!line || line.target) {
      return undefined;
    }
    if (writesOf(line).includes(POINTER)) {
      const value = line.op === "move" ? literal(line.ops[1]) : undefined;
      return value !== undefined && Number.isInteger(value) ? value : undefined;
    }
    if ((jumps.get(n) ?? []).length > 0) {
      return undefined;
    }
  }
  return undefined;
};

const loops = (lines: Line[]): Loop[] => {
  const jumps = targeted(lines);
  return lines.flatMap((line, exit) => {
    const head = line.target?.line ?? -1;
    if (!isBranch(line) || line.target?.pause || head < 1 || head > exit || (jumps.get(head) ?? []).some((from) => from !== exit)) {
      return [];
    }
    const inner = lines.slice(head, exit);
    if (inner.some((inst) => inst.target) || lines.slice(head + 1, exit + 2).some((_, n) => (jumps.get(head + 1 + n) ?? []).length > 0)) {
      return [];
    }
    const start = entryPointer(lines, head, jumps);
    return start === undefined ? [] : [{ head, exit: exit + 1, start }];
  });
};

type Trace = { registers: number[]; machine: Machine };

const resolvedAt = (line: Line, operand: number, pointer: number): number =>
  line.op === "pop" && operand === 0 ? pointer - 1 : pointer;

const traceLoop = (lines: Line[], loop: Loop, spread: number | undefined): Trace | undefined => {
  const machine: Machine = { values: new Map([[POINTER, loop.start]]), cells: new Map() };
  const registers: number[] = [];
  for (let iteration = 0; iteration <= SPREAD_LIMIT; ++iteration) {
    let own: number | undefined;
    for (let n = loop.head; n < loop.exit; ++n) {
      const original = lines[n];
      const pointer = machine.values.get(POINTER);
      if (!original || pointer === undefined) {
        return undefined;
      }
      const accesses = spread === undefined ? [] : original.ops.flatMap((o, index) => (o.k === "r" && o.id === spread ? [index] : []));
      let line = original;
      if (accesses.length > 0) {
        if (writesOf(original).includes(POINTER) && original.op !== "push" && original.op !== "pop") {
          return undefined;
        }
        const targets = new Set(accesses.map((index) => resolvedAt(original, index, pointer)));
        const [register] = targets;
        if (targets.size !== 1 || register === undefined || !Number.isInteger(register) || register < 0 || register >= SPREAD_LIMIT || (own !== undefined && own !== register)) {
          return undefined;
        }
        own = register;
        line = { ...original, ops: original.ops.map((o, index) => (accesses.includes(index) ? { k: "r", id: register } : o)) };
      }
      if (!step(machine, line)) {
        return undefined;
      }
      if (n === loop.exit - 1) {
        const taken = branchTaken(original, (o) => evaluate(machine, o));
        if (taken === undefined) {
          return undefined;
        }
        if (own !== undefined) {
          registers.push(own);
        }
        if (!taken) {
          return { registers, machine };
        }
      }
    }
  }
  return undefined;
};

const spreadCandidate = (lines: Line[], loop: Loop, live: number[]): number[] => {
  const body = lines.slice(loop.head, loop.exit);
  const exitLive = live[loop.exit] ?? 0;
  return [...mentioned(body)].filter((register) => {
    if (register >= POINTER || (exitLive & (1 << register)) !== 0) {
      return false;
    }
    const first = body.find((line) => line.ops.some((o) => registerOf(o) === register));
    return !!first && writesOf(first).includes(register) && !readsOf(first).includes(register)
      && body.every((line) => line.ops.every((o) => o.k !== "d" || registerOf(o) !== register));
  });
};

type Value = { register: number; def: number; uses: number[]; out: boolean; fixed: boolean; via?: { base: number; table: number[] } };

type Range = { lo: number; hi: number };

const WHOLE_STEPS = new Set(["move", "round", "floor", "ceil", "trunc"]);

const wholeRange = (line: Line, range: (o: MOperand | undefined) => Range | undefined): Range | undefined => {
  const [, a, b, c] = line.ops;
  if (line.op === "l") {
    return line.fact === "whole" && a?.k === "d" && FIXED_PIN.test(a.text) ? { lo: 0, hi: Infinity } : undefined;
  }
  const x = range(a);
  const y = range(b);
  const z = range(c);
  if (!x) {
    return undefined;
  }
  if (WHOLE_STEPS.has(line.op) && line.ops.length === 2) {
    return x;
  }
  if (line.op === "clamp" && y && z && b?.k === "n" && c?.k === "n" && y.lo <= z.hi) {
    return { lo: Math.min(Math.max(x.lo, y.lo), z.hi), hi: Math.max(Math.min(x.hi, z.hi), y.lo) };
  }
  if ((line.op === "max" || line.op === "min") && y && line.ops.length === 3) {
    const pick = line.op === "max" ? Math.max : Math.min;
    return { lo: pick(x.lo, y.lo), hi: pick(x.hi, y.hi) };
  }
  return undefined;
};

const conflicts = (a: Value, b: Value): boolean => {
  const end = (v: Value): number => (v.out ? Infinity : Math.max(v.def, ...v.uses));
  return (a.def < b.def && b.def < end(a)) || (b.def < a.def && a.def < end(b)) || a.def === b.def;
};

type Region = { from: number; to: number };

const regionAfter = (lines: Line[], from: number, jumps: Map<number, number[]>): Region | undefined => {
  if ((jumps.get(from) ?? []).length > 0) {
    return undefined;
  }
  for (let n = from; n < lines.length; ++n) {
    const line = lines[n];
    if (!line || line.target || (jumps.get(n + 1) ?? []).length > 0 || n + 1 === lines.length) {
      return { from, to: n };
    }
  }
  return undefined;
};

const forwardReads = (lines: Line[], region: Region, entry: Machine, outgoing: number, dynamic = false): Line[] | undefined => {
  const machine: Machine = { values: new Map(entry.values), cells: new Map(entry.cells) };
  const values: Value[] = [];
  const current = new Map<number, number>();
  for (let r = 0; r < POINTER; ++r) {
    current.set(r, values.push({ register: r, def: -1, uses: [], out: false, fixed: true }) - 1);
  }
  const cellValues = new Map([...machine.cells].map(([cell, holder]) => [cell, current.get(holder) ?? -1]));
  const readers: { line: number; operand: number; value: number }[] = [];
  const writers: { line: number; value: number }[] = [];
  const removed = new Set<number>();
  const ranges = new Map<number, Range>();
  const rangeOf = (o: MOperand | undefined): Range | undefined => {
    const v = literal(o);
    return v !== undefined ? (Number.isInteger(v) ? { lo: v, hi: v } : undefined) : o?.k === "r" && o.id < POINTER ? ranges.get(current.get(o.id) ?? -1) : undefined;
  };
  const indirectTable = (o: MOperand | undefined): number[] | undefined => {
    const range = dynamic ? rangeOf(o) : undefined;
    if (!range || o?.k !== "r" || range.lo < 0 || range.hi >= POINTER || range.hi - range.lo > SPREAD_LIMIT) {
      return undefined;
    }
    const table = Array.from({ length: range.hi - range.lo + 1 }, (_, n) => range.lo + n);
    return table.every((c) => cellValues.get(c) === c) ? table : undefined;
  };
  for (let n = region.from; n <= region.to; ++n) {
    const line = lines[n];
    if (!line) {
      return undefined;
    }
    const memoryRead = line.op === "get" && ownMemory(line.ops[1]);
    const cell = memoryRead ? address(machine, line.ops[2]) : undefined;
    const forwarded = cell === undefined ? undefined : cellValues.get(cell);
    const destination = registerOf(line.ops[0]);
    const table = memoryRead && cell === undefined ? indirectTable(line.ops[2]) : undefined;
    if (((forwarded !== undefined && forwarded >= 0) || table) && destination !== undefined && destination < POINTER) {
      const base = current.get(registerOf(line.ops[2]) ?? -1);
      const alias = table && base !== undefined ? values.push({ register: -1, def: n, uses: [], out: false, fixed: true, via: { base, table } }) - 1 : forwarded;
      if (alias === undefined) {
        return undefined;
      }
      removed.add(n);
      current.set(destination, alias);
      forget(machine, destination);
      continue;
    }
    const operands = writesFirst(line.op) ? line.ops.slice(1) : line.ops;
    const offset = writesFirst(line.op) ? 1 : 0;
    operands.forEach((o, index) => {
      if (o.k === "r" && o.id < POINTER) {
        const value = current.get(o.id) ?? -1;
        const via = values[value]?.via;
        for (const used of via ? [via.base, ...via.table] : [value]) {
          values[used]?.uses.push(n);
        }
        readers.push({ line: n, operand: index + offset, value });
      }
    });
    const cellOf = line.op === "push" ? address(machine, { k: "n", v: machine.values.get(POINTER) ?? -1 })
      : line.op === "put" && ownMemory(line.ops[0]) ? address(machine, line.ops[1]) : line.op === "poke" ? address(machine, line.ops[0]) : undefined;
    const stored = line.op === "push" ? line.ops[0] : line.op === "put" ? line.ops[2] : line.ops[1];
    if (!step(machine, line)) {
      return undefined;
    }
    if (PAUSES.has(line.op) || line.target?.pause || (line.op === "clr" && ownMemory(line.ops[0]))) {
      cellValues.clear();
    } else if (line.op === "push" || (line.op === "put" && ownMemory(line.ops[0])) || line.op === "poke") {
      if (cellOf === undefined) {
        cellValues.clear();
      } else if (stored?.k === "r" && stored.id < POINTER) {
        cellValues.set(cellOf, current.get(stored.id) ?? -1);
      } else {
        cellValues.delete(cellOf);
      }
    }
    if (destination !== undefined && writesFirst(line.op) && destination < POINTER) {
      const range = wholeRange(line, rangeOf);
      const value = values.push({ register: destination, def: n, uses: [], out: false, fixed: false }) - 1;
      current.set(destination, value);
      writers.push({ line: n, value });
      if (range) {
        ranges.set(value, range);
      }
    }
  }
  if (removed.size === 0) {
    return undefined;
  }
  for (const [register, value] of current) {
    const record = values[value];
    if (record && (outgoing & (1 << register)) !== 0) {
      if (record.register !== register || record.via) {
        return undefined;
      }
      record.out = true;
      record.fixed = true;
    }
  }
  const placed: Value[] = values.filter((v) => v.fixed && !v.via);
  for (const value of values.filter((v) => !v.fixed)) {
    const free = (register: number): boolean => placed.every((other) => other.register !== register || !conflicts(value, { ...other }));
    const choice = free(value.register) ? value.register : [...Array(POINTER).keys()].find(free);
    if (choice === undefined) {
      return undefined;
    }
    value.register = choice;
    placed.push(value);
  }
  for (const value of placed.filter((v) => v.fixed)) {
    if (placed.some((other) => other !== value && other.register === value.register && conflicts(value, other))) {
      return undefined;
    }
  }
  const result = lines.map((line) => ({ ...line, ops: [...line.ops] }));
  for (const { line, operand, value } of readers) {
    const target = result[line];
    const via = values[value]?.via;
    const register = values[via ? via.base : value]?.register;
    if (!target || register === undefined || register < 0) {
      return undefined;
    }
    target.ops[operand] = via ? { k: "x", id: register, table: via.table } : { k: "r", id: register };
  }
  for (const { line, value } of writers) {
    const target = result[line];
    const register = values[value]?.register;
    if (!target || register === undefined) {
      return undefined;
    }
    target.ops[0] = { k: "r", id: register };
  }
  return removeLines(result, removed);
};

const removeLines = (lines: Line[], removed: Set<number>): Line[] => {
  const shift = (line: number): number => line - [...removed].filter((n) => n < line).length;
  return lines.flatMap((line, n) => (removed.has(n) ? [] : [{ ...line, ...(line.target ? { target: { ...line.target, line: shift(line.target.line) } } : {}) }]));
};

const freshRegisters = (lines: Line[], taken: Set<number>): number[] => {
  const used = mentioned(lines);
  return [...[...Array(POINTER).keys()].filter((r) => !used.has(r) && !taken.has(r)), ...(used.has(LINK) ? [] : [LINK])];
};

const spreadLoop = (lines: Line[], loop: Loop, spread: number): Line[] | undefined => {
  if (!lines.slice(loop.exit).some((line) => line.op === "get" && ownMemory(line.ops[1]))) {
    return undefined;
  }
  const trace = traceLoop(lines, loop, spread);
  if (!trace || trace.registers.length === 0) {
    return undefined;
  }
  const spreadSet = new Set(trace.registers);
  let renamed = lines;
  const live = liveness(lines);
  const headLive = live[loop.head] ?? 0;
  const body = lines.slice(loop.head, loop.exit);
  const crowded = [...spreadSet].filter((r) => r !== spread && (mentioned(body).has(r) || (headLive & (1 << r)) !== 0));
  const fresh = freshRegisters(lines, spreadSet);
  if (crowded.length > fresh.length) {
    return undefined;
  }
  crowded.forEach((register, n) => {
    renamed = renameRegister(renamed, register, fresh[n] ?? register);
  });
  const renamedLive = liveness(renamed);
  if ([...spreadSet].some((r) => r !== spread && ((renamedLive[loop.head] ?? 0) & (1 << r)) !== 0)) {
    return undefined;
  }
  const exitTrace = traceLoop(renamed, loop, spread);
  const region = regionAfter(renamed, loop.exit, targeted(renamed));
  if (!exitTrace || !region) {
    return undefined;
  }
  const forwarded = forwardReads(renamed, region, exitTrace.machine, liveAfter(renamed, renamedLive, region.to), experimental());
  if (!forwarded) {
    return undefined;
  }
  const table = [...spreadSet].sort((a, b) => a - b);
  return forwarded.map((line, n) => (n >= loop.head && n < loop.exit
    ? { ...line, ops: line.ops.map((o) => (o.k === "r" && o.id === spread ? { k: "x", id: POINTER, table } : o)) }
    : line));
};

type MemoryAccess = { write: boolean; cell: number | undefined; register: number | undefined };

const memoryAccess = (machine: Machine, line: Line): MemoryAccess | undefined => {
  const [first, second, third] = line.ops;
  const pointer = machine.values.get(POINTER);
  const holder = (o: MOperand | undefined): number | undefined => (o?.k === "r" ? o.id : undefined);
  const below = pointer === undefined ? undefined : address(machine, { k: "n", v: pointer - 1 });
  switch (line.op) {
    case "push":
      return { write: true, cell: pointer === undefined ? undefined : address(machine, { k: "n", v: pointer }), register: holder(first) };
    case "pop":
    case "peek":
      return { write: false, cell: below, register: holder(first) };
    case "get":
      return ownMemory(second) ? { write: false, cell: address(machine, third), register: holder(first) } : undefined;
    case "put":
      return ownMemory(first) ? { write: true, cell: address(machine, second), register: holder(third) } : undefined;
    case "poke":
      return { write: true, cell: address(machine, first), register: holder(second) };
    case "clr":
      return ownMemory(first) ? { write: true, cell: undefined, register: undefined } : undefined;
  }
  return undefined;
};

const shiftCount = (lines: Line[], loop: Loop, live: number[]): number | undefined => {
  const body = lines.slice(loop.head, loop.exit - 1);
  const registers = mentioned(lines.slice(loop.head, loop.exit));
  if (loop.start < 1 || loop.start >= SPREAD_LIMIT || [...registers].some((r) => r !== POINTER && ((live[loop.exit] ?? 0) & (1 << r)) !== 0)
    || body.some((line) => !(line.op === "move" || pureOps[line.op] || ["pop", "peek", "push", "poke"].includes(line.op)
      || (line.op === "get" && ownMemory(line.ops[1])) || (line.op === "put" && ownMemory(line.ops[0]))))) {
    return undefined;
  }
  const machine: Machine = { values: new Map([[POINTER, loop.start]]), cells: new Map() };
  for (let iteration = 0; iteration < loop.start; ++iteration) {
    const accesses: { access: MemoryAccess; line: number }[] = [];
    if (machine.values.get(POINTER) !== loop.start - iteration) {
      return undefined;
    }
    for (let n = loop.head; n < loop.exit; ++n) {
      const line = lines[n];
      const access = line ? memoryAccess(machine, line) : undefined;
      if (!line || !step(machine, line)) {
        return undefined;
      }
      if (access) {
        accesses.push({ access, line: n });
      }
    }
    const [read, write] = accesses;
    const value = read?.access.register;
    const cell = loop.start - iteration;
    if (accesses.length !== 2 || !read || !write || read.access.write || !write.access.write || read.access.cell !== cell - 1 || write.access.cell !== cell
      || value === undefined || value >= POINTER || write.access.register !== value
      || lines.slice(read.line + 1, write.line).some((line) => writesOf(line).includes(value))) {
      return undefined;
    }
    const taken = branchTaken(lines[loop.exit - 1] ?? { op: "", ops: [] }, (o) => evaluate(machine, o));
    if (taken !== (iteration < loop.start - 1)) {
      return undefined;
    }
  }
  return machine.values.get(POINTER) === 0 ? loop.start : undefined;
};

const swapRegisters = (lines: Line[], a: number, b: number): Line[] =>
  lines.map((line) => ({ ...line, ops: line.ops.map((o) => (o.k === "r" && (o.id === a || o.id === b) ? { k: "r", id: o.id === a ? b : a } : o)) }));

const reg = (id: number): MOperand => ({ k: "r", id });
const num = (v: number): MOperand => ({ k: "n", v });

const stageShift = (lines: Line[], loop: Loop, live: number[]): Line[] | undefined => {
  const count = shiftCount(lines, loop, live);
  const jumps = targeted(lines);
  if (count === undefined) {
    return undefined;
  }
  let store = loop.exit;
  while (lines[store] && !memoryAccess({ values: new Map([[POINTER, 0]]), cells: new Map() }, lines[store] ?? { op: "", ops: [] })) {
    const line = lines[store];
    if (!line || line.target || PAUSES.has(line.op) || (jumps.get(store) ?? []).length > 0 || line.ops.some((o) => registerOf(o) === POINTER)) {
      return undefined;
    }
    ++store;
  }
  const head = lines[store];
  const access = head ? memoryAccess({ values: new Map([[POINTER, 0]]), cells: new Map() }, head) : undefined;
  const value = access?.register;
  if (!head || !access?.write || access.cell !== 0 || value === undefined || value >= POINTER || (jumps.get(store) ?? []).length > 0
    || (liveAfter(lines, live, store) & (1 << POINTER)) !== 0) {
    return undefined;
  }
  const staged = new Set(Array.from({ length: count }, (_, n) => n + 1));
  let renamed = value === 0 ? lines : swapRegisters(lines, value, 0);
  const segment = (code: Line[]): Line[] => code.slice(loop.exit, store);
  const headLive = liveness(renamed)[loop.head] ?? 0;
  const crowded = [...staged].filter((r) => mentioned(segment(renamed)).has(r) || (headLive & (1 << r)) !== 0);
  const fresh = freshRegisters(renamed, new Set([...staged, 0]));
  if (crowded.length > fresh.length) {
    return undefined;
  }
  crowded.forEach((register, n) => {
    renamed = renameRegister(renamed, register, fresh[n] ?? register);
  });
  const renamedLive = liveness(renamed);
  if ([...staged].some((r) => ((renamedLive[loop.head] ?? 0) & (1 << r)) !== 0 || mentioned(segment(renamed)).has(r))) {
    return undefined;
  }
  const bodyLength = loop.exit - loop.head;
  const moved = (line: number): number => (line < loop.head ? line : line < loop.exit ? loop.head : line <= store ? line - bodyLength + 3 : line - bodyLength + 4);
  const relocate = (line: Line): Line => (line.target ? { ...line, target: { ...line.target, line: moved(line.target.line) } } : line);
  const spread: MOperand = { k: "x", id: POINTER, table: [0, ...staged] };
  const storeLine = moved(store);
  const result: Line[] = [
    ...renamed.slice(0, loop.head).map(relocate),
    { op: "peek", ops: [spread] },
    { op: "sub", ops: [reg(POINTER), reg(POINTER), num(1)] },
    { op: "bgtz", ops: [reg(POINTER)], target: { line: loop.head, pause: false } },
    ...segment(renamed).map(relocate),
    { op: "push", ops: [spread] },
    { op: "blt", ops: [reg(POINTER), num(count + 1)], target: { line: storeLine, pause: false } },
    ...renamed.slice(store + 1).map(relocate),
  ];
  const region = regionAfter(renamed, store + 1, targeted(renamed));
  if (!region) {
    return result;
  }
  const cells = new Map([0, ...staged].map((r) => [r, r]));
  const forwarded = forwardReads(result, { from: moved(region.from), to: moved(region.to) }, { values: new Map([[POINTER, count + 1]]), cells },
    liveAfter(renamed, renamedLive, region.to));
  return forwarded ?? result;
};

const spOnly = (line: Line): boolean => {
  const [first, second, third] = line.ops;
  const pointer = (o: MOperand | undefined): boolean => o?.k === "r" && o.id === POINTER;
  if (line.target) {
    return !line.target.pause && line.ops.every((o) => pointer(o) || literal(o) !== undefined);
  }
  return pointer(first) && ((line.op === "move" && literal(second) !== undefined)
    || ((line.op === "add" || line.op === "sub") && pointer(second) && literal(third) !== undefined));
};

const pointerWalk = (lines: Line[], from: number, pointer: number | undefined): string[] => {
  const states: string[] = [];
  const machine: Machine = { values: new Map(pointer === undefined ? [] : [[POINTER, pointer]]), cells: new Map() };
  let line = from;
  for (let guard = 0; guard < 8; ++guard) {
    const inst = lines[line];
    if (!inst || !spOnly(inst)) {
      break;
    }
    step(machine, inst);
    const taken = inst.target ? (inst.op === "j" ? true : branchTaken(inst, (o) => evaluate(machine, o))) : false;
    if (taken === undefined) {
      break;
    }
    line = taken && inst.target ? inst.target.line : line + 1;
    const value = machine.values.get(POINTER);
    if (value !== undefined) {
      states.push(`${line}:${value}`);
    }
  }
  return states;
};

const MAX_TICK = 100;

const tickLength = (lines: Line[], from: number, pointer: number): number | undefined => {
  const machine: Machine = { values: new Map([[POINTER, pointer]]), cells: new Map() };
  let line = from;
  for (let count = 1; count <= MAX_TICK; ++count) {
    const inst = lines[line];
    if (!inst) {
      return count;
    }
    if (PAUSES.has(inst.op) || inst.target?.pause) {
      return count;
    }
    if (inst.ops.some((o) => o.k === "x") && inst.op !== "push" && inst.op !== "peek") {
      return undefined;
    }
    step(machine, inst);
    const taken = inst.target ? (inst.op === "j" ? true : branchTaken(inst, (o) => evaluate(machine, o))) : false;
    if (taken === undefined) {
      return undefined;
    }
    line = taken && inst.target ? inst.target.line : line + 1;
  }
  return undefined;
};

const MAX_POINTERS = 64;

const pointerSets = (lines: Line[]): (Set<number> | undefined)[] => {
  const states = new Map<number, Set<number> | undefined>([[0, new Set([0])]]);
  const pending = [0];
  const merge = (line: number, incoming: Set<number> | undefined): void => {
    if (line >= lines.length) {
      return;
    }
    const known = states.has(line);
    const existing = states.get(line);
    if (known && existing === undefined) {
      return;
    }
    const joined = incoming === undefined || existing === undefined && known ? undefined : new Set([...(existing ?? []), ...incoming]);
    if (known && joined && existing && joined.size === existing.size) {
      return;
    }
    states.set(line, joined && joined.size <= MAX_POINTERS ? joined : undefined);
    pending.push(line);
  };
  while (pending.length > 0) {
    const n = pending.pop() ?? 0;
    const line = lines[n];
    const before = states.get(n);
    if (!line) {
      continue;
    }
    const transfer = (pointer: number): number | undefined => {
      const machine: Machine = { values: new Map([[POINTER, pointer]]), cells: new Map() };
      const tracked = !writesOf(line).includes(POINTER) || line.op === "push" || line.op === "pop" || spOnly(line);
      return tracked && step(machine, line) ? machine.values.get(POINTER) : undefined;
    };
    const moved = before === undefined ? undefined : [...before].map(transfer);
    const settled = moved === undefined || moved.some((v) => v === undefined) ? undefined : new Set(moved.flatMap((v) => (v === undefined ? [] : [v])));
    if (!line.target) {
      merge(n + 1, settled);
      continue;
    }
    const decide = (value: number): boolean | undefined =>
      line.op === "j" ? true : branchTaken(line, (o) => (o?.k === "r" && o.id === POINTER ? value : literal(o)));
    const split = (taken: boolean): Set<number> | undefined =>
      settled === undefined ? undefined : [...settled].every((v) => decide(v) !== undefined) ? new Set([...settled].filter((v) => decide(v) === taken)) : settled;
    merge(line.target.line, split(true));
    if (line.op !== "j") {
      merge(n + 1, split(false));
    }
  }
  return lines.map((_, n) => (states.has(n) ? states.get(n) : new Set<number>()));
};

const pointerAt = (lines: Line[], at: number): number | undefined => {
  const values = pointerSets(lines)[at];
  const [only] = values ?? [];
  return values?.size === 1 ? only : undefined;
};

const reenter = (lines: Line[]): Line[] | undefined => {
  const jumps = targeted(lines);
  for (let n = 0; n + 1 < lines.length; ++n) {
    const pause = lines[n];
    const jump = lines[n + 1];
    if (pause?.op !== "yield" || jump?.op !== "j" || jump.target?.line !== 0 || jump.target.pause || (jumps.get(n) ?? []).length > 0 || (jumps.get(n + 1) ?? []).length > 0) {
      continue;
    }
    const pointer = pointerAt(lines, n);
    if (pointer === undefined) {
      continue;
    }
    const restart = new Set(pointerWalk(lines, 0, undefined));
    for (let entry = 1; entry < lines.length; ++entry) {
      const meets = pointerWalk(lines, entry, pointer).some((state) => restart.has(state));
      const length = meets ? tickLength(lines, entry, pointer) : undefined;
      if (length !== undefined && length < MAX_TICK) {
        return removeLines(lines.map((line, m) => (m === n + 1 ? { op: "j", ops: [], target: { line: entry, pause: true } } : line)), new Set([n]));
      }
    }
  }
  return undefined;
};

const PAUSE_CAP = 200;

const sincePause = (lines: Line[]): number[] => {
  const counts = lines.map(() => -1);
  counts[0] = 0;
  const pending = [0];
  while (pending.length > 0) {
    const n = pending.pop() ?? 0;
    const line = lines[n];
    const count = counts[n] ?? 0;
    if (!line) {
      continue;
    }
    const next = PAUSES.has(line.op) ? 0 : Math.min(count + 1, PAUSE_CAP);
    for (const m of successors(lines, n)) {
      const value = line.target?.pause && m === line.target.line ? 0 : next;
      if (value > (counts[m] ?? 0)) {
        counts[m] = value;
        pending.push(m);
      }
    }
  }
  return counts;
};

const DEVICE_WRITES = new Set(["s", "sb", "sbn", "sbs", "ss", "sd", "clr"]);

const quiet = (line: Line): boolean => !line.target && !PAUSES.has(line.op) && !DEVICE_WRITES.has(line.op) && !(line.op === "put" && !ownMemory(line.ops[0]));

const sameOperands = (a: Line, b: Line): boolean =>
  a.op === b.op && a.ops.length === b.ops.length && a.ops.every((o, n) => n === 0 || JSON.stringify(o) === JSON.stringify(b.ops[n]));

const FIXED_PIN = /^d(\d+|b)$/;
const SENTINEL = 18;

const pointerCounters = (lines: Line[]): Line[][] => {
  const used = mentioned(lines);
  if (used.has(POINTER) || lines.some((line) => ["push", "pop", "peek"].includes(line.op))) {
    return [lines];
  }
  const counters = new Set(lines.flatMap((line, n) => (isBranch(line) && (line.target?.line ?? n + 1) <= n ? [registerOf(line.ops[0])] : [])));
  return [lines, ...[...used].filter((r) => r < POINTER && counters.has(r)).map((r) => swapRegisters(lines, r, POINTER))];
};

const firstIteration = (lines: Line[], loop: Loop, spread: number): Line[] | undefined => {
  const body = lines.slice(loop.head, loop.exit);
  const offset = body.findIndex((line) => line.ops.some((o) => registerOf(o) === spread));
  const load = body[offset];
  if (!load || load.op !== "l" || load.ops[1]?.k !== "d" || !FIXED_PIN.test(load.ops[1].text) || load.ops.slice(1).some((o) => registerOf(o) !== undefined)
    || body.slice(0, offset).some((line) => !quiet(line) || line.ops.some((o) => registerOf(o) === spread))
    || !lines.slice(0, loop.head).some((line) => sameOperands(line, load))) {
    return undefined;
  }
  const live = liveness(lines);
  const jumps = targeted(lines);
  const reach = sincePause(lines);
  for (let early = loop.head - 1; early >= 0; --early) {
    const prior = lines[early];
    const captured = registerOf(prior?.ops[0]);
    if (!prior || !quiet(prior) || (early < loop.head - 1 && (jumps.get(early + 1) ?? []).length > 0)) {
      return undefined;
    }
    if (!sameOperands(prior, load) || captured === undefined || captured >= POINTER) {
      continue;
    }
    const between = lines.slice(early + 1, loop.head);
    const elsewhere = lines.some((line, n) => n !== early && (n < loop.head || n >= loop.exit) && line.ops.some((o) => registerOf(o) === captured));
    if (elsewhere || between.some((line) => writesOf(line).includes(captured)) || body.some((line) => writesOf(line).includes(captured))
      || ((live[loop.exit] ?? 0) & (1 << captured)) !== 0 || (reach[early] ?? PAUSE_CAP) + loop.head - early + 1 > MAX_TICK) {
      return undefined;
    }
    const hoisted = [...lines.slice(0, loop.head), load, ...body.filter((_, n) => n !== offset), ...lines.slice(loop.exit)];
    const marked = hoisted.map((line, n) => (n > loop.head && n < loop.exit
      ? { ...line, ops: line.ops.map((o) => (o.k === "r" && o.id === captured ? reg(SENTINEL) : o)) } : line));
    const trimmed = removeLines(marked, new Set([early]));
    const shifted: Loop = { head: loop.head - 1, exit: loop.exit - 1, start: loop.start };
    const trace = traceLoop(trimmed, shifted, spread);
    const [first] = trace?.registers ?? [];
    if (!trace || first === undefined || new Set(trace.registers).size !== trace.registers.length) {
      return undefined;
    }
    const spreadSet = new Set(trace.registers);
    const headLive = liveness(trimmed)[shifted.head] ?? 0;
    const inner = trimmed.slice(shifted.head, shifted.exit);
    const crowded = [...spreadSet].filter((r) => r !== spread && (mentioned(inner).has(r) || (headLive & (1 << r)) !== 0));
    const fresh = freshRegisters(trimmed, spreadSet);
    if (crowded.length > fresh.length) {
      return undefined;
    }
    let renamed = trimmed;
    crowded.forEach((register, n) => {
      renamed = renameRegister(renamed, register, fresh[n] ?? register);
    });
    const renamedLive = liveness(renamed)[shifted.head] ?? 0;
    if ([...spreadSet].some((r) => r !== spread && (renamedLive & (1 << r)) !== 0) || !traceLoop(renamed, shifted, spread)) {
      return undefined;
    }
    const table = [...spreadSet].sort((a, b) => a - b);
    const redefined = renamed.findIndex((line, n) => n > shifted.head && n < shifted.exit && writesOf(line).includes(spread));
    const scratch = table.filter((r) => r !== first).at(-1);
    if (redefined >= 0 && scratch === undefined) {
      return undefined;
    }
    const later = (n: number): boolean => redefined >= 0 && n >= redefined;
    return renamed.map((line, n) => (n >= shifted.head && n < shifted.exit
      ? {
        ...line,
        ops: line.ops.map((o, index) => {
          if (o.k === "r" && o.id === SENTINEL) {
            return reg(first);
          }
          if (o.k !== "r" || o.id !== spread) {
            return o;
          }
          const fresh = later(n) && (n > redefined || (index === 0 && writesOf(line).includes(spread)));
          return fresh ? reg(scratch ?? spread) : { k: "x", id: POINTER, table };
        }),
      }
      : line));
  }
  return undefined;
};

const foldRestart = (lines: Line[], loop: Loop): Line[] | undefined => {
  const jumps = targeted(lines);
  const back = lines[loop.exit];
  const prefix = lines.slice(0, loop.head);
  const definition = prefix.find((line) => !(line.op === "move" && registerOf(line.ops[0]) === POINTER));
  const captured = registerOf(definition?.ops[0]);
  if (loop.start !== 0 || loop.head !== 2 || !definition || captured === undefined || captured >= POINTER || back?.op !== "j" || back.target?.line !== 0 || back.target.pause
    || (jumps.get(0) ?? []).some((from) => from !== loop.exit) || (jumps.get(1) ?? []).length > 0 || (jumps.get(loop.exit) ?? []).length > 0
    || !quiet(definition) || !(writesFirst(definition.op) && (pureOps[definition.op] || (definition.op === "l" && definition.ops[1]?.k === "d" && FIXED_PIN.test(definition.ops[1].text))))
    || definition.ops.slice(1).some((o) => registerOf(o) === POINTER)) {
    return undefined;
  }
  const machine: Machine = { values: new Map([[POINTER, 0]]), cells: new Map() };
  let count = 0;
  for (let iteration = 0; iteration < SPREAD_LIMIT; ++iteration) {
    if (machine.values.get(POINTER) !== iteration) {
      return undefined;
    }
    for (let n = loop.head; n < loop.exit - 1; ++n) {
      const line = lines[n];
      if (!line || !step(machine, line)) {
        return undefined;
      }
    }
    const taken = branchTaken(lines[loop.exit - 1] ?? { op: "", ops: [] }, (o) => evaluate(machine, o));
    if (taken === undefined || machine.values.get(POINTER) !== iteration + 1) {
      return undefined;
    }
    if (!taken) {
      count = iteration + 1;
      break;
    }
  }
  if (count < 2) {
    return undefined;
  }
  const swapped = captured === 0 ? lines : swapRegisters(lines, captured, 0);
  const live = liveness(swapped)[loop.head] ?? 0;
  if (Array.from({ length: count - 1 }, (_, n) => n + 1).some((r) => (live & (1 << r)) !== 0)) {
    return undefined;
  }
  const head = swapped[prefix.indexOf(definition)];
  if (!head) {
    return undefined;
  }
  const table = Array.from({ length: count }, (_, n) => n);
  const result: Line[] = [
    { ...head, ops: [{ k: "x", id: POINTER, table }, ...head.ops.slice(1)] },
    ...swapped.slice(loop.head, loop.exit - 1).map((line) => (line.target ? { ...line, target: { ...line.target, line: line.target.line - 1 } } : line)),
    { op: "mod", ops: [reg(POINTER), reg(POINTER), num(count)] },
    { op: "j", ops: [], target: { line: 0, pause: false } },
    ...swapped.slice(loop.exit + 1).map((line) => (line.target ? { ...line, target: { ...line.target, line: line.target.line - 1 } } : line)),
  ];
  const reach = sincePause(result);
  return result.every((_, n) => (reach[n] ?? 0) < MAX_TICK) ? result : undefined;
};

const CACHE_LIMIT = 4096;
const spreadCache = new Map<string, Line[] | undefined>();

const shortestSpread = (lines: Line[]): Line[] | undefined => {
  const found = loops(lines);
  const live = found.length > 0 ? liveness(lines) : [];
  let best = lines;
  const consider = (candidate: Line[] | undefined): void => {
    const final = candidate ? (reenter(candidate) ?? candidate) : undefined;
    if (final && final.length < best.length) {
      best = final;
    }
  };
  for (const loop of found) {
    consider(stageShift(lines, loop, live));
    consider(foldRestart(lines, loop));
    for (const spread of spreadCandidate(lines, loop, live)) {
      consider(spreadLoop(lines, loop, spread));
      consider(firstIteration(lines, loop, spread));
    }
  }
  for (const swapped of pointerCounters(lines).slice(1)) {
    const swappedLoops = loops(swapped);
    const swappedLive = swappedLoops.length > 0 ? liveness(swapped) : [];
    for (const loop of swappedLoops) {
      for (const spread of spreadCandidate(swapped, loop, swappedLive)) {
        consider(firstIteration(swapped, loop, spread));
      }
    }
  }
  return best === lines ? undefined : best;
};

export const spreadLoops = (code: LInst[]): LInst[] => {
  const lines = flatten(code);
  if (!lines || !plain(lines) || mentioned(lines).has(LINK) || !lines.some((line, n) => isBranch(line) && (line.target?.line ?? n + 1) <= n)) {
    return code;
  }
  const key = `${experimental()}${JSON.stringify(lines)}`;
  if (!spreadCache.has(key)) {
    if (spreadCache.size > CACHE_LIMIT) {
      spreadCache.clear();
    }
    spreadCache.set(key, shortestSpread(lines));
  }
  const best = spreadCache.get(key);
  return best ? unflatten(best) : code;
};
