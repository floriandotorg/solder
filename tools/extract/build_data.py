import json
import re
import sys
import zlib
from html import unescape

import solder_data

work, english_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
english = open(english_path, encoding="utf-8").read()
version_text = open(sys.argv[4], encoding="utf-8").read() if len(sys.argv) > 4 else ""


def crc_hash(text):
    value = zlib.crc32(text.encode())
    return value - 2**32 if value >= 2**31 else value


def strip_markup(text):
    text = unescape(text)
    text = re.sub(r"\{(?:THING|LINK|REAGENT|GAS):(?:[^;}]*;)?([^}]*)\}", r"\1", text)
    text = re.sub(r"<[^>]+>", "", text)
    return re.sub(r"\s+", " ", text).strip()


display_names = {}
descriptions = {}
for match in re.finditer(r"<RecordThing>\s*<Key>(\w+)</Key>\s*<Value>(.*?)</Value>(?:\s*<Description>(.*?)</Description>)?", english, re.S):
    display_names[match.group(1)] = strip_markup(match.group(2))
    if match.group(3):
        descriptions[match.group(1)] = strip_markup(match.group(3))[:240].strip()

logic_descriptions = {}
for match in re.finditer(r"<Key>LogicType(\w+)</Key>\s*<Value>(.*?)</Value>", english, re.S):
    logic_descriptions[match.group(1)] = strip_markup(match.group(2))

enums = {}
for line in open(f"{work}/enums.tsv", encoding="utf-8"):
    label, _full, name, value = line.rstrip("\n").split("\t")
    enums.setdefault(label, {})[name] = int(value)

prefabs = json.load(open(f"{work}/prefab_fields.json"))
devices = []
items = []
for line in open(f"{work}/logic.tsv", encoding="utf-8"):
    parts = line.rstrip("\n").split("\t")
    prefab = parts[0]
    info = prefabs.get(prefab, {})
    fields = info.get("fields", {})
    entry = {
        "prefab": prefab,
        "hash": fields.get("PrefabHash", crc_hash(prefab)),
        "name": display_names.get(prefab, prefab),
        "class": info.get("class", ""),
    }
    if parts[1] == "OK" and parts[2]:
        entry["read"] = [p for p in parts[2].split(",") if p]
        entry["write"] = [p for p in parts[3].split(",") if p] if len(parts) > 3 else []
        entry["slots"] = fields.get("Slots#len", 0)
        entry["description"] = descriptions.get(prefab, "")
        devices.append(entry)
    else:
        items.append(entry)

known = {d["prefab"] for d in devices} | {i["prefab"] for i in items}
for prefab, name in display_names.items():
    if prefab not in known:
        items.append({"prefab": prefab, "hash": crc_hash(prefab), "name": name, "class": ""})

version = re.search(r"UPDATEVERSION=(.*)", version_text)
data = {
    "gameVersion": version.group(1).strip() if version else "unknown",
    "limits": {"lines": 128, "lineLength": 90, "fileSize": 4096, "instructionsPerTick": 128, "registers": 18, "stack": 512},
    "logicTypes": enums.pop("LogicType"),
    "logicSlotTypes": enums.pop("LogicSlotType"),
    "batchModes": enums.pop("LogicBatchMethod"),
    "reagentModes": enums.pop("LogicReagentMode"),
    "logicDescriptions": logic_descriptions,
    "enums": enums,
    "devices": sorted(devices, key=lambda d: d["prefab"]),
    "items": sorted(items, key=lambda d: d["prefab"]),
}
solder_data.write(data, out_path)
print(f"devices: {len(devices)}, items: {len(items)}, enums: {len(enums)}")
