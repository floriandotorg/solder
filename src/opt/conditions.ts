import { instUses, mapInstUses, mapTermUses, predecessors, termUses, type Block, type Edge, type Func, type Inst, type Operand } from "../ir/ir";
import { dominators } from "./dominators";
import { valueSets } from "./fold";

const useCounts = (func: Func): Map<number, number> => {
  const counts = new Map<number, number>();
  for (const block of func.blocks.values()) {
    for (const o of [...block.insts.flatMap(instUses), ...termUses(block.term)]) {
      if (o.k === "v") {
        counts.set(o.id, (counts.get(o.id) ?? 0) + 1);
      }
    }
  }
  return counts;
};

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

const localOnly = (block: Block, counts: Map<number, number>): boolean => {
  const internal = new Map<number, number>();
  for (const o of [...block.insts.flatMap(instUses), ...termUses(block.term)]) {
    if (o.k === "v") {
      internal.set(o.id, (internal.get(o.id) ?? 0) + 1);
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
      if (!localOnly(target, counts)) {
        continue;
      }
      const known = evalCond(local, tt.cond, defs);
      if (known === undefined) {
        continue;
      }
      const chosen = known ? tt.then : tt.else;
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
