import type { Func } from "../ir/ir";
import { CompileError } from "../lang/ast";
import { chainLayout, joinPauses, linearize, linkCounters, linkStates, peephole, physicalRegisters, reachableBlocks, render, renderReadable, sharePauses, testFirst } from "./emit";
import { selectInstructions, type Features } from "./isel";
import { pureOps } from "../ic10/semantics";
import { mSuccessors, NAN_SENSITIVE, SPARE, type MFunc, type MInst, type MTerm } from "./mir";
import { rollLoops } from "./loops";
import { shareLoopTails } from "./tails";
import { countInGuard } from "./guards";
import { foldEpilogue } from "./epilogue";
import { reverseCopies, rotateLoop } from "./rotate";
import { foldPhases } from "./phases";
import { linkDispatch } from "./dispatch";
import { spreadLoops } from "./spread";
import { allocateRegisters, tableRegisters } from "./regalloc";

export type Generated = { lines: string[]; chars: number; rolled: boolean };

const removeSelfMoves = (mfunc: MFunc, alloc: Map<number, number>): void => {
  for (const block of mfunc.blocks.values()) {
    block.insts = block.insts.filter((inst) => {
      const [dst, src] = inst.ops;
      return inst.op !== SPARE && !(inst.op === "move" && dst?.k === "r" && src?.k === "r" && alloc.get(dst.id) === alloc.get(src.id));
    });
  }
};

export const better = (a: Generated, b: Generated): boolean => a.lines.length < b.lines.length || (a.lines.length === b.lines.length && a.chars < b.chars);

const sinkMachineYields = (mfunc: MFunc): void => {
  for (const block of mfunc.blocks.values()) {
    const result: MInst[] = [];
    let pending: MInst[] = [];
    for (const inst of block.insts) {
      if (inst.op === "yield") {
        pending.push(inst);
      } else if (pending.length > 0 && (inst.op === "move" || pureOps[inst.op])) {
        result.push(inst);
      } else {
        result.push(...pending, inst);
        pending = [];
      }
    }
    block.insts = [...result, ...pending];
  }
};

const STACK_POINTER = 16;

const zeroInitVariants = (mfunc: MFunc, alloc: Map<number, number>): [MFunc, Map<number, number>][] => {
  const entry = mfunc.blocks.get(mfunc.entry);
  const targeted = [...mfunc.blocks.values()].some((b) => mSuccessors(b.term).includes(mfunc.entry));
  if (!entry || targeted) {
    return [];
  }
  const result: [MFunc, Map<number, number>][] = [];
  const tables = new Set(tableRegisters(mfunc).values());
  const writtenBefore = new Set<number>();
  entry.insts.forEach((inst, index) => {
    const [dst, src] = inst.ops;
    const register = dst?.k === "r" ? alloc.get(dst.id) : undefined;
    if (inst.op === "move" && register !== undefined && !tables.has(register) && src?.k === "n" && src.v === 0 && src.text === undefined && !writtenBefore.has(register)) {
      const swapped = new Map([...alloc].map(([v, r]) => [v, r === register ? STACK_POINTER : r === STACK_POINTER ? register : r]));
      const blocks = new Map([...mfunc.blocks].map(([id, b]) => [id, { ...b, insts: id === entry.id ? b.insts.filter((_, n) => n !== index) : b.insts }]));
      result.push([{ ...mfunc, blocks }, swapped]);
    }
    if (inst.def !== undefined) {
      const written = alloc.get(inst.def);
      if (written !== undefined) {
        writtenBefore.add(written);
      }
    }
  });
  return result;
};

const emit = (mfunc: MFunc, optimize: boolean, preserveYieldOrder: boolean, inOrder: boolean): Generated => {
  if (!preserveYieldOrder) {
    sinkMachineYields(mfunc);
  }
  const reachable = reachableBlocks(mfunc);
  for (const id of [...mfunc.blocks.keys()]) {
    if (!reachable.has(id)) {
      mfunc.blocks.delete(id);
    }
  }
  const alloc = allocateRegisters(mfunc, new Set(), optimize, inOrder);
  removeSelfMoves(mfunc, alloc);
  let best: Generated | undefined;
  const layouts: [MFunc, Map<number, number>][] = [[mfunc, alloc], ...zeroInitVariants(mfunc, alloc)];
  const blocks = [...mfunc.blocks.values()];
  const pausing = blocks.some((block) => block.insts.some((inst) => inst.op === "yield"));
  const ordered = (term: MTerm): boolean => term.k === "branch" && term.invertible && NAN_SENSITIVE.has(term.cond);
  const direct = optimize && pausing && blocks.length <= MAX_DIRECT_BLOCKS && blocks.some((block) => ordered(block.term))
    ? layouts.map(([variant, registers]): [MFunc, Map<number, number>] => [{
      ...variant,
      blocks: new Map([...variant.blocks].map(([id, block]) => [id, ordered(block.term) && block.term.k === "branch" ? { ...block, term: { ...block.term, invertible: false } } : block])),
    }, registers])
    : [];
  for (const [variant, registers] of [...layouts, ...direct]) {
    const [preferred, alternative] = [chainLayout(variant, true), chainLayout(variant, false)];
    for (const order of preferred.join() === alternative.join() ? [preferred] : [preferred, alternative]) {
      const code = peephole(linearize(variant, order), registers);
      const reversed = optimize ? reverseCopies(code, registers) : undefined;
      for (const input of reversed ? [code, reversed] : [code]) {
        const rolled = optimize ? rollLoops(input, registers) : undefined;
        const merged = rolled ? shareLoopTails(rolled) : undefined;
        const guarded = rolled ? countInGuard(merged ?? rolled) : undefined;
        for (const plan of [rolled, ...(merged ? [merged] : []), ...(guarded ? [guarded] : [])]) {
          const shaped = plan ? joinPauses(plan) : physicalRegisters(joinPauses(input), registers);
          const rotated = rotateLoop(shaped);
          const shapes = input === reversed ? [rotated] : [shaped, foldEpilogue(shaped), rotated];
          for (const shape of shapes) {
            if (!shape) {
              continue;
            }
            const ordered = testFirst(sharePauses(shape));
            const linked = spreadLoops(foldPhases(linkStates(linkCounters(ordered))));
            const dispatched = linkDispatch(ordered);
            for (const final of dispatched ? [linked, dispatched] : [linked]) {
              const lines = render(final, new Map());
              const candidate = { lines, rolled: !!rolled, chars: lines.reduce((acc, l) => acc + l.length + 1, 0) };
              if (!best || better(candidate, best)) {
                best = candidate;
              }
            }
          }
        }
      }
    }
  }
  if (!best) {
    throw new Error("no layout produced");
  }
  return best;
};

const UNROLLED_SIZE = 400;
const MAX_DIRECT_BLOCKS = 12;

const attempt = (build: () => Generated): Generated | undefined => {
  try {
    return build();
  } catch (error) {
    if (error instanceof CompileError) {
      return undefined;
    }
    throw error;
  }
};

const emitReadable = (mfunc: MFunc): Generated => {
  const reachable = reachableBlocks(mfunc);
  for (const id of [...mfunc.blocks.keys()]) {
    if (!reachable.has(id)) {
      mfunc.blocks.delete(id);
    }
  }
  const alloc = allocateRegisters(mfunc, new Set(), false, false);
  removeSelfMoves(mfunc, alloc);
  const lines = renderReadable(linearize(mfunc, chainLayout(mfunc, true)), alloc);
  return { lines, rolled: false, chars: lines.reduce((acc, l) => acc + l.length + 1, 0) };
};

export const generate = (func: Func, optimize = true, preserveYieldOrder = false, inOrder = false): Generated => {
  if (!optimize) {
    return emitReadable(selectInstructions(func, false).mfunc);
  }
  const select = (features: Features) => selectInstructions(func, optimize, features);
  const full = select({ ladders: optimize, tables: optimize, lookups: optimize, writes: optimize });
  if (!full.applied.ladders && !full.applied.tables && !full.applied.writes) {
    return emit(full.mfunc, optimize, preserveYieldOrder, inOrder);
  }
  const size = [...func.blocks.values()].reduce((sum, block) => sum + block.insts.length, 0);
  const large = size > UNROLLED_SIZE;
  const rolled = large ? attempt(() => emit(full.mfunc, optimize, preserveYieldOrder, inOrder)) : undefined;
  if (rolled?.rolled) {
    return rolled;
  }
  let best = emit(select({ ladders: false, tables: false, lookups: false }).mfunc, optimize, preserveYieldOrder, inOrder);
  if (large) {
    return rolled && better(rolled, best) ? rolled : best;
  }
  const { ladders, tables, lookups, writes } = full.applied;
  const partial: Features[] = [
    ...(writes && (ladders || tables || lookups) ? [{ ladders, tables, lookups, writes: false }] : []),
    ...(writes && tables ? [{ ladders, tables: false, lookups, writes: true }] : []),
    ...(ladders && tables ? [{ ladders: true, tables: false, lookups: false }, { ladders: false, tables: true, lookups: false }] : []),
    ...(lookups ? [{ ladders: true, tables, lookups: false }] : []),
    ...(lookups && tables ? [{ ladders: true, tables: false, lookups: true }] : []),
    ...(full.applied.detach ? [{ ladders, tables, lookups, writes, detach: true }] : []),
  ];
  const candidates = [...partial.map((features) => () => emit(select(features).mfunc, optimize, preserveYieldOrder, inOrder)), () => emit(full.mfunc, optimize, preserveYieldOrder, inOrder)];
  for (const build of candidates) {
    const candidate = attempt(build);
    if (candidate && better(candidate, best)) {
      best = candidate;
    }
  }
  return best;
};
