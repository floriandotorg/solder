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

compiles to 17 lines of IC10. The compiler chose the enum encoding itself (`Idle=0, Heating=2, Cooling=1`) so that "too hot" directly serves as the next state, and it uses `sp` as a register that is guaranteed to start at zero for the state:

```
l r2 d0 Temperature
slt r1 r2 290.15
sgt r3 r2 296.15
select r1 r1 2 r3
beqz sp 9
sgt r1 r2 293.15
bne sp 2 9
sge sp r2 293.15
select r1 sp 0 2
seq sp r1 2
s d1 On sp
seq sp r1 1
s d2 On sp
sb -1860064656 On r1
move sp r1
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
bun bench/run.ts --show                                  # benchmarks against hand-optimized code
```

Paste the output into the IC editor exactly as it is: jump targets are absolute line numbers, and extra lines in front would shift them. A negative jump target like `j -3` is intentional (pause until the next tick, then continue at line 3).

CLI options: `--stats` (lines, characters, search statistics), `--effort <n>` (number of enum encodings to try, default 120; the search is deterministic), `--fast` (faster, narrower search), `--ir` (print the optimized IR), `--O0` (no optimization). The compiler warns when a program exceeds the game's limits (128 lines, 90 characters per line, 4096 characters in total).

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
| `self.mem(3) <- x`, `self.mem(3)` | memory (the IC's stack) | `put`, `get` |
| `sensor.present` | is the device connected? | `sdse` |
| `WallLight.hash`, `hash("ItemIronOre")` | prefab hash as a constant | |

Properties like `On`, `Open`, `Lock`, `Activate`, `Power`, `Error` are `bool`, `Color` is the game enum `Color`, everything else is `num`.

### Values and types

* `num` (floating point), `bool`, enums, tuples, functions and devices.
* Custom enums: `enum Mode { Idle, Heating, Cooling }`, also with values: `enum Level { Low = 10, High = 20 }`.
* Game enums are built in: `Color.Red`, `GasType.Oxygen`, `SortingClass.Ores`, `SlotClass.Ore`, `Vent.Outward`, `AirCon.Cold`, `Sound.Alarm2`, ... (26 enums, taken directly from the game).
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

### Semantics

* Every write is executed as often as it appears in the program. The compiler never merges writes across ticks, because players or other chips might change values in between.
* The order of reads and writes is preserved. Pure computations may be moved freely, even across `yield`.
* Reads may be executed speculatively, except on devices that are checked with `.present`.
* The results of comparisons with `nan` are unspecified. This lets the compiler invert conditions freely.
* The numeric values of custom enums are unobservable as long as the program does not apply `num(...)` to the enum. The compiler therefore chooses the encoding itself.

## Game data

The types are extracted from the installed game version (`tools/extract/extract.sh`, output in `src/game/gamedata.json`, currently version 0.2.6429.27802):

1. `english.xml` provides prefab names and display names.
2. The prefabs in `resources.assets` are read with UnityPy and a type tree generator built from the managed DLLs. This yields the class (`Assets.Scripts.Objects.Electrical.SolarPanel`) and the serialized fields (`HasOnOffState`, `HasColorState`, `PrefabHash`, slots, ...) of every prefab.
3. The actual logic capabilities live in C# code (`CanLogicRead`/`CanLogicWrite`, inherited and dependent on the fields). Instead of reimplementing them, `Probe.cs` loads the game DLL in Mono, strips the static constructors with Mono.Cecil, creates an uninitialized object per prefab, sets the extracted fields and **calls the real game code** for all 358 LogicTypes.
4. Enums (`LogicType`, `LogicSlotType`, `Color`, `GasType`, `SortingClass`, ...) are read via reflection.

Result: 1177 devices with exact read and write permissions, 783 items with hashes, 358 LogicTypes, 26 game enums.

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
| `src/service` | Language service for the editor: autocompletion from the game data, error positions |
| `web` | Website: CodeMirror editor, compiler in a web worker, IC10 view with copy button |
| `bench` | Benchmark programs, hand-optimized reference solutions, runner |
| `tools` | Game data extraction, pass bisection |
| `.github/workflows/pages.yml` | Tests, build and deploy to GitHub Pages |

## Tests

* `tests/machine.test.ts`: the emulator against known game semantics.
* `tests/equivalence.test.ts`: every example and benchmark is compiled and fuzzed tick by tick against the IR interpreter (random sensor values, edge values around program constants).
* `tests/passes.test.ts`: every single optimization pass and search transformation is checked on its own against the reference semantics.
* `tests/service.test.ts`: the editor's autocompletion and error positions.
* `bun tools/bisect.ts file.solder` finds the pass that changes a program's behavior.

## Website

`bun run dev` starts the site locally, `bun run build` writes it to `dist/`. The compiler runs unchanged in the browser, in a web worker:

* While you type, a quick draft appears after about 0.1 seconds (narrow search, no enum encoding search), followed by the fully optimized result. New input cancels a running optimization.
* Autocompletion knows every device type and offers, per device, only the properties its type can read or write. To the left of `<-` it offers only writable ones. It also completes enum variants, batch modes, slot properties, functions and local names. `Ctrl+Space` opens it at any time.
* Errors are underlined in the editor. Clicking the message at the bottom jumps to the location.
* The grid above the output shows the 128 lines of an IC. Output line numbers start at 0, as in the game.
* "Copy link" packs the source code, compressed, into the URL. Without a link, the site remembers the last state in the browser.

The site is deployed to [floriandotorg.github.io/solder](https://floriandotorg.github.io/solder/) by `.github/workflows/pages.yml`. Every push to `main` runs type checking and tests, builds the site and deploys it to GitHub Pages. Pull requests are only tested and built. In a fork, set **Settings, Pages, Build and deployment, Source** to **GitHub Actions** once.
