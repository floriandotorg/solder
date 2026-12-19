import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { INVERSE } from "../src/backend/mir";
import { compile } from "../src/compiler";
import { deviceTypes, game, prefabHash } from "../src/game";
import { ic10Instructions } from "../src/game/ic10.generated";
import { branchConditions, pureOps } from "../src/ic10/semantics";
import { parse } from "../src/lang/parser";
import { BINARY, TERNARY, UNARY } from "../src/opt/superopt";
import { renderGameSources } from "../tools/build-std";

const error = (source: string): string => {
  try {
    compile(source, { encodings: false });
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return "compiled";
};

test("generated game sources are up to date (run bun run std)", () => {
  expect(readFileSync(new URL("../src/game/sources.generated.ts", import.meta.url), "utf8")).toBe(renderGameSources());
});

test("the game data written in Solder is complete", () => {
  expect(game.gameVersion).toBe("Update 0.2.6429.27802");
  expect(game.limits).toEqual({ lines: 128, lineLength: 90, fileSize: 4096, instructionsPerTick: 128, registers: 18, stack: 512 });
  expect(game.devices.length).toBe(1177);
  expect(game.items.length).toBe(783);
  expect(Object.keys(game.enums).length).toBe(26);
  expect(Object.keys(game.logicTypes).length).toBe(358);
  expect(game.enums.Color?.Red).toBe(4);
  expect(game.batchModes.Maximum).toBe(3);
  expect(game.logicDescriptions.Power).toStartWith("Can be read to return if the device is correctly powered");
  expect(deviceTypes.get("WallLight")).toEqual({ prefab: "StructureWallLight", hash: -1860064656, name: "Wall Light", read: ["Power", "Lock", "On", "RequiredPower", "PrefabHash", "ReferenceId", "NameHash"], write: ["Lock", "On"], slots: 0, description: "" });
  expect(deviceTypes.get("Microwave")?.description).toStartWith("While countless 'better' ways of cooking Food");
});

test("every device in the game data only uses real logic types and correct hashes", () => {
  for (const device of game.devices) {
    expect({ device: device.prefab, unknown: [...device.read, ...device.write].filter((p) => game.logicTypes[p] === undefined) }).toEqual({ device: device.prefab, unknown: [] });
  }
  for (const prefab of [...game.devices, ...game.items]) {
    expect({ prefab: prefab.prefab, hash: prefab.hash }).toEqual({ prefab: prefab.prefab, hash: prefabHash(prefab.prefab) });
  }
});

test("every IC10 instruction the compiler can emit exists in the game data", () => {
  const instructions = new Set(ic10Instructions.map((i) => i.name));
  const conditions = [...Object.keys(branchConditions), ...Object.keys(INVERSE), ...Object.values(INVERSE)];
  // Link forms (`<branch>al`, plus jal below) are created only for these conditions (LINKING in emit.ts, COMPARISON in dispatch.ts).
  const linked = ["lt", "gt", "le", "ge", "eq", "ne", "ltz", "gtz", "lez", "gez", "eqz", "nez"];
  const emitted = new Set([
    ...Object.keys(pureOps),
    ...UNARY,
    ...BINARY,
    ...TERNARY,
    ...conditions.map((c) => `b${c}`),
    ...linked.map((c) => `b${c}al`),
    // Non-pure ops chosen by instruction selection, plus j/jal and the stack ops synthesized by backend passes,
    // and alias, which nameDevices prepends in the readable (unoptimized) output.
    // Internal-only ops (pick, __end, __fail) never reach the rendered output and are excluded.
    "alias", "rand", "l", "ld", "ls", "lr", "lb", "lbn", "lbs", "lbns", "sdse", "get", "s", "sd", "ss", "sb", "sbn", "sbs", "put", "yield", "sleep", "j", "jal", "push", "pop", "peek",
  ]);
  expect([...emitted].filter((op) => !instructions.has(op))).toEqual([]);
});

test("every instruction emitted for the examples and bench programs exists in the game data", () => {
  const instructions = new Set(ic10Instructions.map((i) => i.name));
  const root = new URL("../", import.meta.url);
  const files = ["examples", "bench/programs", "bench/arena", "bench/controllers", "bench/workloads", "bench/sequences", "bench/curves"].flatMap((dir) =>
    readdirSync(new URL(`${dir}/`, root)).filter((f) => f.endsWith(".solder")).sort().map((f) => `${dir}/${f}`));
  for (const file of files) {
    const source = readFileSync(new URL(file, root), "utf8");
    for (const code of [compile(source, { encodings: false }).code, compile(source, { optimize: false }).code]) {
      const unknown = [...new Set(code.split("\n").map((line) => line.split(" ")[0] ?? "").filter((op) => op !== "" && !op.endsWith(":") && !instructions.has(op)))];
      expect({ file, unknown }).toEqual({ file, unknown: [] });
    }
  }
}, 120000);

test("doc comments attach to declarations and enum variants", () => {
  const program = parse("/// Modes of the pump.\nenum Mode {\n  /// Off.\n  Idle = 0,\n  Pumping = 1,\n}\n\n/// The target.\nconst T = 3\n");
  const [mode, target] = program.items;
  expect(mode?.k === "enum" ? [mode.doc, mode.variants.map((v) => v.doc)] : undefined).toEqual(["Modes of the pump.", ["Off.", undefined]]);
  expect(target?.k === "const" ? target.doc : undefined).toBe("The target.");
});

test("programs can declare their own device types with prefab", () => {
  const modded = 'prefab ModdedLamp "Modded Lamp" {\n  read On, Power\n  write On\n  slots 1\n}\n';
  expect(compile(`${modded}device lamp: ModdedLamp at d0\nfn main() { lamp.On <- not lamp.Power }`, { encodings: false }).code).toBe("l r0 d0 Power\nseqz r0 r0\ns d0 On r0");
  expect(compile(`devices lamps: ModdedLamp\n${modded}fn main() { lamps.On <- true }`, { encodings: false }).code).toBe('sb HASH("ModdedLamp") On 1');
  expect(error(`${modded}device lamp: ModdedLamp at d0\nfn main() { lamp.Power <- true }`)).toContain("ModdedLamp (Modded Lamp) cannot write Power");
  expect(error('prefab Broken "Broken" {\n  read Glow\n}\nfn main() { yield }')).toBe("1:8: Broken: 'Glow' is not a logic type of the game");
  expect(error('prefab StructureWallLight "Lamp" {\n  read On\n}\nfn main() { yield }')).toBe("1:8: device type StructureWallLight is already defined");
});
