import { game, prefabHash, writeLimits, type DeviceInfo } from "../game";
import { IcError } from "./semantics";

export type SimDevice = {
  referenceId: number;
  prefab: string;
  hash: number;
  nameHash: number;
  values: Map<number, number>;
  slots: Map<number, number>[];
  reagents: Map<number, Map<number, number>>;
  memory?: Float64Array;
  info?: DeviceInfo;
};

export type WriteEvent = { tick: number; device: SimDevice; logicType: number; value: number };

const BOOLEAN_TYPES = new Set(["On", "Open", "Lock", "Activate"].map((n) => game.logicTypes[n]));
const COLOR_TYPE = game.logicTypes["Color"];
const MODE_TYPE = game.logicTypes["Mode"];
const SETTING_TYPE = game.logicTypes["Setting"];
const PREFAB_HASH = game.logicTypes["PrefabHash"];
const REFERENCE_ID = game.logicTypes["ReferenceId"];
const NAME_HASH = game.logicTypes["NameHash"];

export class World {
  readonly writes: WriteEvent[] = [];
  deviceLimits = false;
  readonly stack = new Float64Array(512);
  tick = 0;

  constructor(
    readonly pins: (SimDevice | undefined)[],
    readonly network: SimDevice[],
    readonly housing: SimDevice,
    readonly strict = true,
  ) {}

  byReference(id: number): SimDevice | undefined {
    const all = [this.housing, ...this.network, ...this.pins.filter((d): d is SimDevice => d !== undefined)];
    return all.find((d) => d.referenceId === Math.trunc(id));
  }

  private canRead(device: SimDevice, logicType: number): boolean {
    return !this.strict || !device.info || device.info.read.some((name) => game.logicTypes[name] === logicType);
  }

  private canWrite(device: SimDevice, logicType: number): boolean {
    return !this.strict || !device.info || device.info.write.some((name) => game.logicTypes[name] === logicType);
  }

  read(device: SimDevice | undefined, logicType: number): number {
    if (!device) {
      throw new IcError("DeviceNotFound");
    }
    if (logicType === 0) {
      throw new IcError("LogicTypeIsNone");
    }
    if (!this.canRead(device, logicType)) {
      throw new IcError("IncorrectLogicType");
    }
    if (logicType === PREFAB_HASH) {
      return device.hash;
    }
    if (logicType === REFERENCE_ID) {
      return device.referenceId;
    }
    if (logicType === NAME_HASH) {
      return device.nameHash;
    }
    return device.values.get(logicType) ?? 0;
  }

  write(device: SimDevice | undefined, logicType: number, value: number): void {
    if (!device) {
      throw new IcError("DeviceNotFound");
    }
    if (logicType === 0) {
      throw new IcError("LogicTypeIsNone");
    }
    if (!this.canWrite(device, logicType)) {
      throw new IcError("IncorrectLogicType");
    }
    let stored = value;
    if (BOOLEAN_TYPES.has(logicType)) {
      stored = Math.trunc(Math.min(Math.max(Math.fround(value), 0), 1));
    } else if (logicType === COLOR_TYPE) {
      stored = Math.trunc(Math.min(Math.max(value, 0), 11));
    } else if (logicType === MODE_TYPE) {
      stored = Math.trunc(Math.max(value, 0));
    } else if (this.deviceLimits && logicType === SETTING_TYPE) {
      const limits = writeLimits(device.prefab, "Setting");
      const single = Math.fround(value);
      const current = device.values.get(logicType) ?? 0;
      stored = !limits ? value : single < limits[0] ? limits[0] : single > limits[1] ? limits[1] : single;
      if (limits && Math.abs(Math.fround(current - stored)) < Math.fround(1e-7)) {
        return;
      }
    }
    if (Object.is(device.values.get(logicType), stored)) {
      return;
    }
    device.values.set(logicType, stored);
    this.writes.push({ tick: this.tick, device, logicType, value: stored });
  }

  batch(hash: number, nameHash?: number): SimDevice[] {
    return this.network.filter((d) => d.hash === hash && (nameHash === undefined || d.nameHash === nameHash));
  }

  aggregate(mode: number, devices: SimDevice[], read: (d: SimDevice) => number, countAll: number): number {
    if (mode === 4) {
      return countAll;
    }
    if (mode === 0 || mode === 1) {
      const sum = devices.reduce((acc, d) => acc + read(d), 0);
      return mode === 0 ? sum / devices.length : sum;
    }
    if (mode === 2) {
      let result = Infinity;
      for (const d of devices) {
        const v = read(d);
        if (!(v >= result)) {
          result = v;
        }
      }
      return result >= Infinity ? 0 : result;
    }
    if (mode === 3) {
      let result = -Infinity;
      for (const d of devices) {
        const v = read(d);
        if (!(v <= result)) {
          result = v;
        }
      }
      return result;
    }
    throw new IcError("IncorrectVariable");
  }

  batchRead(hash: number, nameHash: number | undefined, logicType: number, mode: number): number {
    const devices = this.batch(hash, nameHash);
    return this.aggregate(mode, devices, (d) => this.read(d, logicType), this.batch(hash).length);
  }

  batchWrite(hash: number, nameHash: number | undefined, logicType: number, value: number): void {
    for (const device of this.batch(hash, nameHash)) {
      this.write(device, logicType, value);
    }
  }

  slotRead(device: SimDevice | undefined, slot: number, slotType: number): number {
    if (!device) {
      throw new IcError("DeviceNotFound");
    }
    return device.slots[slot]?.get(slotType) ?? 0;
  }

  reagentRead(device: SimDevice | undefined, mode: number, hash: number): number {
    if (!device) {
      throw new IcError("DeviceNotFound");
    }
    return device.reagents.get(mode)?.get(hash) ?? 0;
  }

  slotWrite(device: SimDevice | undefined, slot: number, slotType: number, value: number): void {
    if (!device) {
      throw new IcError("DeviceNotFound");
    }
    device.slots[slot]?.set(slotType, value);
  }

  batchSlotRead(hash: number, nameHash: number | undefined, slot: number, slotType: number, mode: number): number {
    const devices = this.batch(hash, nameHash);
    return this.aggregate(mode, devices, (d) => this.slotRead(d, slot, slotType), this.batch(hash).length);
  }

  batchSlotWrite(hash: number, slot: number, slotType: number, value: number): void {
    for (const device of this.batch(hash)) {
      this.slotWrite(device, slot, slotType, value);
    }
  }

  memory(device: SimDevice | undefined): Float64Array {
    if (!device) {
      throw new IcError("DeviceNotFound");
    }
    if (device === this.housing) {
      return this.stack;
    }
    if (!device.memory) {
      throw new IcError("MemoryNotReadable");
    }
    return device.memory;
  }

  snapshot(): string {
    const all = [this.housing, ...this.pins.filter((d): d is SimDevice => d !== undefined), ...this.network];
    return [...new Set(all)]
      .map((d) => `${d.prefab}#${d.referenceId}{${[...d.values].sort(([a], [b]) => a - b).map(([k, v]) => `${k}=${v}`).join(",")}}`)
      .join(" ");
  }
}

let nextReferenceId = 1000;

export const makeDevice = (prefab: string, values: Record<string, number> = {}, options: { name?: string; slots?: number } = {}): SimDevice => {
  const info = game.devices.find((d) => d.prefab === prefab);
  const device: SimDevice = {
    referenceId: ++nextReferenceId,
    prefab,
    hash: info?.hash ?? prefabHash(prefab),
    nameHash: prefabHash(options.name ?? info?.name ?? prefab),
    values: new Map(),
    slots: Array.from({ length: options.slots ?? info?.slots ?? 0 }, () => new Map<number, number>()),
    reagents: new Map(),
    info,
  };
  for (const [key, value] of Object.entries(values)) {
    const logicType = game.logicTypes[key];
    if (logicType === undefined) {
      throw new Error(`unknown logic type ${key}`);
    }
    device.values.set(logicType, value);
  }
  return device;
};

export const setReagent = (device: SimDevice, mode: string | number, hash: number, value: number): void => {
  const id = typeof mode === "number" ? mode : game.reagentModes[mode];
  if (id === undefined) {
    throw new Error(`unknown reagent mode ${mode}`);
  }
  const byHash = device.reagents.get(id) ?? new Map<number, number>();
  byHash.set(hash, value);
  device.reagents.set(id, byHash);
};
