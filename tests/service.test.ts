import { describe, expect, test } from "bun:test";
import { completeAt } from "../src/service/completions";
import { diagnose } from "../src/service/diagnostics";
import { deviceId, docEntry, enumId, ic10Id, ic10IndexId, searchDocs } from "../src/service/docindex";
import { deviceDocId, deviceDocs, enumDocs } from "../src/service/gamedocs";
import { hoverAt, ic10HoverAt } from "../src/service/hover";
import { ic10Docs } from "../src/service/ic10docs";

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

  test("local types, variants and their documentation", () => {
    const source = "/// Controller state\nenum Mode { Idle,\n  /// Heater is active\n  Heating = 7 }\n";
    const type = hover(source + "fn next(m: Mo|de) = m");
    expect(type?.signature).toBe("enum Mode { Idle, Heating = 7 }");
    expect(type?.markdown).toContain("Controller state");
    expect(hover(source + "fn main() = Mode.Hea|ting")?.markdown).toContain("Heater is active");
    expect(hover(source + "fn main() = Hea|ting")?.signature).toBe("Mode.Heating = 7");
    expect(hover("enum Col|or { Custom }")?.signature).toBe("enum Color { Custom }");
    expect(hover("enum Mode { Idle, Heat }\nfn main(m: Mo|de")?.signature).toBe("enum Mode { Idle, Heat }");
    expect(hover("fn main() = Col|or.Red")?.signature).toContain("Red = 4");
    expect(hover("struct Pair { x: num, done: bool }\nfn f(p: Pa|ir) = p")?.signature).toBe("struct Pair { x: num, done: bool }");
    expect(hover("fn f(n: n|um) = n")?.docId).toBe("guide.values");
    expect(hover("fn f(b: bo|ol) = b")?.docId).toBe("guide.values");
  });

  test("variables show their own types at declarations and references", () => {
    const source = "device room: GasSensor at d0\nfn main() {\n  let t = room.Temperature\n";
    expect(hover(source.replace("let t", "let |t") + "}")?.signature).toBe("let t: num");
    expect(hover(source + "  self.Setting <- |t\n}")?.signature).toBe("let t: num");
    expect(hover(source + "  if true { let t = false; self.On <- |t }\n}")?.signature).toBe("let t: bool");
    expect(hover(source + "  if true { let t = false }; self.Setting <- |t\n}")?.signature).toBe("let t: num");
    expect(hover("fn main() { let (a, b) = (1, true); self.On <- |b }")?.signature).toBe("let b: bool");
    expect(hover("enum Mode { Idle }\nfn main(mode: Mode = Idle) { main(mo|de) }")?.signature).toBe("mode: Mode");
    expect(hover("fn first(x: num) = x\nfn other(x: bool) = |x")?.signature).toBe("x: bool");
  });

  test("constants show the evaluated value, type and declaration docs", () => {
    const source = "const BASE = 20\n/// Upper limit\nconst LIMIT = BASE * 2 + 1\n";
    expect(hover(source.replace("LIMIT", "LIM|IT"))?.signature).toBe("const LIMIT: num = BASE * 2 + 1");
    const use = hover(source + "fn main() { self.Setting <- LIM|IT }");
    expect(use?.signature).toBe("const LIMIT: num = BASE * 2 + 1");
    expect(use?.markdown).toContain("Result: `41`");
    expect(use?.markdown).toContain("Upper limit");
    expect(hover("const EN|ABLED = 3 > 2")?.signature).toBe("const ENABLED: bool = 3 > 2");
    expect(hover("const EN|ABLED = 3 > 2")?.markdown).toContain("Result: `true`");
    expect(hover("const BASE = 5\nconst SC|ALED =\n  BASE * (2 + 3) // scale\nfn main() {}")?.signature).toBe("const SCALED: num = BASE * (2 + 3)");
    expect(hover("import std.math\nfn main() = math.P|I")?.signature).toBe("const PI: num = 3.141592653589793");
    expect(hover("enum Mode { Idle, Heat }\nconst START|ING = Mode.Heat")?.signature).toBe("const STARTING: Mode = Mode.Heat");
    expect(hover("const STE|PS = [1, 2 + 1]")?.markdown).toContain("Result: `[1, 3]`");
    expect(hover("const LI|MIT = unknown")?.signature).toBe("const LIMIT = unknown");
    expect(hover("const LIMIT = 7 * 6\nfn main() { self.Setting <- LI|MIT +")?.markdown).toContain("Result: `42`");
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

describe("IC10 instructions in the editor", () => {
  const hover = (source: string) => {
    const offset = source.indexOf("|");
    return ic10HoverAt(source.slice(0, offset) + source.slice(offset + 1), offset);
  };

  test("every IC10 instruction has a pattern and a description", () => {
    expect(ic10Docs).toHaveLength(154);
    expect(new Set(ic10Docs.map((d) => d.name)).size).toBe(154);
    for (const d of ic10Docs) {
      expect(d.example.startsWith(`${d.name} `) || d.example === d.name).toBe(true);
      expect(d.description.length).toBeGreaterThan(0);
      expect(docEntry(ic10Id(d.name))?.signature).toBe(d.example);
      expect(docEntry(ic10Id(d.name))?.markdown).toBe(d.description);
    }
    expect(docEntry(ic10IndexId)?.title).toBe("IC10 instructions");
  });

  test("hover on the mnemonic at the start of a line", () => {
    const h = hover("l| r0 d0 Temperature\ns d1 On r0");
    expect(h?.title).toBe("l");
    expect(h?.signature).toBe("l r? device(d?|r?|id) logicType");
    expect(h?.markdown).toContain("Loads device LogicType to register");
    expect(h?.docId).toBe("ic10.l");
    expect(hover("define| TARGET 293.15")?.docId).toBe("ic10.define");
    expect(hover("alias| heater d1")?.docId).toBe("ic10.alias");
    expect(hover("  yield|")?.docId).toBe("ic10.yield");
  });

  test("no hover on operands, labels or unknown words", () => {
    expect(hover("l r0 d0 Temper|ature")).toBeUndefined();
    expect(hover("l |r0 d0 Temperature")).toBeUndefined();
    expect(hover("loop:| add r0 r0 1")).toBeUndefined();
    expect(ic10HoverAt("noop", 1)).toBeUndefined();
    expect(ic10HoverAt("add r0 r0 1", 30)).toBeUndefined();
  });

  test("search finds IC10 instructions by mnemonic and text", () => {
    expect(searchDocs("slt")[0]?.id).toBe("ic10.slt");
    expect(searchDocs("branch line").map((e) => e.id)).toContain("ic10.blt");
    expect(searchDocs("ic10").map((e) => e.id)).not.toContain(ic10IndexId);
  });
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
    expect(hover(`${prefab}device t: Big|Tank at d0`)?.docId).toBeUndefined();
  });
});

describe("game enums and device types in the docs", () => {
  test("every game enum and device type has an article", () => {
    expect(enumDocs).toHaveLength(30);
    expect(deviceDocs).toHaveLength(1177);
    expect(new Set(deviceDocs.map((d) => d.label)).size).toBe(1177);
    expect(docEntry(enumId("Color"))?.markdown).toContain("`Red = 4`");
    expect(docEntry(enumId("LogicType"))?.markdown).toContain("`Temperature = 6` — The current temperature reading of the device");
    expect(docEntry(deviceId("GasSensor"))?.markdown).toContain("`Temperature`");
    expect(docEntry(deviceId("GasSensor"))?.markdown).toContain("Prefab: `StructureGasSensor`");
    expect(docEntry(deviceId("GasSensor"))?.externalUrl).toContain("Gas%20Sensor");
    expect(docEntry("devices")?.title).toBe("Device types");
  });

  test("search finds enums and devices by name, variant and property", () => {
    expect(searchDocs("Color")[0]?.id).toBe("enum.Color");
    expect(searchDocs("GasSensor")[0]?.id).toBe("device.GasSensor");
    expect(searchDocs("logic temperature").map((e) => e.id)).toContain("enum.LogicType");
    expect(searchDocs("GasType")[0]?.id).toBe("enum.GasType");
    expect(searchDocs("GasSensor").map((e) => e.id)).not.toContain("devices");
    expect(searchDocs("device").map((e) => e.id)).not.toContain("devices");
  });

  test("device labels resolve to one canonical article", () => {
    expect(deviceDocId("StructureWallLight")).toBe("device.WallLight");
    expect(deviceDocId("WallLight")).toBe("device.WallLight");
    expect(deviceDocId("StructureGasSensor")).toBe("device.GasSensor");
    expect(deviceDocId("ApplianceMicrowave")).toBe("device.Microwave");
    expect(deviceDocId("NotADevice")).toBeUndefined();
  });

  test("every device has PrefabHash and ReferenceId", () => {
    expect(deviceDocs.every((d) => d.info.read.includes("PrefabHash") && d.info.read.includes("ReferenceId"))).toBe(true);
  });

  test("device articles list properties once, alphabetically, with read and write badges", () => {
    for (const d of deviceDocs) {
      const section = d.markdown.split("## Properties")[1] ?? "";
      const lines = section.split("\n").filter((line) => line.startsWith("- "));
      const names = lines.map((line) => /`([A-Za-z]+)`/.exec(line)?.[1] ?? "");
      const head = names.filter((name) => name !== "PrefabHash" && name !== "ReferenceId");
      expect(lines.every((line) => /^- `[A-Za-z]+` \((\[\[read\]\]|\[\[write\]\])( (\[\[read\]\]|\[\[write\]\]))?\)( —|$)/.test(line))).toBe(true);
      expect(head).toEqual([...head].sort((a, b) => a.localeCompare(b)));
      expect(names.slice(-2)).toEqual(["PrefabHash", "ReferenceId"]);
    }
  });

  test("a property that is readable and writable appears once with both badges", () => {
    const card = docEntry(deviceId("AccessCardBlack"))?.markdown ?? "";
    expect(card).toContain("- `Color` ([[read]] [[write]]) —");
    expect((card.match(/universal law/g) ?? []).length).toBe(1);
  });

  test("hover links enums, variants, device types and properties to their articles", () => {
    const hover = (source: string) => {
      const offset = source.indexOf("|");
      return hoverAt(source.slice(0, offset) + source.slice(offset + 1), offset);
    };
    expect(hover("fn main() { self.Setting <- num(Color.R|ed) }")?.docId).toBe("enum.Color");
    expect(hover("fn main() { self.Setting <- num(Color.R|ed) }")?.markdown).toContain("= 4");
    expect(hover("fn main() { self.Setting <- num(Col|or.Red) }")?.docId).toBe("enum.Color");
    expect(hover("device s: GasSen|sor at d0\nfn main() { }")?.docId).toBe("device.GasSensor");
    expect(hover("device s: StructureWall|Light at d0\nfn main() { }")?.docId).toBe("device.WallLight");
    expect(hover("device s: GasSensor at d0\nfn main() { self.Setting <- s.Temp|erature }")?.docId).toBe("enum.LogicType");
  });

  test("completions link enums, variants, device types and properties to their articles", () => {
    const find = (source: string, label: string) => {
      const offset = source.indexOf("|");
      return completeAt(source.slice(0, offset) + source.slice(offset + 1), offset)?.options.find((o) => o.label === label);
    };
    expect(find("fn main() { Color.| }", "Red")?.docId).toBe("enum.Color");
    expect(find("device x: WallL|", "WallLight")?.docId).toBe("device.WallLight");
    expect(find(`${program}fn main() { room.| }`, "Temperature")?.docId).toBe("enum.LogicType");
    expect(find(`${program}fn main() { sorter.slot(0).| }`, "OccupantHash")?.docId).toBe("enum.LogicSlotType");
    expect(find(`${program}fn main() { lights.On.| }`, "sum")?.docId).toBe("enum.BatchMode");
    expect(find(`${program}device furnace: Furnace at d2\nfn main() { furnace.reagent("Iron").| }`, "Contents")?.docId).toBe("enum.ReagentMode");
    expect(find("fn main() { | }", "Color")?.docId).toBe("enum.Color");
  });
});
