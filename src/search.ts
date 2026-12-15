import { better, generate, type Generated } from "./backend/generate";
import { game } from "./game";
import { cloneFunc } from "./ir/clone";
import { formatFunc, type Func } from "./ir/ir";
import { CompileError } from "./lang/ast";
import { carryComparison, mergeSignedThresholds, mergeThresholds, reuseBranchConditions, splitConditions, threadKnownBranches } from "./opt/conditions";
import { blendScaledSums, dropDeviceClamps, dropSettledLimits, foldWholeReads } from "./opt/blend";
import { commonSubexpressions, hoistSharedOperations } from "./opt/cse";
import { packCyclicCounters, scaleThresholdCounters } from "./opt/cycles";
import { mergeExclusiveWrites } from "./opt/guards";
import { eliminateDeadCode } from "./opt/dce";
import { booleanVars, foldConstants, shareInvertedSelects } from "./opt/fold";
import {
  distributeYield,
  hoistArm,
  hoistArmCandidates,
  ifConversionCandidates,
  ifConvert,
  rebaseCompares,
  sinkStore,
  sinkYields,
  storeSinkCandidates,
  yieldDistributionCandidates,
  type SpeculationPolicy,
} from "./opt/ifconvert";
import { delayOperations, fuseMemoryPasses, reverseMemoryPasses } from "./opt/memory";
import { guardFilteredAverages } from "./opt/reductions";
import { mergePeriodicOutputs } from "./opt/periodic";
import { simplifyCfg } from "./opt/simplify";
import { superoptimizeFinite } from "./opt/superopt";

export const optimizeIr = (func: Func, preserveIdentities = false): void => {
  for (let round = 0; round < 50; ++round) {
    const changed = [
      simplifyCfg(func),
      foldConstants(func, preserveIdentities),
      shareInvertedSelects(func),
      commonSubexpressions(func),
      eliminateDeadCode(func),
      splitConditions(func, booleanVars(func)),
      threadKnownBranches(func, booleanVars(func)),
      reuseBranchConditions(func, booleanVars(func)),
      sinkYields(func),
      rebaseCompares(func),
      carryComparison(func),
      superoptimizeFinite(func),
      blendScaledSums(func),
      foldWholeReads(func),
      dropDeviceClamps(func),
      dropSettledLimits(func),
    ].some(Boolean);
    if (!changed) {
      return;
    }
  }
};

type Transformation = (func: Func) => boolean;

const MAX_CHAINED_CONVERSIONS = 16;

const convertEverything = (func: Func, policy: SpeculationPolicy): boolean => {
  let converted = 0;
  while (converted < MAX_CHAINED_CONVERSIONS) {
    const [id] = ifConversionCandidates(func, policy);
    if (id === undefined || !ifConvert(func, id, policy)) {
      break;
    }
    optimizeIr(func);
    ++converted;
  }
  return converted > 1;
};

export const transformations = (func: Func, policy: SpeculationPolicy, rolled = false): Transformation[] => {
  const conversions = ifConversionCandidates(func, policy).map((id): Transformation => (f) => ifConvert(f, id, policy));
  const terminal: Transformation[] = [];
  const hoists = hoistArmCandidates(func, policy).map(({ block, side }): Transformation => {
    const apply = (f: Func) => hoistArm(f, block, side);
    const { term } = func.block(block);
    if (term.k === "branch" && func.block(term[side].block).term.k === "jump") {
      terminal.push(apply);
    }
    return apply;
  });
  const blocks = [...func.blocks.values()];
  const compact = blocks.reduce((sum, block) => sum + block.insts.length, 0) <= 400;
  const carried = blocks.some((block) => block.params.length > 0);
  const result = [
    ...(func.blocks.size >= 7 ? [mergeSignedThresholds] : []),
    ...(func.blocks.size >= 4 ? [mergeThresholds] : []),
    ...(func.blocks.size === 3 ? [mergePeriodicOutputs] : []),
    ...([...func.blocks.values()].some((b) => b.term.k === "branch" && b.term.then.block === b.term.else.block) ? [guardFilteredAverages] : []),
    ...conversions,
    ...hoists,
    ...yieldDistributionCandidates(func).map((id): Transformation => (f) => distributeYield(f, id)),
    ...storeSinkCandidates(func).map((id): Transformation => (f) => sinkStore(f, id)),
    hoistSharedOperations,
    ...(compact && carried ? [packCyclicCounters, scaleThresholdCounters] : []),
    ...(compact && func.blocks.size >= 5 ? [mergeExclusiveWrites] : []),
  ];
  if (rolled) {
    result.push(fuseMemoryPasses, reverseMemoryPasses);
    for (const group of [conversions, terminal]) {
      if (group.length > 1) {
        result.push((f) => group.every((apply) => apply(f)));
      }
    }
  }
  return result;
};

export type SearchOptions = { width: number; patience: number; maxDepth: number; maxExplored?: number };

export const beamSearch = (start: Func, policy: SpeculationPolicy, options: SearchOptions): { func: Func; result: Generated; explored: number } => {
  let best = { func: start, result: generate(start) };
  let beam = [best];
  const seen = new Set([formatFunc(start)]);
  let stale = 0;
  let explored = 1;
  const expired = (): boolean => options.maxExplored !== undefined && explored >= options.maxExplored;
  for (let depth = 0; depth < options.maxDepth && !expired(); ++depth) {
    const next: { func: Func; result: Generated }[] = [];
    for (const state of beam) {
      for (const transform of transformations(state.func, policy, state.result.rolled)) {
        if (expired()) {
          break;
        }
        const candidate = cloneFunc(state.func);
        if (!transform(candidate)) {
          continue;
        }
        optimizeIr(candidate);
        const key = formatFunc(candidate);
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        ++explored;
        try {
          next.push({ func: candidate, result: generate(candidate) });
        } catch (error) {
          if (!(error instanceof CompileError)) {
            throw error;
          }
        }
      }
    }
    if (next.length === 0) {
      break;
    }
    next.sort((a, b) => a.result.lines.length - b.result.lines.length || a.result.chars - b.result.chars);
    beam = next.slice(0, options.width);
    const top = beam[0];
    if (top && better(top.result, best.result)) {
      best = top;
      stale = 0;
    } else if (++stale >= options.patience) {
      break;
    }
  }
  for (const origin of [best.func, start]) {
    const candidate = cloneFunc(origin);
    if (expired() || !convertEverything(candidate, policy) || seen.has(formatFunc(candidate))) {
      continue;
    }
    seen.add(formatFunc(candidate));
    ++explored;
    try {
      const result = generate(candidate);
      if (better(result, best.result)) {
        best = { func: candidate, result };
      }
    } catch (error) {
      if (!(error instanceof CompileError)) {
        throw error;
      }
    }
  }
  const delayed = cloneFunc(best.func);
  const combines = best.result.lines.some((line) => line.startsWith("and ") || line.startsWith("or "));
  if (!expired() && combines && best.result.lines.length <= game.limits.lines && delayOperations(delayed) && !seen.has(formatFunc(delayed))) {
    ++explored;
    try {
      const result = generate(delayed);
      if (better(result, best.result)) {
        best = { func: delayed, result };
      }
    } catch (error) {
      if (!(error instanceof CompileError)) {
        throw error;
      }
    }
  }
  return { ...best, explored };
};
