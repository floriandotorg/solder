import { deviceTypes, game, gameEnumInfos, shortName, type DeviceInfo } from "../game";

/** Documentation articles for the game's own enums and device types, generated from the extracted game data in `src/game`. */

export const enumId = (name: string): string => `enum.${name}`;
export const deviceId = (label: string): string => `device.${label}`;
export const deviceIndexId = "devices";

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const firstSentence = (text: string): string => /^(.*?[.!?])(\s|$)/.exec(oneLine(text))?.[1] ?? oneLine(text);

export type GameEnumDoc = { name: string; id: boolean; summary: string; markdown: string; keywords: string };

const ID_ENUM_INTROS: Record<string, string> = {
  LogicType: "The numeric ids behind the properties a device can read and write. In a Solder program you use the property name (for example `sensor.Temperature`); this is the game's list behind those names, with the game's own descriptions.",
  LogicSlotType: "The numeric ids behind the slot properties offered after `slot(i)`, for example `sorter.slot(0).OccupantHash`.",
  BatchMode: "How a batch read over a `devices` group combines the values. In Solder these are `.avg`, `.sum`, `.min` and `.max`, and `.count` counts the devices.",
  ReagentMode: "What IC10's reagent read (`lr`) returns for a device, per reagent or in total. In Solder you write a field after `reagent(name)`, for example `furnace.reagent(\"Iron\").Contents`: `Contents` is the amount of the named reagent present, `Required` the amount its recipe still lacks, `Recipe` the amount its recipe needs in total, and `TotalContents` the sum of all reagents. A device's `Reagents` property covers only `TotalContents` — the grand total. Only single devices whose type can read `Reagents` have reagents.",
};

const enumDoc = (info: (typeof gameEnumInfos)[number]): GameEnumDoc => {
  const reference = info.id ? "Reference only: programs do not name this enum directly.\n\n" : "";
  const intro = info.id ? `${reference}${ID_ENUM_INTROS[info.name] ?? info.doc ?? ""}` : info.doc ?? `A game enum built into Solder — use a value such as \`${info.name}.${info.variants[0]?.name ?? ""}\`.`;
  const values = info.variants.map((v) => `- \`${v.name} = ${v.value}\`${v.doc ? ` — ${oneLine(v.doc)}` : ""}`).join("\n");
  const example = info.id
    ? ""
    : `\n\n## Example\n\n\`\`\`solder\nfn main() {\n  self.Setting <- num(${info.name}.${info.variants[0]?.name ?? ""})\n}\n\`\`\``;
  return {
    name: info.name,
    id: info.id,
    summary: firstSentence(intro.replace(reference, "")),
    markdown: `${intro}\n\n## Values\n\n${values}${example}`,
    keywords: `${info.name} ${info.variants.map((v) => `${v.name} ${v.doc ?? ""}`).join(" ")}`,
  };
};

export const enumDocs: GameEnumDoc[] = gameEnumInfos.map(enumDoc).sort((a, b) => a.name.localeCompare(b.name));

export const enumInfo = (name: string) => gameEnumInfos.find((e) => e.name === name && !e.id);

export const enumVariant = (name: string, variant: string) => gameEnumInfos.find((e) => e.name === name)?.variants.find((v) => v.name === variant);

const canonicalLabel = (info: DeviceInfo): string => {
  const short = shortName(info.prefab);
  return deviceTypes.get(short) === info ? short : info.prefab;
};

/** Properties every device has; they close the property list instead of taking part in its alphabetical order. */
const UNIVERSAL_PROPS = ["PrefabHash", "ReferenceId"];

const propLine = (prop: string, read: boolean, write: boolean): string => {
  const doc = game.logicDescriptions[prop];
  const badges = [read ? "[[read]]" : "", write ? "[[write]]" : ""].filter(Boolean).join(" ");
  return `- \`${prop}\`${badges ? ` (${badges})` : "" }${doc ? ` — ${oneLine(doc)}` : ""}`;
};

const deviceExample = (label: string, info: DeviceInfo): string => {
  const scalarRead = info.read.find((p) => p !== "Color");
  const scalarWrite = info.write.find((p) => p !== "Color");
  const line = scalarRead
    ? `self.Setting <- dev.${scalarRead}`
    : info.read.includes("Color")
      ? "self.Setting <- num(dev.Color)"
      : scalarWrite
        ? `dev.${scalarWrite} <- 1`
        : info.write.includes("Color")
          ? "dev.Color <- Color.Red"
          : "";
  return `\`\`\`solder\ndevice dev: ${label} at d0\n\nfn main() {\n${line ? `  ${line}\n` : ""}  yield\n  main()\n}\n\`\`\``;
};

/** One merged property list: alphabetical, each property once with read/write badges, the universal props at the end. */
const deviceProperties = (info: DeviceInfo): string => {
  const universal = UNIVERSAL_PROPS.filter((p) => info.read.includes(p) || info.write.includes(p));
  const props = [...new Set([...info.read, ...info.write])].filter((p) => !universal.includes(p)).sort((a, b) => a.localeCompare(b));
  const lines = [...props, ...universal].map((p) => propLine(p, info.read.includes(p), info.write.includes(p)));
  if (!lines.length) {
    return "";
  }
  return `## Properties\n\n${lines.join("\n")}`;
};

export type GameDeviceDoc = { label: string; info: DeviceInfo; summary: string; markdown: string; keywords: string; externalUrl?: string };

export const deviceDocs: GameDeviceDoc[] = game.devices
  .map((info): GameDeviceDoc => {
    const label = canonicalLabel(info);
    const description = info.description.trim();
    const facts = [
      `Prefab: \`${info.prefab}\``,
      `Name: \`${info.name}\``,
      `Hash: ${info.hash}`,
      info.slots ? `Slots: ${info.slots} — read one with \`dev.slot(0)\`` : "Slots: 0",
    ].filter(Boolean);
    const parts = [
      description,
      ...facts,
      deviceProperties(info),
      `## Example\n\n${deviceExample(label, info)}`,
    ].filter(Boolean);
    return {
      label,
      info,
      summary: description ? `${info.name} — ${firstSentence(description)}` : `${info.name} (${info.prefab}), hash ${info.hash}`,
      markdown: parts.join("\n\n"),
      keywords: `${label} ${info.prefab} ${info.name} ${info.description} ${[...info.read, ...info.write].join(" ")}`,
      externalUrl: `https://stationeers-wiki.com/index.php?title=${encodeURIComponent(info.name)}`,
    };
  })
  .sort((a, b) => a.label.localeCompare(b.label));

const deviceDocByInfo = new Map(deviceDocs.map((d) => [d.info, d]));

/** The docs id for a builtin device type label as written in a program (`WallLight` or `StructureWallLight`), or undefined for a program-declared prefab. */
export const deviceDocId = (label: string): string | undefined => {
  const info = deviceTypes.get(label);
  const doc = info ? deviceDocByInfo.get(info) : undefined;
  return doc ? deviceId(doc.label) : undefined;
};

/** Wiki article for a builtin device, by display name; program-declared prefabs have none. */
export const prefabWikiUrl = (device: DeviceInfo): string | undefined => deviceDocByInfo.get(device)?.externalUrl;
