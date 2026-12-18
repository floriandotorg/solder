#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="${REPO_DIR:-$(cd "$here/../.." && pwd)}"
game="${GAME_DIR:-${1:-$HOME/Library/Application Support/CrossOver/Bottles/Steam/drive_c/Program Files (x86)/Steam/steamapps/common/Stationeers}}"
data="$game/rocketstation_Data"
work="${WORK_DIR:-/tmp/solder-extract}"
venv="${VENV_DIR:-$work/venv}"
cecil="${CECIL_DLL:-$(fd -t f 'Mono.Cecil.dll' /opt/homebrew/Cellar/mono 2>/dev/null | rg '0\.11' | head -1 || true)}"
if [ -z "$cecil" ]; then
  echo "no Mono.Cecil.dll 0.11 found; install mono or set CECIL_DLL to its path" >&2
  exit 1
fi

mkdir -p "$work/managed" "$work/bin"
cp "$data"/Managed/*.dll "$work/managed/"
cp "$data/StreamingAssets/Language/english.xml" "$work/english.xml"

if [ ! -x "$venv/bin/python" ]; then
  python3 -m venv "$venv"
  "$venv/bin/pip" install -q UnityPy TypeTreeGeneratorAPI
fi

echo "reading prefabs from Unity assets"
"$venv/bin/python" -I "$here/prefab_fields.py" "$data" "$work/english.xml" "$work/prefab_fields.json"

python3 -I - "$work" <<'EOF'
import json, sys
work = sys.argv[1]
prefabs = json.load(open(f"{work}/prefab_fields.json"))
with open(f"{work}/prefabs.tsv", "w") as out:
    for name, info in prefabs.items():
        fields = [f"{k}={v}" for k, v in info["fields"].items() if isinstance(v, (bool, int, float)) and "#" not in k]
        out.write(f"{name}\t{info['class']}\t{';'.join(fields)}\n")
EOF

echo "running the game's own CanLogicRead/CanLogicWrite through Mono"
cp "$cecil" "$work/bin/"
mcs -r:"$cecil" -out:"$work/bin/Patch.exe" "$here/Patch.cs"
mcs -out:"$work/bin/Probe.exe" "$here/Probe.cs"
mcs -out:"$work/bin/Enums.exe" "$here/Enums.cs"
mkdir -p "$work/patched"
cp "$work"/managed/*.dll "$work/patched/"
mono "$work/bin/Patch.exe" "$work/managed" "$work/patched/Assembly-CSharp.dll"
(cd "$work" && mono bin/Probe.exe "$work/patched" prefabs.tsv logic.tsv 2>/dev/null >/dev/null)
(cd "$work" && mono bin/Enums.exe "$work/patched" \
  LogicType=Motherboards.LogicType LogicSlotType=Motherboards.LogicSlotType LogicReagentMode=LogicReagentMode \
  LogicBatchMethod=LogicBatchMethod Sound=SoundAlert TransmitterMode=LogicTransmitterMode ElevatorMode=ElevatorMode \
  Color=ColorType EntityState=EntityState AirControl=AirControlMode DaylightSensorMode=DaylightSensor+DaylightSensorMode \
  ConditionOperation=ConditionOperation AirCon=AirConditioningMode Vent=VentDirection FiltrationMode=FiltrationMode \
  PowerMode=PowerMode RobotMode=RobotMode SortingClass=SortingClass SlotClass=Slot+Class GasType=Chemistry+GasType \
  RocketMode=RocketMode ReEntryProfile=ReEntryProfile SorterInstruction=SorterInstruction \
  PrinterInstruction=PrinterInstruction TraderInstruction=TraderInstruction ShuttleType=ShuttleType HashType=HashType \
  DisplayMode=LogicDisplay+DisplayMode SettingDisplayMode=SettingDisplayMode NodeType=NodeType 2>/dev/null)

# Single source for the game version: derived once here (version.ini is CRLF,
# so strip \r) and passed to every generator, which use it as-is.
game_version="$(sed -n 's/^UPDATEVERSION=//p' "$data/StreamingAssets/version.ini" | head -1 | tr -d '\r')"
ic10_version="${game_version#Update }"

PYTHONPATH="$here" python3 "$here/build_data.py" "$work" "$work/english.xml" "$repo/src/game" "$game_version"

echo "extracting IC10 instruction descriptions and operand patterns"
if command -v ilspycmd >/dev/null 2>&1; then
  ilspycmd -t Assets.Scripts.Objects.Electrical.ProgrammableChip "$data/Managed/Assembly-CSharp.dll" > "$work/ProgrammableChip.cs"
  python3 -I "$here/ic10_docs.py" "$work/english.xml" "$work/ProgrammableChip.cs" "$repo/src/game/ic10.generated.ts" "$ic10_version"
else
  echo "ilspycmd not found; refreshing IC10 descriptions only and keeping the existing operand patterns" >&2
  python3 -I "$here/ic10_docs.py" --descriptions-only "$work/english.xml" "$repo/src/game/ic10.generated.ts" "$repo/src/game/ic10.generated.ts" "$ic10_version"
fi

(cd "$repo" && bun run std)
