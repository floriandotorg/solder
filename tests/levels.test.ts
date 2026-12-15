import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compile } from "../src/compiler";
import { differentialTest } from "../src/interp/harness";

const program = (name: string): string => readFileSync(`bench/programs/${name}.solder`, "utf8");

const faithful = (source: string, code: string, rules: "strict" | "game" = "strict"): void => {
  for (let seed = 1; seed <= 4; ++seed) {
    const divergence = differentialTest(source, code, 400, seed * 7919, seed > 1, seed === 4, rules);
    expect(divergence ? `seed ${seed} tick ${divergence.tick}: expected ${divergence.expected} but got ${divergence.actual}\n${code}` : undefined).toBeUndefined();
  }
};

test("level 0 emits readable code with device names, labels and explicit pauses", () => {
  const source = program("thermostat");
  const { code } = compile(source, { level: 0 });
  const lines = code.split("\n");
  expect(lines.slice(0, 3)).toEqual(["alias room d0", "alias heater d1", "alias cooler d2"]);
  expect(code).toContain("l r1 room Temperature");
  expect(code).toContain("s heater On ");
  expect(lines).toContain("yield");
  expect(lines.some((line) => /^[a-z]\w*:$/.test(line))).toBe(true);
  expect(lines.filter((line) => /^(j|b\w+) /.test(line)).every((line) => /[a-z]\w*$/.test(line.split(" ").at(-1) ?? ""))).toBe(true);
  expect(code).not.toMatch(/ -\d+$/m);
  faithful(source, code);
});

test("level 0 matches the old optimize switch and stays faithful for waits and halts", () => {
  for (const name of ["airlock", "blinker", "sorter", "solar", "base"]) {
    const source = program(name);
    const { code } = compile(source, { level: 0 });
    expect(compile(source, { optimize: false }).code).toBe(code);
    faithful(source, code);
  }
});

test("a device named like a register keeps its pin in readable code", () => {
  const source = `device sp: GasSensor at d0
device display: ConsoleLED5 at d1
fn main() {
  display.Setting <- sp.Pressure
  yield
  main()
}`;
  const { code } = compile(source, { level: 0 });
  expect(code).not.toContain("alias sp");
  expect(code).toContain("alias display d1");
  expect(code).toContain("l r0 d0 Pressure");
  faithful(source, code);
});

test("level 1 is the default and level 2 is never longer", () => {
  for (const name of ["generator", "pump", "airlock"]) {
    const source = program(name);
    const verified = compile(source, { level: 1 });
    expect(compile(source).code).toBe(verified.code);
    faithful(source, verified.code);
    const experimental = compile(source, { level: 2 });
    expect(experimental.lines).toBeLessThanOrEqual(verified.lines);
    faithful(source, experimental.code, "game");
  }
});

test("only level 2 uses what the game guarantees about a battery reading", () => {
  const source = program("generator");
  expect(compile(source, { level: 2 }).lines).toBeLessThan(compile(source, { level: 1 }).lines);
});

test("only level 2 lets a stateless loop with one reading run without a pause", () => {
  const source = program("vents");
  const verified = compile(source, { level: 1 }).code.split("\n");
  const experimental = compile(source, { level: 2 }).code.split("\n");
  expect(verified).toContain("yield");
  expect(experimental).toEqual(verified.filter((line) => line !== "yield"));
  faithful(source, experimental.join("\n"), "game");
  expect(differentialTest(source, experimental.join("\n"), 50, 1, true)?.actual).toBe("instruction budget exhausted");
});

test("a loop keeps its pause when it has state, reads what it writes or triggers an action", () => {
  const body = (devices: string, lines: string, state = ""): string => `${devices}
fn main(${state}) {
${lines}
  yield
  main(${state ? "n + 1" : ""})
}`;
  const sensors = "device a: GasSensor at d0\ndevice b: GasSensor at d1\ndevice light: WallLight at d2";
  const cases = [
    body(sensors, "  light.On <- a.Pressure > n", "n: num = 0"),
    body("device light: WallLight at d0", "  light.On <- light.On == 0"),
    body("device a: GasSensor at d0\ndevices lights: WallLight\ndevice one: WallLight at d1", "  lights.On <- one.On"),
    body(sensors, "  self.mem(0) <- a.Pressure + self.mem(1)"),
    body("device a: GasSensor at d0\ndevice printer: Autolathe at d1", "  printer.Activate <- a.Pressure > 50"),
  ];
  for (const source of cases) {
    const { code } = compile(source, { level: 2 });
    expect(code.split("\n").some((line) => line === "yield" || / -\d+$/.test(line))).toBe(true);
    faithful(source, code, "game");
  }
  for (const lines of ["  light.On <- a.Pressure > 50", "  self.mem(0) <- a.Pressure * b.Pressure", "  light.On <- a.Pressure > b.Pressure\n  light.Lock <- b.Pressure > 50"]) {
    const free = body(sensors, lines);
    const { code } = compile(free, { level: 2 });
    expect(code).not.toContain("yield");
    expect(code).not.toMatch(/ -\d+$/m);
    faithful(free, code, "game");
  }
});

test("only level 2 lets a pass over several devices repeat within a tick", () => {
  const source = readFileSync("bench/controllers/levels.solder", "utf8");
  const verified = compile(source, { level: 1 }).code.split("\n");
  const experimental = compile(source, { level: 2 }).code.split("\n");
  expect(verified.at(-2)).toMatch(/^beqz sp -\d+$/);
  expect(experimental).toEqual(verified.filter((line) => !line.startsWith("beqz ")));
  faithful(source, experimental.join("\n"), "game");
});

const climate = (low: number, high: number): string => `enum Mode { Idle, Filling, Venting }
device tank: GasSensor at d0
device pump: VolumePump at d1
device vent: ActiveVent at d2
fn next(mode: Mode, p: num): Mode = match mode {
  Idle if p < ${low} => Filling,
  Idle if p > ${high} => Venting,
  Filling if p >= 100 => Idle,
  Venting if p <= 100 => Idle,
  _ => mode,
}
fn main(mode: Mode = Idle) {
  let m = next(mode, tank.Pressure)
  pump.On <- m == Filling
  vent.On <- m == Venting
  yield
  main(m)
}`;

test("only level 2 keeps a state with two opposite bands as two flags", () => {
  const source = climate(80, 130);
  const verified = compile(source, { level: 1 });
  const experimental = compile(source, { level: 2 });
  expect(experimental.lines).toBeLessThan(verified.lines);
  expect(experimental.code).toMatch(/^slt \S+ \S+ rr\d+$/m);
  expect(experimental.code).toMatch(/^sgt \S+ \S+ rr\d+$/m);
  faithful(source, experimental.code, "game");
  faithful(source, verified.code);
}, 30000);

test("two bands that can both be entered at once keep their order of precedence", () => {
  const source = climate(120, 80);
  const { code } = compile(source, { level: 2 });
  faithful(source, code, "game");
  const bands = `${program("thermostat")}`;
  expect(compile(bands, { level: 2 }).lines).toBe(10);
  faithful(bands, compile(bands, { level: 2 }).code, "game");
}, 30000);

const TWO_PASSES = (offset: string, second: string): string => `device sensor: GasSensor at d0
device display: ConsoleLED5 at d1
device light: WallLight at d2
fn main() {
  range(1, 31).forEach(fn(n, index) => {
    let level = sensor.Pressure - ${offset}
    display.Setting <- round(level * 10)
    self.mem(index) <- level
    yield
  })
  range(29, -1, -1).forEach(fn(n) => {
    let level = self.mem(n)
    display.Setting <- round(level * 10)
    ${second} <- level < 0
    yield
  })
  main()
}`;

test("level 2 lets the second of two loops finish in the tail of the first", () => {
  const source = TWO_PASSES("n / 30", "light.On");
  const { code } = compile(source, { level: 2 });
  const lines = code.split("\n");
  expect(lines.slice(4, 15)).toEqual(["push r0", "mul r1 r0 10", "round r1 r1", "s d1 Setting r1", "yield", "blt r2 30 0", "blez sp 0", "pop r0", "sltz r1 r0", "s d2 On r1", "j 5"]);
  expect(lines.length).toBe(15);
  faithful(source, code, "game");
  const strict = compile(source, { level: 1 });
  expect(strict.lines).toBe(18);
  expect(strict.code.match(/^s d1 Setting /gm)?.length).toBe(2);
  faithful(source, strict.code);
});

test("level 2 copies the stack pointer when no register tells the two loops apart", () => {
  const source = TWO_PASSES("index", "light.On");
  const { code, lines } = compile(source, { level: 2 });
  expect(code).toContain("push r0\nmove r2 sp\nmul r1 r0 10");
  expect(code).toContain("yield\nblt r2 30 0\nblez sp 0\npop r0");
  expect(code.split("\n").at(-1)).toBe("j 4");
  expect(lines).toBe(14);
  faithful(source, code, "game");
});

test("level 1 lets the second loop finish in the tail of the first when the write order stays", () => {
  const source = `device probe: GasSensor at d0
device screen: ConsoleLED5 at d1
fn main() {
  range(40).forEach(fn(n) => {
    let reading = probe.Temperature * 2
    self.mem(n) <- reading
    screen.Setting <- reading + 1
    yield
  })
  range(39, -1, -1).forEach(fn(n) => {
    screen.Setting <- self.mem(n) + 1
    yield
  })
  main()
}`;
  const { code, lines } = compile(source, { level: 1 });
  expect(code.split("\n").slice(3)).toEqual(["move r1 sp", "add r0 r0 1", "s d1 Setting r0", "yield", "blt r1 40 0", "blez sp 0", "pop r0", "j 4"]);
  expect(lines).toBe(11);
  faithful(source, code);
});

const SPLIT_ALARM = (test: string, second: string): string => `device probe: GasSensor at d0
device screen: ConsoleLED5 at d1
device lamp: WallLight at d2
fn main() {
  range(60).forEach(fn(n) => {
    let heat = probe.Temperature
    let load = probe.Pressure / max(heat, 1)
    self.mem(n) <- load
    self.mem(n + 100) <- heat
    screen.Setting <- heat * 2
    lamp.On <- ${test} or heat > 400
    yield
  })
  range(59, -1, -1).forEach(fn(n) => {
    ${second}
    yield
  })
  main()
}`;

test("level 1 shares a loop tail whose register lookup is constant in the second loop", () => {
  const source = SPLIT_ALARM("load < 0.5", "screen.Setting <- self.mem(n)\n    lamp.On <- self.mem(n + 100) > 400");
  const { code, lines } = compile(source, { level: 1 });
  expect(code.match(/^s d\d \w+ /gm)).toEqual(["s d1 Setting ", "s d2 On "]);
  expect(code).toContain("yield\nblt r4 159 0\nblez sp 0\nadd r1 sp 99\npop r2\nget r0 db r1\nj 8");
  expect(lines).toBe(19);
  faithful(source, code);
  faithful(source, compile(source, { level: 2 }).code, "game");
});

test("level 1 keeps both loop tails when the register lookup varies in the second loop", () => {
  const source = SPLIT_ALARM("load < 200", "screen.Setting <- self.mem(n)\n    lamp.On <- self.mem(n + 100) > 400");
  const { code, lines } = compile(source, { level: 1 });
  expect(code.match(/^s d\d \w+ /gm)?.length).toBe(4);
  expect(lines).toBe(22);
  faithful(source, code);
});

test("level 2 keeps both loop tails when the second loop writes the same device again", () => {
  const source = TWO_PASSES("n / 30", "display.On");
  const { code, lines } = compile(source, { level: 2 });
  expect(code.match(/^s d1 Setting /gm)?.length).toBe(2);
  expect(lines).toBe(18);
  faithful(source, code, "game");
});

const GUARDED_PULSES = (test: string): string => `device tank: GasSensor at d0
device pump: VolumePump at d1
fn main() {
  if ${test} {
    range(3).forEach(fn(n) => {
      pump.Setting <- tank.Pressure / 10
      pump.On <- true
      yield
      pump.On <- false
      yield
    })
  }
  yield
  main()
}`;

test("level 2 counts a guarded loop in the guarded reading and reruns the guard to leave", () => {
  const source = GUARDED_PULSES("tank.Temperature < 280");
  const { code, lines } = compile(source, { level: 2 });
  expect(code.split("\n").slice(1, 2)).toEqual(["bge r0 280 -11"]);
  expect(code.split("\n").slice(-5)).toEqual(["s d1 On 0", "add r0 r0 281", "blt r0 843 -2", "j -1", "j 0"]);
  expect(lines).toBe(12);
  faithful(source, code, "game");
  const strict = compile(source, { level: 1 });
  expect(strict.lines).toBe(13);
  faithful(source, strict.code);
});

test("level 2 keeps the loop counter when the guarded reading has no finite range on the loop side", () => {
  const source = GUARDED_PULSES("tank.Temperature > 280");
  const { code, lines } = compile(source, { level: 2 });
  expect(code).toContain("add ra ra 1");
  expect(lines).toBe(13);
  faithful(source, code, "game");
});
