import { expect, test } from "bun:test";
import { compile } from "../src/compiler";
import { differentialTest } from "../src/interp/harness";

const sequence = (first: string, second: string, waits: [string, string], settle: [string, string] = ["", ""]): string => `device a: WallLight at d0
device b: WallLight at d1
device sensor: GasSensor at d2
fn cycle() {
  ${first}.On <- true
  wait sensor.Pressure ${waits[0]}
  ${settle[0]}
  ${first}.On <- false
  ${second}.On <- true
  wait sensor.Pressure ${waits[1]}
  ${settle[1]}
  ${second}.On <- false
  cycle()
}
fn main() = cycle()`;

const faithful = (source: string, level: 1 | 2): string => {
  const { code } = compile(source, { level });
  for (const seed of [1, 977, 104729, 15485863]) {
    const divergence = differentialTest(source, code, 500, seed, seed > 1, seed === 15485863, level === 2 ? "game" : "strict");
    expect(divergence ? `seed ${seed} tick ${divergence.tick}: expected ${divergence.expected} but got ${divergence.actual}\n${code}` : undefined).toBeUndefined();
  }
  return code;
};

test("a wait that turns around with the phase swaps reading and threshold through the phase pointer", () => {
  for (const [waits, branch] of [[["> 50", "< 20"], "ble"], [[">= 50", "<= 20"], "blt"], [["< 20", "> 50"], "bge"]] as const) {
    const code = faithful(sequence("b", "a", [...waits]), 2);
    const [near, far] = waits.map((wait) => wait.split(" ")[1]);
    expect(code.split("\n")).toEqual([`select rr16 sp ${far} ${near}`, "sub sp 1 sp", "s dr16 On 1", "l rr16 d2 Pressure", `${branch} r1 r0 -3`, "s dr16 On 0", "j 0"]);
  }
}, 60000);

test("a wait for equality swaps its operands at every level", () => {
  for (const level of [1, 2] as const) {
    const code = faithful(sequence("b", "a", ["== 50", "== 20"]), level);
    expect(code).toContain("select rr16 sp 20 50\nsub sp 1 sp");
    expect(code).toContain("l rr16 d2 Pressure\nbne r1 r0 -3");
  }
}, 60000);

test("an ordered wait keeps both comparisons while its reading may be NaN", () => {
  const code = faithful(sequence("b", "a", ["> 50", "< 20"]), 1);
  expect(code).not.toContain("select");
  expect(code).toMatch(/^beqz rr16 -\d+$/m);
}, 60000);

test("a turning wait keeps both comparisons in front of the phase flip or next to a second one", () => {
  const early = faithful(sequence("a", "b", ["> 50", "< 20"]), 2);
  expect(early).not.toContain("select");
  expect(early).toMatch(/^bnez rr16 -\d+$/m);
  const twice = faithful(sequence("b", "a", ["> 50", "< 20"], ["wait sensor.Temperature > 300", "wait sensor.Temperature < 280"]), 2);
  expect(twice).not.toContain("select");
  expect(twice.match(/^bnez rr16 -\d+$/gm)?.length).toBe(2);
}, 60000);
