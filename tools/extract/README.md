# Game data extraction

`extract.sh [path to the Stationeers folder]` generates `src/game/gamedata.json` from an installed game version. Without an argument it uses the CrossOver installation under `~/Library/Application Support/CrossOver/Bottles/Steam/...`.

Requires: `python3`, `mono` and `mcs` (the Homebrew package `mono`, which includes Mono.Cecil), `fd`, `rg`. UnityPy and TypeTreeGeneratorAPI are installed automatically into a venv under `$WORK_DIR` (default `/tmp/solder-extract`).

Steps:

1. `prefab_fields.py` reads all prefabs from `resources.assets`, generates type trees from the managed DLLs and writes the class and serialized fields of every prefab.
2. `Patch.cs` uses Mono.Cecil to remove all static constructors from `Assembly-CSharp.dll`, so the DLL loads in Mono without the Unity engine.
3. `Probe.cs` creates an uninitialized object of the real game class for every prefab, sets the fields and calls the game's `CanLogicRead`/`CanLogicWrite` for every LogicType.
4. `Enums.cs` reads the game enums via reflection.
5. `build_data.py` combines everything with the names from `english.xml`.
