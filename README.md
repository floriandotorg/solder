# Solder

Solder is a functional programming language for the programmable IC10 chip in **Stationeers**. The compiler translates it to IC10 assembly and optimizes aggressively for **as few lines as possible**, because an IC only holds 128 lines.

The name comes from the solder ingot in the game.

**Try it in the browser: [floriandotorg.github.io/solder](https://floriandotorg.github.io/solder/)**. The editor has autocompletion and compiles while you type. The IC10 output appears next to it, ready to copy. All types and properties are based on the game data of Stationeers 0.2.6429.27802.

Source code: [github.com/floriandotorg/solder](https://github.com/floriandotorg/solder)

```solder
// Keeps a room between two temperatures.
enum Mode { Idle, Heating, Cooling }

device room: GasSensor at d0
device heater: WallHeater at d1
device cooler: WallCooler at d2
devices lights: WallLight

fn next(mode: Mode, t: num): Mode = match mode {
  Idle if t < 290.15 => Heating,
  Idle if t > 296.15 => Cooling,
  Heating if t >= 293.15 => Idle,
  Cooling if t <= 293.15 => Idle,
  _ => mode,
}

fn main(mode: Mode = Idle) {
  let m = next(mode, room.Temperature)
  heater.On <- m == Heating
  cooler.On <- m == Cooling
  lights.On <- m != Idle
  yield
  main(m)
}
```

compiles to 15 lines of IC10. The compiler chooses `Idle=0`, `Heating=-1` and `Cooling=1`. It keeps the mode in `sp`, which starts at zero. Idle mode tests the edges of the temperature band. Both active modes test the target temperature. The final `lerp` selects the next mode using the sign of the current mode.

```
l r2 d0 Temperature
select r1 sp 293.15 290.15
select r3 sp 293.15 296.15
sge r1 r2 r1
sle r2 r2 r3
sne r2 sp r2
sub r1 r1 r2
lerp sp r1 r2 sp
seq r1 sp -1
s d1 On r1
s d2 On sp
snez r1 sp
sb HASH("StructureWallLight") On r1
yield
j 0
```

## Quick start

```fish
bun install
bun run dev                                              # website locally at http://localhost:5173
bun src/cli.ts examples/thermostat.solder              # IC10 on stdout
bun src/cli.ts examples/thermostat.solder -o out.ic10 --stats
bun test                                                 # tests including equivalence fuzzing
bun run arena                                            # check assembly size and simulated behavior
bun bench/run.ts --show                                  # benchmarks against hand-optimized code
```

Prefab and name hashes appear as `HASH("StructureWallLight")` rather than as long numbers; the game computes the same value. Where that would push a line over 90 characters, the number stays.

Paste the output into the IC editor exactly as it is: jump targets are absolute line numbers, and extra lines in front would shift them. A negative jump target like `j -3` is intentional (pause until the next tick, then continue at line 3).

CLI options: `--stats` (lines, characters, search statistics), `--effort <n>` (number of enum encodings to try, default 120; the search is deterministic), `--fast` (faster, narrower search), `--ir` (print the optimized IR), `--O0`, `--O1` (default) and `--O2` (see [optimization levels](#optimization-levels)). The compiler warns when a program exceeds the game's limits (128 lines, 90 characters per line, 4096 characters in total).

Run `bun run arena --history /tmp/solder-arena` before and after a compiler change to compare validated assembly line counts. Add `--examples` to measure the ten examples alone, `--v7` for the suite without them, or `--sweep` to try two more search widths. The [arena guide](bench/README.md) records the savings from each iteration.

## Language

### Devices and types from the game

All device types and their logic properties come straight from the game files (see [Game data](#game-data)). A device type is named after its prefab without the prefix (`WallLight`, `SolarPanel`, `GasSensor`, `DaylightSensor`, ...) or with the full prefab name (`StructureWallLight`).

```solder
device sensor: GasSensor at d0           // device on pin d0..d5
device remote: LogicMemory id 4242       // device by reference ID (ld/sd)
devices panels: SolarPanel               // all devices of this type on the network (lb/sb)
devices lobby: WallLight named "Lobby"   // all with this name (lbn/sbn)
// self is the IC housing (db)
```

Each pin, reference ID and device group can be declared only once. A second `device b: GasSensor at d0` is an error: `'b' is on pin d0, which 'a' already uses`.

The type determines what may be read and written. `light.Temperature` on a `WallLight` is a compile error that lists the allowed properties:

```
3:8: WallLight (Wall Light) cannot write Temperature; writeable: Lock, On
```

| Expression | Meaning | IC10 |
|---|---|---|
| `sensor.Temperature` | read a property | `l` |
| `heater.On <- t < 290` | write a property | `s` |
| `panels.Charge.sum` (`.avg`, `.min`, `.max`) | batch read | `lb` |
| `panels.count` | number on the network | `lb ... Count` |
| `panels.Horizontal <- h` | batch write | `sb` |
| `sorter.slot(0).OccupantHash` | read a slot | `ls` |
| `pumps.slot(0).Quantity.sum` | batch slot read | `lbs` |
| `furnace.reagent("Iron").Contents` (`.Required`, `.Recipe`, `.TotalContents`) | read a reagent | `lr` |
| `self.mem(3) <- x`, `self.mem(3)` | memory (the IC's stack) | `put`, `get` |
| `sensor.present` | is the device connected? | `sdse` |
| `WallLight.hash`, `hash("ItemIronOre")` | prefab hash as a constant | |

Properties like `On`, `Open`, `Lock`, `Activate`, `Power`, `Error` are `bool`, `Color` is the game enum `Color`, everything else is `num`.

### Values and types

* `num` (floating point), `bool`, enums, tuples, arrays, structs, functions and devices.
* Custom enums: `enum Mode { Idle, Heating, Cooling }`, also with values: `enum Level { Low = 10, High = 20 }`.
* Game enums are built in: `Color.Red`, `GasType.Oxygen`, `SortingClass.Ores`, `SlotClass.Ore`, `Vent.Outward`, `AirCon.Cold`, `Sound.Alarm2`, ... (26 enums, extracted from the game into `src/game/enums.solder`).
* Enums can only be compared with `==`/`!=` and taken apart with `match`. `num(e)` converts to a number.
* Constants are evaluated at compile time and may use other constants, function calls, `if` and `match`: `const B = double(A)`.
* Comparisons yield `bool`, and `and`/`or`/`not` require `bool`. A `bool` may be used wherever a `num` is expected (0/1).

### Functions, loops and state machines

There is no loop statement. Repetition is **tail recursion**: a call in tail position becomes a jump. This makes functions directly usable as the states of a state machine:

```solder
fn lit(n: num) {
  light.On <- true
  yield
  if n > 1 { lit(n - 1) } else { dark(3) }
}

fn dark(n: num) {
  light.On <- false
  yield
  if n > 1 { dark(n - 1) } else { lit(5) }
}

fn main() = lit(5)
```

All other calls are inlined. Recursion that is not in tail position is an error. `main` is the entry point; its parameters need initial values and form the state of the main loop.

More expressions:

```solder
let (hundreds, rest) = (p / 100, p % 100)        // tuples and destructuring
let inc = fn(v) => v + 1                          // lambdas
fn twice(f, x) = f(f(x))                          // higher-order functions
let c = if p > 5000 { Color.Red } else { Color.Green }
let band = match round(p / 1000) {                // numbers, ranges, enums, tuples, guards
  0 => 1,
  1..=3 => 2,
  _ => 3,
}
```

Statements in blocks: `let`, assignments to devices (`<-`), `yield` (wait one tick), `sleep s` (seconds), `wait condition` (wait until true), `halt`.

Built-in functions: `abs sqrt round trunc ceil floor exp log sin cos tan asin acos atan atan2 pow sgn min max clamp lerp isnan approx rand num bits hash str`. Operators: `+ - * / % **`, comparisons, `and or not`, bitwise `& | ^ ~ << >> >>>`.

A constant used as a `match` pattern is compared by value instead of binding a new name, so `match h { IRON_ORE => ..., _ => ... }` works as expected.

### Arrays

Arrays have a length known at compile time; their elements can be anything, including sensor readings, devices, tuples, structs and functions. The compiler unrolls array operations and can turn repeated instructions back into counted loops when that saves lines and fits the tick budget.

```solder
device a: GasSensor at d0
device b: GasSensor at d1
device c: GasSensor at d2
device display: ConsoleLED5 at d3

fn main(history: [num] = [0, 0, 0, 0]) {
  let pressures = [a, b, c].map(fn(s) => s.Pressure)
  let valid = pressures.filter(fn(p) => p > 1 and p < 1000)
  let next = history.drop(1).append(valid.average())
  display.Setting <- next.average()
  yield
  main(next)
}
```

* Create: `[a, b, c]`, `range(5)`, `range(2, 10, 2)`, `repeat(0, 4)`.
* Read: `xs[i]` (a runtime index selects without branches; an index outside the array gives the last element), `xs.length`, `first`, `last`, `find`, `indexOf`, `contains`.
* Transform: `map` (optionally with the index), `filter`, `reverse`, `take`, `drop`, `append`, `prepend`, `concat`, `set`, `zip`, `withIndex`, `sort`.
* Reduce: `fold`, `reduce`, `sum`, `product`, `min`, `max`, `average`, `count`, `any`, `all`, `none`. `forEach` runs a function for its effects, for example on a list of devices.

`filter` keeps the array's length and remembers per element whether it passed. Reductions only see the kept elements, so no stack memory is needed. Arrays can be loop state (`history` above) and parameters can be typed as `[num]`.

### Structs

```solder
struct Point { x: num, y: num }

fn describe(p: Point) = match p {
  Point(x: 0, y) => y,
  Point(x, y) => x + y,
}

fn main() {
  let p = Point(3, 4)                 // or Point(y: 4, x: 3)
  let Point(a, b) = p.with(y: 10)     // a changed copy, destructured
  self.Setting <- describe(p) + a + b
}
```

Functions belong to a struct through an `impl` block. Methods take `self` first and are called on values; the others are called on the type. Operators call methods, so structs can behave like numbers:

```solder
struct Money { amount: num }

impl Money {
  fn zero() = Money(0)
  fn add(self, other: Money) = Money(self.amount + other.amount)
  fn mul(self, k: num) = Money(self.amount * k)
  fn rmul(self, k: num) = Money(self.amount * k)
}

fn main() {
  let total = Money(3) + 2 * Money(5) + Money.zero()
  self.Setting <- total.amount
}
```

`+ - * / %` call `add sub mul div mod`, unary `-` calls `neg`, and with a number on the left (`2 * m`) the right operand's `rmul` (`radd`, `rsub`, ...) is called. `==` compares field by field unless the struct defines `eq`. Inside a method `self` is the struct value, not the IC housing.

Field types are checked on construction, struct patterns work in `let` and `match`, and structs can be loop state, array elements and fields of other structs. Each field lives in its own register; a struct costs nothing extra.

### Functions as parameters

Functions are values. Pass named functions, lambdas, built-ins or library functions to other functions, and return functions from functions. A parameter can declare a function type; the compiler then checks the number of arguments:

```solder
import std.math

fn apply(f: fn(num) -> num, x: num): num = f(x)
fn compose(f: fn(num) -> num, g: fn(num) -> num) = fn(x) => f(g(x))
fn double(x: num) = x * 2

fn main() {
  let inc = fn(v) => v + 1
  self.Setting <- apply(double, 3) + apply(sqrt, 16) + apply(math.sq, 3) + compose(double, inc)(4)
}
```

Everything is inlined, so higher-order code compiles to the same IC10 as if you had written the calls out by hand. This example becomes a single `s db Setting 29`.

Arguments can also be passed by name, and parameters with defaults can be left out: `math.remap(x, inLo: 0, inHi: 100, outLo: 0, outHi: 1)`.

Functions are curried. A call with fewer arguments than required returns a function that waits for the rest, and `_` leaves any argument open:

```solder
fn add(a: num, b: num) = a + b

fn main() {
  let inc = add(1)
  self.Setting <- inc(2) + [1, 2, 3].map(add(10)).sum() + [5, 50, 500].map(clamp(_, 0, 100)).sum()
}
```

This works for your own functions, library functions (`[0, 50].map(math.remap(inLo: 0, inHi: 100, outLo: 0, outHi: 1))`) and built-ins. Parameters with a default value are filled in rather than curried. Like everything else it is resolved at compile time; this example becomes `s db Setting 194`.

### Standard library

The standard library is written in Solder itself (`src/std/*.solder`) and imported with `import`:

```solder
import std.math                      // use as math.hypot(3, 4)
import std.temperature as t          // use as t.toCelsius(k)
import std.atmos.isBreathable        // one name, unqualified
import std.control.{deadband, pid}   // several names
import std.time.*                    // everything
```

Library functions are inlined where you call them, so an import costs no lines and constant arguments are folded away at compile time.

| Module | Contents |
|---|---|
| `std.math` | Scaling into ranges and percentages (`remap`, `inverseLerp`, `percent`), rounding for displays, `between`, `min3`/`max3`, degree-based trigonometry for aiming, angle wrapping |
| `std.vector` | `Vec2` and `Vec3` with operators (`a + b`, `2 * v`, `-v`, `==`), `dot`, `cross`, `length`, `distance`, `normalize`, `angle`, `rotate`, `lerp`, `project`, `reflect`, `limit`, componentwise `min`/`max` |
| `std.temperature` | `celsius(20)` (computed at compile time) and `toCelsius` |
| `std.atmos` | The ideal gas law with the game's gas constant, partial pressures, breathability and toxins for a gas sensor, gas mixer settings for a mole ratio or a target temperature, specific heats, and the game's phase change curves |
| `std.control` | Hysteresis for heating and cooling, dead bands, edge detection, toggle buttons, P and PID controllers |
| `std.power` | Charge of a battery or the whole network, surplus, backup generator with hysteresis |
| `std.solar` | Sun tracking with calibration offsets and the `90 - V` flip, parking at night, day detection |
| `std.weather` | Storm warnings from a weather station |
| `std.plants` | The game's temperature, pressure and light requirements, grow light schedules, harvest checks for hydroponics |
| `std.items` | Prefab hashes of ores and ingots, group checks (`isOre`, `isAlloy`, ...), the ingot of an ore, furnace recipes for every ingot |
| `std.sorter` | Logic Sorter instructions: match by hash, sorting class, slot type or stack size |
| `std.color` | Colors from states, levels and thresholds |
| `std.time` | Ticks and seconds, periodic counters, blink patterns, `waitTicks` |
| `std.random` | Random ranges, whole numbers and chances |

The library was chosen by analysing about 2,000 public IC10 scripts from 50 GitHub repositories: it covers what those scripts compute again and again (battery hysteresis, solar offsets, gas mixer settings, sorter instructions, furnace recipes, storm warnings) and leaves out math that real scripts never use. The game constants (gas constant 8.3144, phase change coefficients, survival limits, plant requirements, furnace recipes, sorter encoding) come from the decompiled game code and data files of version 0.2.6429.27802.


Constants can hold structs, tuples and arrays too, as long as everything in them is known at compile time: `const HOME = Vec3(120, 4, -35)`.

The website's docs panel holds the whole language reference (programs and devices, values, expressions, loops, functions, arrays, structs, imports and how programs compile) next to an article with examples for every library function, built-in and array method, an article with all values for every game enum (including the `LogicType`, `LogicSlotType`, `BatchMode` and `ReagentMode` id enums documented for reference), an article for every one of the 1,177 device types listing its prefab, hash, slots and the properties it can read and write, and an article for each of the 154 IC10 instructions with the game's own operand pattern and description. Every example that shows a result (`math.hypot(3, 4) // => 5`) is executed by the test suite, and every example program — including the generated enum and device examples — is compiled.

### Optimization levels

One rule stands above everything else: the emitted program has to behave in the game exactly as the source says. The three levels differ in how that is known.

| Level | Output | What it relies on |
| --- | --- | --- |
| `O0` | Readable, no optimization. Devices keep their names (`alias room d0`), jump targets are labels, every pause is a `yield`. | Nothing beyond the instruction set. |
| `O1` (default) | Everything the compiler can prove from the instruction set alone. | Chip behavior that is checked against the decompiled game and exercised by the simulator with arbitrary inputs, including NaN and infinite readings on every device. |
| `O2` | `O1` plus optimizations that depend on how particular devices behave. | Device behavior read from the decompiled game code and the prefab data of game version 0.2.6429. It is checked as closely as possible, but a game update or an unusual device state can break it. |

What `O2` adds today:

* A `LogicDial` setting is a whole number that is never negative, so rounding it or taking `max(0, ...)` is dropped.
* `GasSensor` pressure, temperature, mole count and gas ratios, and `Battery` ratio, charge and maximum are never NaN, so comparisons on them may be inverted.
* `On`, `Open`, `Lock` and `Power` read 0 or 1 on every device.
* Volume pumps clamp a written `Setting` to their own range (0 to 10 litres, turbo pumps 0 to 100), so a wider `clamp` in the program is left to the pump.
* A state with a rest value and two opposite bands on a reading that is never NaN is kept as two flags, or, when the bands mirror each other around the shared return threshold, as one index that picks both comparison operands.
* A two-sided range test on a reading that is never infinite becomes one `sap` with searched constants.
* A counter can count in the register of a guard that bounds a non-negative reading, or hold a threshold itself when a non-negative reading never compares below its wrap value.
* Two loops that end in the same instructions share that tail, and a closing tick may be folded into a loop, even when that changes the order of writes to different devices within a tick. At `O1` both only happen when no device access changes its place.
* A constant written to a pump outside its range is replaced by the bound, and a repeated write of the current value that a later write of the same tick replaces may be added.
* A loop that keeps no state and only writes levels to devices it does not read, or values to the chip's memory, runs without `yield`. The chip repeats it until the 128 instructions of the tick are used up, and the state after every tick is the same. Such a chip always uses its full instruction budget.

The website has the same choice in the top bar, the CLI takes `--O0`, `--O1` and `--O2`, and `compile(source, { level })` takes 0, 1 or 2.

### Optimization levels

One rule stands above everything else: the emitted program has to behave in the game exactly as the source says. The three levels differ in how that is known.

| Level | Output | What it relies on |
| --- | --- | --- |
| `O0` | Readable, no optimization. Devices keep their names (`alias room d0`), jump targets are labels, every pause is a `yield`. | Nothing beyond the instruction set. |
| `O1` (default) | Everything the compiler can prove from the instruction set alone. | Chip behavior that is checked against the decompiled game and exercised by the simulator with arbitrary inputs, including NaN and infinite readings on every device. |
| `O2` | `O1` plus optimizations that depend on how particular devices behave. | Device behavior read from the decompiled game code and the prefab data of game version 0.2.6429. It is checked as closely as possible, but a game update or an unusual device state can break it. |

What `O2` adds today:

* A `LogicDial` setting is a whole number that is never negative, so rounding it or taking `max(0, ...)` is dropped.
* `GasSensor` pressure, temperature, mole count and gas ratios, and `Battery` ratio, charge and maximum are never NaN, so comparisons on them may be inverted.
* `On`, `Open`, `Lock` and `Power` read 0 or 1 on every device.
* Volume pumps clamp a written `Setting` to their own range (0 to 10 litres, turbo pumps 0 to 100), so a wider `clamp` in the program is left to the pump.
* A state with a rest value and two opposite bands on a reading that is never NaN is kept as two flags, or, when the bands mirror each other around the shared return threshold, as one index that picks both comparison operands.
* A two-sided range test on a reading that is never infinite becomes one `sap` with searched constants.
* A counter can count in the register of a guard that bounds a non-negative reading, or hold a threshold itself when a non-negative reading never compares below its wrap value.
* Two loops that end in the same instructions share that tail, and a closing tick may be folded into a loop, even when that changes the order of writes to different devices within a tick. At `O1` both only happen when no device access changes its place.
* A constant written to a pump outside its range is replaced by the bound, and a repeated write of the current value that a later write of the same tick replaces may be added.
* A loop that keeps no state and only writes levels to devices it does not read, or values to the chip's memory, runs without `yield`. The chip repeats it until the 128 instructions of the tick are used up, and the state after every tick is the same. Such a chip always uses its full instruction budget.

The website has the same choice in the top bar, the CLI takes `--O0`, `--O1` and `--O2`, and `compile(source, { level })` takes 0, 1 or 2.

### Semantics

* Every write is executed as often as it appears in the program. The compiler never merges writes across ticks, because players or other chips might change values in between.
* The order of reads and writes is preserved. Pure computations may be moved freely, even across `yield`.
* Reads may be executed speculatively, except on devices that are checked with `.present`.
* The results of comparisons with `nan` are unspecified. This lets the compiler invert conditions freely.
* The numeric values of custom enums are unobservable as long as the program does not apply `num(...)` to the enum. The compiler therefore chooses the encoding itself.

## Game data

The types are extracted from the installed game version by `tools/extract/extract.sh` (currently version 0.2.6429.27802):

1. `english.xml` provides prefab names and display names.
2. The prefabs in `resources.assets` are read with UnityPy and a type tree generator built from the managed DLLs. This yields the class (`Assets.Scripts.Objects.Electrical.SolarPanel`) and the serialized fields (`HasOnOffState`, `HasColorState`, `PrefabHash`, slots, ...) of every prefab.
3. The actual logic capabilities live in C# code (`CanLogicRead`/`CanLogicWrite`, inherited and dependent on the fields). Instead of reimplementing them, `Probe.cs` loads the game DLL in Mono, strips the static constructors with Mono.Cecil, creates an uninitialized object per prefab, sets the extracted fields and **calls the real game code** for all 358 LogicTypes.
4. Enums (`LogicType`, `LogicSlotType`, `Color`, `GasType`, `SortingClass`, ...) are read via reflection.

Result: 1177 devices with exact read and write permissions, 783 items with hashes, 358 LogicTypes, 26 game enums. The 154 IC10 instructions come with the descriptions and operand patterns the game itself uses in its IC editor (`ProgrammableChip.GetCommandDescription`/`GetCommandExample`, with the texts in `english.xml`).

The extractor writes everything as Solder code in `src/game`, and the compiler reads it from there:

| File | Contents |
|---|---|
| `chip.solder` | Game version, chip limits (`const LINES = 128`, ...) and the id enums `LogicType` (with the game's descriptions as doc comments), `LogicSlotType`, `BatchMode`, `ReagentMode` |
| `enums.solder` | The 26 game enums, such as `enum Color { Blue = 0, ... }` |
| `devices.solder` | 1177 device types as `prefab` declarations with their logic types, slots and descriptions |
| `items.solder` | 783 other prefabs (items, kits) by prefab name and display name |
| `ic10.generated.ts` | The 154 IC10 instructions with the game's operand patterns and descriptions, for hover in the IC10 output and the docs articles |

A device type looks like this:

```solder
/// While countless 'better' ways of cooking Food have been invented ...
prefab ApplianceMicrowave "Microwave" {
  read Power, Open, Error, Activate, Lock, Reagents, On, PrefabHash, ReferenceId
  write Open, Activate, Lock, On
  slots 1
}
```

A device type declaration has the syntax `prefab <name> "<display>" [ = <hash> ] [ { read ... write ... slots N } ]`. The first identifier is the prefab name, the string is the display name (the label shown in the editor and used for `named` matching), and `= <hash>` is optional. The optional braces hold only `read A, B, ...` (the logic types the type can read), `write C, D, ...` (the ones it can write) and `slots N` (its slot count); each listed logic type must be a logic type of the game. Programs can declare their own device types the same way, for example for modded devices. Hashes are not stored: a prefab's hash is the CRC32 of its name, as in the game.

## Project structure

| Path | Contents |
|---|---|
| `src/lang` | Lexer, parser, AST |
| `src/lower` | Type checking and translation to SSA IR with inlining, tail recursion and state machines |
| `src/opt` | IR optimizations (see [docs/optimization.md](docs/optimization.md)) |
| `src/search.ts`, `src/compiler.ts` | Measurement-driven beam search over transformations and enum encodings |
| `src/backend` | Instruction selection, register allocation, layout, peephole, output |
| `src/ic10` | Exact IC10 emulator, rebuilt from the decompiled game code |
| `src/interp` | IR interpreter (reference semantics) and differential fuzzing harness |
| `src/game` | The game data as Solder code (devices, items, enums, chip limits), generated by `tools/extract` |
| `src/std` | The standard library in Solder (`*.solder`), its doc catalog, and the generated source bundle (`bun run std` regenerates it and the one for `src/game`) |
| `src/service` | Language service for the editor: autocompletion, hover documentation (including IC10 instructions in the output, `ic10docs.ts`), doc index (including the generated game enum and device type articles in `gamedocs.ts`), error positions |
| `src/agent` | Coding agent: system prompt, tools, OpenRouter streaming client, agent loop |
| `web` | Website: CodeMirror editor, compiler in a web worker, IC10 view with copy button, docs and agent panels |
| `bench` | Benchmark programs, hand-optimized reference solutions, runner |
| `tools` | Game data extraction, pass bisection |
| `.github/workflows/pages.yml` | Tests, build and deploy to GitHub Pages |

## Tests

* `tests/machine.test.ts`: the emulator against known game semantics.
* `tests/equivalence.test.ts`: every example and benchmark is compiled and fuzzed tick by tick against the IR interpreter (random sensor values, edge values around program constants).
* `tests/fidelity.test.ts`: the same comparison with NaN and infinite readings mixed in, for the default compiler, a narrow search without enum encoding search and `--O0`, plus regression tests for pauses and signed zero.
* `tests/levels.test.ts`: the three optimization levels. Readable `O0` code with labels and device names behaves like the source, `O1` is the default, and `O2` is never longer.
* `tests/passes.test.ts`: every single optimization pass and search transformation is checked on its own against the reference semantics.
* `tests/service.test.ts`: the editor's autocompletion, hover (including IC10 instructions in the output) and error positions, and the game enum/device documentation index, search and links.
* `tests/agent.test.ts`: the agent's tools, the stream parser, the agent loop with a scripted model, and that every example in the system prompt compiles.
* `tests/data.test.ts`: arrays, structs, named arguments and their error messages.
* `tests/std.test.ts`: doc tests. Every result shown in a library, built-in, array method or language reference example is checked, every example program compiles (including every generated game enum and device type example), every hashed prefab exists in the game, and the generated library bundle is up to date.
* `bun tools/bisect.ts file.solder` finds the pass that changes a program's behavior.

## Website

`bun run dev` starts the site locally, `bun run build` writes it to `dist/`. The compiler runs unchanged in the browser, in a web worker:

* The editor compiles once at the selected optimization level when you pause typing. The previous IC10 stays visible with Copy disabled and a spinner in the status bar until the new result is ready. New input cancels the running compile.
* Autocompletion knows every device type and offers, per device, only the properties its type can read or write. To the left of `<-` it offers only writable ones. It also completes imports, library modules and their members (with signature and documentation), enum variants, batch modes, slot properties, reagent modes, functions and local names. `Ctrl+Space` opens it at any time.
* Hovering over a library function, module, built-in, game enum or variant, device type or device property shows its documentation. Library names, game enums and device types link to their article in the Docs panel; built-in device types also link to their page on the Stationeers Wiki (by display name; prefabs declared in the program have no wiki page and no docs article). F1 opens the full article for the name under the cursor, and the Docs button opens the searchable language reference together with the whole standard library, all built-ins, all game enums and every device type (listed A–Z under Device types).
* Hovering over an instruction at the start of a line in the IC10 output shows that instruction's operand pattern and the game's description, with a link to its article under IC10 instructions in the Docs panel; F1 there opens the article too.
* Errors are underlined in the editor. Clicking the message at the bottom jumps to the location.
* The grid above the output shows the 128 lines of an IC. Output line numbers start at 0, as in the game.
* Several programs can be open at once in tabs. "+" opens a new tab, a double click on a tab renames it, dragging a tab moves it, the cross or a middle click closes it (after asking, if the tab holds a program of your own). Each tab keeps its own undo history. All tabs, their order and their contents are stored in the browser, so they are still there when you come back.
* The example menu opens an example in a new tab, or in the current one if it is empty. "empty" and "+" open a tab with an empty `main` function.
* "Copy link" packs the program of the current tab, compressed, into the URL. Opening such a link adds the program as a new tab instead of replacing anything; if the same program is already open, its tab is selected.
* Every tab has its own agent chat. Switching tabs switches the chat; a running agent keeps working on its own tab in the background.

### Coding agent

The Agent button opens a chat with an LLM that writes and changes the program in the editor. It runs entirely in the browser and talks to [OpenRouter](https://openrouter.ai) directly:

* Enter an OpenRouter API key and pick a model under Settings. The key is stored in the browser's local storage and only sent to openrouter.ai. The model list is loaded from OpenRouter and shows the models that support tool calling.
* The agent gets a compact language and game reference as its system prompt (about 3,400 tokens, `src/agent/prompt.ts`). Everything else it looks up with tools, so the library does not flood its context:
  * `read_source`, `edit_source`, `write_source`: read and change the program. Every change is a normal editor transaction, so Ctrl+Z undoes it, and every change returns the compile result so the agent can fix its own errors.
  * `compile_source`: the IC10 output and its line count.
  * `search_docs`, `read_doc`: the standard library, built-ins, array methods, the language reference, the game's enums (`enum.Color`, `enum.LogicType`), device types (`device.GasSensor`) and IC10 instructions (`ic10.slt`).
  * `find_devices`, `device_info`: the game's device types and the properties each one can read and write.
* Answers stream in as they are written. Stop cancels a running request. New chat starts a fresh chat for the current tab; the old one stays in History, which lists every chat with its tab and time and can reopen or delete it. Chats are stored in the browser (the newest 50), so they survive a reload. The IC10 output stays visible next to the chat; the IC10 pane, the agent and the docs each have their own Close button.

The site is deployed to [floriandotorg.github.io/solder](https://floriandotorg.github.io/solder/) by `.github/workflows/pages.yml`. Every push to `main` runs type checking and tests, builds the site and deploys it to GitHub Pages. Pull requests are only tested and built. In a fork, set **Settings, Pages, Build and deployment, Source** to **GitHub Actions** once.
