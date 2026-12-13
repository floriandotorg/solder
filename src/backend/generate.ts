import type { Func } from "../ir/ir";
import { chainLayout, linearize, peephole, reachableBlocks, render } from "./emit";
import { selectInstructions } from "./isel";
import { pureOps } from "../ic10/semantics";
import { mSuccessors, type MFunc, type MInst } from "./mir";
import { rollLoops } from "./loops";
import { allocateRegisters } from "./regalloc";

export type Generated = { lines: string[]; chars: number; rolled: boolean };

const removeSelfMoves = (mfunc: MFunc, alloc: Map<number, number>): void => {
  for (const block of mfunc.blocks.values()) {
    block.insts = block.insts.filter((inst) => {
      const [dst, src] = inst.ops;
      return !(inst.op === "move" && dst?.k === "r" && src?.k === "r" && alloc.get(dst.id) === alloc.get(src.id));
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
  const writtenBefore = new Set<number>();
  entry.insts.forEach((inst, index) => {
    const [dst, src] = inst.ops;
    const register = dst?.k === "r" ? alloc.get(dst.id) : undefined;
    if (inst.op === "move" && register !== undefined && src?.k === "n" && src.v === 0 && src.text === undefined && !writtenBefore.has(register)) {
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

export const generate = (func: Func, optimize = true, preserveYieldOrder = false, inOrder = false): Generated => {
  const mfunc = selectInstructions(func, optimize);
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
  const variants: [MFunc, Map<number, number>][] = [[mfunc, alloc], ...zeroInitVariants(mfunc, alloc)];
  for (const [variant, registers] of variants) {
    for (const order of [chainLayout(variant, true), chainLayout(variant, false)]) {
      const code = peephole(linearize(variant, order), registers);
      const rolled = optimize ? rollLoops(code, registers) : undefined;
      const lines = rolled ? render(rolled, new Map()) : render(code, registers);
      const candidate = { lines, rolled: !!rolled, chars: lines.reduce((acc, l) => acc + l.length + 1, 0) };
      if (!best || better(candidate, best)) {
        best = candidate;
      }
    }
  }
  if (!best) {
    throw new Error("no layout produced");
  }
  return best;
};
