# Spieldaten-Extraktion

`extract.sh [Pfad zum Stationeers-Ordner]` erzeugt `src/game/gamedata.json` aus einer installierten Spielversion. Ohne Argument wird die CrossOver-Installation unter `~/Library/Application Support/CrossOver/Bottles/Steam/...` verwendet.

Benötigt: `python3`, `mono` und `mcs` (Homebrew-Paket `mono`, bringt Mono.Cecil mit), `fd`, `rg`. UnityPy und TypeTreeGeneratorAPI werden automatisch in ein venv unter `$WORK_DIR` (Standard `/tmp/solder-extract`) installiert.

Ablauf:

1. `prefab_fields.py` liest alle Prefabs aus `resources.assets`, erzeugt Typetrees aus den Managed-DLLs und schreibt Klasse und serialisierte Felder jedes Prefabs.
2. `Patch.cs` entfernt mit Mono.Cecil alle statischen Konstruktoren aus `Assembly-CSharp.dll`, damit die DLL ohne Unity-Engine in Mono lädt.
3. `Probe.cs` erzeugt pro Prefab ein uninitialisiertes Objekt der echten Spielklasse, setzt die Felder und ruft `CanLogicRead`/`CanLogicWrite` des Spiels für jeden LogicType auf.
4. `Enums.cs` liest die Spiel-Enums per Reflection.
5. `build_data.py` fügt alles mit den Namen aus `english.xml` zusammen.
