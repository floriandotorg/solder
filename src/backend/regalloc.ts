import { CompileError } from "../lang/ast";
import { instUsesRegs, mSuccessors, termUsesRegs, type MFunc, type MInst, type MOperand } from "./mir";

export const REGISTER_COUNT = 18;

export type Liveness = { liveIn: Map<number, Set<number>>; liveOut: Map<number, Set<number>> };

export const liveness = (func: MFunc): Liveness => {
  const liveIn = new Map<number, Set<number>>();
  const liveOut = new Map<number, Set<number>>();
  const gen = new Map<number, Set<number>>();
  const kill = new Map<number, Set<number>>();
  for (const block of func.blocks.values()) {
    const g = new Set<number>();
    const k = new Set<number>();
    for (const inst of block.insts) {
      for (const u of instUsesRegs(inst)) {
        if (!k.has(u)) {
          g.add(u);
        }
      }
      if (inst.def !== undefined) {
        k.add(inst.def);
      }
    }
    for (const u of termUsesRegs(block.term)) {
      if (!k.has(u)) {
        g.add(u);
      }
    }
    gen.set(block.id, g);
    kill.set(block.id, k);
    liveIn.set(block.id, new Set());
    liveOut.set(block.id, new Set());
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const block of [...func.blocks.values()].reverse()) {
      const out = new Set<number>();
      for (const s of mSuccessors(block.term)) {
        for (const v of liveIn.get(s) ?? []) {
          out.add(v);
        }
      }
      const inSet = new Set(gen.get(block.id));
      for (const v of out) {
        if (!kill.get(block.id)?.has(v)) {
          inSet.add(v);
        }
      }
      if (inSet.size !== liveIn.get(block.id)?.size || out.size !== liveOut.get(block.id)?.size) {
        changed = true;
      }
      liveIn.set(block.id, inSet);
      liveOut.set(block.id, out);
    }
  }
  return { liveIn, liveOut };
};

export type Interference = Map<number, Set<number>>;

const isRegMove = (inst: MInst): inst is MInst & { ops: [MOperand, { k: "r"; id: number }] } => inst.op === "move" && inst.ops[1]?.k === "r";

export const interference = (func: MFunc, live: Liveness): Interference => {
  const graph: Interference = new Map();
  const node = (v: number): Set<number> => {
    let set = graph.get(v);
    if (!set) {
      set = new Set();
      graph.set(v, set);
    }
    return set;
  };
  const edge = (a: number, b: number): void => {
    if (a !== b) {
      node(a).add(b);
      node(b).add(a);
    }
  };
  for (const block of func.blocks.values()) {
    const current = new Set(live.liveOut.get(block.id));
    for (const u of termUsesRegs(block.term)) {
      current.add(u);
      node(u);
    }
    for (let n = block.insts.length - 1; n >= 0; --n) {
      const inst = block.insts[n];
      if (!inst) {
        continue;
      }
      if (inst.def !== undefined) {
        node(inst.def);
        const source = isRegMove(inst) ? inst.ops[1].id : undefined;
        for (const l of current) {
          if (l !== source) {
            edge(inst.def, l);
          }
        }
        current.delete(inst.def);
      }
      for (const u of instUsesRegs(inst)) {
        current.add(u);
        node(u);
      }
    }
  }
  return graph;
};

export type Allocation = Map<number, number>;

export const allocateRegisters = (func: MFunc, preferZero: Set<number> = new Set(), alignRepeated = false, inOrder = false): Allocation => {
  const live = liveness(func);
  const graph = interference(func, live);
  const parent = new Map<number, number>();
  const find = (v: number): number => {
    let root = v;
    while (parent.has(root)) {
      root = parent.get(root) ?? root;
    }
    return root;
  };
  const merged = new Map<number, Set<number>>();
  const neighbors = (root: number): Set<number> => {
    const set = new Set<number>();
    for (const member of merged.get(root) ?? [root]) {
      for (const n of graph.get(member) ?? []) {
        set.add(find(n));
      }
    }
    return set;
  };
  const moves: [number, number][] = [];
  for (const block of func.blocks.values()) {
    for (const inst of block.insts) {
      if (isRegMove(inst) && inst.def !== undefined) {
        moves.push([inst.def, inst.ops[1].id]);
      }
    }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const [a, b] of moves) {
      const ra = find(a);
      const rb = find(b);
      if (ra === rb || neighbors(ra).has(rb)) {
        continue;
      }
      parent.set(rb, ra);
      merged.set(ra, new Set([...(merged.get(ra) ?? [ra]), ...(merged.get(rb) ?? [rb])]));
      merged.delete(rb);
      changed = true;
    }
  }
  const roots = [...new Set([...graph.keys()].map(find))];
  if (inOrder) {
    const rank = new Map<number, number>();
    for (const block of func.blocks.values()) {
      for (const inst of block.insts) {
        if (inst.op !== "move" && inst.def !== undefined && !rank.has(find(inst.def))) {
          rank.set(find(inst.def), rank.size);
        }
      }
    }
    roots.sort((x, y) => (rank.get(x) ?? rank.size) - (rank.get(y) ?? rank.size));
  } else {
    roots.sort((x, y) => neighbors(y).size - neighbors(x).size);
  }
  const color = new Map<number, number>();
  const zeroPreferred = roots.find((r) => [...(merged.get(r) ?? [r])].some((m) => preferZero.has(m)));
  const order = zeroPreferred === undefined ? roots : [zeroPreferred, ...roots.filter((r) => r !== zeroPreferred)];
  for (const root of order) {
    const taken = new Set([...neighbors(root)].map((n) => color.get(n)).filter((c): c is number => c !== undefined));
    const preferred = root === zeroPreferred ? [16, ...range(REGISTER_COUNT)] : range(REGISTER_COUNT);
    const choice = preferred.find((c) => !taken.has(c));
    if (choice === undefined) {
      throw new CompileError(`program needs more than ${REGISTER_COUNT} values alive at the same time; split long expressions or reduce state`);
    }
    color.set(root, choice);
  }
  if (alignRepeated && !inOrder) {
    for (const block of func.blocks.values()) {
      const previous = new Map<string, number>();
      for (const inst of block.insts) {
        if (inst.def === undefined || (inst.op !== "l" && !inst.ops.slice(1).some((o) => o.k === "r"))) {
          continue;
        }
        const root = find(inst.def);
        const inputs = inst.ops.slice(1).map((o) => o.k === "r" ? color.get(find(o.id)) : o.k);
        const key = inst.op === "l" ? JSON.stringify(inst.ops.slice(1)) : `${inst.op}/${inputs.join("/")}`;
        const earlier = previous.get(key);
        previous.set(key, root);
        const preferred = earlier === undefined ? undefined : color.get(earlier);
        if (preferred !== undefined && root !== zeroPreferred && !merged.has(root) && ![...neighbors(root)].some((r) => color.get(r) === preferred)) {
          color.set(root, preferred);
        }
      }
    }
  }
  const allocation: Allocation = new Map();
  for (const v of graph.keys()) {
    allocation.set(v, color.get(find(v)) ?? 0);
  }
  return allocation;
};

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
