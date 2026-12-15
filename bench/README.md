# Assembly size arena

Run `bun run arena` from the repository root. Add `--show` to print the generated IC10. The arena counts the physical lines of each emitted program. The score is the sum of those counts, so a line saved has the same value in every program.

## The golden rule and the two scores

One rule decides whether an optimization is allowed: the emitted program has to work in the game exactly as the source says. Everything else in this guide is a way of checking that rule, and any of those checks may be challenged with evidence from the game.

The arena reports one score per [optimization level](../README.md#optimization-levels):

| Command | Level | Validation | Total |
| --- | --- | --- | ---: |
| `bun run arena --O1` | `O1`, the compiler default | Strict: every device read can be any number including NaN and infinity, and running out of the instruction budget fails | 1,046 |
| `bun run arena` | `O2`, experimental | Game rules: inputs and device behavior follow what the game code and prefab data show | 994 |

Both runs compare every tick against the unoptimized interpreter as described under [Validation](#validation). The game rules differ from the strict rules in the following points, each backed by the decompiled game (version 0.2.6429.27802, `Assembly-CSharp.dll`) and the prefab data in `resources.assets`:

| Game rule | Evidence |
| --- | --- |
| A `LogicDial` setting is a whole number from 0 up | `LogicDial.Setting` stores `(int)Mathf.Clamp((float)value, 0f, Mode)`, and the knob steps by whole numbers |
| `GasSensor` pressure, temperature and mole count are finite and not negative, gas ratios lie between 0 and 1 | `GasSensor.GetLogicValue` returns 0 for an empty atmosphere and guards the temperature against a vanishing heat capacity |
| `Battery` ratio lies between 0 and 1, charge and maximum are finite and not negative | `PowerStored` is clamped to `[0, PowerMaximum]`, and the prefabs set `PowerMaximum` to 3,600,000 |
| A volume pump clamps a written `Setting` to 0 to 10 litres (turbo pumps 0 to 100), rounds it to single precision and ignores a change below 0.0000001 | `DeviceAtmospherics.OutputSetting` and `MinSetting`/`MaxSetting` of the four pump prefabs |
| Running out of the 128 instructions of a tick continues at the same line on the next tick | `ProgrammableChip.Execute(int runCount)` |

The prefab data also confirms that `StructureGasSensor`, `StructureBattery` and `StructureLogicDial` use exactly these classes, and none of the three has a subclass.

### Iterations 61 to 96

| Iteration | Level | Change | Programs | Total O1 | Total O2 |
| ---: | --- | --- | --- | ---: | ---: |
| 61 | both | Read number literals, indirect register indices, `min` and `max` in the simulator like the game does, and build a negative zero at run time | none | 1,083 | 1,083 |
| 62 | O2 | Treat a dial setting as a whole number from 0 up | unpack, profile, bitwalk, loadtest, forecast, pages | 1,083 | 1,077 |
| 63 | O2 | Treat gas sensor and battery readings as numbers that are never NaN | airlock, generator, rooms | 1,083 | 1,072 |
| 64 | both | Try layouts that keep ordered comparisons in source order for small pausing programs | alarm at O2 | 1,083 | 1,071 |
| 65 | O2 | Leave a clamp to the pump that applies it anyway, and compare the unclamped value where the bounds allow it | pump, irrigation, features | 1,083 | 1,068 |
| 66 | O2 | Let a stateless loop with one reading run without a pause | vents, overheat, pump, branches | 1,083 | 1,064 |
| 67 | both | Leave a draining loop through the pause of the filling loop | heatmap, loadtest | 1,081 | 1,062 |
| 68 | both | Shift a history before the new sample is computed, straight into its register | arrays | 1,080 | 1,061 |
| 69 | O2 | Let a pass over several devices and a loop that only fills memory repeat within a tick | atmosphere, telemetry, levels, dashboard | 1,080 | 1,057 |
| 70 | both | Fold two mirrored halves of a sequence into one body with the phase in the stack pointer | airlock | 1,073 | 1,052 |
| 71 | both | Let the pause of iteration 67 cross the counter update | playback | 1,072 | 1,051 |
| 72 | O2 | Treat `On`, `Open`, `Lock` and `Power` readings as 0 or 1 | airlock | 1,072 | 1,050 |
| 73 | both | Test the exit of a counted loop at its top and pause in the jump back | distance, attenuation | 1,070 | 1,048 |
| 74 | both | Fold a closing tick of constant writes into the loop as one more pass | ramp, flow | 1,066 | 1,044 |
| 75 | O2 | Keep a state with two opposite bands as two flags | thermostat (both) | 1,066 | 1,038 |
| 76 | O2 | Let a loop without a pause combine several readings in one device write and read a slot of the device it writes | furnace, zones, solar, sorter, sortclass | 1,066 | 1,033 |
| 77 | O2 | Drop a limit that the value range already keeps, with a range rule for powers | attenuation | 1,066 | 1,032 |
| 78 | both | Advance a cyclic state machine without branches through `rr<state>` | structs | 1,062 | 1,028 |
| 79 | both | Read `a and not b` and similar choices of two flags through an indirect register | base | 1,061 | 1,027 |
| 80 | both | Walk a read pointer through a copy loop instead of adding base and counter | pages | 1,060 | 1,026 |
| 81 | O2 | Keep a zero-started flag in `sp` when another register can stand in for it in a table | rooms | 1,060 | 1,025 |
| 82 | O2 | Let the second of two loops jump into the tail it shares with the first | loadtest | 1,060 | 1,022 |
| 83 | both | Share a tail whose steps the second loop only partly needs, with a constant indirect operand standing in for a register | heatmap | 1,057 | 1,019 |
| 84 | O2 | Count a loop in the register of the guard in front of it and re-run the guard as the idle path | alarm | 1,057 | 1,018 |
| 85 | both | Re-enter the loop tail or the loop head for a closing write and pause of the same shape | valves at O2, pumpcurve | 1,056 | 1,015 |
| 86 | both | Visit independent loop passes in rotated order so that the last one leaves the value read afterwards | smoothing, downsample | 1,054 | 1,013 |
| 87 | O2 | Keep a state with two mirrored bands as one index that picks both comparison operands | thermostat (both) | 1,054 | 1,009 |
| 88 | O2 | Fold a wait whose comparison turns around with the phase into one branch | airlock | 1,054 | 1,008 |
| 89 | both | Turn a state machine with a shared prefix into a subroutine whose return address is the state | features | 1,052 | 1,006 |
| 90 | O2 | Test a band `lo < x < hi` on a finite reading with one `sap` | atmosphere, greenhouse (profiles) | 1,052 | 1,004 |
| 91 | O2 | Let a wrapping counter hold a threshold itself | thermal | 1,052 | 1,003 |
| 92 | O2 | Read a wrapping cursor over the chip's memory with `pop` | dashboard | 1,052 | 1,002 |
| 93 | both | Step and wrap a spaced counter with one `ext` from a searched table | zones | 1,051 | 1,001 |
| 94 | O2 | Write a pump constant as its bound and rotate a loop so its back branch pauses | ramp | 1,051 | 1,000 |
| 95 | both | Let iteration n of a loop leave its value in register n | history, gradient, leak, forecast at O2 | 1,048 | 996 |
| 96 | both | Shift a block of memory through the register file with `peek rr16` and `push rr16` | pressurelog | 1,046 | 994 |

Iteration 61 is an audit of the simulator against the game and saves nothing. It found one real bug: the game parses the literal `-0` as positive zero, so `mul r0 r0 -0` lost the sign that the source asked for. The compiler now emits `mul r1 0 -1` and uses the register. The game also reads at most 18 significant digits of a literal with an old, not always correctly rounded algorithm and knows no exponent notation. The emitter checks every constant against a port of that parser and falls back to a longer spelling when the short one would be read as a neighboring number. `max` and `min` return their second operand when both compare equal, which matters for zeros of different sign, and an indirect register index is rounded half to even.

Iteration 66 removes the `yield` from a loop that keeps no state and writes only levels such as `On` or `Setting` to devices it does not read. The chip then repeats the loop until the 128 instructions of the tick are used up. Every pass after the first writes the values the device already has, so the device state after each tick is the same as with the pause. The price is processor time in the game: such a chip always uses its whole budget. A device write that combines two readings keeps the pause, because a tick that ends between the readings would compute one write from values of two different ticks. So does a device whose writes come from different readings, because their order could flip.

Iteration 69 extends this in two directions. A loop that visits several devices in turn loses its conditional pause (`beqz sp -8`) when one whole round plus one visit fits into the budget twice over, so every device is served with fresh readings in every tick. And a write to the chip's own memory may combine several readings: another chip only sees the memory between two runs of this chip, and by then a full pass with readings of one tick has overwritten the cell. Under the game rules the arena compares the device changes of a tick per device, because the round may start at a different device.

Iteration 67 handles two loops over the stack pointer: one fills and ends in `yield` and `blt sp 256 0`, the other drains and ended in `yield`, `bgtz sp 20` and `j 0`. The draining loop now pauses in its branch, `bgtz sp -20`, and leaves with a jump to the `yield` of the filling loop. With the pointer at zero the branch behind that `yield` goes to line 0. The pass checks that the exit condition implies that branch and that the pointer is only moved by pushes, pops and constant steps.

Iteration 68 concerns a state that shifts every tick, such as the last three samples. All uses of the old values move to the top of the loop, the registers shift there, and the new sample is computed straight into the newest register. That saves the third `move`.

Iteration 70 looks at a program that is a sequence of constant writes and waits and whose two halves mirror each other, like an airlock that first drains and opens the outer door and then fills and opens the inner one. The halves may differ in a device pin, in a written 0 or 1 and in the condition of a wait. One body remains. The phase lives in `sp`, which the game sets to zero together with the program counter on flash and on reset, and `sub sp 1 sp` flips it once per half. A pin that differs becomes `dr16`, a value becomes `sp`, and two different wait conditions go into `r0` and `r1` and are read as `rr16`. A half that is one write shorter is padded by repeating its neighboring write, which changes nothing. The airlock drops from 22 lines to 15, and to 14 at `O2`, where the lever is known to read 0 or 1 and can be compared with the phase directly (iteration 72, from `Device.GetLogicValue`: `IsOpen ? 1 : 0`, which `LogicSwitch` does not override).

Iteration 73 turns `yield`, the counter step, `blt r2 41 2` and `j 0` at the end of a counted loop into an exit test in front of the body and `j -2` behind it. The pause is the jump back, the test runs right after it, and it is false on the first pass because the pass checks the start value. The counter must only ever be set and stepped by constants, so it is never NaN and the inverted comparison is exact.

Iteration 74 handles a loop that is followed by one tick of constant writes before the program starts over, such as a pump that steps through ten rates and is then set to 0 for a tick. The closing tick becomes one more pass of the loop: the counter wraps with `add` and `mod` through a value for which the loop's own arithmetic yields exactly the closing constants, a one-time line 0 holds the start state, the pause is the jump back, and one branch skips the part of the body the closing tick does not have. The pass steps every counter through its whole period with the simulator's arithmetic and compares bit for bit. It never writes a stack cell the source does not write.

Iteration 75 concerns a state with a rest value and two opposite bands, like a thermostat that heats below one threshold until a second one is reached and cools above a third until it falls back. Instead of one three-valued state the compiler keeps two flags. Each flag is one comparison against a threshold that depends on the flag itself, and the other flag blocks it by replacing that threshold with the reading: `slt r4 r1 rr2` compares the temperature in `r1` with the threshold in `r0`, or with itself while the cooling flag in `r2` is set, and a value is never below itself. The outputs are the flags. This needs a reading that is never NaN, because a state that holds through `not (t >= 293.15)` and one that holds through `t < 293.15` differ exactly there, so it is an `O2` step for gas sensors.

Iteration 76 widens iteration 66. A device write in a loop without a pause may now depend on several readings. When a tick ends between two readings, the first pass of the next tick writes a value computed from both ticks, and the following pass of the same tick replaces it. Nothing in the game runs between two instructions of one chip, so only the last value of a tick takes effect; what remains is the theoretical case that the game applies the two queued changes of a switch one after the other and another thread looks in between. The arena therefore compares only the state at the end of a tick for such loops, not the list of changes. A slot reading of the device that is written is allowed as well, because a logic write does not change a slot within the tick.

Iteration 77 adds a range for `pow` with a positive constant base and removes `max(c, x)` and `min(c, x)` when the range of `x` already lies on the right side of `c` and `x` is never NaN. With the constant first, the game returns `x` itself for equal values, so the sign of a zero is kept. At `O2` a gas sensor pressure is not negative, so `max(0, pressure * 0.5 ** n)` is the product.

Iteration 78 recognizes a loop whose state takes the values 0 to N-1 and in every state either stays or moves on to the next one (`src/opt/states.ts`). Each state's condition is computed into the register with the state's number, `rr<state>` is then the condition that counts, and `add state state rr<state>` with `mod state state N` advances. Other values carried around the loop use `select x rr<state> reset stay`. A value that is not read in a state and is reset on leaving it may take any value there, which lets a tick counter simply count. The enum encoding search supplies the cyclic order. The lock example goes from 21 lines to 17.

Iteration 79 extends the lookups of iteration 51: a nested choice on two flags reads the inner flag directly, and a short chain of pure operations between a select and its only reader is evaluated per arm, so `thin and not toxic` written to `On` becomes `rr<toxic>` with `thin` in `r0` and a register whose value is always below 1 in `r1`.

Iteration 80 replaces `add r3 sp -96`, `add r2 r1 r3` and `get r2 db r2` in a copy loop by `get r2 db r1` and `add r1 r1 1`. The base register must be dead after the loop and provably a whole number, so that stepping it is bit-identical to adding the counter.

Iteration 81 lets a flag that starts at zero live in `sp`, which needs no start value, even when it indexes a table in which it was its own entry. Another register that provably stores the same bit in an `On` write takes its place in the table.

Iteration 82 handles two loops over the stack pointer that end in the same instructions and a pause (`src/backend/tails.ts`). The second loop jumps into the tail of the first. After the shared pause a register that mirrors the pointer of the first loop tells the two apart. The writes of the second loop to other devices move in front of the tail, which changes their order within the tick, so this is an `O2` step.

Iterations 83 to 96 turn the hand-written listings of the second survey into passes. Each pass checks its preconditions on the emitted code, works on a copy and only replaces the program when the result is shorter. The less obvious ones:

Iteration 83 generalizes iteration 82: the second loop may need only some of the shared steps, and a step that reads `rrN` in the tail matches a plain register of the second loop when the pointer range proves that `N` is that register there. At `O1` no device access may change its place, and heatmap still drops from 28 to 25 lines.

Iteration 84 needs the gas sensor fact. A loop that is only entered when `0 <= p < 50` can count in `p`'s register with a step of 64, and after the loop the guard is certain to jump away, so re-running it is the pause and the way back to the idle path.

Iteration 87 uses that a thermostat's bands lie mirrored around the threshold where both return to rest. The reading is mirrored once (`t2 = 586.3 - t`), the state is one index in `sp`, and `rr16` picks the right-hand side of both comparisons from the threshold, `t` and `t2`. A value is never below itself, which blocks the other band. The pass searches the mirror point among neighboring doubles and checks every comparison exactly at its threshold and the next double.

Iteration 89 recognizes a state machine whose states share a prefix of instructions. The prefix becomes a subroutine that ends in `j ra`, so the return address is the state, and a linked branch to a negative line pauses, changes the state and calls in one instruction. The game's `_BGTAL_Operation` and its relatives set `ra` before they return the raw target, so a negative target pauses like a plain jump.

Iteration 90 uses `sap x b c`, which the game computes in double precision as `|x - b| <= max(c * max(|x|, |b|), 1.12e-44)`. For a finite `x` the result is 1 exactly on a band `[b(1 - c), b / (1 - c)]` up to rounding. The compiler searches `b` and `c` near `sqrt(lo * hi)` and accepts a pair only when the result flips exactly at both edges and a margin of rounding errors proves monotonicity in between. Infinity would compare equal to itself, so the reading has to be finite. The same audit found that `sna` is not the negation of `sap` for NaN; both give 0, and the simulator now does the same.

Iterations 91, 92 and 94 are checked by a small equivalence prover (`src/backend/replay.ts`) that runs the old and the new listing side by side with symbolic readings until their joint state repeats. A rewrite it cannot decide is dropped.

Iteration 95 lets a loop with its counter in `sp` write its value through `rr16`, so iteration n leaves it in register n. A cell of the chip's memory that is read after the loop is then still in a register, and a value read before the loop that the first iteration reads again is the copy in `r1`. At `O2` a dial read with a clamped whole index picks the register directly.

Iteration 96 shifts a block of up to 15 cells by one: `peek rr16` loads it into `r1` to `r15` while counting down, the new value goes into `r0`, and `push rr16` stores all of them while counting up. The game resolves `rr16` in `push` before `sp` moves and in `pop` after, which the simulator matches.

Iteration 61's audit continued while these passes were written: iteration 59 replaced a state value by a linked line number even when a comparison could produce the same value, or when the value was 0 and the state was tested for zero. A program with three states and `{ effort: 30 }` showed it. The pass now rejects both cases, and no program in the suite got longer.

The size check caps `O1` at 821 lines for the original 62, 877 for the 66 and 1,046 in total, and `O2` at 782, 838 and 994.

### What hand optimization finds

To see how far the suite is from what a person can do, the emitted programs were shortened by hand in two rounds and every hand version was checked with the same differential test. Iterations 67 to 96 turn almost all of it into general passes. What is still open:

| Idea | Programs | Lines |
| --- | --- | ---: |
| Step a pump rate through a self-indexing `ext` chain whose values beyond the pump range are free | irrigator | 1 |
| Run 16 passes of 8 instructions in one tick, exactly the budget | unpack | 1 |
| Share loop tails and fold closing ticks at `O1` where they reorder writes to different devices within a tick | loadtest, valves | 6 |

The first needs a table search that found nothing in reasonable time, the second leaves no margin in the budget, and the third is only allowed under the game rules.

## Version 8

The default arena measures 76 programs: the 66 of version 7 and the ten repository examples. `baseline-v8.json` joins the two pinned baselines (1,319 lines for the 66 and 206 for the examples), so every source hash and starting count is unchanged. With the compiler of iteration 33 the suite totals 1,144 lines (955 + 189).

Iterations 34 to 37 each remove one line. No program grew. The 66 are at 953 lines, the examples at 187 and the full set at 1,140 (385 of 1,525 lines saved, 25.25%). The size check caps the original 62 at 894, the 66 at 953 and the total at 1,140.

| Iteration | Change | Program | Original 66 | Examples | Total |
| ---: | --- | --- | ---: | ---: | ---: |
| 34 | Write the branch condition when a store sunk below a branch would merge 1 and 0 | counter | 955 | 188 | 1,143 |
| 35 | Form the clamp range check when its two comparisons sit in a longer conjunction | atmosphere | 954 | 188 | 1,142 |
| 36 | Swap the arms of a select whose flag is an inverted value | base | 953 | 188 | 1,141 |
| 37 | Try moving an operation shared by branches that are not siblings above them | features | 953 | 187 | 1,140 |

Always moving shared operations up made `structs` six lines longer, so iteration 37 is a search step that is only kept when the measured result is shorter.

Iterations 38 to 60 remove 57 more lines from 41 programs. No program grew. The 66 are at 907 lines, the examples at 176 and the full set at 1,083 (442 of 1,525 lines saved, 28.98%). The size check caps the original 62 at 849, the 66 at 907 and the total at 1,083.

| Iteration | Change | Programs | Original 66 | Examples | Total |
| ---: | --- | --- | ---: | ---: | ---: |
| 38 | Join a pause in front of a loop branch with the branch and reuse a pausing jump for the exit | alarm | 952 | 187 | 1,139 |
| 39 | Treat slot occupancy as a truth value | features | 952 | 186 | 1,138 |
| 40 | Push before a negated one-based sample and divide the pointer by the negated divisor | leak | 951 | 186 | 1,137 |
| 41 | Limit a sorting class read to the values of its enum | sortclass | 951 | 184 | 1,135 |
| 42 | Read a function of a small enum from a packed table | sortclass | 951 | 183 | 1,134 |
| 43 | Step a short cyclic counter through a packed table | blinker | 950 | 183 | 1,133 |
| 44 | Join a final sample at the wrapped counter value with a circular loop | softstart | 947 | 183 | 1,130 |
| 45 | Wrap a ramp that rises and falls and take a minimum | dimmer | 946 | 183 | 1,129 |
| 46 | Turn a final tick of constant writes into the wrapped pass of a circular loop | thermal | 945 | 183 | 1,128 |
| 47 | Count the filled pointer back down in a second loop | playback | 944 | 183 | 1,127 |
| 48 | Keep a power of two of a wrapping counter as a doubling state | bitwalk, gain | 942 | 183 | 1,125 |
| 49 | Scale a wrapping counter so a switch reads it without a comparison | growlight, greenhouse, library | 940 | 182 | 1,122 |
| 50 | Pause a loop that fills one tick with a branch to the next line | atmosphere, battery, conveyors, dashboard, irrigation, levels, telemetry, zones | 932 | 182 | 1,114 |
| 51 | Read `and` and `or` of two conditions through an indirect register | 15 programs | 913 | 180 | 1,093 |
| 52 | Combine a packed cyclic counter with a second value in one instruction | base | 912 | 180 | 1,092 |
| 53 | Keep one constant choice in a start register when line 0 is free | tankdisplay | 911 | 180 | 1,091 |
| 54 | Write a fresh condition through the state register it is combined with | generator | 910 | 180 | 1,090 |
| 55 | Keep the same register for a repeated result when registers are assigned in program order | arrays | 910 | 179 | 1,089 |
| 56 | Measure the indirect write without the table reads when both cannot be placed | rooms | 910 | 178 | 1,088 |
| 57 | Share one guarded write between opposite writes under conditions that exclude each other | counter | 910 | 177 | 1,087 |
| 58 | Start a counter from the link register when its loop is only entered by a branch | alarm | 909 | 177 | 1,086 |
| 59 | Use the line a jump links to as the state value that is set in front of it | features | 909 | 176 | 1,085 |
| 60 | Interpolate a scaled share between zero and one in one instruction | greenhouse | 907 | 176 | 1,083 |

Iteration 51 covers sorter, atmosphere, conveyors, zones, curing, dispatch, heatmap, pumpcurve, solarlog, the five profiles and furnace. `greenhouse` in `profiles/` lost four lines, `curing`, `loadtest` and `furnace` two each. It includes a step that delays an operation to its first use, which frees `r0` and `r1` for a second lookup in `curing`.

Iterations 39 and 41 rely on two facts about the game: a slot reports `Occupied` as 0 or 1 and `SortingClass` as a member of its enum. The simulator already generates only such values for these two slot properties. The compiler drops the assumption for a program that writes the property itself. Every other device and memory read can still be any number, including NaN.

Iterations 49 to 51 use three properties of the chip that earlier iterations left alone. A conditional branch to its own next line with a negative target is a pause that only happens when the condition holds. A program that needs a start value anyway can spend line 0 on it and end in `j -1`, which pays for the line with the pause it no longer needs. And `rr0` reads `r0` or `r1` depending on a flag in `r0`, so `a and b` needs no instruction when `a` sits in `r0` and `b` in `r1`, and `a or b` none when `a` sits in `r1` and `b` in `r0`.

Iteration 54 uses an indirect register as a destination. With the state in `r0`, `slt rr0 r2 0.2` writes the comparison into `r0` while the state is 0 and into `r1` while it is 1, so the state becomes `state or ratio < 0.2` without an `or`. A state that holds between two thresholds enters the same way and leaves with a `select`, which saves the `seqz` that kept it for NaN. Only one state per program can use this, because `r1` must be free at that line.

Iteration 57 handles `if cold { heater.On <- true } else if hot { heater.On <- false; ... }`. Both writes store the value of `cold`, and `cold` and `hot` cannot hold together, so one write behind `beq cold hot` replaces the two writes and a jump.

Iterations 58 and 59 use `jal` and the linking branches, which store the number of the next line in `ra` when they jump. A loop that is only entered by one branch starts its counter there and shifts the bound: `bltal r0 50 3` leaves 2 in `ra`, and the loop runs while `ra` is below 8. A state value that is only assigned right in front of a jump becomes that line number, so `move r1 2` and `j 2` turn into `jal 2`, and the test for the state compares with 36.

Iteration 60 turns `288 + 12 * max(0, sin(x))` into `lerp r4 288 300 r0`. The instruction clamps its weight to the range from 0 to 1, which covers the `max` because a sine never exceeds 1, and it multiplies and adds in the same order as the source. The test `daylight > 0.1` reads the sine directly.

The compiler now measures more layouts per program, so the arena takes about one and a half times as long as at iteration 37.

### Floor

An IC10 instruction makes at most one device access, and a program that pauses once per pass needs two lines for the pause and the jump back. Counting only the distinct device reads and writes in the 76 emitted programs plus those two lines gives 440 lines, before any arithmetic, comparison, counter or stack instruction. A total of 400 lines or less is therefore out of reach for this suite, and it would need an average of 5.26 lines per program when the smallest ones (`vents` and `overheat`, 5 lines each) are proven minimal in [the optimization notes](../docs/optimization.md).

## Version 7

Run `bun run arena --v7` for the previous suite. It measures 66 programs. Each source hash and its line count from compiler `c012786` are pinned in `baseline-v7.json`. Every baseline program fits on a chip. The original 62 fell from 905 to 890 lines. Four additional programs in `curves/` fell from 414 to 59. In total 14 programs shrank, none grew, and 370 of 1,319 lines were saved (28.05%).

Iteration 31 fixed behavior instead of size. An ordered comparison such as `x > 5` is no longer replaced by an inverted one when an operand can be NaN, because both `x > 5` and `x <= 5` are false for NaN. Two pauses in a row are no longer merged into one. Five programs grew by 7 lines in total: airlock and generator by 2 each, atmosphere, base and alarm by 1 each. The original 62 were then at 897 lines and the full set at 956 (363 lines saved, 27.52%).

Iteration 32 rebuilds threshold ladders as a binary search and reads selects through indirect registers. `base` shrank by one line and none grew. The original 62 are now at 896 lines and the full set at 955 (364 lines saved, 27.60%). The size checks used these two numbers as caps until version 8 lowered them to 894 and 953.

Iteration 33 reads ladders with evenly spaced thresholds from a packed table. No arena program has such a ladder, so the totals stay the same.

| New program | Behavior | Before | Now |
| --- | --- | ---: | ---: |
| dosing | Increase pump rate with a square root and sample pressure | 116 | 16 |
| gradient | Interpolate room temperature targets over timed intervals | 92 | 13 |
| leak | Compare pressure loss against an exponential decay curve | 98 | 16 |
| panels | Sweep the vertical angle around the sun and log power | 108 | 14 |

| Iteration | Change | Original 62 | Curves | Saved |
| ---: | --- | ---: | ---: | ---: |
| 1 | Fold stack addresses separately from sampled formulas | 900 | | 5 |
| 2 | Extract a bit field with one instruction | 899 | | 1 |
| 3 | Derive a quadratic target from the stack pointer | 898 | | 1 |
| 4 | Shift bounded integers for floor division | 897 | | 1 |
| 5 | Track single bits through stack writes | 896 | | 1 |
| 6 | Increment one-based fractional counters before use | 894 | | 2 |
| 7 | Combine divisors after checking every sample | 893 | | 1 |
| 8 | Try forming loops before folding formulas in smaller programs | 893 | 82 | 332 |
| 9 | Try retaining repeated reads to keep iterations uniform | 893 | 67 | 15 |
| 10 | Align sensor registers and fold index offsets into subtraction | 893 | 59 | 8 |
| 11 | Repeat the default run | 893 | 59 | 0 |
| 12 | Try beam width 2 and patience 2 | 893 | 59 | 0 |
| 13 | Try beam width 12 and patience 5 | 893 | 59 | 0 |
| 14 | Reverse independent reductions and pop adjacent stack values | 892 | 59 | 1 |
| 15 | Combine signed thermostat transitions | 891 | 59 | 1 |
| 18 | Recheck after expanding simulated inputs | 891 | 59 | 0 |
| 22 | Recheck after clock and comparison changes | 891 | 59 | 0 |
| 26 | Recheck after simplifying state transitions | 891 | 59 | 0 |
| 28 | Check a pressure range with a clamp and equality | 890 | 59 | 1 |
| 30 | Repeat with stricter halt validation | 890 | 59 | 0 |
| 31 | Follow the source for NaN readings and keep consecutive pauses | 897 | 59 | -7 |
| 32 | Bisect threshold ladders and read selects through indirect registers | 896 | 59 | 1 |
| 33 | Read evenly spaced ladders from a packed table | 896 | 59 | 0 |

The four curves entered the arena before iteration 8. Both the original compiler and the compiler after iteration 7 emitted 414 lines for them.

### Repository examples

`bun run arena --examples` measures ten programs separately. Their baseline in `baseline-examples.json` was recorded after iteration 15. Four examples shrank and none grew. Iteration 31 then added 4 lines to `rooms`, whose hysteresis has to keep its state when the temperature is NaN. Iteration 32 took one line off `library` by bisecting its color ladder. Iteration 33 took two more off by reading that ladder from a packed table with `lerp`, `sll` and `ext`. Iterations 34 and 37 took one line each off `counter` and `features`. Iteration 39 took another line off `features`, iterations 41 and 42 took three off `sortclass`, iteration 49 one off `library`, iteration 51 two off `furnace` and iteration 55 one off `arrays`, whose filtered sum now reads the reading through an indirect register inside its loop. Iterations 56 and 57 took one line each off `rooms` and `counter`, and iteration 59 another off `features`. The check caps the total at 176 lines, down from 206 (14.56%). Iteration numbers here and above follow the entire experiment. The CLI numbers snapshots independently for each suite.

| Iteration | Change | Lines | Saved |
| ---: | --- | ---: | ---: |
| 16 | Combine comparisons against a common threshold | 203 | 3 |
| 17 | Filter and sum sensor readings in one loop | 196 | 7 |
| 19 | Remove the empty average branch when its result must be zero | 195 | 1 |
| 20 | Share an inverted counter comparison | 194 | 1 |
| 21 | Eliminate a redundant clock wrap | 193 | 1 |
| 23 | Repeat with three search widths | 193 | 0 |
| 24 | Combine transitions to the same struct state | 191 | 2 |
| 25 | Hoist a shared increment out of both branches | 190 | 1 |
| 27 | Check pressure ranges with clamp and equality | 188 | 2 |
| 29 | Repeat with stricter halt validation | 188 | 0 |
| 31 | Follow the source for NaN readings and keep consecutive pauses | 192 | -4 |
| 32 | Bisect threshold ladders | 191 | 1 |
| 33 | Read evenly spaced ladders from a packed table | 189 | 2 |
| 34 | Write the branch condition below a sunk store | 188 | 1 |
| 37 | Try moving shared operations above non-sibling branches | 187 | 1 |
| 39 | Treat slot occupancy as a truth value | 186 | 1 |
| 41 | Limit a sorting class read to the values of its enum | 184 | 2 |
| 42 | Read a function of a small enum from a packed table | 183 | 1 |
| 49 | Scale a wrapping counter so a switch reads it without a comparison | 182 | 1 |
| 51 | Read `and` and `or` of two conditions through an indirect register | 180 | 2 |
| 55 | Keep the same register for a repeated result | 179 | 1 |
| 56 | Measure the indirect write without the table reads | 178 | 1 |
| 57 | Share one guarded write between exclusive conditions | 177 | 1 |
| 59 | Use the line a jump links to as a state value | 176 | 1 |

### Running another iteration

Run `bun run arena --history /tmp/solder-arena` before and after each compiler change. The first run compares against the pinned baseline. Each later run compares with the most recent numbered snapshot for that suite. Snapshots contain source hashes and line counts. A changed input, chip overflow or failed simulation stops the run before a new snapshot is written. A valid but larger result is saved so the next run reports the actual change. For automatic reruns on compiler edits, use `bun --watch bench/arena.ts --history /tmp/solder-arena`.

Add `--sweep` to try two more beam searches after measuring the default compiler. Each search reports how many lines it saves over the best validated results so far. The score and saved snapshot always describe the default compiler. Add `--show` to inspect the assembly. At iterations 27 and 28, neither extra search produced a smaller program in either suite.

### Validation

Each program runs from a cold start and four randomized states. The simulator and the unoptimized interpreter receive the same inputs for 600 ticks per run, or 1,100 for stress and profile programs. Two further runs per program mix NaN and infinite readings into the inputs and compare states, errors and halting. Together the two suites check 354,200 ticks. Inputs include devices addressed by reference ID, housing controls, slot occupancy and sorter classes. The arena checks ordered device changes, device and slot state, stack contents, remaining sleep time, errors, halting and the instruction budget.

As a separate check, the first push, stack write or device write in each improved program was changed to write 876543. The simulator detected all 18 mutations with seed 19847 within 45 ticks. These checks cover the sampled executions. They cannot prove equivalence for every possible input.

## Version 6

Run `bun run arena --v6` for the previous suite. It measures 62 programs against `baseline-v6.json`. The snapshot uses the default compiler at `98c16bc` with the five new sources in `profiles/`. SHA-256 hashes pin all inputs. Each new program exceeded the 128-line chip limit before optimization. The baseline runs those outputs in the simulator only.

| Program | Behavior | Before | Now |
| --- | --- | ---: | ---: |
| blender | Sweep gas mixtures and measure temperature drift after each change | 4,827 | 33 |
| flowmeter | Sweep square-root pump rates with a pressure limit and two history buffers | 5,890 | 32 |
| greenhouse | Follow a daylight curve with pressure interlocks and a paired log | 2,809 | 36 |
| loadtest | Compare battery reserves with a declining target and replay margins backwards | 5,530 | 36 |
| tracker | Vary panel angles on a cosine curve and smooth charge gains across cycles | 6,145 | 31 |
| Previous 57 | All programs through version 5 | 739 | 737 |
| **Total** | | **25,940** | **905** |

| Change | Lines | Saved this iteration |
| --- | ---: | ---: |
| Reuse the zero-based buffer pointer across recording and playback | 25,938 | 2 |
| Try recovering formulas during lowering | 25,938 | 0 |
| Keep arithmetic intact before forming loops | 1,050 | 24,888 |
| Also try leaving yields in source order | 905 | 145 |

The total fell by 96.51%. The five new programs account for 25,201 baseline lines and now use 168. The previous 57 shrank by 0.27%. The version 6 run requires a reduction of at least 95% overall and caps the previous 57 at 739 lines. It also checks the line count, line length and file size of each program.

Every program runs once with zeroed memory and registers and four times with randomized initial state. The simulator checks 600 ticks per run for the first 52 programs and 1,100 for each stress and profile controller. It compares each tick with the reference interpreter as described below. A mismatch reports the source, seed, tick, expected and actual behavior and assembly.

Run `bun run arena --save /tmp/round1.json` before editing the compiler. After each edit, run `bun run arena --compare /tmp/round1.json --save /tmp/round2.json` and advance both filenames for the next round. The per-program rows and iteration total use the supplied snapshot. Group and total savings use the pinned baseline. Snapshots are written only after simulation and cannot overwrite existing files.

## Version 5

Run `bun run arena --v5` to measure the previous 57 programs against `baseline-v5.json`. This snapshot used the default compiler at `9718e83` after adding the five workloads in `stress/` and before changing the compiler. Every source is pinned by SHA-256. The new controllers each process 256 samples. They dominate the baseline because that compiler skipped loop formation on inputs over 128 lines.

| Workload | Behavior | Before | Now |
| --- | --- | ---: | ---: |
| curing | Quadratic heat profile, pressure interlock and paired log | 4,355 | 26 |
| dispatch | Two battery banks, historical prediction and generator control | 5,889 | 25 |
| heatmap | Temperature and pressure interpolation, then reverse playback | 5,889 | 32 |
| pumpcurve | Pump sweep with delayed pressure and efficiency measurements | 4,867 | 27 |
| solarlog | Batch panel tracking and charge changes across cycles | 5,121 | 22 |
| Original 52 | All previous programs | 608 | 607 |
| **Total** | | **26,729** | **739** |

| Iteration | Change | Lines | Saved this iteration |
| ---: | --- | ---: | ---: |
| 1 | Form loops on oversized inputs | 740 | 25,989 |
| 2 | Wrap stack counters with derived values in resistance | 739 | 1 |

At `98c16bc` the total fell by 97.24%. The new workloads shrank by 99.49% and the original 52 by 0.16%. The version 5 run fails if the total exceeds 5% of the baseline, the original 52 exceed 608 lines, or any output violates the chip limits. Only `--record` permits oversized stress outputs for baseline simulation. These are marked as overflow and still have to pass execution checks.

The original version 5 run compared the generated IC10 against the unoptimized IR interpreter with four deterministic seeds, 600 ticks per original program and 1,100 per stress program. This covers at least two cycles for each new controller. The arena checks device changes in order, device and slot values, stack memory, sleep state, execution errors and the instruction budget. It rejects a continuous program that halts and a chip that continues after the interpreter finishes. These checks sample behavior in the simulator.

## Fixed 52-program run

Run `bun run arena --v4` for the previous suite. It compares each program with `baseline-8a4b7ee.json`, measured before this round of changes. All 52 sources are unchanged. The score fell from 655 to 608 lines (47 saved, 7.18%). Nineteen programs shrank and none grew. A 95% cut from 655 would allow only 32 lines for 52 separate nonempty programs.

| Iteration | Change | Lines | Saved |
| ---: | --- | ---: | ---: |
| 1 | Try earlier yields before repeated calculations | 648 | 7 |
| 2 | Descending reads with `pop` | 645 | 3 |
| 3 | Derive scales and squares from counters | 641 | 4 |
| 4 | Try keeping identity operations in loops | 634 | 7 |
| 5 | Fold mirrored ramps | 629 | 5 |
| 6 | Share a counter across periodic states | 624 | 5 |
| 7 | Wrap circular counters with `mod` | 621 | 3 |
| 8 | Fuse independent memory passes | 617 | 4 |
| 9 | Reuse a balanced stack pointer | 616 | 1 |
| 10 | Divide the pointer by the record width | 615 | 1 |
| 11 | Merge guarded threshold tests | 614 | 1 |
| 12 | Carry a comparison result between ticks | 613 | 1 |
| 13 | Select a bound before comparing | 612 | 1 |
| 14 | Simplify nested selects | 611 | 1 |
| 15 | Share inverted boolean tests | 609 | 2 |
| 16 | Clamp signed states | 608 | 1 |

A separate wider search after iteration 15 found no further savings across the 52 programs. Iteration 16 added a new rewrite to close the gap with the hand-written thermostat. The final score saves 2,025 lines (76.91%) against the historical 2,633-line baseline.

## Version 4 history

The historical baseline in `baseline-v4.json` was recorded with the default compiler at `b28bc03`. It includes all 33 previous programs and 19 programs in `sequences/`. These stress long timed control sequences, data logging, scaling, bit masks and nonlinear ramps. All 52 baseline programs fit on a chip and passed simulation before optimization.

| Change | Lines | Saved this iteration | Total reduction |
| --- | ---: | ---: | ---: |
| Baseline | 2,633 | 0 | 0% |
| Loops across sleeps | 1,854 | 779 | 29.59% |
| Exact fractional steps | 1,155 | 699 | 56.13% |
| Power-of-two multipliers | 942 | 213 | 64.22% |
| Changing strides for quadratic sequences | 660 | 282 | 74.93% |
| Earlier pushes and counter reuse | 655 | 5 | 75.12% |

At `8a4b7ee` the previous programs had gone from 448 to 446 lines. Smoothing and playback each saved one line. The sequences went from 2,185 to 209. Long unrolled sequences account for most of the baseline lines, so these savings are specific to this workload mix.

Version 4 retains its limit of 608 lines. Versions 1 through 3 require at least 30% savings against their respective baselines. To measure a new corpus, keep a copy of the old baseline and run `bun run arena --record` with the original compiler and no baseline file present. Recording refuses to overwrite a file. Use `bun run bench` for the separate hand-written reference comparison.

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

The loop pass compares repeated instruction sequences after register allocation. It preserves physical register operands and replaces regularly spaced pin numbers, memory or slot indices and numeric operands with fresh counters. Fractional steps must be multiples of 2^-20 with input magnitudes up to 2^31. Geometric counters use exact power-of-two multipliers on positive values. Quadratic counters have a second register for the stride, which changes by a constant in the same direction as the initial step. Every operand must match the predicted value in every copy. Each distinct stride gets one increment. Sequences with the same stride use offsets from a shared counter. When the stack pointer is free, a write or a series of consecutive writes can use `push` even before independent operations in a straight-line loop. An adjacent loop can reuse the previous counter on fallthrough if no jump targets its entry and the register and value match. The pass checks that each use of a shared address sees the correct pointer value. Multiple pushes require a straight-line body. Forward branches must land at matching offsets inside each copy. The pass rejects external jumps into the body, except at the first instruction of the first copy, and rejects unbounded paths within a tick. The compiler measures the longest instruction path between pauses. In a straight-line body with a yield or sleep, the loop overhead runs at most once per tick. The budget includes the instruction to resume a sleep. Identical repetitions can use a dedicated counter even when no operand varies. For inputs up to 128 lines, dynamic programming chooses the combination of non-overlapping loops with the greatest savings within the chip's instruction budget, including counter setup, updates and branches.

If the best result still exceeds the chip limit, the compiler can retry with constant arithmetic intact. For example, folding `sqrt(n)` into a different literal at every step hides the integer sequence. Keeping the square root inside the loop allows one instruction to serve every step. The search tries both the usual instruction schedule and the original yield order. Moving arithmetic across a yield can leave a separate first or last sample outside the loop. The compiler only accepts a smaller candidate that forms a loop within the tick budget.

For larger inputs the compiler scans left to right, considering bodies up to one chip long. It keeps the candidate with the greatest savings at the current position, deducts its overhead from the remaining instruction budget and skips the consumed copies. This avoids building a table for thousands of overlapping candidates. The greedy choice can miss better combinations. A circular stack loop can wrap with `mod` if all other values are derived from the pointer. Independent counters still need their own initialization on restart.

When a layout uses a counted loop, the search also tries converting multiple branches to selects together and hoisting computations from several branch arms together. Changing just one copy can break the repetition and hide a smaller solution.

Instruction selection also shares equality and inequality checks in a block. When a boolean expression consumes the only use of one comparison, a select can use its opposite and avoid recomputing the test.
