# Assembly size arena

Run `bun run arena` from the repository root. Add `--show` to print the generated IC10. The arena uses the default compiler and counts the physical lines of each emitted program. The score is the sum of those counts, so a line saved has the same value in every program.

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
