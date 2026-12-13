# Assembly size arena

Run `bun run arena` from the repository root. Add `--show` to print the generated IC10. The arena uses the default compiler and counts the physical lines of each emitted program. The score is the sum of those counts, so a line saved has the same value in every program.

The default baseline in `baseline-v4.json` was recorded with the default compiler at `b28bc03`. It includes all 33 previous programs and 19 programs in `sequences/`. These stress long timed control sequences, data logging, scaling, bit masks and nonlinear ramps. All 52 baseline programs fit on a chip and passed simulation before optimization.

| Change | Lines | Saved this iteration | Total reduction |
| --- | ---: | ---: | ---: |
| Baseline | 2,633 | 0 | 0% |
| Loops across sleeps | 1,854 | 779 | 29.59% |
| Exact fractional steps | 1,155 | 699 | 56.13% |
| Power-of-two multipliers | 942 | 213 | 64.22% |
| Changing strides for quadratic sequences | 660 | 282 | 74.93% |
| Earlier pushes and counter reuse | 655 | 5 | 75.12% |

The previous programs went from 448 to 446 lines. Smoothing and playback each saved one line. The sequences went from 2,185 to 209. Long unrolled sequences account for most of the baseline lines, so these savings are specific to this workload mix.

Each run checks source hashes, chip limits and execution against the unoptimized IR interpreter. Four deterministic seeds drive 600 ticks per program. The arena compares the sequence of device value changes, final device values, slots, sleep state and stack memory after each tick. It rejects execution errors, halted chips in continuous programs and chips that exhaust the instruction budget without pausing or halting. This samples behavior in the simulator. It cannot cover all inputs or game interactions.

A validation failure or an aggregate saving below 70% (30% for historical arenas) exits nonzero. To measure a new corpus, keep a copy of the old baseline and run `bun run arena --record` with the original compiler and no baseline file present. Recording refuses to overwrite a file. Use `bun run bench` for the separate hand-written reference comparison.

## Version 3

Run `bun run arena --v3` to compare the previous 33 programs against their historical baseline.

The baseline in `baseline-v3.json` was recorded with the default compiler at `ca2fc80` before the first optimization. It includes the previous 25 programs and eight programs in `workloads/` for pressure forecasting, temperature regulation, flag decoding, paged memory, timed sampling and playback, pump calibration, a beacon and an alarm.

| Change | Lines | Saved this iteration | Total reduction |
| --- | ---: | ---: | ---: |
| Baseline | 770 | 0 | 0% |
| Integer sequences in pure operations | 608 | 162 | 21.04% |
| Match registers across repeated calculations | 593 | 15 | 22.99% |
| Counted loops across yields and identical repetitions | 451 | 142 | 41.43% |
| Consecutive pushes in a single loop iteration | 448 | 3 | 41.82% |

The previous 25 programs went from 337 to 334 lines. The eight additions went from 433 to 114. They exercise long, regular sequences that benefit most from loop formation. Short controllers often stay the same size.

## Version 2

Run `bun run arena --v2` to compare the previous 25 programs against their historical baseline.

The baseline in `baseline-v2.json` was recorded with the default compiler at `b6908dc` before making any of the changes below. It includes all 19 previous programs (238 lines) and six controllers in `controllers/` (249 lines). The new programs exercise descending history buffers, interleaved telemetry, downsampling, smoothing, a pressure display and multi-zone heating.

| Change | Lines | Saved this iteration | Total reduction |
| --- | ---: | ---: | ---: |
| Baseline | 487 | 0 | 0% |
| Signed strides and independent counters | 381 | 106 | 21.77% |
| Integer sequences in comparisons and writes | 371 | 10 | 23.82% |
| Multiple loops within the tick budget | 351 | 20 | 27.93% |
| Stack writes with automatic increment | 340 | 11 | 30.18% |
| Consistent register allocation for repeated operations | 337 | 3 | 30.80% |

The original programs went from 238 to 235 lines. The six new controllers went from 249 to 102. Most savings are specific to repeated work over devices and memory.

## Original arena

Run `bun run arena --legacy` to compare the original 19 programs against their historical baseline.

The baseline in `baseline.json` comes from the default compiler before loop formation and equality sharing. To reproduce it, use the compiler sources from `358f612` with `src/opt/fold.ts` from `0c43e65` and the current arena and validation harness. It includes all 13 programs in `programs/` and six larger controllers in `arena/`. The latter exercise device arrays, slot reads, stack memory and repeated control logic. The original programs account for 157 of the 462 baseline lines. The larger controllers account for 305.

| Change | Lines | Saved this iteration | Total reduction |
| --- | ---: | ---: | ---: |
| Baseline | 462 | 0 | 0% |
| Counted loops over consecutive pins | 331 | 131 | 28.35% |
| Offset memory addresses | 281 | 50 | 39.18% |
| Shared equality checks | 280 | 1 | 39.39% |
| Loops with internal forward branches | 244 | 36 | 47.19% |
| Grouped if-conversion | 240 | 4 | 48.05% |
| Grouped arm hoisting and limiting grouped search to loops | 238 | 2 | 48.48% |

## Backend

The loop pass compares repeated instruction sequences after register allocation. It preserves physical register operands and replaces regularly spaced pin numbers, memory or slot indices and numeric operands with fresh counters. Fractional steps must be multiples of 2^-20 with input magnitudes up to 2^31. Geometric counters use exact power-of-two multipliers on positive values. Quadratic counters have a second register for the stride, which changes by a constant in the same direction as the initial step. Every operand must match the predicted value in every copy. Each distinct stride gets one increment. Sequences with the same stride use offsets from a shared counter. When the stack pointer is free, a write or a series of consecutive writes can use `push` even before independent operations in a straight-line loop. An adjacent loop can reuse the previous counter on fallthrough if its entry has no labels and the register and value match. The pass checks that each use of a shared address sees the correct pointer value. Multiple pushes require a straight-line body. Forward branches must land at matching offsets inside each copy. The pass rejects external jumps into the body, except at the first instruction of the first copy, and rejects unbounded paths within a tick. The compiler measures the longest instruction path between pauses. In a straight-line body with a yield or sleep, the loop overhead runs at most once per tick. The budget includes the instruction to resume a sleep. Identical repetitions can use a dedicated counter even when no operand varies. Dynamic programming chooses the combination of non-overlapping loops with the greatest savings within the chip's instruction budget, including counter setup, updates and branches.

When a layout uses a counted loop, the search also tries converting multiple branches to selects together and hoisting computations from several branch arms together. Changing just one copy can break the repetition and hide a smaller solution.

Instruction selection also shares equality and inequality checks in a block. When a boolean expression consumes the only use of one comparison, a select can use its opposite and avoid recomputing the test.
