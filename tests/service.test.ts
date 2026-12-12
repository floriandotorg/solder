import { describe, expect, test } from "bun:test";
import { completeAt } from "../src/service/completions";
import { diagnose } from "../src/service/diagnostics";

const at = (source: string) => {
  const offset = source.indexOf("|");
  if (offset < 0) {
    throw new Error("cursor marker missing");
  }
  return completeAt(source.slice(0, offset) + source.slice(offset + 1), offset);
};

const labels = (source: string): string[] => at(source)?.options.map((o) => o.label) ?? [];

const program = `enum Mode { Idle, Heating, Cooling }
const LIMIT = 4500
device room: GasSensor at d0
device heater: WallHeater at d1
device sorter: Sorter at d3
devices lights: WallLight
fn next(mode: Mode, t: num): Mode = mode
`;

describe("completions", () => {
  test("device types after a device declaration", () => {
    const result = at("device x: WallL|");
    expect(result?.from).toBe(10);
    expect(result?.options.map((o) => o.label)).toContain("WallLight");
    expect(result?.options.find((o) => o.label === "WallLight")?.detail).toBe("Wall Light");
  });

  test("pins after at", () => {
    expect(labels("device x: WallLight at |")).toEqual(["d0", "d1", "d2", "d3", "d4", "d5", "db"]);
  });

  test("properties of a pin device", () => {
    const options = at(`${program}fn main() { room.| }`)?.options ?? [];
    const names = options.map((o) => o.label);
    expect(names).toContain("Temperature");
    expect(names).toContain("present");
    expect(names).toContain("slot");
    expect(names).not.toContain("count");
    expect(options.find((o) => o.label === "Temperature")?.detail).toBe("lesen");
  });

  test("writable properties are marked", () => {
    const options = at(`${program}fn main() { heater.| }`)?.options ?? [];
    expect(options.find((o) => o.label === "On")?.detail).toBe("lesen, schreiben");
  });

  test("assignment targets only offer writable properties", () => {
    const names = labels(`${program}fn main() { heater.| <- true }`);
    expect(names).toContain("On");
    expect(names).not.toContain("Temperature");
  });

  test("batch devices offer count and batch modes", () => {
    expect(labels(`${program}fn main() { lights.| }`)).toContain("count");
    expect(labels(`${program}fn main() { lights.On.| }`)).toEqual(["avg", "sum", "min", "max"]);
  });

  test("slot properties", () => {
    const names = labels(`${program}fn main() { sorter.slot(0).Occ| }`);
    expect(names).toContain("Occupied");
    expect(names).toContain("OccupantHash");
  });

  test("self is the circuit housing", () => {
    const names = labels(`${program}fn main() { self.| }`);
    expect(names).toContain("Setting");
    expect(names).toContain("mem");
  });

  test("enum variants", () => {
    expect(labels(`${program}fn main() { Mode.| }`)).toEqual(["Idle", "Heating", "Cooling"]);
    expect(labels(`${program}fn main() { Color.| }`)).toContain("Red");
  });

  test("device type hash", () => {
    expect(labels(`${program}fn main() { WallLight.| }`)).toEqual(["hash"]);
  });

  test("names in expressions", () => {
    const names = labels(`${program}fn main(mode: Mode = Idle) { let temp = 3\n  te| }`);
    for (const expected of ["temp", "mode", "room", "lights", "LIMIT", "next", "Mode", "Color", "clamp", "yield", "match", "Idle"]) {
      expect(names).toContain(expected);
    }
  });

  test("types after a colon in a signature", () => {
    const names = labels(`${program}fn f(x: |`);
    expect(names).toContain("num");
    expect(names).toContain("bool");
    expect(names).toContain("Mode");
  });

  test("nothing inside comments and strings", () => {
    expect(at(`// room.|`)).toBeUndefined();
    expect(at(`${program}fn main() { hash("Ite|") }`)).toBeUndefined();
  });

  test("unknown targets give no member completions", () => {
    expect(at(`${program}fn main() { nothing.| }`)).toBeUndefined();
  });
});

describe("diagnostics", () => {
  test("compile errors carry an offset range", () => {
    const source = "device light: WallLight at d0\nfn main() {\n  light.Temperature <- 3\n}";
    const [problem] = diagnose(source);
    expect(problem?.message).toContain("cannot write Temperature");
    expect(source.slice(problem?.from, problem?.to)).toBe("Temperature");
  });

  test("valid programs have no diagnostics", () => {
    expect(diagnose(`${program}fn main() { yield\n main() }`)).toEqual([]);
  });
});
