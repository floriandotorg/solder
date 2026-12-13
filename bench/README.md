# Assembly size arena

Run `bun run arena` from the repository root. Add `--show` to print the generated IC10. The arena uses the default compiler and counts the physical lines of each emitted program. The score is the sum of those counts, so a line saved has the same value in every program.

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

Each run checks the source hashes, chip limits and execution against the unoptimized IR interpreter. Four deterministic seeds drive 600 ticks per program. The arena compares device values, slots and stack memory after each tick, checks for execution errors and detects halted chips in continuous programs. This samples behavior in the simulator. It cannot cover all inputs or game interactions.

A validation failure or an aggregate saving below 30% exits nonzero. To measure a new corpus, keep a copy of the old baseline and run `bun run arena --record` with the original compiler and no baseline file present. Recording refuses to overwrite a file. Use `bun run bench` for the separate hand-written reference comparison.

## Backend

The loop pass compares repeated instruction sequences after register allocation. It preserves physical register operands and replaces consecutive pin numbers or memory and slot indices with fresh counters. Offsets from the main counter use one addition per iteration. Forward branches must land at matching offsets inside each copy. The pass rejects external jumps into the body, except at the first instruction of the first copy, and rejects unbounded paths within a tick. It chooses the largest saving that fits the chip's instruction budget, including counter setup, updates and branches.

When a layout uses a counted loop, the search also tries converting multiple branches to selects together and hoisting computations from several branch arms together. Changing just one copy can break the repetition and hide a smaller solution.

Instruction selection also shares equality and inequality checks in a block. When a boolean expression consumes the only use of one comparison, a select can use its opposite and avoid recomputing the test.
