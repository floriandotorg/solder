# Optimizing for lines

The goal is the minimum number of lines, because an IC10 chip only holds 128 lines. The number of characters comes second (limit 4096). Run time does not matter.

## What the game really allows

All rules below come from the decompiled game code (`Assets.Scripts.Objects.Electrical.ProgrammableChip`, version 0.2.6429.27802), not from wikis. The emulator in `src/ic10` reproduces them exactly.

| Finding | Source in the game | Use for the compiler |
|---|---|---|
| 128 lines, 90 characters per line, 4096 bytes | `InputSourceCode.MAX_LINES`, `LINE_LENGTH_LIMIT`, `MAX_FILE_SIZE` | Target sizes and warnings |
| 128 instructions per tick | `ProgrammableChip.Execute(128)` | Programs without `yield` run several times per tick |
| A jump to a negative line pauses until the next tick and continues at `\|target\|` | `if (_NextAddr < 0) { _NextAddr = -_NextAddr; break; }` | `yield` + `j 5` becomes `j -5`, and so does every conditional jump: one line saved per wait point. Does not work for line 0. |
| When the program runs past the last line, the chip halts | Loop condition `_NextAddr < _LinesOfCode.Count` | `halt` costs 0 lines if the block is at the end, otherwise `j <length>` |
| Labels, `alias` and `define` take one line each | `_NOOP_Operation` for labels | Only numeric jump targets and literals |
| Every operand accepts literals | `MaskDoubleValue` | Constants never occupy registers |
| Registers are not cleared when flashing, only `sp` | `SetSourceCode`: `_Registers[16] = 0` | `sp` is the only register guaranteed to start at zero |
| `On`, `Open`, `Lock`, `Activate` store `(int)Mathf.Clamp((float)value, 0, 1)` | `Device.SetLogicValue` | A value only switches on if it is ≥ 1 after rounding to float32 (so `0.99999999` switches on). Many comparisons before writes can be dropped |
| `s` only writes when the value changed | `if (logicValue != value)` | Repeated writes are harmless |
| `brapz`, `brnaz`, `bapzal`, `bnazal` are broken | The parser reads one argument too many | Never generated |
| `round` rounds half to even, `mod` is never negative, `lerp` clamps `t` | `Math.Round`, `_MOD_Operation`, `RocketMath.Lerp` | Exact constant folding |
| `Maximum` is both LogicType 23 and BatchMode 3 | `EnumValuedVariable<T>` resolves by type | The emulator resolves operands by type |
| The hash is CRC32 (`Animator.StringToHash`) | Verified against `StructureSolarPanel` | Hashes are computed at compile time |
| `rr5` reads the register whose number is stored in `r5` | Indirect register operands, as emulated in `src/ic10/machine.ts` | A choice between two registers needs no instruction of its own |

## Pipeline

1. **Lowering** (`src/lower`). All calls are expanded. Tail calls become jumps with block parameters (SSA). A function call with the same continuation is generated only once, so the states of a state machine share their code. Type checking against the game data happens here. Constants are evaluated at compile time, including function calls, branches and matches.
2. **IR optimization** (`src/opt`, to a fixed point):
   * CFG simplification: unreachable blocks, block merging, parameters with a unique value, jump threading.
   * Constant folding with exact game semantics and algebraic rules, boolean simplifications (`select(c, 1, 0)` → `c`, `select(c, 0, x)` → `and(¬c, x)` when the comparison has an exact inverse), distribution of operations over `select` with constants.
   * Range analysis (`src/opt/ranges.ts`): an interval and a NaN flag per value, with widening. An equality test always has an exact inverse. `a < b` and `a >= b` are both false when an operand is NaN, so an ordered comparison is inverted only when the analysis proves that no operand can be NaN. Device and memory reads can be NaN. Arithmetic can produce it too, for example `0 / 0` or `inf - inf`.
   * Hysteresis as `select`: `x or (b and y)` with a bool `b` becomes `select(b, y, x)` when `x` implies `y` (comparisons of the same value against constants, e.g. `r < 0.4` implies `r <= 0.9`), and dually `x and (b or y)` becomes `select(b, x, y)` when `y` implies `x`. Saves one line per hysteresis.
   * Value set analysis (finite sets of up to 12 elements, or 32 when folding floor division, with widening) for enums, bools and counters.
   * CSE over the dominator tree, also for device reads, with kill rules for writes and `yield`.
   * Mark-and-sweep DCE, also for dead loop states.
   * Condition splitting: `if a and b` becomes two jumps that can be fused.
   * Branch threading with facts (truth values, equalities, inequalities, value sets) and conditional constant propagation.
   * Branch conditions as merged values: a block parameter that receives 1 on every path through the true side of a bool branch and 0 on every path through the false side is that bool. A store sunk below `if hot { vent.On <- true } else { vent.On <- false }` then writes the comparison itself.
   * A `select` whose flag is `seqz x` or `snez x` reads `x` directly, with its arms swapped for `seqz`.
   * Yield sinking: pure computations move in front of `yield`, so that `yield` sits directly before the jump.
   * Compare rebasing for integer counters: `n > 1` with `n - 1` on the loop edge becomes `(n - 1) > 0`, and the copy disappears.
   * Superoptimizer for finite domains (`src/opt/superopt.ts`): if an expression depends only on at most two variables with a finite value set, its value table is computed and a shorter form is searched exhaustively: 0 instructions (an existing variable or constant), 1 instruction (all unary, binary and ternary operations with variables and program constants, `select`) and, for a single input variable, 2 instructions (with duplicate pruning over value vectors). For writes to `On`/`Open`/`Lock`/`Activate`, only the result after the clamp semantics counts. Results are cached across all search candidates. Example: `if count >= 9 { 0 } else { count + 1 }` becomes `add` + `mod`.
   * Value sets are computed pointwise when an expression depends on only one finite variable. This lets the analysis see that `count` in the example above only takes the values `0..9`.
3. **Measurement-driven search** (`src/search.ts`): beam search (width 6, patience 3, deterministic budget) over if-conversion, arm hoisting, distributing `yield` onto jump edges store sinking (identical writes at the end of both branches become one write with a block parameter) and moving an operation that several branches below a common block compute above them. Every variant is translated all the way to finished IC10 and ranked by lines, then characters. This also finds combinations that do not help on their own.
4. **Enum encoding** (`src/compiler.ts`): the values of custom enums are unobservable. The compiler tries proposals from `match` tables (for example `Status` → LED color) and then hill-climbs over single changes and swaps. Built variants are cached.
5. **Backend** (`src/backend`):
   * Instruction selection with fused compare and branch (`slt` + `bnez` → `blt`). The branch records whether it may be inverted. An ordered branch on a possibly NaN value is never inverted: the layout puts its false path next, or the branch is followed by a jump.
   * Register allocation with aggressive coalescing over all 18 registers, including `sp` and `ra`.
   * Layout by chain building in two variants, with halting chains at the end.
   * Peephole to a fixed point: jump to the next line, jump chains (two pauses in a row are never merged into one), dead code, branch over jump for invertible branches, folding `yield` into negative jump targets, tail merging of identical instruction sequences.
   * `sp` trick: a register initialized with 0 is swapped with `sp` globally and the initialization disappears.
   * Short forms for comparisons with zero (`sgt r0 r1 0` → `sgtz r0 r1`).
   * Threshold ladders and table reads, described below. Each is measured against the layout without it and only kept when the result is shorter.

A second layout can move yields ahead of arithmetic to expose repetitions. Loop formation can use `push` and `pop` as counter updates, fold symmetric ramps with `abs`, and derive scales and squares after matching every sample. When simplifying identities such as multiplication by one breaks a repetition, the compiler also measures a candidate that keeps them.

For two comparisons of the same input, the compiler can select the threshold first. A strict comparison can express an inclusive bound by moving the literal one representable double toward the open side. For example, `x <= 0.9` becomes `x < 0.9000000000000001`. The arena tests both boundary values in the simulator.

When the best output exceeds 128 lines or a block contains at least three pauses, the compiler also tries forming loops before folding constant expressions. This preserves operations such as square roots and trigonometric functions on consecutive indices. It measures both the source yield order and the scheduled order. Other candidates fold only the stack addresses or preserve repeated sensor reads so each sample has the same instruction sequence. The register allocator also tries to reuse the same register for successive reads of a device property.

The backend checks every value in a finite progression before combining a derived counter with an immediate divisor or offset. This avoids changing the rounding of a sampled formula. One-based fractional ramps can increment a zero-initialized stack pointer before the body and wrap it after the last sample.

Independent stack reductions can run backwards so adjacent reads become consecutive `pop` instructions. The compiler checks for overlapping writes and dependencies between records before reversing them. For consecutive pin reads it also measures a loop that filters and sums one reading at a time in source order. A filtered average can divide by `max(count, 1)` if every excluded reading contributes zero and the empty case returns zero.

Two comparisons of one reading can become a clamp followed by equality. Strict bounds move inward by one representable value. This also holds when a third condition is joined to them, in any grouping of the `and`s. The compiler also shares common computations across branch arms and removes a redundant modulo when all incoming clock values are already wrapped.

### Threshold ladders

A tree of selects that compares one value with constants and returns constants is a step function. The backend (`src/backend/ladder.ts`) evaluates the tree below, at and above every threshold, merges equal neighbors and rebuilds the function from the thresholds that remain. With three thresholds it tests the middle one first, selects the next threshold from the result and tests again. That takes three instructions for two bits instead of three comparisons. An exhaustive search then looks for at most two instructions that turn the two bits into the four values. `color.level` goes from six instructions to five:

```
slt r2 r3 0.5
select r4 r2 0.25 0.75
slt r3 r3 r4
select r3 r3 5 2
xor r2 r2 r3
```

All tests point toward the step that a NaN reading selects in the source, so NaN ends up in the same step. Inclusive and exclusive bounds are unified by moving a literal to the neighboring double. Ladders with one or two thresholds go through the same search. A ladder is only rebuilt when the new form has fewer instructions.

### Packed tables

A ladder whose thresholds share a common step and whose values are small non-negative integers is a table lookup. The backend packs one value per step into a constant and reads it with `ext`. `color.level` goes from five instructions to three:

```
lerp r0 1.9999999999999998 6 r0
sll r0 r0 2
ext r0 35992642 r0 3
```

`lerp` scales the reading and clamps it in one instruction, so every finite or infinite reading lands on a cell from 1 to 6. `sll` truncates the position, multiplies it by the field stride and turns NaN into 0. Cell 0 therefore belongs to NaN alone and holds the value the source ladder returns for NaN. `ext` reads the field.

The table only replaces the ladder when it is exact for every double. The position is a non-decreasing function of the reading, so it is enough to check both neighbours of every threshold: the largest double below the threshold must land below the cell boundary and the threshold itself on or above it. The compiler evaluates the candidate instructions with the game's arithmetic for these doubles and searches a few neighbouring constants for an interpolation that passes. `1.9999999999999998` instead of `2` is such a constant: with `2`, the double just below `0.25` would round up into the next cell.

When no interpolation is exact, or the thresholds lie outside 0 to 1, the position comes from `mul` and `clamp`, with a `sub` in front when the thresholds do not start at a multiple of the step. The clamp starts at cell 1 when NaN needs its own cell. An inclusive bound is treated as the next double, which rarely lies on a grid, so such ladders usually keep their comparisons. Values wider than 8 bits, negative values and fractions keep them too.

The cost does not grow with the number of steps, up to 53 bits of table. Comparisons of one reading that are combined with `or`, `and` and selects are step functions as well and go through the same rewrite. After the beam search the compiler also measures the program with every branch converted to a select, because a long ladder only pays off once all of its branches are gone.

### Table reads through indirect registers

If a select on a flag that is 0 or 1 has a single use, the using instruction can read `rr<flag>` instead (`src/backend/indirect.ts`). The register allocator pins the value for a false flag to `r0` and the value for a true flag to `r1`, and both stay alive until the read. A constant alternative needs a register that already holds it:

* The flag itself, if the constant is the value the flag has in that case. `if low { dial.Setting } else { 0 }` keeps `low` in `r0` and becomes `rr0`.
* For writes to `On`, `Open`, `Lock` and `Activate`, any register whose value range provably stores the same bit and is never NaN. `lamp.On <- not on` can read a color in `r0` (always at least 1) and a threshold in `r1` (always below 1), which saves the `seqz`. The range of a packed table read is the smallest and largest field its position can reach.

The `sp` swap leaves `r0` and `r1` alone when a table uses them. If two tables need different values in the same register at the same time, the allocator rejects the layout and the compiler keeps the selects.

See the [assembly size arena](../bench/README.md) for the 76 programs (66 benchmarks and the ten examples), iteration results and validation details.

## Test environment

* **Emulator** (`src/ic10`): parsing and execution as in the game, including the preprocessor (`HASH`, `STR`, `$hex`, `%bin`), error states, sleep semantics and type-directed operand resolution. Devices check read and write permissions against the game data.
* **Reference semantics** (`src/interp/ir-interp.ts`): an interpreter for the unoptimized IR.
* **Differential fuzzing** (`src/interp/harness.ts`): both worlds get identical random inputs every tick. Values are deliberately scattered around the program's constants (`c - 1`, `c - 0.001`, `c`, `c + 0.001`, ...) so that edge cases are hit. The complete device state is compared after every tick. Mutation tests show that every changed line in the thermostat is detected. An optional mode mixes NaN and infinite readings into the inputs. `tests/fidelity.test.ts` runs it against the examples and benchmarks with the default compiler, the draft settings of the editor and `--O0`.
* **Pass bisection** (`tools/bisect.ts`): runs the passes one at a time and reports the first one that changes the semantics. This found three real bugs: value sets that did not converge, `null ?? new Set()` turning ⊤ into an empty set, and jump threading through blocks whose parameters are used further down.
* **Proof script** (`tools/prove.ts`): exhaustive search for forms with at most one instruction for sub-functions.

## Results

`bun bench/run.ts` compiles every program, fuzzes it against the source semantics and compares it with a hand-optimized reference in `bench/reference`, which is also verified against the source semantics for finite readings.

| Program | first version | now | hand reference | lower bound |
|---|---:|---:|---:|---|
| airlock | 20 | 22 | 20 | 20 for finite readings, argument below |
| blinker | 14 | 6 | 11 | |
| generator | 9 | 8 | 7 | |
| greenhouse | 30 | 18 | 18 | |
| growlight | 7 | 6 | 6 | 6, proven |
| overheat | 5 | 5 | 5 | 5, proven |
| pump | 6 | 6 | 6 | 6, proven |
| solar | 7 | 7 | 7 | 7, proven |
| sorter | 11 | 7 | 7 | |
| tankdisplay | 12 | 9 | 9 | |
| thermostat | 23 | 15 | 16 | |
| vents | 5 | 5 | 5 | 5, proven |
| base | | 33 | | |

The compiled airlock and generator are longer than their hand references because they also follow the source when a reading is NaN. `wait chamber.Pressure < 1` has to keep waiting on NaN, and the generator has to keep its state. Both references invert a comparison instead (`bge` for "not below", `sle` for "not above") and behave differently in that case.

### Lower bounds

An IC10 instruction makes at most one device access. Every distinct read and write therefore needs its own line. Then there is the loop: a program with one `yield` per iteration needs either `yield` and `j 0` (2 lines) or a negative jump `j -k` with `k ≥ 1`. In the second case, line 0 holds an instruction that runs only once, which is also an extra line. A loop with a tick pause therefore always costs at least 2 lines outside the loop body.

* **vents**: read (1), write (1), loop (2). The value for `sb` must be 0 or 1, or clamp to ≥ 1, and `l` returns the pressure, so one arithmetic instruction is needed (1). Total 5.
* **overheat**, **pump**, **solar**: the same calculation. pump needs two arithmetic instructions: `tools/prove.ts` shows that no single instruction (not even `clamp` or `lerp` with any constants from the program) computes `clamp(10 * x, 0, 100)`. solar needs `sub`.
* **growlight**: write (1), loop (2); the counter `(t + 1) % 1200` needs at least 2 instructions according to `tools/prove.ts`, and the condition `t < 600` needs 1. Total 6.
* **airlock**: 11 writes, 4 reads, 4 wait jumps (each a single conditional negative jump) and the jump back to the start. Total 20 if no reading is ever NaN. The two pressure waits compare with `<` and `>`. No IC10 branch is taken exactly when such a comparison is false, so each of them needs a branch and a jump. The compiler emits 22 lines.

### Signed states

For three-state enums the compiler also tries encoding the first variant as zero and the others as -1 and 1. When a nested select handles the nonzero states, the compiler checks whether clamping the state to the two candidate values produces the same result for every combination in their finite value sets. A second candidate handles a signed three-state controller with separate engagement and release thresholds. It uses two comparisons with bounds chosen by the current mode. Let `a` mean the reading is at or above the lower bound and `b` mean it is at or below the upper bound. The next mode is `a - 1` when heating, `a - b` when idle and `1 - b` when cooling. All three are computed by `p = mode != b` and `lerp(a - p, p, mode)` because IC10 clamps the interpolation factor to [0, 1]. Both comparisons are false on a NaN reading, preserving the previous mode. This brings the thermostat to 15 lines, one below the hand-written reference.

## History

| Step | Total of the 12 benchmarks |
|---|---:|
| First working version | 149 |
| If-conversion, arm hoisting, greedy search | 130 |
| Beam search, yield distribution, free enum encoding | 127 |
| Superoptimizer for finite domains | 125 |
| Value sets when distributing over `select` | 124 |
| Equality facts during threading | 121 |
| Conditional constant propagation | 119 |
| Value sets during threading | 119 |
| Store sinking, 2-instruction search, pointwise value sets, equality facts for bools | 119 (patterns from `examples/` get shorter: `branches` 9 → 7, `counter` 15 → 14, `rooms` 18 → 14) |
