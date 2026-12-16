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
| A number literal is read with at most 18 significant digits, without exponents, and `-0` is positive zero | `double.TryParse` with `NumberStyles.Number`, the old `NumberToDouble` | The emitter checks every constant against a port of that parser (`src/ic10/number.ts`) and builds a negative zero with `mul r 0 -1` |
| `max` and `min` return their second operand when both are equal | `Math.Max`, `Math.Min` of the game's runtime | Zeros of different sign are not interchangeable, the two operations are not treated as commutative |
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
   * Two slot readings have a known value set: `Occupied` is 0 or 1 and `SortingClass` is a member of its enum. The game computes both, so they cannot be NaN. A program that writes one of them itself loses the assumption.
   * Packed tables for finite domains: when the values are small non-negative integers, the superoptimizer also tries one `ext` that reads the result from a constant, directly at the variable or after one instruction that spreads the positions. `match class { Ores | Ices => 1, Food => 2, _ => 0 }` becomes `add r0 r0 r0` and `ext r0 1311232 r0 2`.
3. **Measurement-driven search** (`src/search.ts`): beam search (width 6, patience 3, deterministic budget) over if-conversion, arm hoisting, distributing `yield` onto jump edges store sinking (identical writes at the end of both branches become one write with a block parameter), moving an operation that several branches below a common block compute above them and stepping a short cyclic counter through a packed table (`src/opt/cycles.ts`). A counter with at most eight states whose uses all depend on it alone keeps a bit position as its state: one `ext` reads the next position and one `ext` per use reads its value. The blinker needs `ext r1 17043521 sp 1` for the light and `ext sp 2925382411014 sp 6` for the step instead of `add`, `slt` and `mod`. Every variant is translated all the way to finished IC10 and ranked by lines, then characters. This also finds combinations that do not help on their own.
4. **Enum encoding** (`src/compiler.ts`): the values of custom enums are unobservable. The compiler tries proposals from `match` tables (for example `Status` → LED color) and then hill-climbs over single changes and swaps. Built variants are cached.
5. **Backend** (`src/backend`):
   * Instruction selection with fused compare and branch (`slt` + `bnez` → `blt`). The branch records whether it may be inverted. An ordered branch on a possibly NaN value is never inverted: the layout puts its false path next, or the branch is followed by a jump.
   * Register allocation with aggressive coalescing over all 18 registers, including `sp` and `ra`.
   * Layout by chain building in two variants, with halting chains at the end.
   * Peephole to a fixed point: jump to the next line, jump chains (two pauses in a row are never merged into one), dead code, branch over jump for invertible branches, folding `yield` into negative jump targets, tail merging of identical instruction sequences.
   * Joining pauses after loop formation: a `yield` in front of register arithmetic and a loop branch moves into the branch as a negative target when the exit path pauses again and another line already holds a pausing jump to the same place. The exit then jumps to that line with a pause of its own.
   * `sp` trick: a register initialized with 0 is swapped with `sp` globally and the initialization disappears.
   * Short forms for comparisons with zero (`sgt r0 r1 0` → `sgtz r0 r1`).
   * Threshold ladders and table reads, described below. Each is measured against the layout without it and only kept when the result is shorter.

A second layout can move yields ahead of arithmetic to expose repetitions. Loop formation can use `push` and `pop` as counter updates, fold symmetric ramps with `abs`, and derive scales and squares after matching every sample. When simplifying identities such as multiplication by one breaks a repetition, the compiler also measures a candidate that keeps them.

For two comparisons of the same input, the compiler can select the threshold first. A strict comparison can express an inclusive bound by moving the literal one representable double toward the open side. For example, `x <= 0.9` becomes `x < 0.9000000000000001`. The arena tests both boundary values in the simulator.

When the best output exceeds 128 lines or a block contains at least three pauses, the compiler also tries forming loops before folding constant expressions. This preserves operations such as square roots and trigonometric functions on consecutive indices. It measures both the source yield order and the scheduled order. Other candidates fold only the stack addresses or preserve repeated sensor reads so each sample has the same instruction sequence. The register allocator also tries to reuse the same register for successive reads of a device property.

The backend checks every value in a finite progression before combining a derived counter with an immediate divisor or offset. This avoids changing the rounding of a sampled formula. One-based fractional ramps can increment a zero-initialized stack pointer before the body and wrap it after the last sample.

Independent stack reductions can run backwards so adjacent reads become consecutive `pop` instructions. The compiler checks for overlapping writes and dependencies between records before reversing them. For consecutive pin reads it also measures a loop that filters and sums one reading at a time in source order. A filtered average can divide by `max(count, 1)` if every excluded reading contributes zero and the empty case returns zero.

When a program is one cycle of samples and its last sample is what the loop body yields for a counter of zero, the compiler measures the rotated order as well. The counted loop it finds there becomes a circular one that increments and wraps the stack pointer in front of the body, so the program starts at the first sample and the last one needs no lines of its own: `add sp sp 0.125`, `mod sp sp 7.625`, `mul r0 sp sp` covers sixty squares and the final zero. A ramp that rises from one step and falls back the same way reads `min(sp, turn - sp)` from a wrapping pointer, which saves the counter setup. In loops that keep their arithmetic, a stack write moves ahead of the operations that do not feed it, and a negated literal folds its sign into a constant factor or divisor. An index that is one ahead of the pointer can then read the pointer after the push (`div r2 sp -60` for `-n / 60`).

Two comparisons of one reading can become a clamp followed by equality. Strict bounds move inward by one representable value. This also holds when a third condition is joined to them, in any grouping of the `and`s. The compiler also shares common computations across branch arms and removes a redundant modulo when all incoming clock values are already wrapped.

### Pauses, start values and wrapping counters

Three properties of the chip save lines in most programs with a loop.

* **A conditional pause.** A conditional branch with a negative target pauses only when it is taken. If the target is the next line, both paths continue there, so the branch is a pause with a condition. A loop that handles several devices or memory cells within one tick wraps its counter with `mod` and pauses when the counter is back at zero: `mod sp sp 6`, `beqz sp -11`, `j 0`. This replaces the counter setup, the loop branch and the `yield`. Loads in front of the loop move into it when the loop writes none of the properties they read. A second counter becomes a multiple of the first.
* **A start value on line 0.** `j -1` pauses and continues on line 1, so line 0 runs once. A program whose state needs a start value other than zero pays for that line with the `yield` it no longer needs. `sll r1 1 sp` on a counter that wraps at 24 becomes a state that doubles, `mul r1 r1 2` and `mod r1 r1 16777215`, and `pow r1 2 sp` on a counter from 1 to 30 becomes the same pair with `2147483646`.
* **Switches read at least 1 as on.** When a wrapping counter is only compared with a constant and the result only goes to `On`, `Open`, `Lock` or `Activate`, the counter is scaled so that it is at least 1 exactly in the ticks where the comparison holds. `lamps.On <- t < 600` with `t` wrapping at 1200 becomes `add r0 r0 0.001667022705078125`, `mod r0 r0 2.00042724609375` and a write of `r0`. The step is a multiple of a power of two, so every value is exact, and the compiler steps through the whole period with the game's arithmetic before it accepts the scale.

A program that ends with one more tick of constant writes after a counted loop turns into a circular loop as well. The pointer wraps to zero in that tick, and a `select` on the pointer picks the constant: `select r0 sp r0 0`. When the second of two loops reads back what the first one pushed in the same order, it counts the pointer down again and computes the address as `size - sp`, so neither loop needs a reset.

### Mirrored halves of a sequence

A program that is a chain of constant writes and waits and whose second half repeats the first with other pins, values or wait conditions keeps one body (`src/backend/phases.ts`). The phase is in `sp`, which is zero whenever the program starts at line 0, because the game clears it together with the program counter in `SetSourceCode` and in `Reset`. `sub sp 1 sp` flips it once per pass. Operands that differ between the halves read the phase: `dr16` for a pin, `sp` for a written 0 or 1, and `rr16` for a wait whose two conditions sit in `r0` and `r1`. Writes that need the phase of the previous half are placed in front of the flip. The airlock example goes from 22 lines to 15.

### Loop exits

Two peepholes in `src/backend/emit.ts` remove the `yield` in front of a loop branch whose exit continues elsewhere. `testFirst` moves the exit test of a counted loop in front of its body and pauses in the jump back; it checks that the start value fails the test and that the counter is only ever set and stepped by constants. `sharePauses` handles a loop over the stack pointer whose exit has to pause and then go to line 0: the branch pauses itself, and the exit jumps to another `yield` whose following branch is known to reach line 0 with that pointer value.

### `and` and `or` through indirect registers

`a and b` is `b` when `a` is 1 and otherwise 0, which is the value of `a` itself. With `a` in `r0` and `b` in `r1`, `rr0` reads exactly that. `a or b` is `rr1` with `a` in `r1` and `b` in `r0`. The instruction that uses the result reads the indirect register and the `and` or `or` disappears:

```
slt r0 r3 290
sgt r1 r2 10
s d1 On rr0
```

The two registers are only held from the comparison to the read. After the beam search the compiler also measures the program with every operation moved down to its first use, which shortens these spans and lets two lookups follow each other.

An indirect register also works as a destination. `x or c` with `x` in `r0` is the instruction that computes `c`, written to `rr0`: it lands in `r0` while `x` is 0 and in `r1`, which must be free, while `x` is 1. `x and c` uses `rr1` with `x` in `r1`. A state that turns on below one threshold, turns off above another and otherwise holds, also for NaN, becomes `sgt r1 r2 294`, `slt rr0 r2 288`, `select r0 r1 0 r0`.

When a select picks between a constant and a value and the program has no other start values, the constant gets a register that line 0 sets once. The jump back becomes `j -1`, so the line costs nothing, and the select turns into an indirect read: `move r1 4` on line 0 and `s d1 Color rr2`.

Two branches that write opposite constants to the same property under conditions that cannot hold together, as in `if cold { heater.On <- true } else if hot { heater.On <- false; ... }`, share one write of the first condition. It sits behind `beq cold hot`, which skips it when neither holds, and a second test of `cold` picks the path that follows (`src/opt/guards.ts`).

`jal` and the linking branches such as `bltal` store the number of the following line in `ra` when they jump. The backend uses that value twice (`linkCounters` and `linkStates` in `src/backend/emit.ts`): as the start of a counter whose loop is only entered through one branch, with the loop bound shifted by the same amount, and as the value of a state that is assigned a constant right in front of a jump and otherwise only compared for equality.

An offset plus a constant times a share between 0 and 1 is one `lerp` (`src/opt/blend.ts`). The end point must reproduce the factor exactly, so the instruction performs the same multiplication and addition as the source. A `max(0, x)` or `clamp(x, 0, 1)` around the share disappears into the clamp of the instruction when `x` cannot exceed 1.

A short cyclic counter that meets a second value in one operation before a switch, such as `air == Toxic and tick % 4 < 2` with `air` encoded as 0, 1 or 3, searches table positions for the counter that make one `sub`, `div` or comparison of the two give the right switch state. The counter then steps with one `ext`.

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

## Optimization levels

The compiler has three levels. One rule holds for all of them: the emitted program has to work in the game exactly as the source says.

* `O0` does not optimize. The backend selects instructions, assigns registers and lays the blocks out once. Devices get an `alias` line, jump targets are labels and every pause is a `yield`. The result is longer than the game needs but can be read and edited by hand.
* `O1`, the default, contains every optimization in this document that follows from the chip alone. The simulator feeds any number into every device read, including NaN and infinity, and rejects a program that runs out of the instruction budget.
* `O2` adds what follows from the behavior of particular devices. `src/level.ts` holds the current level for the duration of one compilation, and passes ask `experimental()` before they use such a fact.

| Fact used at `O2` | Source in the game | Use for the compiler |
|---|---|---|
| A dial setting is a whole number from 0 up | `LogicDial.Setting`: `(int)Mathf.Clamp((float)value, 0f, Mode)` | `round`, `floor`, `abs` and `max(0, ...)` of the reading are dropped |
| Gas sensor readings and battery ratio, charge and maximum are never NaN, ratios stay between 0 and 1 | `GasSensor.GetLogicValue`, `Battery.PowerStored` clamped to `[0, PowerMaximum]` | Ordered comparisons may be inverted, a state needs no extra instruction to hold on NaN |
| `On`, `Open`, `Lock` and `Power` read 0 or 1 | `Device.GetLogicValue`: `OnOff ? 1 : 0` and so on | A wait on a lever compares the reading with the phase register directly |
| A volume pump clamps its own `Setting` | `DeviceAtmospherics.OutputSetting`, prefab values `MinSetting` 0 and `MaxSetting` 10 (turbo pumps 100) | A `clamp` whose bounds contain that range is not emitted |
| A chip that uses up its 128 instructions continues on the next tick | `ProgrammableChip.Execute(int runCount)` | A loop without state that writes only levels to devices it does not read, or values to its own memory, needs no `yield` |

The prefab values come from the game's asset files, read with UnityPy and type trees generated from the game's own assemblies. The same files show which prefab uses which class, so `StructureGasSensor`, `StructureBattery` and `StructureLogicDial` are known to run the code quoted above. The facts live in `src/game/index.ts` (`readFact`, `writeLimits`), the differential test takes them as its `game` rule set, and the simulated pump stores a setting the way the game does.

What stays uncertain at `O2`: the facts describe one game version, a mod can change a prefab, and the loop without a pause costs processor time in the game because the chip always runs its full budget. Some `O2` passes also swap writes to different devices within one tick, which assumes that nothing in the game looks at a device between two instructions of one chip.

## Test environment

* **Emulator** (`src/ic10`): parsing and execution as in the game, including the preprocessor (`HASH`, `STR`, `$hex`, `%bin`), error states, sleep semantics and type-directed operand resolution. Devices check read and write permissions against the game data.
* **Reference semantics** (`src/interp/ir-interp.ts`): an interpreter for the unoptimized IR.
* **Differential fuzzing** (`src/interp/harness.ts`): both worlds get identical random inputs every tick. Values are deliberately scattered around the program's constants (`c - 1`, `c - 0.001`, `c`, `c + 0.001`, ...) so that edge cases are hit. The complete device state is compared after every tick. Mutation tests show that every changed line in the thermostat is detected. An optional mode mixes NaN and infinite readings into the inputs. `tests/fidelity.test.ts` runs it against the examples and benchmarks with the default compiler, a narrow search without enum encoding search and `--O0`.
* **Pass bisection** (`tools/bisect.ts`): runs the passes one at a time and reports the first one that changes the semantics. This found three real bugs: value sets that did not converge, `null ?? new Set()` turning ⊤ into an empty set, and jump threading through blocks whose parameters are used further down.
* **Proof script** (`tools/prove.ts`): exhaustive search for forms with at most one instruction for sub-functions.

## Results

`bun bench/run.ts` compiles every program, fuzzes it against the source semantics and compares it with a hand-optimized reference in `bench/reference`, which is also verified against the source semantics for finite readings.

| Program | first version | now | hand reference | lower bound |
|---|---:|---:|---:|---|
| airlock | 20 | 22 | 20 | 20 for finite readings, argument below |
| blinker | 14 | 5 | 11 | |
| generator | 9 | 7 | 7 | |
| greenhouse | 30 | 17 | 18 | |
| growlight | 7 | 5 | 6 | 5, see below |
| overheat | 5 | 5 | 5 | 5, proven |
| pump | 6 | 6 | 6 | 6, proven |
| solar | 7 | 7 | 7 | 7, proven |
| sorter | 11 | 6 | 7 | |
| tankdisplay | 12 | 8 | 9 | |
| thermostat | 23 | 15 | 16 | |
| vents | 5 | 5 | 5 | 5, proven |
| base | | 32 | | |

The compiled airlock and generator are longer than their hand references because they also follow the source when a reading is NaN. `wait chamber.Pressure < 1` has to keep waiting on NaN, and the generator has to keep its state. Both references invert a comparison instead (`bge` for "not below", `sle` for "not above") and behave differently in that case.

### Lower bounds

An IC10 instruction makes at most one device access. Every distinct read and write therefore needs its own line. Then there is the loop: a program with one `yield` per iteration needs either `yield` and `j 0` (2 lines) or a negative jump `j -k` with `k ≥ 1`. In the second case, line 0 holds an instruction that runs only once, which is also an extra line. A loop with a tick pause therefore always costs at least 2 lines outside the loop body.

* **vents**: read (1), write (1), loop (2). The value for `sb` must be 0 or 1, or clamp to ≥ 1, and `l` returns the pressure, so one arithmetic instruction is needed (1). Total 5.
* **overheat**, **pump**, **solar**: the same calculation. pump needs two arithmetic instructions: `tools/prove.ts` shows that no single instruction (not even `clamp` or `lerp` with any constants from the program) computes `clamp(10 * x, 0, 100)`. solar needs `sub`.
* **growlight**: the earlier bound of 6 gave the condition `t < 600` an instruction of its own and the loop two lines. The compiler now scales the counter so that it is at least 1 exactly while the light is on, and the switch reads the counter itself. The start value takes line 0, so the jump back carries the pause: start value (1), write (1), counter (2), jump (1). Total 5.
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
