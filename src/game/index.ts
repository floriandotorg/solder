import type { Item } from "../lang/ast";
import { parse } from "../lang/parser";
import { gameSources } from "./sources.generated";

export type DeviceInfo = { prefab: string; hash: number; name: string; read: string[]; write: string[]; slots: number; description: string };
export type ItemInfo = { prefab: string; hash: number; name: string; description: string };

export const prefabHash = (name: string): number => {
  let crc = 0xffffffff;
  for (const byte of new TextEncoder().encode(name)) {
    crc ^= byte;
    for (let n = 0; n < 8; ++n) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) | 0;
};

const ID_ENUMS = new Set(["LogicType", "LogicSlotType", "BatchMode", "ReagentMode"]);

const gameItems: Item[] = Object.entries(gameSources).flatMap(([file, source]) => parse(source, `game/${file}.solder`).items);

const gameConstant = (name: string): number | string => {
  const item = gameItems.find((i) => i.k === "const" && i.name === name);
  if (item?.k !== "const" || (item.value.k !== "num" && item.value.k !== "str")) {
    throw new Error(`game data has no constant ${name}`);
  }
  return item.value.value;
};

const gameNumber = (name: string): number => {
  const value = gameConstant(name);
  if (typeof value !== "number") {
    throw new Error(`game constant ${name} is not a number`);
  }
  return value;
};

const gameEnums = (): Map<string, Extract<Item, { k: "enum" }>> => {
  const enums = new Map<string, Extract<Item, { k: "enum" }>>();
  for (const item of gameItems) {
    if (item.k === "enum") {
      enums.set(item.name, item);
    }
  }
  return enums;
};

const enums = gameEnums();

export type GameEnumVariantInfo = { name: string; value: number; doc?: string };
export type GameEnumInfo = { name: string; doc?: string; id: boolean; variants: GameEnumVariantInfo[] };

/** Every game enum with its variants and doc comments, including the id enums (LogicType and friends) that programs do not name directly. */
export const gameEnumInfos: GameEnumInfo[] = [...enums.values()].map((item) => ({
  name: item.name,
  doc: item.doc,
  id: ID_ENUMS.has(item.name),
  variants: item.variants.map((v, n) => ({ name: v.name, value: v.value ?? n, doc: v.doc })),
}));

const enumValues = (name: string): Record<string, number> => {
  const item = enums.get(name);
  if (!item) {
    throw new Error(`game data has no enum ${name}`);
  }
  return Object.fromEntries(item.variants.map((v, n) => [v.name, v.value ?? n]));
};

const prefabs = gameItems.flatMap((i) => (i.k === "prefab" ? [i] : []));

export const game = {
  gameVersion: String(gameConstant("GAME_VERSION")),
  limits: {
    lines: gameNumber("LINES"),
    lineLength: gameNumber("LINE_LENGTH"),
    fileSize: gameNumber("FILE_SIZE"),
    instructionsPerTick: gameNumber("INSTRUCTIONS_PER_TICK"),
    registers: gameNumber("REGISTERS"),
    stack: gameNumber("STACK_SIZE"),
  },
  logicTypes: enumValues("LogicType"),
  logicSlotTypes: enumValues("LogicSlotType"),
  batchModes: enumValues("BatchMode"),
  reagentModes: enumValues("ReagentMode"),
  logicDescriptions: Object.fromEntries((enums.get("LogicType")?.variants ?? []).flatMap((v) => (v.doc ? [[v.name, v.doc]] : []))),
  enums: Object.fromEntries([...enums.keys()].filter((name) => !ID_ENUMS.has(name)).map((name) => [name, enumValues(name)])),
  devices: prefabs.flatMap((p): DeviceInfo[] => (p.logic ? [{ prefab: p.prefab, hash: p.hash ?? prefabHash(p.prefab), name: p.title, ...p.logic, description: p.doc ?? "" }] : [])),
  items: prefabs.flatMap((p): ItemInfo[] => (p.logic ? [] : [{ prefab: p.prefab, hash: p.hash ?? prefabHash(p.prefab), name: p.title, description: p.doc ?? "" }])),
};


const SETTING_LIMITS: Record<string, readonly [number, number]> = {
  StructureVolumePump: [0, 10],
  StructureLiquidVolumePump: [0, 10],
  StructureTurboVolumePump: [0, 100],
  StructureLiquidTurboVolumePump: [0, 100],
};

export const writeLimits = (prefab: string, name: string): readonly [number, number] | undefined =>
  name === "Setting" ? SETTING_LIMITS[prefab] : undefined;

export type ReadFact = "whole" | "unit" | "positive" | "flag";

export const FLAG_READS = new Set(["On", "Open", "Lock", "Power"]);

const READ_FACTS: Record<string, [RegExp, ReadFact][]> = {
  StructureLogicDial: [[/^Setting$/, "whole"]],
  StructureGasSensor: [[/^Ratio[A-Z]\w*$/, "unit"], [/^(Pressure|Temperature|TotalMoles)$/, "positive"]],
  StructureBattery: [[/^Ratio$/, "unit"], [/^(Charge|Maximum)$/, "positive"]],
};

export const readFact = (prefab: string, name: string): ReadFact | undefined =>
  READ_FACTS[prefab]?.find(([pattern]) => pattern.test(name))?.[1] ?? (FLAG_READS.has(name) ? "flag" : undefined);

export const shortName = (prefab: string): string => prefab.replace(/^(Structure|Item|Dynamic|Appliance|Circuitboard|Motherboard|Cartridge)/, "");

const buildDeviceTypes = (): Map<string, DeviceInfo> => {
  const byShort = new Map<string, DeviceInfo[]>();
  for (const device of game.devices) {
    const key = shortName(device.prefab);
    byShort.set(key, [...(byShort.get(key) ?? []), device]);
  }
  const types = new Map<string, DeviceInfo>();
  for (const device of game.devices) {
    types.set(device.prefab, device);
  }
  for (const [key, list] of byShort) {
    const structure = list.find((d) => d.prefab.startsWith("Structure"));
    const chosen = list.length === 1 ? list[0] : structure;
    if (chosen && !types.has(key)) {
      types.set(key, chosen);
    }
  }
  return types;
};

export const deviceTypes = buildDeviceTypes();

const allPrefabs = new Map<string, number>([
  ...game.items.map((i): [string, number] => [i.prefab, i.hash]),
  ...game.devices.map((d): [string, number] => [d.prefab, d.hash]),
]);

const hashedTexts = new Map<number, string>();
let prefabNames: Map<number, string> | undefined;

export const textHash = (text: string): number => {
  const hash = prefabHash(text);
  hashedTexts.set(hash, text);
  return hash;
};

export const hashSource = (value: number): string | undefined => {
  prefabNames ??= new Map([...allPrefabs].map(([name, hash]) => [hash, name]));
  return hashedTexts.get(value) ?? prefabNames.get(value);
};

export const lookupPrefabHash = (name: string): number | undefined => allPrefabs.get(name) ?? allPrefabs.get(`Item${name}`) ?? allPrefabs.get(`Structure${name}`);

export const logicTypeId = (name: string): number | undefined => game.logicTypes[name];
export const slotTypeId = (name: string): number | undefined => game.logicSlotTypes[name];

export const housingType = (): DeviceInfo => {
  const housing = deviceTypes.get("StructureCircuitHousing");
  if (!housing) {
    throw new Error("circuit housing missing from game data");
  }
  return housing;
};
