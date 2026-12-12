export type Guide = { id: string; title: string; summary: string; markdown: string };

const guide = (id: string, title: string, summary: string, markdown: string): Guide => ({ id, title, summary, markdown });

export const guides: Guide[] = [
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
];
