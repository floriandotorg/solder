import { expect, test } from "bun:test";
import { compile } from "../src/compiler";
import { differentialTest } from "../src/interp/harness";

const machine = (shown: string): string => `enum Mode { Idle, Heat, Cool }
device sensor: GasSensor at d0
device heater: WallHeater at d1
device panel: ConsoleLED5 at d2
device lamp: WallLight at d3
fn run(mode: Mode, count: num) {
  let t = sensor.Temperature
  panel.Setting <- t * 2 + count
  self.Setting <- sensor.Pressure / 3
  lamp.On <- mode != Cool
  ${shown}
  match mode {
    Idle => {
      heater.On <- false
      yield
      if t < 280 { run(Heat, 0) } else { run(Idle, count + 1) }
    }
    Heat => {
      heater.On <- true
      sleep 1
      run(Cool, count + 1)
    }
    Cool => {
      wait sensor.Pressure < 50
      run(Idle, 0)
    }
  }
}
fn main() = run(Idle, 0)`;

const faithful = (source: string, level: 1 | 2): string => {
  const { code } = compile(source, { level });
  for (const seed of [1, 977, 104729, 15485863]) {
    const divergence = differentialTest(source, code, 500, seed, seed > 1, seed === 15485863, level === 2 ? "game" : "strict");
    expect(divergence ? `seed ${seed} tick ${divergence.tick}: expected ${divergence.expected} but got ${divergence.actual}\n${code}` : undefined).toBeUndefined();
  }
  return code;
};

test("a state machine with a shared prefix calls it as a subroutine and keeps its state in the return address", () => {
  for (const level of [1, 2] as const) {
    const lines = faithful(machine(""), level).split("\n");
    expect(lines.slice(0, 7)).toEqual(["jal 10", "s d1 On 0", "bltal r2 280 -10", "beq ra 1 -11", "s d1 On 1", "sleep 1", "jal 11"]);
    expect(lines).toContain("sne r3 ra 7");
    expect(lines.at(-1)).toBe("j ra");
    expect(lines.length).toBe(22);
  }
}, 60000);

test("a state that is also used as a number keeps its own register and dispatch", () => {
  for (const level of [1, 2] as const) {
    const code = faithful(machine("self.Setting <- num(mode)"), level);
    expect(code).not.toContain("j ra");
    expect(code).not.toMatch(/al /);
  }
}, 60000);
