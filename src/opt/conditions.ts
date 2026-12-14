import { instUses, mapInstUses, mapTermUses, predecessors, sameOperand, termEdges, konst, vref, termUses, useCounts, type Block, type Edge, type Func, type Inst, type Operand } from "../ir/ir";
import { dominators } from "./dominators";
import { valueSets } from "./fold";
import { substitute } from "./util";

const definitions = (func: Func): Map<number, { block: Block; inst: Extract<Inst, { k: "op" }> }> => {
  const defs = new Map<number, { block: Block; inst: Extract<Inst, { k: "op" }> }>();
  for (const block of func.blocks.values()) {
    for (const inst of block.insts) {
      if (inst.k === "op") {
        defs.set(inst.dst, { block, inst });
      }
    }
  }
  return defs;
};

export const splitConditions = (func: Func, bools: Set<number>): boolean => {
  let changed = false;
  for (let round = 0; round < 200; ++round) {
    const counts = useCounts(func);
    const defs = definitions(func);
    let progress = false;
    for (const block of [...func.blocks.values()]) {
      const t = block.term;
      if (t.k !== "branch" || t.cond.k !== "v") {
        continue;
      }
      const def = defs.get(t.cond.id);
      if (!def || def.block !== block || (counts.get(t.cond.id) ?? 0) !== 1) {
        continue;
      }
      const { inst } = def;
      const [a, b] = inst.args;
      if (inst.op === "seqz" && a) {
        block.insts = block.insts.filter((i) => i !== inst);
        block.term = { k: "branch", cond: a, then: t.else, else: t.then };
        progress = true;
        break;
      }
      if ((inst.op === "and" || inst.op === "or") && a && b && isBoolOperand(a, bools) && isBoolOperand(b, bools)) {
        block.insts = block.insts.filter((i) => i !== inst);
        const second = func.newBlock();
        second.term = { k: "branch", cond: b, then: cloneEdge(t.then), else: cloneEdge(t.else) };
        moveDefinitionIfLocal(block, second, b, counts);
        block.term =
          inst.op === "and"
            ? { k: "branch", cond: a, then: { block: second.id, args: [] }, else: cloneEdge(t.else) }
            : { k: "branch", cond: a, then: cloneEdge(t.then), else: { block: second.id, args: [] } };
        progress = true;
        break;
      }
    }
    if (!progress) {
      break;
    }
    changed = true;
  }
  return changed;
};

const isBoolOperand = (o: Operand, bools: Set<number>): boolean => (o.k === "c" ? o.v === 0 || o.v === 1 : bools.has(o.id));

const cloneEdge = (edge: Edge): Edge => ({ block: edge.block, args: [...edge.args] });

const moveDefinitionIfLocal = (from: Block, to: Block, operand: Operand, counts: Map<number, number>): void => {
  if (operand.k !== "v" || (counts.get(operand.id) ?? 0) !== 1) {
    return;
  }
  const index = from.insts.findIndex((i) => "dst" in i && i.dst === operand.id && i.k === "op");
  const inst = from.insts[index];
  if (!inst || inst.k !== "op") {
    return;
  }
  const dependsOnLater = inst.args.some((arg) => arg.k === "v" && from.insts.slice(index + 1).some((other) => "dst" in other && other.dst === arg.id));
  if (dependsOnLater) {
    return;
  }
  from.insts.splice(index, 1);
  to.insts.unshift(inst);
};

type Facts = { truth: Map<number, boolean>; eq: Map<number, number>; ne: Map<number, Set<number>> };

const emptyFacts = (): Facts => ({ truth: new Map(), eq: new Map(), ne: new Map() });

const copyFacts = (f: Facts): Facts => ({ truth: new Map(f.truth), eq: new Map(f.eq), ne: new Map([...f.ne].map(([k, v]) => [k, new Set(v)])) });

type Defs = Map<number, { block: Block; inst: Extract<Inst, { k: "op" }> }>;

const addNe = (facts: Facts, id: number, v: number): void => {
  const set = facts.ne.get(id) ?? new Set<number>();
  set.add(v);
  facts.ne.set(id, set);
};

const knownValue = (facts: Facts, o: Operand): number | undefined => (o.k === "c" ? o.v : facts.eq.get(o.id));

const COMPARE_EVAL: Record<string, (a: number, b: number) => boolean> = {
  seq: (a, b) => a === b,
  sne: (a, b) => a !== b,
  slt: (a, b) => a < b,
  sgt: (a, b) => a > b,
  sle: (a, b) => a <= b,
  sge: (a, b) => a >= b,
};

let currentSets: Map<number, Set<number> | null> = new Map();

const candidates = (facts: Facts, id: number): Set<number> | undefined => {
  const eq = facts.eq.get(id);
  if (eq !== undefined) {
    return new Set([eq]);
  }
  const set = currentSets.get(id);
  if (!set) {
    return undefined;
  }
  const excluded = facts.ne.get(id) ?? new Set<number>();
  return new Set([...set].filter((v) => !excluded.has(v)));
};

const evalCond = (facts: Facts, cond: Operand, defs: Defs, depth = 0): boolean | undefined => {
  if (cond.k === "c") {
    return cond.v !== 0;
  }
  const truth = facts.truth.get(cond.id);
  if (truth !== undefined) {
    return truth;
  }
  const eq = facts.eq.get(cond.id);
  if (eq !== undefined) {
    return eq !== 0;
  }
  if (facts.ne.get(cond.id)?.has(0)) {
    return true;
  }
  const own = candidates(facts, cond.id);
  if (own && own.size > 0 && (![...own].includes(0) || [...own].every((v) => v === 0))) {
    return ![...own].includes(0);
  }
  const def = defs.get(cond.id)?.inst;
  if (!def || depth > 4) {
    return undefined;
  }
  const [a, b] = def.args;
  if ((def.op === "seqz" || def.op === "snez") && a) {
    const inner = evalCond(facts, a, defs, depth + 1);
    return inner === undefined ? undefined : def.op === "seqz" ? !inner : inner;
  }
  const compare = COMPARE_EVAL[def.op];
  if (compare && a && b) {
    const x = knownValue(facts, a);
    const y = knownValue(facts, b);
    if (x !== undefined && y !== undefined) {
      return compare(x, y);
    }
    if ((def.op === "seq" || def.op === "sne") && a.k === "v" && b.k === "c") {
      if (facts.ne.get(a.id)?.has(b.v)) {
        return def.op === "sne";
      }
      const possible = candidates(facts, a.id);
      if (possible && possible.size > 0) {
        if (!possible.has(b.v)) {
          return def.op === "sne";
        }
        if (possible.size === 1) {
          return def.op === "seq";
        }
      }
    }
  }
  if ((def.op === "and" || def.op === "or") && a && b) {
    const x = evalCond(facts, a, defs, depth + 1);
    const y = evalCond(facts, b, defs, depth + 1);
    if (def.op === "and") {
      return x === false || y === false ? false : x === true && y === true ? true : undefined;
    }
    return x === true || y === true ? true : x === false && y === false ? false : undefined;
  }
  return undefined;
};

const deriveFacts = (facts: Facts, cond: Operand, value: boolean, defs: Defs, bools: Set<number>): void => {
  if (cond.k !== "v" || facts.truth.has(cond.id)) {
    return;
  }
  facts.truth.set(cond.id, value);
  if (bools.has(cond.id)) {
    facts.eq.set(cond.id, value ? 1 : 0);
  } else if (value) {
    addNe(facts, cond.id, 0);
  } else {
    facts.eq.set(cond.id, 0);
  }
  const def = defs.get(cond.id)?.inst;
  if (!def) {
    return;
  }
  const [a, b] = def.args;
  if (def.op === "seqz" && a) {
    if (isBoolOperand(a, bools)) {
      deriveFacts(facts, a, !value, defs, bools);
    } else if (a.k === "v") {
      if (value) {
        facts.eq.set(a.id, 0);
      } else {
        addNe(facts, a.id, 0);
      }
    }
  } else if ((def.op === "seq" || def.op === "sne") && a?.k === "v" && b?.k === "c") {
    const equal = def.op === "seq" ? value : !value;
    if (equal) {
      facts.eq.set(a.id, b.v);
    } else {
      addNe(facts, a.id, b.v);
    }
  } else if (def.op === "and" && value && a && b) {
    deriveFacts(facts, a, true, defs, bools);
    deriveFacts(facts, b, true, defs, bools);
  } else if (def.op === "or" && !value && a && b) {
    deriveFacts(facts, a, false, defs, bools);
    deriveFacts(facts, b, false, defs, bools);
  }
};

const localOnly = (block: Block, counts: Map<number, number>, exclusive?: Block): boolean => {
  const internal = new Map<number, number>();
  for (const owner of exclusive ? [block, exclusive] : [block]) {
    for (const o of [...owner.insts.flatMap(instUses), ...termUses(owner.term)]) {
      if (o.k === "v") {
        internal.set(o.id, (internal.get(o.id) ?? 0) + 1);
      }
    }
  }
  const local = (id: number): boolean => (counts.get(id) ?? 0) === (internal.get(id) ?? 0);
  return block.insts.every((i) => i.k === "op" && local(i.dst)) && block.params.every(local);
};

export const threadKnownBranches = (func: Func, bools: Set<number>): boolean => {
  currentSets = valueSets(func);
  const counts = useCounts(func);
  const dom = dominators(func);
  const preds = predecessors(func);
  const defs = definitions(func);
  const factsAtEntry = new Map<number, Facts>();
  const walk = (id: number, inherited: Facts): void => {
    const facts = copyFacts(inherited);
    const blockPreds = preds.get(id) ?? [];
    const [onlyPred] = blockPreds;
    if (blockPreds.length === 1 && onlyPred !== undefined) {
      const pt = func.block(onlyPred).term;
      if (pt.k === "branch" && pt.then.block !== pt.else.block) {
        deriveFacts(facts, pt.cond, pt.then.block === id, defs, bools);
      }
    }
    factsAtEntry.set(id, facts);
    for (const child of dom.children.get(id) ?? []) {
      walk(child, facts);
    }
  };
  walk(func.entry, emptyFacts());
  let changed = false;
  for (const block of func.blocks.values()) {
    const facts = factsAtEntry.get(block.id);
    if (!facts || facts.eq.size === 0) {
      continue;
    }
    const replace = (o: Operand): Operand => {
      if (o.k !== "v") {
        return o;
      }
      const v = facts.eq.get(o.id);
      if (v === undefined) {
        return o;
      }
      changed = true;
      return { k: "c", v };
    };
    block.insts = block.insts.map((inst) => mapInstUses(inst, replace));
    block.term = mapTermUses(block.term, replace);
  }
  for (const block of func.blocks.values()) {
    const t = block.term;
    if (t.k !== "branch" || t.cond.k !== "v") {
      continue;
    }
    const known = evalCond(factsAtEntry.get(block.id) ?? emptyFacts(), t.cond, defs);
    if (known !== undefined) {
      block.term = { k: "jump", edge: known ? t.then : t.else };
      changed = true;
    }
  }
  for (const block of func.blocks.values()) {
    const t = block.term;
    const edges: { edge: Edge; facts: Facts }[] = [];
    const base = factsAtEntry.get(block.id) ?? emptyFacts();
    if (t.k === "jump") {
      edges.push({ edge: t.edge, facts: base });
    } else if (t.k === "branch") {
      const thenFacts = copyFacts(base);
      const elseFacts = copyFacts(base);
      deriveFacts(thenFacts, t.cond, true, defs, bools);
      deriveFacts(elseFacts, t.cond, false, defs, bools);
      edges.push({ edge: t.then, facts: thenFacts }, { edge: t.else, facts: elseFacts });
    }
    for (const { edge, facts } of edges) {
      const target = func.blocks.get(edge.block);
      const tt = target?.term;
      if (!target || tt?.k !== "branch" || target.id === block.id) {
        continue;
      }
      const local = copyFacts(facts);
      target.params.forEach((p, n) => {
        const arg = edge.args[n];
        const v = arg ? knownValue(facts, arg) : undefined;
        if (v !== undefined) {
          local.eq.set(p, v);
          local.truth.set(p, v !== 0);
        } else if (arg?.k === "v") {
          const truth = facts.truth.get(arg.id);
          if (truth !== undefined) {
            local.truth.set(p, truth);
          }
          for (const x of facts.ne.get(arg.id) ?? []) {
            addNe(local, p, x);
          }
        }
      });
      const known = evalCond(local, tt.cond, defs);
      if (known === undefined) {
        continue;
      }
      const chosen = known ? tt.then : tt.else;
      const other = known ? tt.else : tt.then;
      const incoming = preds.get(other.block);
      const exclusive = other.block !== chosen.block && other.block !== func.entry && incoming?.length === 1 && incoming[0] === target.id
        ? func.block(other.block) : undefined;
      if (!localOnly(target, counts, exclusive)) {
        continue;
      }
      if (chosen.args.some((o) => o.k === "v" && defs.get(o.id)?.block === target)) {
        continue;
      }
      const mapping = new Map<number, Operand>();
      target.params.forEach((p, n) => {
        const arg = edge.args[n];
        if (arg) {
          mapping.set(p, arg);
        }
      });
      edge.block = chosen.block;
      edge.args = chosen.args.map((a) => (a.k === "v" ? (mapping.get(a.id) ?? a) : a));
      changed = true;
    }
  }
  return changed;
};

const sameDestination = (a: Edge, b: Edge) => a.block === b.block && a.args.length === b.args.length
  && a.args.every((arg, n) => {
    const other = b.args[n];
    return other && sameOperand(arg, other);
  });

export const mergeThresholds = (func: Func): boolean => {
  const preds = predecessors(func);
  for (const block of func.blocks.values()) {
    const t = block.term;
    const first = block.insts.at(-1);
    if (t.k !== "branch" || first?.k !== "op" || t.cond.k !== "v" || first.dst !== t.cond.id
      || !["slt", "sle", "sgt", "sge"].includes(first.op)) {
      continue;
    }
    const guard = func.block(t.else.block);
    const gate = guard.term;
    if (guard.id === func.entry || gate.k !== "branch" || guard.params.length || preds.get(guard.id)?.length !== 1
      || !guard.insts.every((i) => i.k === "op" && ["seq", "sne", "seqz", "snez"].includes(i.op))) {
      continue;
    }
    const next = func.block(gate.then.block);
    const second = next.insts[0];
    if (next.id === func.entry || next.id === block.id || next.params.length || preds.get(next.id)?.length !== 1 || next.insts.length !== 1
      || second?.k !== "op" || second.op !== first.op || next.term.k !== "branch"
      || next.term.cond.k !== "v" || next.term.cond.id !== second.dst
      || !sameDestination(t.then, next.term.then) || !sameDestination(gate.else, next.term.else)) {
      continue;
    }
    const [x, a] = first.args;
    const [y, b] = second.args;
    if (!x || !y || !sameOperand(x, y) || a?.k !== "c" || b?.k !== "c") {
      continue;
    }
    const limit = first.op === "slt" || first.op === "sle" ? Math.max(a.v, b.v) : Math.min(a.v, b.v);
    if (Number.isNaN(limit)) {
      continue;
    }
    const threshold = func.newVar();
    const test = func.newVar();
    block.insts.push(...guard.insts, second,
      { k: "op", op: "select", dst: threshold, args: [gate.cond, { k: "c", v: limit }, a] },
      { k: "op", op: first.op, dst: test, args: [x, vref(threshold)] });
    block.term = { k: "branch", cond: vref(test), then: t.then, else: gate.else };
    func.blocks.delete(guard.id);
    func.blocks.delete(next.id);
    return true;
  }
  return false;
};

export const carryComparison = (func: Func): boolean => {
  const counts = useCounts(func);
  for (const header of func.blocks.values()) {
    for (const [n, param] of header.params.entries()) {
      if (counts.get(param) !== 1) {
        continue;
      }
      const test = header.insts.find((i) => i.k === "op" && i.op === "seq" && i.args[0]?.k === "v" && i.args[0].id === param);
      if (test?.k !== "op" || test.args[1]?.k !== "c") {
        continue;
      }
      const expected = test.args[1];
      const incoming: [Edge, Operand | undefined][] = [];
      for (const block of func.blocks.values()) {
        for (const edge of termEdges(block.term)) {
          if (edge.block !== header.id) {
            continue;
          }
          const arg = edge.args[n];
          if (arg?.k === "c") {
            incoming.push([edge, konst(Number(arg.v === expected.v))]);
          } else {
            const match = block.insts.find((i) => i.k === "op" && i.op === "seq" && i.args[0] && i.args[1]
              && arg && sameOperand(i.args[0], arg) && sameOperand(i.args[1], expected));
            incoming.push([edge, match?.k === "op" ? vref(match.dst) : undefined]);
          }
        }
      }
      if (!incoming.length || incoming.some(([, value]) => !value)) {
        continue;
      }
      for (const [edge, value] of incoming) {
        if (value) {
          edge.args[n] = value;
        }
      }
      test.op = "move";
      test.args = [vref(param)];
      return true;
    }
  }
  return false;
};

export const mergeSignedThresholds = (func: Func): boolean => {
  const counts = useCounts(func);
  const comparison = (edge: Edge, op: string) => {
    const block = func.block(edge.block);
    const test = block.insts[0];
    const branch = block.term;
    if (block.params.length || block.insts.length !== 1 || test?.k !== "op" || test.op !== op
      || branch.k !== "branch" || branch.cond.k !== "v" || branch.cond.id !== test.dst || counts.get(test.dst) !== 1) {
      return undefined;
    }
    const [value, bound] = test.args;
    if (value?.k !== "v" || bound?.k !== "c" || !Number.isFinite(bound.v)) {
      return undefined;
    }
    return { value, bound, ...branch };
  };
  for (const block of func.blocks.values()) {
    const branch = block.term;
    if (branch.k !== "branch" || branch.cond.k !== "v") {
      continue;
    }
    const state = branch.cond;
    const active = comparison(branch.then, "seq");
    const cold = comparison(branch.else, "slt");
    if (active?.value.id !== state.id || active.bound.v !== -1 || !cold) {
      continue;
    }
    const hot = comparison(cold.else, "sgt");
    const warm = comparison(active.then, "sge");
    const cool = comparison(active.else, "sle");
    if (!hot || !warm || !cool || cold.bound.v > hot.bound.v
      || [hot, warm, cool].some((test) => test.value.id !== cold.value.id)) {
      continue;
    }
    const join = cold.then.block;
    const returns = (edge: Edge, value: number) => edge.block === join && edge.args.length === 1
      && edge.args[0]?.k === "c" && edge.args[0].v === value;
    if (!returns(cold.then, -1) || !returns(hot.then, 1) || !returns(hot.else, 0)
      || !returns(warm.then, 0) || !returns(warm.else, -1) || !returns(cool.then, 0) || !returns(cool.else, 1)) {
      continue;
    }
    const domain = valueSets(func).get(state.id);
    if (!domain?.size || [...domain].some((v) => ![-1, 0, 1].includes(v))) {
      continue;
    }
    const emit = (op: string, ...args: Operand[]) => {
      const dst = func.newVar();
      block.insts.push({ k: "op", op, dst, args });
      return vref(dst);
    };
    const lower = emit("select", state, warm.bound, cold.bound);
    const upper = emit("select", state, cool.bound, hot.bound);
    const above = emit("sge", cold.value, lower);
    const below = emit("sle", cold.value, upper);
    const positive = emit("sne", state, below);
    const nonpositive = emit("sub", above, positive);
    const next = emit("lerp", nonpositive, positive, state);
    block.term = { k: "jump", edge: { block: join, args: [next] } };
    return true;
  }
  return false;
};

export const reuseBranchConditions = (func: Func, bools: Set<number>): boolean => {
  const preds = predecessors(func);
  const edgeFacts = (from: number, to: number): Map<number, number> => {
    const known = new Map<number, number>();
    let block = from;
    let child = to;
    for (let n = 0; n < 64; ++n) {
      const { term } = func.block(block);
      if (term.k === "branch" && term.cond.k === "v" && bools.has(term.cond.id) && term.then.block !== term.else.block && !known.has(term.cond.id)) {
        known.set(term.cond.id, Number(term.then.block === child));
      }
      const [above, ...others] = preds.get(block) ?? [];
      if (above === undefined || others.length || block === func.entry) {
        break;
      }
      child = block;
      block = above;
    }
    return known;
  };
  for (const join of func.blocks.values()) {
    if (!join.params.length || join.id === func.entry) {
      continue;
    }
    const incoming = [...func.blocks.values()].flatMap((block) =>
      termEdges(block.term).filter((edge) => edge.block === join.id).map((edge) => ({ edge, facts: edgeFacts(block.id, join.id) })));
    for (const [index, param] of join.params.entries()) {
      const values = incoming.map(({ edge }) => edge.args[index]);
      if (incoming.length < 2 || values.some((v) => v?.k !== "c" || (v.v !== 0 && v.v !== 1)) || new Set(values.map((v) => v?.k === "c" && v.v)).size < 2) {
        continue;
      }
      const local = new Set([...join.params, ...join.insts.flatMap((i) => ("dst" in i ? [i.dst] : []))]);
      const condition = [...(incoming[0]?.facts.keys() ?? [])].find((id) =>
        !local.has(id) && incoming.every(({ edge, facts }) => {
          const arg = edge.args[index];
          return arg?.k === "c" && facts.get(id) === arg.v;
        }));
      if (condition === undefined) {
        continue;
      }
      join.params.splice(index, 1);
      for (const { edge } of incoming) {
        edge.args.splice(index, 1);
      }
      substitute(func, new Map([[param, vref(condition)]]));
      return true;
    }
  }
  return false;
};
