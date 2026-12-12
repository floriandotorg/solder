import { z } from "zod";
import raw from "./gamedata.json";

const deviceSchema = z.object({
  prefab: z.string(),
  hash: z.number(),
  name: z.string(),
  class: z.string(),
  read: z.array(z.string()),
  write: z.array(z.string()),
  slots: z.number(),
  description: z.string(),
});

const itemSchema = z.object({
  prefab: z.string(),
  hash: z.number(),
  name: z.string(),
  class: z.string(),
});

const gameDataSchema = z.object({
  gameVersion: z.string(),
  limits: z.object({
    lines: z.number(),
    lineLength: z.number(),
    fileSize: z.number(),
    instructionsPerTick: z.number(),
    registers: z.number(),
    stack: z.number(),
  }),
  logicTypes: z.record(z.string(), z.number()),
  logicSlotTypes: z.record(z.string(), z.number()),
  batchModes: z.record(z.string(), z.number()),
  reagentModes: z.record(z.string(), z.number()),
  logicDescriptions: z.record(z.string(), z.string()),
  enums: z.record(z.string(), z.record(z.string(), z.number())),
  devices: z.array(deviceSchema),
  items: z.array(itemSchema),
});

export type DeviceInfo = z.infer<typeof deviceSchema>;
export type ItemInfo = z.infer<typeof itemSchema>;

export const game = gameDataSchema.parse(raw);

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

const shortName = (prefab: string): string => prefab.replace(/^(Structure|Item|Dynamic|Appliance|Circuitboard|Motherboard|Cartridge)/, "");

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
