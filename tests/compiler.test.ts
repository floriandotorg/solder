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

test("a draining loop leaves through the pause of the filling loop", () => {
  const source = `device sensor: GasSensor at d0
device display: ConsoleLED5 at d1
fn main() {
  range(0, 20).forEach(fn(n) => {
    self.mem(n) <- sensor.Pressure
    yield
  })
  range(19, -1, -1).forEach(fn(n) => {
    display.Setting <- self.mem(n)
    yield
  })
  main()
}`;
  const { code } = compile(source);
  expect(code.split("\n")).toEqual(["l r0 d0 Pressure", "push r0", "yield", "blt sp 20 0", "pop r0", "s d1 Setting r0", "bgtz sp -4", "j 2"]);
  for (let seed = 1; seed <= 5; ++seed) {
    expect(differentialTest(source, code, 200, seed * 131, seed > 1, seed === 5)).toBeUndefined();
  }
});

test("a history that shifts every tick takes the new sample straight into its register", () => {
  const source = `device sensor: PipeAnalysizer at d0
device display: ConsoleLED5 at d1
device light: WallLight at d2
fn main(a: num = 0, b: num = 0, c: num = 0) {
  let now = sensor.Pressure * 2
  display.Setting <- (a + b + c + now) / 4
  light.On <- min(min(min(a, b), c), now) > 50
  yield
  main(b, c, now)
}`;
  const { code } = compile(source);
  expect(code.match(/^move /gm)?.length).toBe(4);
  expect(code.split("\n").length).toBe(17);
  expect(code).toMatch(/^mul r0 \S+ 2$/m);
  for (let seed = 1; seed <= 5; ++seed) {
    expect(differentialTest(source, code, 200, seed * 131, seed > 1, seed === 5)).toBeUndefined();
  }
});

test("two mirrored halves of a sequence share one body with the phase in the stack pointer", () => {
  const source = readFileSync("bench/programs/airlock.solder", "utf8");
  const { code } = compile(source);
  const lines = code.split("\n");
  expect(lines.length).toBe(15);
  expect(lines.slice(0, 4)).toEqual(["s dr16 Open 0", "s d1 Open 0", "sub sp 1 sp", "s d2 Mode sp"]);
  expect(code).toMatch(/^beqz rr16 -5$/m);
  expect(lines.at(-1)).toBe("j 0");
  for (let seed = 1; seed <= 6; ++seed) {
    expect(differentialTest(source, code, 400, seed * 977, seed > 1, seed % 3 === 0)).toBeUndefined();
  }
});

test("a sequence keeps both halves when they differ in more than the phase", () => {
  const sequence = (second: string): string => `device a: WallLight at d0
device b: WallLight at d1
device sensor: PipeAnalysizer at d2
fn cycle() {
  a.On <- true
  wait sensor.Pressure > 50
  a.On <- false
  wait sensor.Pressure < 20
  ${second}
  wait sensor.Pressure > 50
  b.On <- false
  wait sensor.Pressure < 20
  cycle()
}
fn main() = cycle()`;
  const mirrored = compile(sequence("b.On <- true")).code;
  const different = compile(sequence("b.Lock <- true")).code;
  expect(mirrored).toContain("sub sp 1 sp");
  expect(mirrored).toContain("s dr16 On ");
  expect(different).not.toContain("sub sp 1 sp");
  expect(mirrored.split("\n").length).toBeLessThan(different.split("\n").length);
  for (const [source, code] of [[sequence("b.On <- true"), mirrored], [sequence("b.Lock <- true"), different]] as const) {
    for (let seed = 1; seed <= 6; ++seed) {
      expect(differentialTest(source, code, 400, seed * 977, seed > 1, seed % 3 === 0)).toBeUndefined();
    }
  }
});

test("a counted loop with a pause tests its exit at the top and pauses in the jump back", () => {
  const source = `device dial: PipeAnalysizer at d0
device display: ConsoleLED5 at d1
fn main() {
  let gain = dial.Pressure
  range(1, 41).forEach(fn(t) => {
    display.Setting <- gain * (t * t / 2)
    yield
  })
  main()
}`;
  const { code } = compile(source);
  const lines = code.split("\n");
  expect(lines[1]).toBe("move r2 1");
  expect(lines[2]).toBe("bge r2 41 0");
  expect(lines.at(-1)).toBe("j -2");
  expect(lines).not.toContain("yield");
  for (let seed = 1; seed <= 5; ++seed) {
    expect(differentialTest(source, code, 300, seed * 131, seed > 1, seed === 5)).toBeUndefined();
  }
});

test("a closing tick of constant writes joins a wrapping loop that skips the rest of its body once", () => {
  const ramp = (final: string): string => `device valve: VolumePump at d0
device probe: GasSensor at d1
fn main() {
  range(1, 9).forEach(fn(n) => {
    valve.Setting <- n * 2.5
    yield
    self.mem(n - 1) <- probe.Temperature
  })
  valve.Setting <- ${final}
  yield
  main()
}`;
  const source = ramp("0");
  const { code } = compile(source);
  expect(code.split("\n")).toEqual([
    "move r1 0",
    "beqz r1 4",
    "l r0 d1 Temperature",
    "push r0",
    "add r1 r1 2.5",
    "mod r1 r1 22.5",
    "mod sp sp 8",
    "s d0 Setting r1",
    "j -1",
  ]);
  const other = ramp("1");
  const kept = compile(other).code;
  expect(kept).not.toContain("mod");
  expect(kept.split("\n").length).toBeGreaterThan(9);
  for (const [program, listing] of [[source, code], [other, kept]] as const) {
    for (let seed = 1; seed <= 6; ++seed) {
      expect(differentialTest(program, listing, 400, seed * 977, seed > 1 ? true : "cold", seed % 3 === 0)).toBeUndefined();
    }
  }
});

test("the guarded wrap also covers a falling ramp and a reading taken before the pause", () => {
  const falling = `device valve: VolumePump at d0
device probe: GasSensor at d1
fn main() {
  [40, 35, 30, 25, 20, 15, 10, 5].forEach(fn(rate, n) => {
    valve.Setting <- rate
    yield
    self.mem(n) <- probe.Temperature
  })
  valve.Setting <- 0
  yield
  main()
}`;
  const sameTick = (final: string): string => `device valve: VolumePump at d0
device probe: GasSensor at d1
device display: ConsoleLED5 at d2
fn main() {
  range(1, 9).forEach(fn(n) => {
    valve.Setting <- n * 2.5
    display.Setting <- probe.Temperature
    yield
  })
  valve.Setting <- ${final}
  yield
  main()
}`;
  const down = compile(falling).code;
  expect(down.split("\n").length).toBe(9);
  expect(down).toMatch(/^mod r\d+ r\d+ 45\nmod sp sp 8\nbeq r\d+ 40 7$/m);
  const joined = compile(sameTick("0")).code;
  expect(joined.split("\n").length).toBe(8);
  expect(joined).toMatch(/^beqz r\d+ 7$/m);
  const kept = compile(sameTick("20")).code;
  expect(kept).not.toContain("mod");
  for (const [program, listing] of [[falling, down], [sameTick("0"), joined], [sameTick("20"), kept]] as const) {
    for (let seed = 1; seed <= 6; ++seed) {
      expect(differentialTest(program, listing, 400, seed * 977, seed > 1 ? true : "cold", seed % 3 === 0)).toBeUndefined();
    }
  }
});

test("a state value that a comparison can also produce is not replaced by a linked line number", () => {
  const source = `enum Stage { Wait, Fill, Rest }
device tank: GasSensor at d0
device pump: VolumePump at d1
device lamp: WallLight at d2
fn show(stage: Stage, age: num) {
  pump.On <- stage == Fill
  lamp.On <- stage == Rest
  yield
  main(stage, age)
}
fn main(stage: Stage = Wait, age: num = 0) {
  let p = tank.Pressure
  match stage {
    Wait => if p < 50 { show(Fill, 0) } else { if p > 900 { show(Rest, 0) } else { show(Wait, age) } },
    Fill => if p > 200 or age > 30 { show(Rest, 0) } else { show(Fill, age + 1) },
    Rest => if age > 8 { show(Wait, 0) } else { show(Rest, age + 1) },
  }
}`;
  for (const options of [{ effort: 30 }, {}, { level: 2 as const }]) {
    const { code } = compile(source, options);
    for (const seed of [7919, 104729, 15485863]) {
      expect(differentialTest(source, code, 500, seed, seed !== 7919 || undefined, false, options.level === 2 ? "game" : "strict")).toBeUndefined();
    }
  }
}, 60000);

const PAGED_COPY = (page: string, shown: string): string => `device sensor: GasSensor at d0
device display: ConsoleLED5 at d1
fn main() {
  let page = ${page} * 8
  [0, 1, 2, 3, 4, 5, 6, 7].forEach(fn(i) => {
    self.mem(100 + i) <- abs(self.mem(page + i))
  })
  display.Setting <- ${shown}
  yield
  main()
}`;

test("a copy loop walks its whole-numbered base instead of adding the index to it", () => {
  const source = PAGED_COPY("clamp(floor(sensor.Pressure), 0, 9)", "self.mem(100)");
  const { code } = compile(source);
  const lines = code.split("\n");
  expect(lines.slice(4, 10)).toEqual(["move sp 100", "get r1 db r0", "abs r1 r1", "push r1", "add r0 r0 1", "blt sp 108 5"]);
  expect(lines.length).toBe(14);
  for (let seed = 1; seed <= 6; ++seed) {
    expect(differentialTest(source, code, 300, seed * 131, seed > 1, seed % 3 === 0)).toBeUndefined();
  }
});

test("a copy loop keeps adding the index when its base may be fractional, a negative zero or read afterwards", () => {
  const bases = [["clamp(sensor.Pressure, 0, 9)", "self.mem(100)"], ["clamp(floor(sensor.Pressure), -9, 0) * -1", "self.mem(100)"], ["clamp(floor(sensor.Pressure), 0, 9)", "page"]] as const;
  for (const source of bases.map(([page, shown]) => PAGED_COPY(page, shown))) {
    const { code } = compile(source);
    expect(code).toContain("add r2 sp -100\nadd r1 r0 r2\nget r1 db r1");
    expect(code).not.toContain("add r0 r0 1");
    for (let seed = 1; seed <= 6; ++seed) {
      expect(differentialTest(source, code, 300, seed * 131, seed > 1, seed % 3 === 0)).toBeUndefined();
    }
  }
});

const spreadChecked = (source: string, level: 1 | 2 = 1): string => {
  const { code } = compile(source, { level });
  for (let seed = 1; seed <= 6; ++seed) {
    expect(differentialTest(source, code, 400, seed * 7741, seed > 1 ? true : "cold", seed % 3 === 0, level === 2 ? "game" : "strict")).toBeUndefined();
  }
  return code;
};

const SHIFT_DOWN = (shown: string): string => `device sensor: GasSensor at d0
device display: ConsoleLED5 at d1
fn main() {
  [0, 1, 2, 3, 4, 5, 6, 7].forEach(fn(n) => {
    self.mem(n) <- self.mem(n + 1)
  })
  self.mem(8) <- sensor.Temperature
  display.Setting <- ${shown} * 2 + sensor.Temperature
  yield
  main()
}`;

test("a loop that leaves iteration n's value in register n lets a later read of a cell it wrote use that register", () => {
  const code = spreadChecked(SHIFT_DOWN("self.mem(0)"));
  expect(code).toContain("get rr16 db");
  expect(code).toContain("push rr16");
  expect(code).not.toMatch(/get r\d+ db 0/);
  expect(code.split("\n").length).toBe(12);
  const unwritten = spreadChecked(SHIFT_DOWN("self.mem(9)"));
  expect(unwritten).not.toContain("rr16");
  expect(unwritten).toContain("get r1 db 9");
});

const SHIFT_UP = (between: string, after: string): string => `device sensor: GasSensor at d0
device display: ConsoleLED5 at d1
fn main() {
  [9, 8, 7, 6, 5, 4, 3, 2, 1].forEach(fn(n) => {
    self.mem(n) <- self.mem(n - 1)
  })
  ${between}
  self.mem(0) <- sensor.Temperature
  ${after}
  yield
  main()
}`;

test("a block shifted up by one goes through the registers and the next tick re-enters the load loop at its decrement", () => {
  const code = spreadChecked(SHIFT_UP("", "display.Setting <- self.mem(9) * 2"));
  expect(code).toContain("peek rr16\nsub sp sp 1\nbgtz sp 1");
  expect(code).toContain("push rr16\nblt sp 10 5");
  expect(code).not.toContain("get");
  expect(code.split("\n").at(-1)).toBe("j -2");
  expect(code.split("\n").length).toBe(10);
  const read = spreadChecked(SHIFT_UP("display.Setting <- self.mem(4)", ""));
  expect(read).not.toContain("peek");
});

const RAMP = (pause: string): string => `device sensor: GasSensor at d0
device dial: LogicDial at d1
device lamp: WallLight at d2
device display: ConsoleLED5 at d3
fn main() {
  let first = sensor.Pressure
  let last = dial.Setting
  ${pause}
  range(1, 9).forEach(fn(n) => {
    let goal = lerp(first, last, n / 8)
    lamp.On <- sensor.Pressure > goal
    display.Setting <- goal
    sleep 3
  })
  main()
}`;

test("a reading taken before a loop that the first iteration repeats in the same tick stays in the register of that iteration", () => {
  const code = spreadChecked(RAMP(""));
  expect(code).toContain("l rr16 d0 Pressure");
  expect(code).not.toMatch(/l r\d+ d0 Pressure/);
  expect(code.split("\n").length).toBe(12);
  const paused = spreadChecked(RAMP("yield"));
  expect(paused).not.toContain("rr16");
});

const DRIFT = (end: number): string => `device sensor: GasSensor at d0
device display: ConsoleLED5 at d1
fn main() {
  let start = sensor.Temperature
  range(1, ${end}).forEach(fn(n, index) => {
    sleep 1
    let drift = sensor.Temperature - start
    self.mem(index) <- drift
    display.Setting <- drift * n
  })
  main()
}`;

test("the restart of a counted loop folds into its head when the reading before it lands in register sp", () => {
  const code = spreadChecked(DRIFT(7));
  expect(code.split("\n")[0]).toBe("l rr16 d0 Temperature");
  expect(code).toContain("mod sp sp 6\nj 0");
  expect(code.split("\n").length).toBe(9);
  const long = spreadChecked(DRIFT(20));
  expect(long).not.toContain("rr16");
});

const LOOKUP = (top: number): string => `device sensor: GasSensor at d0
device display: ConsoleLED5 at d1
device dial: LogicDial at d2
fn main() {
  let level = sensor.Pressure
  [2, 4, 6, 8, 10, 12, 14, 16].forEach(fn(t, n) => {
    self.mem(n) <- min(100, level * t)
  })
  display.Setting <- self.mem(clamp(round(dial.Setting), 0, ${top}))
  yield
  main()
}`;

test("at level 2 a clamped dynamic read of a spread array becomes an indirect operand", () => {
  const code = spreadChecked(LOOKUP(7), 2);
  expect(code).toMatch(/^s d1 Setting rr\d+$/m);
  expect(code).not.toContain("get");
  expect(spreadChecked(LOOKUP(7))).toContain("get");
  expect(spreadChecked(LOOKUP(9), 2)).toContain("get");
});
