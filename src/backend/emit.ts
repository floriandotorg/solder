import { INVERSE, num, mSuccessors, type MFunc, type MOperand } from "./mir";

export const END = -1;

export type Target = { label: number; yieldFirst: boolean };

export type LInst = { op: string; ops: MOperand[]; target?: Target; labels: number[]; invertible?: boolean };

const REGISTER_NAMES = (index: number): string => (index === 16 ? "sp" : index === 17 ? "ra" : `r${index}`);

export const formatNumber = (v: number): string => {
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
      push({ op: inst.op, ops: inst.ops });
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
