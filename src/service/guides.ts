export type Guide = { id: string; title: string; summary: string; markdown: string };

const guide = (id: string, title: string, summary: string, markdown: string): Guide => ({ id, title, summary, markdown });

export const guides: Guide[] = [
  guide(
    "programs",
    "Programs and devices",
    "Declare devices by pin, by type, by name or by reference ID, then read and write their properties.",
    `A program is a list of declarations: devices, constants, enums, structs, functions and imports, in any order. It starts at \`fn main\`.

## Devices

\`\`\`solder
device sensor: GasSensor at d0           // the device on pin d0 (d0 to d5)
device remote: LogicMemory id 4242       // one device by its reference ID
devices panels: SolarPanel               // every device of this type on the network
devices lobby: WallLight named "Lobby"   // every device of this type with this name
\`\`\`

\`self\` is the IC housing the chip sits in. A device type is the game's prefab name, with or without the \`Structure\` prefix: \`GasSensor\` or \`StructureGasSensor\`. The type decides which properties can be read and written. Using a property the device does not have is a compile error that lists the ones it has. Hover over a type or a property in the editor to see what it offers. Each pin, reference ID and device group can be declared only once; a second declaration of the same device is an error.

## Reading and writing

- \`sensor.Temperature\` reads a property, \`heater.On <- t < 290\` writes one.
- \`panels.Charge.avg\` reads every device of a \`devices\` group at once. \`.sum\`, \`.avg\`, \`.min\` and \`.max\` choose how the values are combined, and \`panels.count\` is the number of devices.
- \`panels.Horizontal <- 90\` writes to every device of the group.
- \`sorter.slot(0).OccupantHash\` reads a slot, \`pumps.slot(0).Quantity.sum\` reads it on every device of a group.
- \`furnace.reagent("Iron").Contents\` reads a reagent of a device (\`lr\`). The field is the game's \`ReagentMode\`: \`Contents\`, \`Required\`, \`Recipe\` or \`TotalContents\`. A reagent name is hashed as written, so \`"Iron"\` means the reagent, not an item; a number works too, for example a hash read at runtime. Only single devices whose type reads \`Reagents\` (furnaces, printers, the centrifuge, ...) have reagents.
- \`self.mem(3) <- x\` and \`self.mem(3)\` write and read the chip's own memory.
- \`sensor.present\` tells whether a device is connected to the pin.
- \`WallLight.hash\` and \`hash("ItemIronOre")\` are prefab hashes, computed at compile time.

## Device types

Every device type of the game is declared in Solder, in the game data the compiler ships with. A program can declare its own the same way, for example for a modded device. A \`prefab\` declaration has the syntax \`prefab <name> "<display>" [ = <hash> ] [ { read ... write ... slots N } ]\`. The string is the display name (the label shown in the editor and used for \`named\` matching). \`read\` and \`write\` list the logic types, \`slots\` the number of slots:

\`\`\`solder
prefab ModdedLamp "Modded Lamp" {
  read On, Power, Color
  write On, Color
}

device lamp: ModdedLamp at d0

fn main() {
  lamp.On <- lamp.Power
  yield
  main()
}
\`\`\`

\`On\`, \`Open\`, \`Lock\`, \`Activate\`, \`Power\`, \`Error\` and similar properties are \`bool\`, \`Color\` is the game enum \`Color\`, and everything else is \`num\`. Every device type of the game has an article under Device types in these docs (search its name, or press F1 on it in the editor) listing its prefab, hash, slots and exactly the properties it can read and write, with the game's descriptions.

\`\`\`solder
device sensor: GasSensor at d0
device heater: WallHeater at d1
devices lights: WallLight

fn main() {
  heater.On <- sensor.Temperature < 290
  lights.On <- sensor.present
  self.Setting <- sensor.Pressure
  yield
  main()
}
\`\`\``,
  ),
  guide(
    "values",
    "Values and types",
    "Numbers, booleans, enums, tuples and constants computed at compile time.",
    `Every value has a type, and types are checked at compile time.

- \`num\` is a floating point number: \`42\`, \`-1.5\`, \`.5\`, \`1e3\`, \`1_000\`, \`0xFF\`, \`0b101\`.
- \`bool\` is \`true\` or \`false\`. Comparisons give a \`bool\`, and \`and\`, \`or\` and \`not\` need one. A \`bool\` can stand where a number is expected and counts as 1 or 0.
- Enums, tuples, arrays, structs, functions and devices are values too. Arrays and structs have their own chapters.

## Constants

\`const\` values are computed at compile time. They can use other constants, call functions, use \`if\` and \`match\`, and hold tuples, arrays and structs:

\`\`\`solder
const TARGET = 293.15
const BAND = TARGET * 0.01
const LEVELS = [10, 50, 90]
\`\`\`

\`\`\`solder
BAND // => 2.9315
LEVELS[1] // => 50
\`\`\`

## Enums

\`\`\`solder
enum Mode { Idle, Heating, Cooling }
enum Level { Low = 10, High = 20 }
\`\`\`

Enum values are compared with \`==\` and \`!=\` and taken apart with \`match\`. \`num(...)\` turns one into a number. As long as a program never does that for an enum without explicit values, the compiler picks the numbers itself, whichever give the shortest program.

\`\`\`solder
num(Level.High) // => 20
Mode.Idle != Mode.Cooling // => true
\`\`\`

The game's own enums are built in: \`Color.Red\`, \`GasType.Oxygen\`, \`SortingClass.Ores\`, \`SlotClass.Ore\`, \`Vent.Outward\`, \`AirCon.Cold\`, \`Sound.Alarm2\` and more, 26 in total, extracted from the game files. Autocompletion lists their values, and every enum has an article under Game enums in these docs (search its name, or press F1 on it in the editor). The ids the game uses behind device and slot properties and its batch and reagent reads — \`LogicType\`, \`LogicSlotType\`, \`BatchMode\` and \`ReagentMode\` — are documented there too as reference articles.

## Tuples

A tuple groups a few values without naming them. Take it apart with \`let\` or \`match\`:

\`\`\`solder
fn minMax(a: num, b: num) = (min(a, b), max(a, b))
\`\`\`

\`\`\`solder
minMax(5, 2) // => (2, 5)
\`\`\`

## Type annotations

Parameters, results and \`let\` bindings can carry a type: \`num\`, \`bool\`, an enum or struct name, \`[num]\` for an array, \`fn(num) -> num\` for a function. Annotations are optional. A parameter without one accepts any value that works in the function's body.`,
  ),
  guide(
    "expressions",
    "Expressions and statements",
    "Operators, if, match with patterns and guards, let, lambdas, the statements that wait, and the built-in functions.",
    `Everything that computes a value is an expression, including \`if\`, \`match\` and blocks.

## Operators

From loosest to tightest: \`or\`, \`and\`, comparisons (\`== != < <= > >=\`), \`|\`, \`^\`, \`&\`, shifts (\`<< >> >>>\`), \`+ -\`, \`* / %\`, then \`**\` and the prefix operators \`-\`, \`not\` and \`~\`. \`&&\`, \`||\` and \`!\` work as well.

\`\`\`solder
2 + 3 * 4 // => 14
2 ** 10 // => 1024
7 % 3 // => 1
-2 ** 2 // => -4
6 & 3 // => 2
1 << 4 // => 16
\`\`\`

## if and match

\`\`\`solder
fn sign(x: num) = if x > 0 { 1 } else if x < 0 { -1 } else { 0 }

fn band(p: num) = match round(p / 1000) {
  0 => 1,
  1..=3 => 2,
  n if n > 10 => 4,
  _ => 3,
}
\`\`\`

\`\`\`solder
sign(-5) // => -1
band(2400) // => 2
band(50000) // => 4
\`\`\`

Patterns are numbers, ranges (\`1..3\` without and \`1..=3\` with the end), enum values, tuples like \`(a, 0)\`, structs, \`_\` for anything, and names, which bind the value. A constant's name compares by value. \`if\` after a pattern adds a guard. \`if\` without \`else\` runs statements only when the condition holds: \`if t > 300 { alarm.On <- true }\`.

## Blocks and let

A block \`{ ... }\` runs its statements and gives the value of its last expression. \`let\` binds a name, or several with a tuple or struct pattern. Names cannot be reassigned. A changing value is a parameter of a function that calls itself, see Loops and state machines.

\`\`\`solder
fn area(w: num, h: num) = {
  let (a, b) = (abs(w), abs(h))
  a * b
}
\`\`\`

\`\`\`solder
area(-3, 4) // => 12
\`\`\`

## Statements

- \`let x = ...\` binds a name.
- \`device.Property <- value\` writes a property.
- \`yield\` waits one game tick (0.5 s).
- \`sleep 2\` waits two seconds.
- \`wait condition\` waits until the condition is true, checking once per tick.
- \`halt\` stops the chip.

## Lambdas

\`fn(x) => x + 1\` is a function without a name. It can be stored with \`let\`, passed to other functions and returned. See Functions as values.

## Built-in functions

\`abs sqrt round trunc ceil floor exp log sin cos tan asin acos atan atan2 pow sgn min max clamp lerp isnan approx rand num bits hash str\`, plus \`range\` and \`repeat\` for arrays. Each has an article under Built-in functions.

## Comments

\`//\` starts a comment. \`///\` documents the item below it and \`//!\` the whole file; the editor shows these on hover.`,
  ),
  guide(
    "loops",
    "Loops and state machines",
    "Repetition is tail recursion: a call in tail position becomes a jump, so functions are the states of a machine.",
    `There is no loop statement. A function that calls itself (or another function) as its very last action becomes a jump, and its parameters become the state that is carried around. \`main\` is the entry point; its parameters need initial values.

\`\`\`solder
device light: WallLight at d0

fn on(ticks: num) {
  light.On <- true
  yield
  if ticks > 1 { on(ticks - 1) } else { off(3) }
}

fn off(ticks: num) {
  light.On <- false
  yield
  if ticks > 1 { off(ticks - 1) } else { on(5) }
}

fn main() = on(5)
\`\`\`

\`yield\` waits one game tick (0.5 s), \`sleep 2\` waits two seconds, \`wait condition\` waits until the condition holds, and \`halt\` stops the chip. All other calls are inlined, so small helper functions cost nothing.`,
  ),
  guide(
    "functions",
    "Functions as values",
    "Pass functions, lambdas, built-ins and library functions to other functions, return functions, and curry them.",
    `Functions are values. \`fn(x) => x + 1\` is a lambda. A parameter can declare a function type such as \`fn(num) -> num\`; the compiler then checks the number of arguments.

\`\`\`solder
twice(fn(x) => x * 3, 2) // => 18
apply(sqrt, 16) // => 4
compose(fn(x) => x + 1, fn(x) => x * 2)(5) // => 11
\`\`\`

with

\`\`\`solder
fn twice(f: fn(num) -> num, x: num) = f(f(x))
fn apply(f: fn(num) -> num, x: num) = f(x)
fn compose(f: fn(num) -> num, g: fn(num) -> num) = fn(x) => f(g(x))
fn add(a: num, b: num) = a + b
fn sub(a: num, b: num) = a - b
\`\`\`

Functions are curried: calling one with fewer arguments than it needs returns a function that waits for the rest. \`_\` leaves any argument open, which is handy with array methods. Parameters with a default value are filled in rather than curried.

\`\`\`solder
add(1)(2) // => 3
[1, 2, 3].map(add(10)).sum() // => 36
sub(_, 2)(10) // => 8
[5, 50, 500].map(clamp(_, 0, 100)).sum() // => 155
\`\`\`

Arguments can also be given by name, which helps with long parameter lists: \`remap(x, inLo: 0, inHi: 100, outLo: 0, outHi: 1)\`. Parameters with a default value (\`fn f(x: num, scale: num = 1)\`) may be left out.

Everything is inlined, so higher-order code compiles to the same IC10 as code written out by hand.`,
  ),
  guide(
    "arrays",
    "Arrays",
    "Fixed-length sequences with map, filter, fold, sum, sorting and more, unrolled at compile time.",
    `An array literal is written \`[a, b, c]\`. The length is known at compile time, the elements can be anything: numbers read from sensors, devices, tuples, structs or functions. \`range(5)\` gives \`[0, 1, 2, 3, 4]\` and \`repeat(0, 4)\` four zeros.

\`\`\`solder
[1, 2, 3, 4].filter(fn(x) => x % 2 == 0).map(fn(x) => x * 10).sum() // => 60
[3, 9, 1].max() // => 9
[10, 20, 30][2] // => 30
range(4).fold(0, fn(acc, x) => acc + x * x) // => 14
\`\`\`

Arrays of devices make it easy to treat several devices alike:

\`\`\`solder
device a: GasSensor at d0
device b: GasSensor at d1
device c: GasSensor at d2
devices vents: ActiveVent

fn main() {
  let pressures = [a, b, c].map(fn(s) => s.Pressure)
  vents.On <- pressures.filter(fn(p) => p > 1).average() > 101
  yield
  main()
}
\`\`\`

Arrays can be part of the loop state. \`drop\` and \`append\` turn an array into a shift register of the last readings:

\`\`\`solder
device sensor: GasSensor at d0
device display: ConsoleLED5 at d1

fn main(history: [num] = [0, 0, 0, 0]) {
  let next = history.drop(1).append(sensor.Temperature)
  display.Setting <- next.average()
  yield
  main(next)
}
\`\`\`

How it compiles: every operation is unrolled, so an array costs exactly the instructions for its elements. \`filter\` keeps the array's length and remembers per element whether it passed; reductions only see the kept elements, and no stack memory is needed. Indexing with a runtime value selects without branches; an index outside the array gives the last element. All methods are listed under Array methods.`,
  ),
  guide(
    "structs",
    "Structs",
    "Named data types with fields, methods and operators, construction by position or name, updates with with, and destructuring.",
    `A struct groups values under one name:

\`\`\`solder
struct Point { x: num, y: num }
\`\`\`

Create one by position or by field name, read fields with a dot, and make a changed copy with \`with\`:

\`\`\`solder
Point(3, 4).y // => 4
Point(y: 4, x: 3).x // => 3
Point(1, 2).with(y: 10).y // => 10
\`\`\`

Patterns take structs apart, in \`let\` and in \`match\`. Named fields can be matched against values:

\`\`\`solder
struct Point { x: num, y: num }

fn describe(p: Point) = match p {
  Point(x: 0, y) => y,
  Point(x, y) => x + y,
}

fn main() {
  let Point(a, b) = Point(3, 4)
  self.Setting <- describe(Point(a, b))
}
\`\`\`

Functions belong to a struct through an \`impl\` block. A function whose first parameter is \`self\` is a method, called on a value; the others are called on the type. Operators call methods: \`+\` calls \`add\`, \`-\` \`sub\`, \`*\` \`mul\`, \`/\` \`div\`, \`%\` \`mod\`, unary \`-\` \`neg\`. When a number stands on the left (\`2 * v\`), the right operand's \`rmul\` (\`radd\`, \`rsub\`, ...) is called. \`==\` compares field by field unless the struct defines \`eq\`.

\`\`\`solder
struct Money { amount: num }

impl Money {
  fn zero() = Money(0)
  fn add(self, other: Money) = Money(self.amount + other.amount)
  fn mul(self, k: num) = Money(self.amount * k)
  fn rmul(self, k: num) = Money(self.amount * k)
  fn isEmpty(self) = self.amount == 0
}
\`\`\`

\`\`\`solder
(Money(3) + Money(4)).amount // => 7
(2 * Money(5)).amount // => 10
Money.zero().isEmpty() // => true
Money(1) == Money(1) // => true
[Money(1), Money(2)].map(fn(m) => m * 10).fold(Money.zero(), fn(a, b) => a + b).amount // => 30
\`\`\`

Inside a method, \`self\` is the struct value, so the IC housing is not reachable as \`self\` there; pass it in as a device parameter if a method needs it.

Structs work as loop state, in arrays, in tuples and in other structs. Field types are checked when a struct is created, and a parameter typed \`p: Point\` only accepts a \`Point\`. Like everything else, structs exist only at compile time: each field becomes its own register value, so they cost nothing extra.`,
  ),
  guide(
    "imports",
    "Imports and the standard library",
    "Import library modules whole, under another name, or name by name; imports cost no lines.",
    `The standard library is written in Solder and imported with \`import\`:

\`\`\`solder
import std.math
import std.temperature as t
import std.atmos.isBreathable
import std.control.{deadband, risingEdge}
import std.time.*

device room: GasSensor at d0

fn main() {
  self.Setting <- math.hypot(3, 4) + t.toCelsius(room.Temperature)
}
\`\`\`

\`import std.math\` makes \`math.hypot\` available, \`as\` picks another name, \`import std.atmos.isBreathable\` imports one name, braces import several, and \`*\` imports everything. Library functions are inlined where you call them, so an import costs no lines and constant arguments are computed at compile time. Hover over a library name in the editor to see its documentation, or press F1.`,
  ),
  guide(
    "compiler",
    "How programs compile",
    "What the output looks like, what the compiler optimizes, and which behavior it guarantees.",
    `The compiler searches for the shortest IC10 program that does what the Solder program says.

\`\`\`solder
device sensor: GasSensor at d0
device display: ConsoleLED5 at d1

fn celsius(k: num) = k - 273.15

fn main() {
  display.Setting <- round(celsius(sensor.Temperature))
  yield
  main()
}
\`\`\`

becomes

\`\`\`ic10
l r0 d0 Temperature
sub r0 r0 273.15
round r0 r0
s d1 Setting r0
yield
j 0
\`\`\`

## Using the output

Paste it into the IC editor unchanged. Jump targets are line numbers counted from 0, so a line added at the top would break every jump. A negative jump such as \`j -3\` is on purpose: it waits one tick, then continues at line 3. A chip holds 128 lines of at most 90 characters and 4096 characters in total, and the compiler warns when a program does not fit. Prefab hashes and device names appear as \`HASH("StructureWallLight")\` instead of long numbers. The game computes the same value, and where the call would make a line too long the number stays.

## Optimization levels

The menu in the top bar chooses how far the compiler goes.

- **O0 readable** does not optimize. Devices keep their names, jumps go to labels and every pause is a \`yield\`, so the output is easy to follow and to edit by hand.
- **O1 verified** is the default. It uses only what follows from the instruction set, checked against the game code and simulated with arbitrary inputs.
- **O2 experimental** also relies on how particular devices behave in the current game version: a dial setting is a whole number, gas sensors and batteries never read NaN, volume pumps clamp their own setting, and a loop without state may run without a pause until the tick's 128 instructions are used up. It is checked as closely as possible, but a game update can break it.

## What it optimizes

- Every call that is not a tail call is inlined. Functions, lambdas, tuples, arrays and structs exist only at compile time and cost nothing on the chip.
- Everything that can be computed at compile time is computed, including library calls with constant arguments.
- Tail calls become jumps. The parameters of loop functions live in registers.
- It tries different numbers for each enum, different layouts and different instruction choices, and keeps the shortest result.

## What it guarantees

- Every write happens as often as the program says. Writes are never merged across ticks, because players or other chips may change values in between.
- Reads and writes keep their order. Pure computations may move, even across \`yield\`.
- Reads may happen earlier than written, except on devices the program checks with \`.present\`.
- Comparisons with \`nan\` have no fixed result, so the compiler is free to invert conditions.
- The numbers behind an enum are only fixed when the program converts it with \`num(...)\`.`,
  ),
];
