import { describe, expect, test } from "bun:test";
import { completeAt } from "../src/service/completions";
import { diagnose } from "../src/service/diagnostics";
import { hoverAt } from "../src/service/hover";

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
    expect(result?.options.find((o) => o.label === "WallLight")?.externalUrl).toBe("https://stationeers-wiki.com/index.php?title=Wall%20Light");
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
    expect(options.find((o) => o.label === "Temperature")?.detail).toBe("read");
  });

  test("writable properties are marked", () => {
    const options = at(`${program}fn main() { heater.| }`)?.options ?? [];
    expect(options.find((o) => o.label === "On")?.detail).toBe("read, write");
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

  test("reagents of devices that have them", () => {
    const source = `${program}device furnace: Furnace at d2\n`;
    expect(labels(`${source}fn main() { furnace.| }`)).toContain("reagent");
    expect(labels(`${source}fn main() { room.| }`)).not.toContain("reagent");
    expect(labels(`${source}fn main() { furnace.reagent("Iron").| }`)).toEqual(["Contents", "Required", "Recipe", "TotalContents"]);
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

describe("standard library in the editor", () => {
  test("module names after import std.", () => {
    const options = at("import std.|")?.options ?? [];
    expect(options.map((o) => o.label)).toContain("math");
    expect(options.find((o) => o.label === "atmos")?.info).toContain("ideal gas");
  });

  test("members after import std.module.", () => {
    expect(labels("import std.math.hy|")).toContain("hypot");
    expect(labels("import std.math.{sq, hy|")).toContain("hypot");
  });

  test("members of an imported module carry signature and documentation", () => {
    const options = at("import std.temperature as t\nfn main() { t.| }")?.options ?? [];
    const toCelsius = options.find((o) => o.label === "toCelsius");
    expect(toCelsius?.detail).toBe("toCelsius(kelvin: num): num");
    expect(toCelsius?.docId).toBe("std.temperature.toCelsius");
    expect(toCelsius?.info).toContain("Converts kelvin");
  });

  test("unqualified imports and module aliases appear in expressions", () => {
    const names = labels("import std.math.{hypot as h}\nimport std.atmos\nimport std.time.*\nfn main() { | }");
    expect(names).toContain("h");
    expect(names).toContain("atmos");
    expect(names).toContain("blink");
  });

  test("built-ins carry documentation", () => {
    const options = at("fn main() { cla| }")?.options ?? [];
    expect(options.find((o) => o.label === "clamp")?.docId).toBe("builtin.clamp");
  });
});

describe("hover", () => {
  const hover = (source: string) => {
    const offset = source.indexOf("|");
    return hoverAt(source.slice(0, offset) + source.slice(offset + 1), offset);
  };

  test("qualified library functions", () => {
    const h = hover("import std.math\nfn main() { self.Setting <- math.hy|pot(3, 4) }");
    expect(h?.title).toBe("math.hypot");
    expect(h?.signature).toBe("fn hypot(a: num, b: num): num");
    expect(h?.docId).toBe("std.math.hypot");
    expect(h?.externalUrl).toBeUndefined();
  });

  test("modules, imported names and import lines", () => {
    expect(hover("import std.at|mos\nfn main() { }")?.docId).toBe("std.atmos");
    expect(hover("import std.math.{hypot as h}\nfn main() { self.Setting <- |h(3, 4) }")?.docId).toBe("std.math.hypot");
    expect(hover("import std.math\nfn main() { self.Setting <- ma|th.PI }")?.docId).toBe("std.math");
  });

  test("built-ins, device types and device properties", () => {
    expect(hover("fn main() { self.Setting <- cl|amp(1, 2, 3) }")?.docId).toBe("builtin.clamp");
    expect(hover("device s: GasSen|sor at d0\nfn main() { }")?.signature).toBe("Gas Sensor");
    expect(hover("device s: GasSensor at d0\nfn main() { self.Setting <- s.Temp|erature }")?.signature).toBe("GasSensor: read");
  });

  test("built-in device types link to the wiki by display name", () => {
    expect(hover("device s: GasSen|sor at d0\nfn main() { }")?.externalUrl).toBe("https://stationeers-wiki.com/index.php?title=Gas%20Sensor");
    expect(hover("device g: SolidFuelGen|erator at d0\nfn main() { }")?.externalUrl).toBe("https://stationeers-wiki.com/index.php?title=Generator%20(Solid%20Fuel)");
    expect(hover("device s: GasSensor at d0\nfn main() { self.Setting <- s.Temp|erature }")?.externalUrl).toBeUndefined();
  });
});

describe("arrays and structs in the editor", () => {
  test("array methods after literals, array variables and array-returning calls", () => {
    expect(labels("fn main() { [1, 2].| }")).toContain("map");
    expect(labels("fn main() { let xs = [1, 2]\n  xs.| }")).toContain("filter");
    expect(labels("fn main() { let xs = range(3)\n  xs.map(fn(x) => x).fil| }")).toContain("filter");
    expect(labels("fn f(xs: [num]) = xs.su|")).toContain("sum");
    const map = at("fn main() { [1].| }")?.options.find((o) => o.label === "map");
    expect(map?.docId).toBe("array.map");
  });

  test("struct fields after struct variables and constructors", () => {
    const source = "struct Point { x: num, y: num }\nfn main() { let p = Point(1, 2)\n  p.| }";
    expect(labels(source)).toEqual(["x", "y", "with"]);
    expect(labels("struct Point { x: num, y: num }\nfn f(p: Point) = p.|")).toContain("y");
    expect(labels("struct Point { x: num, y: num }\nfn main() { Point(1, 2).| }")).toContain("x");
  });

  test("struct names, range and repeat in expressions", () => {
    const names = labels("struct Point { x: num, y: num }\nfn main() { | }");
    expect(names).toContain("Point");
    expect(names).toContain("range");
    expect(names).toContain("struct");
  });

  test("hover on array methods", () => {
    const source = "fn main() { self.Setting <- [1, 2].su|m() }";
    const offset = source.indexOf("|");
    expect(hoverAt(source.slice(0, offset) + source.slice(offset + 1), offset)?.docId).toBe("array.sum");
  });
});

describe("struct methods in the editor", () => {
  const source = "struct V { x: num, y: num }\nimpl V {\n  fn zero() = V(0, 0)\n  fn length(self): num = sqrt(self.x * self.x + self.y * self.y)\n}\n";

  test("instance methods after values, static functions after the type", () => {
    expect(labels(`${source}fn main() { let v = V(1, 2)\n  v.| }`)).toEqual(["x", "y", "length", "with"]);
    expect(labels(`${source}fn main() { V.| }`)).toEqual(["zero", "length"]);
    expect(at(`${source}fn main() { let v = V(1, 2)\n  v.| }`)?.options.find((o) => o.label === "length")?.detail).toBe("length(self): num");
  });

  test("hover on a method", () => {
    const text = `${source}fn main() { let v = V(1, 2)\n  self.Setting <- v.len|gth() }`;
    const offset = text.indexOf("|");
    expect(hoverAt(text.slice(0, offset) + text.slice(offset + 1), offset)?.signature).toBe("fn length(self): num");
  });
});

describe("library structs in the editor", () => {
  test("methods of library vectors with documentation", () => {
    const options = at("import std.vector.{Vec2}\nfn main() { let v = Vec2(1, 2)\n  v.| }")?.options ?? [];
    expect(options.map((o) => o.label)).toContain("normalize");
    expect(options.find((o) => o.label === "dot")?.docId).toBe("std.vector.Vec2.dot");
    expect(labels("import std.vector\nfn main() { vector.Vec3(1, 2, 3).| }")).toContain("cross");
    expect(labels("import std.vector.{Vec3}\nfn main() { Vec3.| }")).toContain("fromAngles");
  });
});

test("names ending in digits still get member completions", () => {
  expect(labels("device sensor2: GasSensor at d0\nfn main() { sensor2.| }")).toContain("Temperature");
  expect(at("fn main() { self.Setting <- 3.| }")).toBeUndefined();
});

describe("prefabs declared in the program", () => {
  const prefab = `/// A tank I built myself.
prefab StructureBigTank "Big Tank" = 1234 {
  read Pressure, Temperature,
    Volume
  write On
  slots 2
}
`;

  test("are offered as device types", () => {
    const result = at(`${prefab}device t: BigT|`);
    const options = result?.options ?? [];
    expect(options.map((o) => o.label)).toContain("BigTank");
    expect(options.map((o) => o.label)).toContain("StructureBigTank");
    expect(options.find((o) => o.label === "BigTank")?.detail).toBe("Big Tank");
    expect(options.find((o) => o.label === "BigTank")?.info).toBe("A tank I built myself.");
    expect(options.find((o) => o.label === "BigTank")?.externalUrl).toBeUndefined();
  });

  test("give their devices the declared properties", () => {
    const source = `${prefab}device t: BigTank at d0\nfn main() { t.| }`;
    const options = at(source)?.options ?? [];
    expect(options.map((o) => o.label)).toEqual(expect.arrayContaining(["Pressure", "Temperature", "Volume", "On", "present"]));
    expect(options.find((o) => o.label === "On")?.detail).toBe("write");
    expect(labels(`${prefab}device t: BigTank at d0\nfn main() { t.| <- 1 }`).filter((l) => l !== "slot")).toEqual(["On"]);
  });

  test("are offered as types and have a hash", () => {
    expect(labels(`${prefab}fn f(x: BigT|`)).toContain("BigTank");
    expect(labels(`${prefab}fn main() { self.Setting <- BigTank.| }`)).toEqual(["hash"]);
  });

  test("show their documentation on hover", () => {
    const hover = (source: string) => {
      const offset = source.indexOf("|");
      return hoverAt(source.slice(0, offset) + source.slice(offset + 1), offset);
    };
    expect(hover(`${prefab}device t: Big|Tank at d0`)?.signature).toBe("Big Tank");
    expect(hover(`${prefab}device t: Big|Tank at d0`)?.markdown).toBe("A tank I built myself.");
    expect(hover(`${prefab}device t: BigTank at d0\nfn main() { self.Setting <- t.Vol|ume }`)?.signature).toBe("BigTank: read");
    expect(hover(`${prefab}device t: Big|Tank at d0`)?.externalUrl).toBeUndefined();
  });
});
