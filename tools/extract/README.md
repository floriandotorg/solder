# Game data extraction

`extract.sh [path to the Stationeers folder]` generates the game data in `src/game/*.solder` from an installed game version and rebundles it with `bun run std`. Without an argument it uses the CrossOver installation under `~/Library/Application Support/CrossOver/Bottles/Steam/...`.

Requires: `python3`, `mono` and `mcs` (the Homebrew package `mono`, which includes Mono.Cecil), `fd`, `rg`. UnityPy and TypeTreeGeneratorAPI are installed automatically into a venv under `$WORK_DIR` (default `/tmp/solder-extract`). For the IC10 instruction patterns, `ilspycmd` (the ILSpy command line tool) is used when available; without it, only the instruction descriptions are refreshed and the existing patterns in `src/game/ic10.generated.ts` are kept.

## Docker

Without local tooling, run the extraction in a container: build the image `solder-extract` from `tools/extract/Dockerfile` (Debian trixie with mono, a Python venv with UnityPy and TypeTreeGeneratorAPI, bun, Mono.Cecil 0.11 from NuGet, the .NET runtime, and `ilspycmd` for decompiling the game assemblies), then run `extract.sh` inside it with the game folder mounted read-only at `/game` and the repository at `/work`. The generated files land in the repository as usual, owned by your user. The build is cached; only a Dockerfile change needs it again. Paths can also be overridden with the `GAME_DIR`, `REPO_DIR`, `VENV_DIR`, `CECIL_DLL` and `WORK_DIR` environment variables.

```sh
docker build -t solder-extract tools/extract
docker run --rm -u "$(id -u):$(id -g)" \
  -v '/path/to/Stationeers:/game:ro' -v "$(pwd):/work" \
  solder-extract
```

Steps:

1. `prefab_fields.py` reads all prefabs from `resources.assets`, generates type trees from the managed DLLs and writes the class and serialized fields of every prefab.
2. `Patch.cs` uses Mono.Cecil to remove all static constructors from `Assembly-CSharp.dll`, so the DLL loads in Mono without the Unity engine.
3. `Probe.cs` creates an uninitialized object of the real game class for every prefab, sets the fields and calls the game's `CanLogicRead`/`CanLogicWrite` for every LogicType.
4. `Enums.cs` reads the game enums via reflection.
5. `build_data.py` combines everything with the names from `english.xml`, and `solder_data.py` writes it as Solder code: `chip.solder` (limits and id enums), `enums.solder`, `devices.solder` and `items.solder`.
6. `ic10_docs.py` writes `src/game/ic10.generated.ts`: for every IC10 instruction, the game's description from `english.xml` and its operand pattern from `ProgrammableChip.GetCommandExample`, decompiled with `ilspycmd` when available (otherwise the descriptions alone are refreshed).
