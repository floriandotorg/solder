import { expect, test } from "bun:test";
import { bandIsExact, bandTest, stepDouble } from "../src/backend/band";
import { formatNumber } from "../src/backend/emit";
import { compile } from "../src/compiler";
import { Ic10Machine, makeDevice } from "../src/ic10/machine";
import { parseGameNumber } from "../src/ic10/number";
import { pureOps } from "../src/ic10/semantics";
import { World } from "../src/ic10/world";
import { differentialTest } from "../src/interp/harness";

const sap = (x: number, center: number, tolerance: number): number => pureOps.sap?.eval([x, center, tolerance]) ?? NaN;

const randomNumbers = (seed: number): (() => number) => {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
};

const BANDS: [number, number][] = [[16, 30], [50, 130], [18, 28], [290, 300], [0.2, 0.8], [1, 2], [20, 25], [273.15, 303.15], [40, 60], [0.001, 0.0025], [100000, 250000]];

test("a band test with one sap is exact for every double around both bounds", () => {
  const random = randomNumbers(7);
  const bands = [...BANDS, ...Array.from({ length: 60 }, (): [number, number] => {
    const low = Math.round(random() * 5000) / 10 + 0.1;
    return [low, Math.round(low * (1.05 + random() * 2.4) * 10) / 10];
  })];
  let found = 0;
  for (const [low, high] of bands) {
    for (const [first, last] of [[stepDouble(low, 1), stepDouble(high, -1)], [low, high], [stepDouble(low, 1), high], [low, stepDouble(high, -1)]]) {
      const band = first !== undefined && last !== undefined ? bandTest(first, last) : undefined;
      if (!band || first === undefined || last === undefined) {
        continue;
      }
      ++found;
      const inside = (x: number): number => (x >= first && x <= last ? 1 : 0);
      for (const text of [formatNumber(band.center), formatNumber(band.tolerance)]) {
        expect(text).toMatch(/^\d+(\.\d+)?$/);
        expect(text.replace(".", "").replace(/^0+/, "").length).toBeLessThanOrEqual(17);
      }
      expect(parseGameNumber(formatNumber(band.center))).toBe(band.center);
      expect(parseGameNumber(formatNumber(band.tolerance))).toBe(band.tolerance);
      const samples: number[] = [0, -0, 5e-324, 1e-300, first / 2, last * 2, 1e300, Number.MAX_VALUE, -first, -last, -band.center, -1e300, -5e-324];
      for (let n = -3000; n <= 3000; ++n) {
        samples.push(stepDouble(first, n), stepDouble(last, n), stepDouble(band.center, n));
      }
      for (let n = 0; n < 3000; ++n) {
        samples.push(random() * 2 * last, first + (random() - 0.5) * 1e-9 * first, last + (random() - 0.5) * 1e-9 * last, Math.exp((random() - 0.5) * 1400), -Math.exp((random() - 0.5) * 1400));
      }
      for (const x of samples) {
        if (sap(x, band.center, band.tolerance) !== inside(x)) {
          throw new Error(`band ${first}..${last} with ${band.center} ${band.tolerance} is wrong at ${x}`);
        }
      }
      expect(sap(NaN, band.center, band.tolerance)).toBe(0);
    }
  }
  expect(found).toBeGreaterThan(80);
});

test("the band search rejects constants that are off by one double and bands it cannot prove", () => {
  const band = bandTest(stepDouble(50, 1), stepDouble(130, -1));
  expect(band).toBeDefined();
  if (band) {
    expect(bandIsExact(stepDouble(50, 1), stepDouble(130, -1), band)).toBe(true);
    expect(bandIsExact(50, stepDouble(130, -1), band)).toBe(false);
    expect(bandIsExact(stepDouble(50, 1), 130, band)).toBe(false);
    expect(bandIsExact(stepDouble(50, 1), stepDouble(130, -1), { ...band, tolerance: stepDouble(band.tolerance, 40) })).toBe(false);
  }
  expect(bandTest(1, 1000)).toBeUndefined();
  expect(bandTest(0, 10)).toBeUndefined();
  expect(bandTest(-20, -10)).toBeUndefined();
  expect(bandTest(5, 5)).toBeUndefined();
  expect(bandTest(1e-30, 2e-30)).toBeUndefined();
});

test("sna and bna are false for NaN like sap and bap, as in the game", () => {
  const run = (code: string): number => {
    const machine = new Ic10Machine(code, new World([], [], makeDevice("StructureCircuitHousing")));
    machine.tick();
    return machine.registers[0] ?? NaN;
  };
  expect(run("sna r0 nan 5 0.1")).toBe(0);
  expect(run("sap r0 nan 5 0.1")).toBe(0);
  expect(run("snaz r0 nan 0.1")).toBe(0);
  expect(run("sna r0 7 5 0.1")).toBe(1);
  expect(run("move r0 1\nbna nan 5 0.1 3\nmove r0 2")).toBe(2);
  expect(run("move r0 1\nbnaz nan 0.1 3\nmove r0 2")).toBe(2);
  expect(run("move r0 1\nbna 7 5 0.1 3\nmove r0 2")).toBe(1);
});

const BAND_SOURCE = (device: string, test: string): string => `device air: ${device} at d0
device lamp: WallLight at d1
device fan: WallLight at d2
fn main() {
  let p = air.Pressure
  lamp.On <- ${test}
  fan.On <- air.Temperature >= 290 and air.Temperature <= 300
  yield
  main()
}`;

test("two bounds of a finite reading are one sap at level 2", () => {
  for (const check of ["p > 50 and p < 130", "p >= 20 and p < 25", "p > 40 and p <= 60 and air.RatioOxygen > 0.2"]) {
    const source = BAND_SOURCE("GasSensor", check);
    const { code } = compile(source, { level: 2 });
    expect(code.split("\n").filter((line) => line.startsWith("sap ")).length).toBe(2);
    expect(code).not.toContain("clamp");
    for (const seed of [1, 7919, 104729, 15485863]) {
      expect(differentialTest(source, code, 600, seed, seed !== 1, false, "game")).toBeUndefined();
    }
  }
});

test("a band keeps its clamp when the reading may be infinite or no exact constants exist", () => {
  const strict = BAND_SOURCE("GasSensor", "p > 50 and p < 130");
  const unbounded = compile(strict).code;
  expect(unbounded).not.toContain("sap");
  expect(unbounded).toContain("clamp");
  for (const seed of [1, 7919, 15485863]) {
    expect(differentialTest(strict, unbounded, 600, seed, seed !== 1, seed === 15485863)).toBeUndefined();
  }
  for (const source of [BAND_SOURCE("GasTankStorage", "p > 50 and p < 130"), BAND_SOURCE("GasSensor", "p > 1 and p < 1000")]) {
    const { code } = compile(source, { level: 2 });
    expect(code.split("\n").filter((line) => line.startsWith("sap ")).length).toBeLessThanOrEqual(1);
    expect(code).toContain("clamp");
    for (const seed of [1, 7919, 104729]) {
      expect(differentialTest(source, code, 600, seed, seed !== 1, false, "game")).toBeUndefined();
    }
  }
});
