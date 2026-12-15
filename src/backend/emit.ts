import type { ReadFact } from "../game";
import { parseGameNumber } from "../ic10/number";
import { pureOps } from "../ic10/semantics";
import { INVERSE, num, mSuccessors, type MFunc, type MOperand } from "./mir";

export const END = -1;

export type Target = { label: number; yieldFirst: boolean };

export type LInst = { op: string; ops: MOperand[]; target?: Target; labels: number[]; invertible?: boolean; fact?: ReadFact };

const REGISTER_NAMES = (index: number): string => (index === 16 ? "sp" : index === 17 ? "ra" : `r${index}`);

const plainDecimal = (text: string): string => {
  const match = /^(-?)(\d)(?:\.(\d+))?e([-+]\d+)$/.exec(text);
  if (!match) {
    return text;
  }
  const [, sign = "", lead = "", rest = "", power = "0"] = match;
  const digits = lead + rest;
  const exponent = Number(power);
  if (exponent < 0) {
    return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;
  }
  return digits.length - 1 <= exponent ? `${sign}${digits}${"0".repeat(exponent - digits.length + 1)}` : `${sign}${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
};

export const formatNumber = (v: number): string => {
  const shortest = shortestNumber(v);
  if (!Number.isFinite(v) || v === 0 || Object.is(parseGameNumber(shortest), v)) {
    return shortest;
  }
  for (const precision of [16, 17, 18]) {
    const plain = plainDecimal(v.toPrecision(precision));
    const text = plain.includes(".") ? plain.replace(/0+$/, "").replace(/\.$/, "") : plain;
    if (Object.is(parseGameNumber(text), v)) {
      return text;
    }
  }
  return shortest;
};

const shortestNumber = (v: number): string => {
  if (Number.isNaN(v)) {
    return "nan";
  }
  if (v === Infinity) {
    return "pinf";
  }
  if (v === -Infinity) {
    return "ninf";
  }
  if (Object.is(v, -0)) {
    return "-0";
  }
  if (Number.isInteger(v) && Math.abs(v) >= 1e15) {
    return BigInt(v).toString();
  }
  const plain = String(v);
  if (!plain.includes("e")) {
    return plain;
  }
  const [digits, exponent] = Math.abs(v).toString().split("e-");
  return `${v < 0 ? "-" : ""}0.${"0".repeat(Number(exponent) - 1)}${digits?.replace(".", "")}`;
};

export const formatOperand = (o: MOperand, alloc: Map<number, number>): string => {
  switch (o.k) {
    case "r":
      return REGISTER_NAMES(alloc.get(o.id) ?? o.id);
    case "n":
      return o.text ?? formatNumber(o.v);
    case "d":
      return o.text;
    case "x":
      return `rr${alloc.get(o.id) ?? o.id}`;
  }
};

const isUnconditional = (inst: LInst | undefined): boolean => inst?.op === "j";

export const linearize = (func: MFunc, order: number[]): LInst[] => {
  const code: LInst[] = [];
  let pendingLabels: number[] = [];
  const push = (inst: Omit<LInst, "labels">): void => {
    code.push({ ...inst, labels: pendingLabels });
    pendingLabels = [];
  };
  order.forEach((id, index) => {
    const block = func.blocks.get(id);
    if (!block) {
      return;
    }
    pendingLabels.push(id);
    for (const inst of block.insts) {
      push({ op: inst.op, ops: inst.ops, ...(inst.fact ? { fact: inst.fact } : {}) });
    }
    const next = order[index + 1];
    const term = block.term;
    if (term.k === "jump") {
      if (term.target !== next) {
        push({ op: "j", ops: [], target: { label: term.target, yieldFirst: false } });
      }
    } else if (term.k === "branch") {
      const { invertible } = term;
      const inverse = invertible ? INVERSE[term.cond] : undefined;
      if (term.else === next) {
        push({ op: `b${term.cond}`, ops: term.ops, target: { label: term.then, yieldFirst: false }, invertible });
      } else if (term.then === next && inverse) {
        push({ op: `b${inverse}`, ops: term.ops, target: { label: term.else, yieldFirst: false }, invertible });
      } else {
        push({ op: `b${term.cond}`, ops: term.ops, target: { label: term.then, yieldFirst: false }, invertible });
        if (term.else !== next) {
          push({ op: "j", ops: [], target: { label: term.else, yieldFirst: false } });
        }
      }
    } else if (next !== undefined) {
      push({ op: "j", ops: [], target: { label: END, yieldFirst: false } });
    }
  });
  if (pendingLabels.length > 0) {
    code.push({ op: "__end", ops: [], labels: pendingLabels });
  }
  return code;
};

const labelPositions = (code: LInst[]): Map<number, number> => {
  const positions = new Map<number, number>();
  code.forEach((inst, n) => {
    for (const l of inst.labels) {
      positions.set(l, n);
    }
  });
  return positions;
};

const realLength = (code: LInst[]): number => code.filter((i) => i.op !== "__end").length;

const resolveLine = (code: LInst[], positions: Map<number, number>, label: number): number => {
  if (label === END) {
    return realLength(code);
  }
  const pos = positions.get(label);
  if (pos === undefined) {
    throw new Error(`label ${label} vanished`);
  }
  return Math.min(pos, realLength(code));
};

let labelCounter = 1_000_000;

const ensureLabel = (code: LInst[], index: number): number => {
  const inst = code[index];
  if (!inst) {
    return END;
  }
  if (inst.op === "__end" && index === code.length - 1 && inst.labels.length === 0) {
    return END;
  }
  const [existing] = inst.labels;
  if (existing !== undefined) {
    return existing;
  }
  const label = ++labelCounter;
  inst.labels.push(label);
  return label;
};

const removeAt = (code: LInst[], index: number): void => {
  const [removed] = code.splice(index, 1);
  if (!removed) {
    return;
  }
  const next = code[index];
  if (next) {
    next.labels.push(...removed.labels);
  } else if (removed.labels.length > 0) {
    code.push({ op: "__end", ops: [], labels: removed.labels });
  }
};

const referenced = (code: LInst[]): Set<number> => new Set(code.flatMap((i) => (i.target ? [i.target.label] : [])));

const targetIndex = (code: LInst[], positions: Map<number, number>, label: number): number => (label === END ? code.length : (positions.get(label) ?? code.length));

const step = (code: LInst[]): boolean => {
  const positions = labelPositions(code);
  for (let n = 0; n < code.length; ++n) {
    const inst = code[n];
    if (!inst?.target) {
      continue;
    }
    const index = targetIndex(code, positions, inst.target.label);
    const destination = code[index];
    if (destination && destination.op === "j" && destination.target && destination !== inst) {
      const next = destination.target;
      const yieldFirst = inst.target.yieldFirst || next.yieldFirst;
      const pausesTwice = inst.target.yieldFirst && next.yieldFirst;
      if (!pausesTwice && (!yieldFirst || resolveLine(code, positions, next.label) >= 1)) {
        if (next.label !== inst.target.label || next.yieldFirst !== inst.target.yieldFirst) {
          inst.target = { label: next.label, yieldFirst };
          return true;
        }
      }
    }
    if (inst.op === "j" && !inst.target.yieldFirst && index === n + 1) {
      removeAt(code, n);
      return true;
    }
    if (inst.op.startsWith("b") && !inst.target.yieldFirst && index === n + 1) {
      removeAt(code, n);
      return true;
    }
  }
  const refs = referenced(code);
  for (let n = 1; n < code.length; ++n) {
    const inst = code[n];
    if (inst && inst.op !== "__end" && isUnconditional(code[n - 1]) && !inst.labels.some((l) => refs.has(l))) {
      removeAt(code, n);
      return true;
    }
  }
  for (let n = 0; n + 2 < code.length; ++n) {
    const branch = code[n];
    const jump = code[n + 1];
    const inverse = branch?.invertible ? INVERSE[branch.op.slice(1)] : undefined;
    if (!branch?.target || !jump?.target || jump.op !== "j" || !branch.op.startsWith("b") || !inverse || jump.labels.some((l) => refs.has(l))) {
      continue;
    }
    if (targetIndex(code, positions, branch.target.label) === n + 2 && !branch.target.yieldFirst) {
      branch.op = `b${inverse}`;
      branch.target = jump.target;
      removeAt(code, n + 1);
      return true;
    }
  }
  for (let n = 0; n < code.length; ++n) {
    const y = code[n];
    if (y?.op !== "yield") {
      continue;
    }
    const afterLabel = ensureLabel(code, n + 1);
    const afterLine = afterLabel === END ? realLength(code) : n + 1;
    let changed = false;
    if (afterLine >= 1) {
      for (const other of code) {
        if (other.target && !other.target.yieldFirst && y.labels.includes(other.target.label)) {
          other.target = { label: afterLabel, yieldFirst: true };
          changed = true;
        }
      }
    }
    const following = code[n + 1];
    const fallthrough = n === 0 || !isUnconditional(code[n - 1]);
    if (following?.op === "j" && following.target && !following.target.yieldFirst && fallthrough) {
      const targetLine = resolveLine(code, labelPositions(code), following.target.label);
      if (targetLine >= 1 && following.target.label !== END) {
        y.op = "j";
        y.target = { label: following.target.label, yieldFirst: true };
        return true;
      }
    }
    if (!fallthrough && n > 0) {
      const stillReferenced = referenced(code);
      if (!y.labels.some((l) => stillReferenced.has(l))) {
        removeAt(code, n);
        return true;
      }
    }
    if (changed) {
      return true;
    }
  }
  return false;
};

const instKey = (inst: LInst | undefined, alloc: Map<number, number>): string | undefined => {
  if (!inst || inst.op === "__end") {
    return undefined;
  }
  const ops = inst.ops.map((o) => formatOperand(o, alloc)).join(" ");
  const target = inst.target ? `@${inst.target.label}${inst.target.yieldFirst ? "y" : ""}` : "";
  return `${inst.op} ${ops} ${target}`;
};

const tailMerge = (code: LInst[], alloc: Map<number, number>): boolean => {
  const refs = referenced(code);
  const positions = labelPositions(code);
  for (let at = 0; at < code.length; ++at) {
    const jump = code[at];
    if (jump?.op !== "j" || !jump.target || jump.labels.some((l) => refs.has(l))) {
      continue;
    }
    const target = jump.target;
    const sameTail: number[] = [];
    code.forEach((candidate, n) => {
      if (n !== at && candidate.op === "j" && candidate.target?.label === target.label && candidate.target.yieldFirst === target.yieldFirst) {
        sameTail.push(n);
      }
    });
    if (!target.yieldFirst && target.label !== END) {
      const landing = positions.get(target.label);
      if (landing !== undefined && landing > 0 && !isUnconditional(code[landing - 1])) {
        sameTail.push(landing);
      }
    }
    for (const end of sameTail) {
      let length = 0;
      for (;;) {
        const removed = code[at - 1 - length];
        const kept = code[end - 1 - length];
        const key = instKey(removed, alloc);
        const overlaps = end - 1 - length >= at - length - 1 && end - 1 - length <= at;
        if (!removed || !kept || key === undefined || key !== instKey(kept, alloc) || removed.op === "j" || removed.target || overlaps) {
          break;
        }
        ++length;
      }
      if (length === 0) {
        continue;
      }
      const keepStart = end - length;
      const label = ensureLabel(code, keepStart);
      for (let n = 1; n < length; ++n) {
        const removed = code[at - length + n];
        const kept = code[keepStart + n];
        if (removed && kept) {
          kept.labels.push(...removed.labels);
          removed.labels = [];
        }
      }
      const first = code[at - length];
      code.splice(at - length, length + 1, { op: "j", ops: [], target: { label, yieldFirst: false }, labels: first ? [...first.labels] : [] });
      return true;
    }
  }
  return false;
};

export const peephole = (input: LInst[], alloc: Map<number, number> = new Map()): LInst[] => {
  const code = input.map((i) => ({ ...i, labels: [...i.labels], target: i.target ? { ...i.target } : undefined }));
  for (let guard = 0; guard < 10000 && (step(code) || tailMerge(code, alloc)); ++guard) {
    continue;
  }
  repairZeroYieldTargets(code);
  return code;
};

const repairZeroYieldTargets = (code: LInst[]): void => {
  const positions = labelPositions(code);
  const broken = code.filter((i) => i.target?.yieldFirst && resolveLine(code, positions, i.target.label) === 0);
  if (broken.length === 0) {
    return;
  }
  const label = ++labelCounter;
  const end = code[code.length - 1]?.op === "__end" ? code.pop() : undefined;
  code.push({ op: "yield", ops: [], labels: [label] }, { op: "j", ops: [], target: { label: broken[0]?.target?.label ?? END, yieldFirst: false }, labels: [] });
  if (end) {
    code.push(end);
  }
  for (const inst of broken) {
    inst.target = { label, yieldFirst: false };
  }
};

const crossesPause = (inst: LInst | undefined): inst is LInst =>
  !!inst && !inst.target && inst.labels.length === 0 && (inst.op === "move" || (inst.op !== "ext" && !!pureOps[inst.op]))
  && inst.ops.every((o) => o.k === "r" || o.k === "n");

const joinPause = (code: LInst[]): LInst[] | undefined => {
  const refs = referenced(code);
  const unreferenced = (inst: LInst): boolean => !inst.labels.some((l) => refs.has(l));
  for (let n = 0; n < code.length; ++n) {
    if (code[n]?.op !== "yield") {
      continue;
    }
    let m = n + 1;
    while (crossesPause(code[m])) {
      ++m;
    }
    const branch = code[m];
    const second = code[m + 1];
    const exit = code[m + 2];
    if (!branch?.target || branch.op === "j" || branch.target.yieldFirst || !unreferenced(branch)
      || second?.op !== "yield" || !unreferenced(second) || exit?.op !== "j" || !exit.target || exit.target.yieldFirst) {
      continue;
    }
    const trampoline = code.findIndex((inst) => inst.op === "j" && !!inst.target?.yieldFirst && exit.labels.includes(inst.target.label));
    if (trampoline < 0) {
      continue;
    }
    const result = code.map((inst) => ({ ...inst, labels: [...inst.labels], target: inst.target ? { ...inst.target } : undefined }));
    const label = ensureLabel(result, trampoline);
    const joined = result[m];
    if (joined?.target) {
      joined.target.yieldFirst = true;
    }
    result[m + 1] = { op: "j", ops: [], target: { label, yieldFirst: true }, labels: [...second.labels] };
    removeAt(result, n);
    const positions = labelPositions(result);
    if (result.every((inst) => !inst.target?.yieldFirst || resolveLine(result, positions, inst.target.label) >= 1)) {
      return result;
    }
  }
  return undefined;
};

export const joinPauses = (input: LInst[]): LInst[] => {
  let code = input;
  for (let guard = 0; guard < 100; ++guard) {
    const joined = joinPause(code);
    if (!joined) {
      break;
    }
    code = joined;
  }
  return code;
};

const STACK_POINTER = 16;
const ORDERINGS: Record<string, (a: number, b: number) => boolean> = {
  lt: (a, b) => a < b,
  gt: (a, b) => a > b,
  le: (a, b) => a <= b,
  ge: (a, b) => a >= b,
  eq: (a, b) => a === b,
  ne: (a, b) => a !== b,
};

const pointerTest = (inst: LInst | undefined): { holds: (pointer: number) => boolean; bound: number } | undefined => {
  if (!inst?.target || !inst.op.startsWith("b") || inst.op.endsWith("al")) {
    return undefined;
  }
  const zero = inst.op.endsWith("z");
  const compare = ORDERINGS[inst.op.slice(1, zero ? -1 : undefined)];
  const [subject, limit] = inst.ops;
  const bound = zero ? 0 : limit?.k === "n" ? limit.v : undefined;
  if (!compare || subject?.k !== "r" || subject.id !== STACK_POINTER || bound === undefined || !Number.isFinite(bound) || inst.ops.length !== (zero ? 1 : 2)) {
    return undefined;
  }
  return { holds: (pointer) => compare(pointer, bound), bound };
};

const countsPointer = (code: LInst[]): boolean => code.every((inst) => {
  const [dst, a, b] = inst.ops;
  if (dst?.k === "x" && inst.ops.length > 1 && (pureOps[inst.op] || inst.op === "move")) {
    return false;
  }
  if (dst?.k !== "r" || dst.id !== STACK_POINTER || inst.target || !(pureOps[inst.op] || ["move", "l", "ls", "lb", "lbn", "lr", "get", "getd", "pop", "peek", "rand"].includes(inst.op))) {
    return true;
  }
  const finite = (o: MOperand | undefined): boolean => o?.k === "n" && Number.isFinite(o.v);
  const self = (o: MOperand | undefined): boolean => o?.k === "r" && o.id === STACK_POINTER;
  return (inst.op === "move" && finite(a)) || ((inst.op === "add" || inst.op === "sub") && ((self(a) && finite(b)) || (inst.op === "add" && finite(a) && self(b))));
});

export const sharePauses = (input: LInst[]): LInst[] => {
  if (!countsPointer(input)) {
    return input;
  }
  const refs = referenced(input);
  const positions = labelPositions(input);
  for (let n = 0; n + 2 < input.length; ++n) {
    const pause = input[n];
    let at = n + 1;
    while (crossesPause(input[at])) {
      ++at;
    }
    const branch = input[at];
    const exit = input[at + 1];
    const loop = pointerTest(branch);
    if (pause?.op !== "yield" || pause.labels.some((l) => refs.has(l)) || !branch?.target || branch.target.yieldFirst || !loop
      || exit?.op !== "j" || !exit.target || exit.target.yieldFirst || resolveLine(input, positions, branch.target.label) < 1) {
      continue;
    }
    const destination = resolveLine(input, positions, exit.target.label);
    const shared = input.findIndex((other, y) => {
      const next = input[y + 1];
      const test = pointerTest(next);
      if (y === n || other.op !== "yield" || !next?.target || next.target.yieldFirst || !test || resolveLine(input, positions, next.target.label) !== destination) {
        return false;
      }
      const samples = [loop.bound, test.bound].flatMap((v) => [v - 1, v - 0.5, v, v + 0.5, v + 1]);
      return [...samples, -1e9, 1e9].every((pointer) => loop.holds(pointer) || test.holds(pointer));
    });
    if (shared < 0) {
      continue;
    }
    const result = input.map((inst) => ({ ...inst, labels: [...inst.labels], target: inst.target ? { ...inst.target } : undefined }));
    const label = ensureLabel(result, shared);
    const joined = result[at];
    const leave = result[at + 1];
    if (!joined?.target || !leave?.target) {
      continue;
    }
    joined.target.yieldFirst = true;
    leave.target = { label, yieldFirst: false };
    removeAt(result, n);
    return sharePauses(result);
  }
  return input;
};

const steadyCounter = (code: LInst[], counter: number): boolean => code.every((inst) => {
  const [dst, a, b] = inst.ops;
  if (dst?.k === "x" && inst.ops.length > 1 && (pureOps[inst.op] || inst.op === "move")) {
    return false;
  }
  if (dst?.k !== "r" || dst.id !== counter || inst.target || !(pureOps[inst.op] || ["move", "l", "ls", "lb", "lbn", "lr", "get", "getd", "pop", "peek", "rand"].includes(inst.op))) {
    return counter !== STACK_POINTER || !["push", "pop", "peek"].includes(inst.op);
  }
  const finite = (o: MOperand | undefined): boolean => o?.k === "n" && Number.isFinite(o.v);
  const self = (o: MOperand | undefined): boolean => o?.k === "r" && o.id === counter;
  return (inst.op === "move" && finite(a)) || (["add", "sub", "mul"].includes(inst.op) && self(a) && finite(b) && (inst.op !== "mul" || (b?.k === "n" && b.v !== 0)));
});

export const testFirst = (input: LInst[]): LInst[] => {
  const refs = referenced(input);
  const positions = labelPositions(input);
  for (let n = 0; n + 2 < input.length; ++n) {
    let at = n + 1;
    while (crossesPause(input[at])) {
      ++at;
    }
    const pause = input[n];
    const branch = input[at];
    const exit = input[at + 1];
    const zero = !!branch?.op.endsWith("z");
    const cond = branch?.op.slice(1, zero ? -1 : undefined) ?? "";
    const inverse = INVERSE[cond];
    const compare = ORDERINGS[inverse ?? ""];
    const [subject, limit] = branch?.ops ?? [];
    const bound = zero ? 0 : limit?.k === "n" ? limit.v : undefined;
    if (pause?.op !== "yield" || pause.labels.some((l) => refs.has(l)) || !branch?.target || branch.target.yieldFirst || !branch.op.startsWith("b") || !inverse || !compare
      || subject?.k !== "r" || bound === undefined || !Number.isFinite(bound) || branch.ops.length !== (zero ? 1 : 2)
      || exit?.op !== "j" || !exit.target || exit.target.yieldFirst || exit.labels.some((l) => refs.has(l)) || branch.labels.some((l) => refs.has(l))) {
      continue;
    }
    const top = resolveLine(input, positions, branch.target.label);
    const start = input[top - 1];
    const [written, value] = start?.ops ?? [];
    if (top < 1 || top > n || start?.op !== "move" || written?.k !== "r" || written.id !== subject.id || value?.k !== "n" || compare(value.v, bound)
      || input[top]?.labels.some((l) => l !== branch.target?.label && refs.has(l)) || !steadyCounter(input, subject.id)) {
      continue;
    }
    const result: LInst[] = input.map((inst) => ({ ...inst, labels: [...inst.labels], ...(inst.target ? { target: { ...inst.target } } : {}) }));
    const check = ++labelCounter;
    const test: LInst = { op: `b${inverse}${zero ? "z" : ""}`, ops: branch.ops, target: { ...exit.target }, labels: [check] };
    result.splice(at, 2, { op: "j", ops: [], target: { label: check, yieldFirst: true }, labels: [] });
    removeAt(result, n);
    result.splice(top, 0, test);
    return testFirst(result);
  }
  return input;
};

const RETURN_ADDRESS = 17;
const LINKING = /^(j|b(lt|gt|le|ge|eq|ne|ltz|gtz|lez|gez|eqz|nez))$/;
const COUNTED: Record<string, (a: number, b: number) => boolean> = {
  blt: (a, b) => a < b,
  bgt: (a, b) => a > b,
  ble: (a, b) => a <= b,
  bge: (a, b) => a >= b,
  bne: (a, b) => a !== b,
};

export const linkCounters = (input: LInst[]): LInst[] => {
  const code = input.map((i) => ({ ...i, labels: [...i.labels], target: i.target ? { ...i.target } : undefined }));
  const mentions = (inst: LInst, id: number): boolean => inst.ops.some((o) => (o.k === "r" && o.id === id) || (o.k === "x" && (o.id === id || o.table.includes(id)))
    || (o.k === "d" && o.text === `dr${id}`));
  if (code.some((inst) => mentions(inst, RETURN_ADDRESS))) {
    return input;
  }
  for (const [at, setup] of code.entries()) {
    const [counter, start] = setup.ops;
    const entries = code.filter((inst) => inst.target && setup.labels.includes(inst.target.label));
    const [entry] = entries;
    if (setup.op !== "move" || counter?.k !== "r" || start?.k !== "n" || start.text !== undefined || at === 0 || code[at - 1]?.op !== "j"
      || entries.length !== 1 || !entry || !LINKING.test(entry.op)) {
      continue;
    }
    const users = code.filter((inst) => inst !== setup && mentions(inst, counter.id));
    const step = users.find((inst) => inst.op === "add");
    const test = users.find((inst) => inst !== step);
    const amount = step?.ops[2];
    const bound = test?.ops[1];
    const holds = COUNTED[test?.op ?? ""];
    const own = (o: MOperand | undefined): boolean => o?.k === "r" && o.id === counter.id;
    if (users.length !== 2 || !step || !test || !holds || !own(step.ops[0]) || !own(step.ops[1]) || amount?.k !== "n" || amount.text !== undefined
      || test.ops.length !== 2 || !own(test.ops[0]) || bound?.k !== "n" || bound.text !== undefined || test === entry) {
      continue;
    }
    const from = code.indexOf(entry);
    const linked = (from > at ? from - 1 : from) + 1;
    const shifted = bound.v + linked - start.v;
    let before = start.v;
    let after = linked;
    let agree = Number.isFinite(shifted);
    for (let n = 0; agree && n < 100000; ++n) {
      before += amount.v;
      after += amount.v;
      agree = holds(before, bound.v) === holds(after, shifted) && after - linked === before - start.v;
      if (!holds(before, bound.v)) {
        break;
      }
    }
    if (!agree || holds(before, bound.v)) {
      continue;
    }
    const link: MOperand = { k: "r", id: RETURN_ADDRESS };
    entry.op = entry.op === "j" ? "jal" : `${entry.op}al`;
    step.ops = [link, link, amount];
    test.ops = [link, { k: "n", v: shifted }];
    removeAt(code, at);
    return code;
  }
  return input;
};

const STATE_TESTS = new Set(["seq", "sne", "beq", "bne"]);
const ZERO_TESTS = new Set(["seqz", "snez", "beqz", "bnez"]);

export const physicalRegisters = (code: LInst[], alloc: Map<number, number>): LInst[] => code.map((inst) => ({
  ...inst,
  labels: [...inst.labels],
  target: inst.target ? { ...inst.target } : undefined,
  ops: inst.ops.map((o): MOperand => (o.k === "r" ? { k: "r", id: alloc.get(o.id) ?? o.id }
    : o.k === "x" ? { k: "x", id: alloc.get(o.id) ?? o.id, table: o.table.map((id) => alloc.get(id) ?? id) } : o)),
}));

export const linkStates = (input: LInst[]): LInst[] => {
  const code = input.map((i) => ({ ...i, labels: [...i.labels], target: i.target ? { ...i.target } : undefined }));
  const uses = (inst: LInst, id: number): boolean => inst.ops.some((o) => (o.k === "r" && o.id === id) || (o.k === "x" && (o.id === id || o.table.includes(id)))
    || (o.k === "d" && o.text === `dr${id}`));
  if (code.some((inst) => uses(inst, RETURN_ADDRESS))) {
    return input;
  }
  const refs = referenced(code);
  for (const [at, setup] of code.entries()) {
    const [state, value] = setup.ops;
    const jump = code[at + 1];
    if (setup.op !== "move" || state?.k !== "r" || state.id === 16 || value?.k !== "n" || value.text !== undefined
      || jump?.op !== "j" || !jump.target || jump.labels.some((l) => refs.has(l))) {
      continue;
    }
    const own = (o: MOperand | undefined): boolean => o?.k === "r" && o.id === state.id;
    const literal = (o: MOperand | undefined): number | undefined => (o?.k === "n" && o.text === undefined ? o.v : undefined);
    const others = code.filter((inst) => inst !== setup && uses(inst, state.id));
    const written: number[] = [];
    const compared: LInst[] = [];
    let truthTested = false;
    const sound = others.every((inst) => {
      const sources = inst.ops.slice(1);
      if (inst.op === "move" && own(inst.ops[0]) && literal(inst.ops[1]) !== undefined && literal(inst.ops[1]) !== value.v) {
        written.push(literal(inst.ops[1]) ?? NaN);
        return true;
      }
      if (pureOps[inst.op]?.boolResult && own(inst.ops[0]) && !sources.some(own)) {
        written.push(0, 1);
        return true;
      }
      const tested = inst.target ? inst.ops : sources;
      if (ZERO_TESTS.has(inst.op) && tested.length === 1 && own(tested[0]) && (inst.target || !own(inst.ops[0]))) {
        truthTested = true;
        return true;
      }
      if (inst.op === "select" && own(inst.ops[1]) && inst.ops.filter(own).length === 1) {
        truthTested = true;
        return true;
      }
      if (STATE_TESTS.has(inst.op) && !(inst.target ? false : own(inst.ops[0])) && tested.length === 2 && own(tested[0]) && literal(tested[1]) !== undefined) {
        compared.push(inst);
        return true;
      }
      return false;
    });
    const linked = at + 1;
    if (!sound || written.includes(linked) || written.includes(value.v) || (truthTested && value.v === 0) || !Number.isFinite(value.v)) {
      continue;
    }
    const link: MOperand = { k: "r", id: RETURN_ADDRESS };
    for (const inst of others) {
      inst.ops = inst.ops.map((o) => (own(o) ? link : o));
    }
    for (const inst of compared) {
      const position = inst.ops.length - 1;
      if (literal(inst.ops[position]) === value.v) {
        inst.ops[position] = { k: "n", v: linked };
      }
    }
    jump.op = "jal";
    removeAt(code, at);
    return code;
  }
  return input;
};

const ZERO_FORMS = new Set(["lt", "gt", "le", "ge", "eq", "ne"]);
const SWAP: Record<string, string> = { lt: "gt", gt: "lt", le: "ge", ge: "le", eq: "eq", ne: "ne" };

const isZero = (o: MOperand | undefined): boolean => o?.k === "n" && o.v === 0 && o.text === undefined;

const zeroForm = (op: string, ops: MOperand[]): { op: string; ops: MOperand[] } => {
  const branch = op.startsWith("b") ? "b" : op.startsWith("s") ? "s" : undefined;
  const cond = branch ? op.slice(1) : "";
  if (!branch || !ZERO_FORMS.has(cond)) {
    return { op, ops };
  }
  const offset = branch === "s" ? 1 : 0;
  const a = ops[offset];
  const b = ops[offset + 1];
  if (isZero(b) && a) {
    return { op: `${branch}${cond}z`, ops: [...ops.slice(0, offset), a, ...ops.slice(offset + 2)] };
  }
  const swapped = SWAP[cond];
  if (isZero(a) && b && swapped) {
    return { op: `${branch}${swapped}z`, ops: [...ops.slice(0, offset), b, ...ops.slice(offset + 2)] };
  }
  return { op, ops };
};

export const render = (code: LInst[], alloc: Map<number, number>): string[] => {
  if (code[0]?.op === "sleep") {
    code = [{ op: "j", ops: [num(1)], labels: [] }, ...code];
  }
  const positions = labelPositions(code);
  return code
    .filter((i) => i.op !== "__end")
    .map((original) => {
      const inst = { ...original, ...zeroForm(original.op, original.ops) };
      const parts = [inst.op, ...inst.ops.map((o) => formatOperand(o, alloc))];
      if (inst.target) {
        const line = resolveLine(code, positions, inst.target.label);
        parts.push(String(inst.target.yieldFirst ? -line : line));
      }
      return parts.join(" ");
    });
};

export const renderReadable = (code: LInst[], alloc: Map<number, number>): string[] => {
  const targets = code.flatMap((inst) => (inst.target ? [inst.target.label] : []));
  if (code.some((inst) => inst.target?.yieldFirst)) {
    throw new Error("readable code keeps every pause as its own instruction");
  }
  const defined = code.flatMap((inst) => inst.labels).filter((label) => targets.includes(label));
  const names = new Map(defined.map((label, n) => [label, n === 0 && code[0]?.labels.includes(label) ? "start" : `step${n + 1}`]));
  const name = (label: number): string => names.get(label) ?? "end";
  const body = code.flatMap((original) => {
    const labels = original.labels.filter((label) => names.has(label)).map((label) => `${name(label)}:`);
    if (original.op === "__end") {
      return labels;
    }
    const inst = { ...original, ...zeroForm(original.op, original.ops) };
    const parts = [inst.op, ...inst.ops.map((o) => formatOperand(o, alloc)), ...(inst.target ? [name(inst.target.label)] : [])];
    return [...labels, parts.join(" ")];
  });
  return targets.some((label) => !names.has(label)) ? [...body, "end:"] : body;
};

export const chainLayout = (func: MFunc, preferElse = true): number[] => {
  const head = new Map<number, number[]>();
  const chainOf = new Map<number, number[]>();
  for (const id of func.blocks.keys()) {
    const chain = [id];
    head.set(id, chain);
    chainOf.set(id, chain);
  }
  const candidates: { from: number; to: number; weight: number }[] = [];
  for (const block of func.blocks.values()) {
    const t = block.term;
    if (t.k === "jump") {
      candidates.push({ from: block.id, to: t.target, weight: 3 });
    } else if (t.k === "branch") {
      candidates.push({ from: block.id, to: preferElse ? t.else : t.then, weight: 2 });
      candidates.push({ from: block.id, to: preferElse ? t.then : t.else, weight: 1 });
    }
  }
  candidates.sort((a, b) => b.weight - a.weight);
  for (const { from, to } of candidates) {
    const a = chainOf.get(from);
    const b = chainOf.get(to);
    if (!a || !b || a === b || a[a.length - 1] !== from || b[0] !== to || to === func.entry) {
      continue;
    }
    a.push(...b);
    for (const id of b) {
      chainOf.set(id, a);
    }
  }
  const chains = [...new Set(chainOf.values())];
  const endsInHalt = (chain: number[]): boolean => func.blocks.get(chain[chain.length - 1] ?? -1)?.term.k === "halt";
  const entryChain = chains.find((c) => c[0] === func.entry) ?? [];
  const rest = chains.filter((c) => c !== entryChain);
  rest.sort((x, y) => Number(endsInHalt(x)) - Number(endsInHalt(y)));
  return [...entryChain, ...rest.flat()];
};

export const reachableBlocks = (func: MFunc): Set<number> => {
  const seen = new Set<number>([func.entry]);
  const work = [func.entry];
  while (work.length > 0) {
    const id = work.pop();
    const block = id === undefined ? undefined : func.blocks.get(id);
    if (!block) {
      continue;
    }
    for (const s of mSuccessors(block.term)) {
      if (!seen.has(s)) {
        seen.add(s);
        work.push(s);
      }
    }
  }
  return seen;
};
