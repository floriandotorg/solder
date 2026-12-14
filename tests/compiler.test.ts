import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compile } from "../src/compiler";
import { differentialTest } from "../src/interp/harness";
import { Ic10Machine } from "../src/ic10/machine";
import { makeDevice, setReagent, World } from "../src/ic10/world";
import { game, prefabHash } from "../src/game";

const verified = (source: string): string => {
  const { code } = compile(source, { effort: 30 });
  for (let seed = 1; seed <= 5; ++seed) {
    const divergence = differentialTest(source, code, 300, seed * 31337);
    expect(divergence).toBeUndefined();
  }
  return code;
};

test("wait at the very start falls back to a real yield", () => {
  const code = verified(`
device lever: LogicSwitch at d0
device light: WallLight at d1
fn main() {
  wait lever.Open
  light.On <- true
  wait not lever.Open
  light.On <- false
  main()
}`);
  expect(code.split("\n").some((l) => l === "yield" || /-\d+$/.test(l))).toBe(true);
});

test("halt in the middle and at the end", () => {
  verified(`
device sensor: GasSensor at d0
device light: WallLight at d1
fn main(n: num = 0) {
  if sensor.Pressure > 200 { light.On <- true; halt }
  light.On <- n > 3
  yield
  if n > 10 { light.Lock <- true } else { main(n + 1) }
}`);
});

test("straight-line program without a loop", () => {
  const code = verified(`
device light: WallLight at d0
fn main() {
  light.On <- true
  light.Lock <- true
}`);
  expect(code.split("\n").length).toBe(2);
});

test("sleep, closures over runtime values and tuple matches", () => {
  verified(`
device a: LogicSwitch at d0
device b: LogicSwitch at d1
device display: ConsoleLED5 at d2
fn main() {
  let k = display.Setting
  let add = fn(x) => x + k
  display.Color <- match (a.Open, b.Open) {
    (true, true) => Color.Green,
    (true, false) | (false, true) => Color.Yellow,
    _ => Color.Red,
  }
  display.Setting <- add(1)
  sleep 2
  main()
}`);
});

test("compiled code runs in the emulator against real device rules", () => {
  const { code } = compile(`
device sun: DaylightSensor at d0
devices panels: SolarPanel
fn main() {
  panels.Horizontal <- sun.Horizontal
  panels.Vertical <- 90 - sun.Vertical
  yield
  main()
}`);
  const sun = makeDevice("StructureDaylightSensor", { Horizontal: 123, Vertical: 30 });
  const panels = [makeDevice("StructureSolarPanel"), makeDevice("StructureSolarPanel")];
  const machine = new Ic10Machine(code, new World([sun], panels, makeDevice("StructureCircuitHousing")));
  machine.tick();
  expect(machine.error).toBeUndefined();
  expect(panels.map((p) => p.values.get(game.logicTypes["Vertical"] ?? -1))).toEqual([60, 60]);
  expect(panels.map((p) => p.values.get(game.logicTypes["Horizontal"] ?? -1))).toEqual([123, 123]);
});

test("type errors carry positions", () => {
  expect(() => compile(`device light: WallLight at d0\nfn main() { light.Temperature <- 3 }`)).toThrow(/2:18.*cannot write Temperature/);
  expect(() => compile(`device light: WallLigt at d0\nfn main() { }`)).toThrow(/did you mean WallLight/);
  expect(() => compile(`enum E { A, B }\nfn f(e: E) = match e { A => 1 }\nfn main() { self.Setting <- f(A) }`)).toThrow(/missing B/);
  expect(() => compile(`fn f(n: num): num = if n > 0 { 1 + f(n - 1) } else { 0 }\nfn main() { self.Setting <- f(3) }`)).toThrow(/not in tail position/);
});

test("constants may call functions, branch and match at compile time", () => {
  const source = `enum Size { Small, Large }
const A = 5
fn double(i: num) = i * 2
fn pick(s: Size) = match s { Small => 1, Large => 10 }
fn clampTo(x: num, hi: num) = if x > hi { hi } else { x }
const B = double(A)
const C = pick(Large) + clampTo(B * 3, 20)
fn main() {
  self.Setting <- B + C
}`;
  expect(compile(source).code).toBe("s db Setting 40");
});

test("constants still reject runtime values", () => {
  expect(() => compile(`device s: GasSensor at d0\nconst T = s.Pressure\nfn main() { self.Setting <- T }`)).toThrow(/2:12.*compile-time constant/);
  expect(() => compile(`fn r() = rand()\nconst T = r()\nfn main() { self.Setting <- T }`)).toThrow(/compile-time constant/);
});

test("functions, lambdas, built-ins and library functions can be passed as parameters", () => {
  const source = `import std.math
fn apply(f: fn(num) -> num, x: num): num = f(x)
fn combine(f: fn(num, num) -> num, a: num, b: num) = f(a, b)
fn compose(f: fn(num) -> num, g: fn(num) -> num) = fn(x) => f(g(x))
fn double(x: num) = x * 2
fn main() {
  let inc = fn(v) => v + 1
  self.Setting <- apply(double, 3) + apply(inc, 1) + apply(sqrt, 16) + apply(math.sq, 3) + combine(max, 2, 7) + compose(double, inc)(4)
}`;
  expect(compile(source).code).toBe("s db Setting 38");
});

test("function parameter types check the number of arguments", () => {
  expect(() => compile(`fn apply(f: fn(num) -> num, x: num) = f(x)\nfn add(a: num, b: num) = a + b\nfn main() { self.Setting <- apply(add, 1) }`)).toThrow(/must take 1 argument, but add takes 2/);
  expect(() => compile(`fn apply(f: fn(num) -> num, x: num) = f(x)\nfn main() { self.Setting <- apply(atan2, 1) }`)).toThrow(/but atan2 takes 2/);
  expect(() => compile(`fn apply(f: fn(num) -> num, x: num) = f(x)\nfn main() { self.Setting <- apply(3, 1) }`)).toThrow(/must be a function/);
});

test("constants in match patterns compare by value instead of binding", () => {
  const source = `const LOW = 1
const HIGH = 5
fn grade(x: num) = match x {
  LOW => 10,
  HIGH => 50,
  other => other,
}
const R = grade(1) + grade(5) + grade(7)
fn main() { self.Setting <- R }`;
  expect(compile(source).code).toBe("s db Setting 67");
});

test("all import forms bind library members", () => {
  const source = `import std.math
import std.math as m
import std.math.hypot
import std.math.{sq as square, PI}
import std.temperature.*
fn main() {
  self.Setting <- math.sq(2) + m.sq(3) + hypot(3, 4) + square(2) + round(PI) + toCelsius(273.15)
}`;
  expect(compile(source).code).toBe("s db Setting 25");
});

test("import errors name the problem and the call site", () => {
  expect(() => compile("import std.nope\nfn main() { }")).toThrow(/unknown module 'std.nope' \(available: .*std.math/);
  expect(() => compile("import std.math\nfn main() { self.Setting <- math.hypt(1, 2) }")).toThrow(/2:33: std.math has no member 'hypt', did you mean hypot/);
  expect(() => compile("import std.math.{sq}\nfn sq(x: num) = x\nfn main() { }")).toThrow(/'sq' is declared twice/);
  expect(() => compile("import std.math\ndevice s: GasSensor at d0\nfn main() { self.Setting <- math.sq(s) }")).toThrow(/3:36: in std.math.sq: std\/math.solder:\d+:\d+: argument 'x' of sq must be num/);
});

test("prefab and name hashes are written as HASH(...)", () => {
  expect(compile("devices lights: WallLight\nfn main() { lights.On <- true }", { encodings: false }).code).toBe('sb HASH("StructureWallLight") On 1');
  expect(compile('devices lobby: WallLight named "Lobby"\nfn main() { lobby.On <- true }', { encodings: false }).code).toBe('sbn HASH("StructureWallLight") HASH("Lobby") On 1');
  expect(compile('fn main() { self.Setting <- hash("IronOre") }', { encodings: false }).code).toBe('s db Setting HASH("ItemIronOre")');
  expect(compile('fn main() { self.Setting <- hash("Tank 3") }', { encodings: false }).code).toBe('s db Setting HASH("Tank 3")');
  expect(compile("fn main() { self.Setting <- 12345 }", { encodings: false }).code).toBe("s db Setting 12345");
});

test("hashes stay numbers where HASH(...) would break the line limit", () => {
  const name = "A".repeat(70);
  const code = compile(`devices lobby: WallLight named "${name}"\nfn main() { lobby.On <- true }`, { encodings: false }).code;
  expect(code.length).toBeLessThanOrEqual(game.limits.lineLength);
  expect(code).toMatch(/^sbn HASH\("StructureWallLight"\) -?\d+ On 1$/);
});

test("two declarations of the same device are an error", () => {
  const error = (source: string): string => {
    try {
      compile(source, { encodings: false });
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    return "compiled";
  };
  const main = "\nfn main() { yield }";
  expect(error(`device a: GasSensor at d0\ndevice b: GasSensor at d0${main}`)).toBe("2:8: 'b' is on pin d0, which 'a' already uses");
  expect(error(`device a: WallLight at d0\ndevice b: GasSensor at d0${main}`)).toBe("2:8: 'b' is on pin d0, which 'a' already uses");
  expect(error(`device a: LogicMemory id 5\ndevice b: LogicMemory id 5${main}`)).toBe("2:8: 'b' has reference ID 5, which 'a' already uses");
  expect(error(`device a: CircuitHousing at db\ndevice b: CircuitHousing at db${main}`)).toBe("2:8: 'b' is the IC housing (db), which 'a' already is");
  expect(error(`devices a: WallLight\ndevices b: WallLight${main}`)).toBe("2:9: 'b' means every WallLight on the network, like 'a'");
  expect(error(`devices a: WallLight named "X"\ndevices b: WallLight named "X"${main}`)).toBe(`2:9: 'b' means every WallLight named "X", like 'a'`);
  expect(error(`device a: GasSensor at d0\ndevice b: GasSensor at d1\ndevices c: WallLight\ndevices d: WallLight named "X"\ndevice e: WallLight at d2${main}`)).toBe("compiled");
});

const hysteresis = (on: string): string => `
device sensor: GasSensor at d0
device heater: WallHeater at d1
fn main(running: bool = false) {
  let t = sensor.Temperature
  let on = ${on}
  heater.On <- on
  yield
  main(on)
}`;

test("hysteresis written with or/and becomes a select", () => {
  const lines = (on: string): number => verified(hysteresis(on)).split("\n").length;
  expect(lines("if running { t <= 295 } else { t < 280 }")).toBe(6);
  expect(lines("t < 280 or (running and t <= 295)")).toBe(6);
  expect(lines("(running and t <= 295) or t < 280")).toBe(6);
  expect(lines("t > 300 or running and t > 290")).toBe(6);
  expect(lines("280 > t or (t <= 295 and running)")).toBe(6);
  expect(lines("t <= 295 and (running or t < 280)")).toBe(6);
});

test("hysteresis rule leaves non-implied comparisons alone", () => {
  verified(hysteresis("t < 300 or (running and t <= 290)"));
  verified(hysteresis("t < 280 or (running and t > 295)"));
  verified(hysteresis("t <= 280 or (running and t < 280)"));
  verified(hysteresis("t < 280 or (running and t < 280)"));
});

test("std.power.backupGenerator compiles to a select", () => {
  const code = verified(`
import std.power
device battery: Battery at d0
device generator: SolidFuelGenerator at d1
fn main(running: bool = false) {
  let on = power.backupGenerator(running, power.chargeRatio(battery), 0.4, 0.9)
  generator.On <- on
  yield
  main(on)
}`);
  expect(code.split("\n").length).toBe(6);
  expect(code).toContain("select");
});

test("reagent reads compile to lr and run in the emulator", () => {
  const source = `device furnace: Furnace at d0
fn main() {
  self.Setting <- furnace.reagent("Iron").Contents + furnace.reagent("Egg").Required * 1000 + furnace.reagent(furnace.Setting).TotalContents
  yield
  main()
}`;
  const code = verified(source);
  expect(code).toMatch(/^lr r\d+ d0 Contents HASH\("Iron"\)$/m);
  expect(code).toMatch(/^lr r\d+ d0 Required HASH\("Egg"\)$/m);
  expect(code).toMatch(/^lr r\d+ d0 TotalContents r\d+$/m);
  const furnace = makeDevice("StructureFurnace", { Setting: 7 });
  setReagent(furnace, "Contents", prefabHash("Iron"), 3);
  setReagent(furnace, "Required", prefabHash("Egg"), 2);
  setReagent(furnace, "TotalContents", 7, 0.5);
  const housing = makeDevice("StructureCircuitHousing");
  const machine = new Ic10Machine(code, new World([furnace], [], housing));
  machine.tick();
  expect(machine.error).toBeUndefined();
  expect(housing.values.get(game.logicTypes["Setting"] ?? -1)).toBe(2003.5);
});

test("reagent reads need a single device with reagents and a reagent mode", () => {
  expect(() => compile(`device light: WallLight at d0\nfn main() { self.Setting <- light.reagent("Iron").Contents }`)).toThrow(/WallLight \(Wall Light\) has no reagents/);
  expect(() => compile(`devices furnaces: Furnace\nfn main() { self.Setting <- furnaces.reagent("Iron").Contents }`)).toThrow(/single device/);
  expect(() => compile(`device furnace: Furnace at d0\nfn main() { self.Setting <- furnace.reagent("Iron").Quantity }`)).toThrow(/'Quantity' is not a reagent mode \(Contents, Required, Recipe, TotalContents\)/);
  expect(() => compile(`device furnace: Furnace at d0\nfn main() { furnace.reagent("Iron").Contents <- 1 }`)).toThrow(/reagents are read-only/);
});

test("slot occupancy is already a truth value", () => {
  const source = `
device sorter: Sorter at d0
fn main() {
  sorter.Output <- if sorter.slot(0).Occupied { 1 } else { 0 }
  yield
  main()
}`;
  const { code } = compile(source);
  expect(code.split("\n")).toEqual(["ls r0 d0 0 Occupied", "s d0 Output r0", "yield", "j 0"]);
  for (const seed of [1, 2, 3]) {
    expect(differentialTest(source, code, 300, seed, true)).toBeUndefined();
  }
  const written = compile(source.replace("yield", "sorter.slot(0).Occupied <- sorter.Error\n  yield")).code;
  expect(written).toMatch(/select|snez/);
});

test("a sorting class read only takes the values of its enum", () => {
  const source = `
device sorter: Sorter at d0
fn main() {
  let class = sorter.slot(0).SortingClass
  sorter.Output <- match class {
    SortingClass.Ores | SortingClass.Ices => 1,
    SortingClass.Food => 2,
    _ => 0,
  }
  yield
  main()
}`;
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(7);
  for (const seed of [1, 2, 3, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  expect(differentialTest(source, code, 600, 15485863, true, true)).toBeUndefined();
  const written = source.replace("yield", "sorter.slot(0).SortingClass <- SortingClass.Food\n  yield");
  expect(compile(written).lines).toBeGreaterThan(8);
});

test("a short cyclic counter steps through a packed table", () => {
  const source = `
device light: FlashingLight at d0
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
fn main() = lit(5)`;
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(5);
  for (const seed of [1, 2, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  const levels = `
device gauge: ConsoleLED5 at d0
fn main(t: num = 0) {
  gauge.Setting <- if t < 5 { 7 } else { 2 }
  yield
  main((t + 1) % 8)
}`;
  const packed = compile(levels);
  expect(packed.lines).toBeLessThanOrEqual(5);
  expect(packed.code).toMatch(/^ext sp \d+ sp \d$/m);
  for (const seed of [1, 2, 104729]) {
    expect(differentialTest(levels, packed.code, 600, seed, true)).toBeUndefined();
  }
  const long = compile(levels.replace("t < 5", "t < 50").replace("% 8", "% 80"));
  expect(long.code).toContain("mod");
});

test("a threshold on a wrapping counter is scaled so the switch reads the counter itself", () => {
  const source = `
devices lamps: GrowLight
fn main(t: num = 0) {
  lamps.On <- t < 600
  yield
  main((t + 1) % 1200)
}`;
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(5);
  expect(code).not.toMatch(/^slt /m);
  for (const seed of [1, 2, 104729]) {
    expect(differentialTest(source, code, 2600, seed, true)).toBeUndefined();
  }
  for (const [on, period] of [[1, 3], [2, 3], [5, 8], [799, 800], [1, 1200]] as const) {
    const variant = source.replace("600", String(on)).replace("1200", String(period));
    expect(differentialTest(variant, compile(variant).code, 3 * period + 5, 7, true)).toBeUndefined();
  }
  const shown = source.replace("yield", "self.Setting <- t\n  yield");
  expect(compile(shown).code).toMatch(/^slt /m);
});

test("a short cyclic counter that meets a second value before a switch steps through a table", () => {
  const source = readFileSync("bench/programs/base.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(32);
  expect(code).toMatch(/^ext (r\d+|sp) \d+ (r\d+|sp) \d$/m);
  for (const seed of [1, 2, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  expect(differentialTest(source, code, 600, 15485863, true, true)).toBeUndefined();
}, 240000);

test("a constant choice is kept in a start register when the program has a line to spare for it", () => {
  const source = readFileSync("bench/programs/tankdisplay.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(8);
  expect(code.split("\n")[0]).toMatch(/^move r[01] \d$/);
  expect(code).toMatch(/^s d1 Color rr\d+$/m);
  for (const seed of [1, 2, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  expect(differentialTest(source, code, 600, 15485863, true, true)).toBeUndefined();
});

test("a truth value that is combined into a state is written through the state itself", () => {
  const source = readFileSync("bench/programs/generator.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(7);
  expect(code).toMatch(/^slt rr0 r\d+ 0\.2$/m);
  for (const seed of [1, 2, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  expect(differentialTest(source, code, 600, 15485863, true, true)).toBeUndefined();
  expect(differentialTest(source, code, 600, 32452843, true, true)).toBeUndefined();
});

test("a state that holds between two thresholds enters through its own register", () => {
  const source = `
enum Heat { Off, On }
device sensor: GasSensor at d0
device heater: WallHeater at d1
fn main(state: Heat = Off) {
  let t = sensor.Temperature
  let next = match state {
    Off if t < 288 => On,
    On if t > 294 => Off,
    s => s,
  }
  heater.On <- next == On
  yield
  main(next)
}`;
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(7);
  expect(code).toMatch(/^slt rr0 r\d+ 288$/m);
  expect(code).not.toContain("seqz");
  for (const seed of [1, 2, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  for (const seed of [15485863, 32452843]) {
    expect(differentialTest(source, code, 600, seed, true, true)).toBeUndefined();
  }
  const touching = source.replace("t > 294", "t >= 288").replace("t < 288", "t <= 288");
  const kept = compile(touching);
  expect(differentialTest(touching, kept.code, 600, 5, true)).toBeUndefined();
  expect(differentialTest(touching, kept.code, 600, 15485863, true, true)).toBeUndefined();
});

test("one of two holding states still enters through its register when the other needs an explicit or", () => {
  const source = readFileSync("examples/rooms.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(15);
  expect(code).toMatch(/^slt rr0 r\d+ 288$/m);
  for (const seed of [1, 2, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  for (const seed of [15485863, 32452843]) {
    expect(differentialTest(source, code, 600, seed, true, true)).toBeUndefined();
  }
});

test("opposite writes under two conditions that exclude each other share one guarded write", () => {
  const source = readFileSync("examples/counter.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(12);
  expect(code).toMatch(/^beq r\d+ r\d+ \d+$/m);
  for (const seed of [1, 2, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  for (const seed of [15485863, 32452843]) {
    expect(differentialTest(source, code, 600, seed, true, true)).toBeUndefined();
  }
  const overlapping = source.replace("t > 300", "t > 270");
  const kept = compile(overlapping);
  expect(differentialTest(overlapping, kept.code, 600, 3, true)).toBeUndefined();
});

test("a state value that is only set in front of a jump is the line the jump links to", () => {
  const source = readFileSync("examples/features.solder", "utf8");
  const { code, lines } = compile(source);
  expect(lines).toBeLessThanOrEqual(41);
  expect(code).toMatch(/^jal \d+$/m);
  for (const seed of [1, 2, 104729]) {
    expect(differentialTest(source, code, 600, seed, true)).toBeUndefined();
  }
  for (const seed of [15485863, 32452843]) {
    expect(differentialTest(source, code, 600, seed, true, true)).toBeUndefined();
  }
}, 120000);
