# Optimierung auf Zeilen

Ziel ist die minimale Zeilenzahl, weil ein IC10-Chip nur 128 Zeilen fasst. Zweitrangig zählt die Zeichenzahl (Grenze 4096). Laufzeit spielt keine Rolle.

## Was das Spiel wirklich erlaubt

Alle Regeln unten stammen aus dem dekompilierten Spielcode (`Assets.Scripts.Objects.Electrical.ProgrammableChip`, Version 0.2.6429.27802), nicht aus Wikis. Der Emulator in `src/ic10` bildet sie exakt nach.

| Erkenntnis | Quelle im Spiel | Nutzen für den Compiler |
|---|---|---|
| 128 Zeilen, 90 Zeichen pro Zeile, 4096 Bytes | `InputSourceCode.MAX_LINES`, `LINE_LENGTH_LIMIT`, `MAX_FILE_SIZE` | Zielgrößen und Warnungen |
| 128 Instruktionen pro Tick | `ProgrammableChip.Execute(128)` | Programme ohne `yield` laufen mehrfach pro Tick |
| Ein Sprung auf eine negative Zeile pausiert bis zum nächsten Tick und macht bei `\|ziel\|` weiter | `if (_NextAddr < 0) { _NextAddr = -_NextAddr; break; }` | `yield` + `j 5` wird zu `j -5`, jeder bedingte Sprung ebenso: eine Zeile pro Wartepunkt gespart. Geht nicht für Zeile 0. |
| Läuft das Programm über die letzte Zeile, hält der Chip | Schleifenbedingung `_NextAddr < _LinesOfCode.Count` | `halt` kostet 0 Zeilen, wenn der Block am Ende liegt, sonst `j <länge>` |
| Labels, `alias` und `define` belegen je eine Zeile | `_NOOP_Operation` für Labels | Nur numerische Sprungziele und Literale |
| Jeder Operand akzeptiert Literale | `MaskDoubleValue` | Konstanten belegen nie Register |
| Register werden beim Flashen nicht gelöscht, nur `sp` | `SetSourceCode`: `_Registers[16] = 0` | `sp` ist das einzige garantiert nullinitialisierte Register |
| `On`, `Open`, `Lock`, `Activate` speichern `(int)Mathf.Clamp((float)value, 0, 1)` | `Device.SetLogicValue` | Ein Wert schaltet nur ein, wenn er nach Rundung auf float32 ≥ 1 ist (`0.99999999` schaltet also ein). Viele Vergleiche vor Schreibzugriffen entfallen |
| `s` schreibt nur bei geändertem Wert | `if (logicValue != value)` | Wiederholte Writes sind harmlos |
| `brapz`, `brnaz`, `bapzal`, `bnazal` sind kaputt | Parser liest ein Argument zu viel | Werden nie erzeugt |
| `round` rundet kaufmännisch zur geraden Zahl, `mod` ist nie negativ, `lerp` klemmt `t` | `Math.Round`, `_MOD_Operation`, `RocketMath.Lerp` | Exakte Konstantenfaltung |
| `Maximum` ist LogicType 23 und BatchMode 3 | `EnumValuedVariable<T>` löst typabhängig auf | Emulator löst Operanden typabhängig auf |
| Hash ist CRC32 (`Animator.StringToHash`) | verifiziert an `StructureSolarPanel` | Hashes werden zur Compilezeit berechnet |

## Pipeline

1. **Lowering** (`src/lower`). Alle Aufrufe werden expandiert. Endaufrufe werden zu Sprüngen mit Blockparametern (SSA). Ein Funktionsaufruf mit derselben Fortsetzung wird nur einmal erzeugt, dadurch teilen sich Zustände eines Automaten ihren Code. Typprüfung gegen die Spieldaten passiert hier.
2. **IR-Optimierung** (`src/opt`, Fixpunkt):
   * CFG-Vereinfachung: unerreichbare Blöcke, Blockverschmelzung, Parameter mit eindeutigem Wert, Jump-Threading.
   * Konstantenfaltung mit exakter Spielsemantik und algebraischen Regeln, Boolesche Vereinfachungen (`select(c, 1, 0)` → `c`, `select(c, 0, x)` → `and(¬c, x)` mit freier Vergleichsinvertierung), Distribution von Operationen über `select` mit Konstanten.
   * Wertemengen-Analyse (endliche Mengen bis 12 Elemente, mit Widening) für Enums, Bools und Zähler.
   * CSE über den Dominatorbaum, auch für Gerätelesezugriffe mit Kill-Regeln für Writes und `yield`.
   * Mark-and-Sweep-DCE, auch für tote Schleifenzustände.
   * Bedingungs-Splitting: `if a and b` wird zu zwei fusionierbaren Sprüngen.
   * Branch-Threading mit Fakten (Wahrheitswerte, Gleichheiten, Ungleichheiten, Wertemengen) und bedingter Konstantenpropagation.
   * Yield-Sinking: reine Berechnungen wandern vor `yield`, damit `yield` direkt vor dem Sprung steht.
   * Compare-Rebasing für ganzzahlige Zähler: `n > 1` mit `n - 1` auf der Schleifenkante wird zu `(n - 1) > 0`, die Kopie entfällt.
   * Superoptimierer für endliche Domänen (`src/opt/superopt.ts`): Hängt ein Ausdruck nur von höchstens zwei Variablen mit endlicher Wertemenge ab, wird die Wertetabelle berechnet und erschöpfend nach einer kürzeren Form gesucht: 0 Befehle (eine vorhandene Variable oder Konstante), 1 Befehl (alle unären, binären und ternären Operationen mit Variablen und Programmkonstanten, `select`) und bei einer Eingangsvariable 2 Befehle (mit Duplikat-Pruning über Wertevektoren). Bei Schreibzugriffen auf `On`/`Open`/`Lock`/`Activate` zählt nur das Ergebnis nach der Clamp-Semantik. Ergebnisse werden über alle Suchkandidaten hinweg zwischengespeichert. Beispiel: `if count >= 9 { 0 } else { count + 1 }` wird zu `add` + `mod`.
   * Die Wertemengen werden punktweise berechnet, wenn ein Ausdruck nur von einer endlichen Variable abhängt. Dadurch erkennt die Analyse, dass `count` in obigem Beispiel nur `0..9` annimmt.
3. **Messgetriebene Suche** (`src/search.ts`): Strahlsuche (Breite 6, Geduld 3, deterministisches Budget) über If-Conversion, Arm-Hoisting, Yield-Verteilung auf Sprungkanten und Store-Sinking (gleiche Schreibzugriffe am Ende beider Zweige werden zu einem Schreibzugriff mit Blockparameter). Jede Variante wird komplett bis zum fertigen IC10 übersetzt und nach Zeilen, dann Zeichen bewertet. Damit werden auch Kombinationen gefunden, die einzeln nichts bringen.
4. **Enum-Kodierung** (`src/compiler.ts`): Die Werte eigener Enums sind unbeobachtbar. Der Compiler probiert Vorschläge aus `match`-Tabellen (z. B. `Status` → LED-Farbe) und klettert dann über Einzeländerungen und Vertauschungen. Gebaute Varianten werden zwischengespeichert.
5. **Backend** (`src/backend`):
   * Instruktionsauswahl mit Fusion von Vergleich und Sprung (`slt` + `bnez` → `blt`).
   * Registerallokation mit aggressivem Coalescing über alle 18 Register, inklusive `sp` und `ra`.
   * Layout per Kettenbildung in zwei Varianten, haltende Ketten ans Ende.
   * Peephole bis zum Fixpunkt: Sprung zum Nachfolger, Sprungketten, toter Code, Branch über Jump, Faltung von `yield` in negative Sprungziele, Tail-Merging gleicher Befehlsfolgen.
   * `sp`-Trick: Ein mit 0 initialisiertes Register wird global mit `sp` getauscht und die Initialisierung entfällt.
   * Nullvergleiche als Kurzform (`sgt r0 r1 0` → `sgtz r0 r1`).

## Testumgebung

* **Emulator** (`src/ic10`): Parser und Ausführung wie im Spiel, inklusive Präprozessor (`HASH`, `STR`, `$hex`, `%bin`), Fehlerzuständen, Sleep-Semantik und typabhängiger Operandenauflösung. Geräte prüfen Lese- und Schreibrechte anhand der Spieldaten.
* **Referenzsemantik** (`src/interp/ir-interp.ts`): Interpreter für das unoptimierte IR.
* **Differentielles Fuzzing** (`src/interp/harness.ts`): Beide Welten bekommen pro Tick identische Zufallseingaben. Werte werden gezielt um die Konstanten des Programms gestreut (`c - 1`, `c - 0.001`, `c`, `c + 0.001`, ...), damit Grenzfälle getroffen werden. Verglichen wird der komplette Gerätezustand nach jedem Tick. Mutationstests zeigen, dass jede veränderte Zeile im Thermostat erkannt wird.
* **Pass-Bisektion** (`tools/bisect.ts`): führt die Pässe einzeln aus und meldet den ersten, der die Semantik ändert. Damit wurden drei echte Fehler gefunden: nicht konvergierte Wertemengen, `null ?? new Set()` macht aus ⊤ eine leere Menge, und Jump-Threading durch Blöcke, deren Parameter weiter unten benutzt werden.
* **Beweisskript** (`tools/prove.ts`): erschöpfende Suche nach Formen mit höchstens einer Instruktion für Teilfunktionen.

## Ergebnisse

`bun bench/run.ts` übersetzt jedes Programm, prüft es per Fuzzing gegen die Quellsemantik und vergleicht mit einer handoptimierten Referenz in `bench/reference`, die ebenfalls gegen die Quellsemantik verifiziert wird.

| Programm | erste Version | jetzt | Handoptimum | Untergrenze |
|---|---:|---:|---:|---|
| airlock | 20 | 20 | 20 | 20, Argument unten |
| blinker | 14 | 11 | 11 | |
| generator | 9 | 8 | 8 | |
| greenhouse | 30 | 18 | 18 | |
| growlight | 7 | 6 | 6 | 6, bewiesen |
| overheat | 5 | 5 | 5 | 5, bewiesen |
| pump | 6 | 6 | 6 | 6, bewiesen |
| solar | 7 | 7 | 7 | 7, bewiesen |
| sorter | 11 | 7 | 7 | |
| tankdisplay | 12 | 9 | 9 | |
| thermostat | 23 | 17 | 16 | |
| vents | 5 | 5 | 5 | 5, bewiesen |
| base | | 39 | | |

### Untergrenzen

Ein IC10-Befehl macht höchstens einen Gerätezugriff. Jeder unterschiedliche Lese- und Schreibzugriff braucht daher eine eigene Zeile. Dazu kommt die Schleife: Ein Programm mit `yield` pro Durchlauf braucht entweder `yield` und `j 0` (2 Zeilen) oder einen negativen Sprung `j -k` mit `k ≥ 1`. Im zweiten Fall steht in Zeile 0 ein Befehl, der nur einmal läuft, also ebenfalls eine zusätzliche Zeile. Eine Schleife mit Tickpause kostet also immer mindestens 2 Zeilen außerhalb des Schleifenkörpers.

* **vents**: Lesen (1), Schreiben (1), Schleife (2). Der Wert für `sb` muss 0 oder 1 sein bzw. auf ≥ 1 klemmen, `l` liefert den Druck, also ist eine Rechenoperation nötig (1). Summe 5.
* **overheat**, **pump**, **solar**: gleiche Rechnung. pump braucht zwei Rechenbefehle: `tools/prove.ts` zeigt, dass kein einzelner Befehl (auch kein `clamp` oder `lerp` mit beliebigen Konstanten aus dem Programm) `clamp(10 * x, 0, 100)` berechnet. solar braucht `sub`.
* **growlight**: Schreiben (1), Schleife (2), Zähler `(t + 1) % 1200` braucht laut `tools/prove.ts` mindestens 2 Befehle, die Bedingung `t < 600` 1 Befehl. Summe 6.
* **airlock**: 11 Writes, 4 Reads, 4 Wartesprünge (jeder als ein bedingter negativer Sprung) und der Rücksprung an den Anfang. Summe 20.

### Bekannte Lücke

Beim Thermostat findet die Hand eine Lösung mit 16 statt 17 Zeilen: Kodierung `Idle=0, Heating=-1, Cooling=1`, ein gemeinsames Signal `s = sgn(t - 293.15)` und „Zustand halten“ als `(s == m) * m`. Der Superoptimierer arbeitet nur auf Ausdrücken mit endlichen Eingängen, die Temperatur ist reellwertig. Ein Superoptimierer für mehrere Ausgänge über reellen Eingängen würde diese Lösung finden, ist aber exponentiell teuer.

## Verlauf

| Schritt | Summe der 12 Benchmarks |
|---|---:|
| Erste lauffähige Version | 149 |
| If-Conversion, Arm-Hoisting, gierige Suche | 130 |
| Strahlsuche, Yield-Verteilung, freie Enum-Kodierung | 127 |
| Superoptimierer für endliche Domänen | 125 |
| Wertemengen beim Verteilen über `select` | 124 |
| Gleichheitsfakten beim Threading | 121 |
| Bedingte Konstantenpropagation | 119 |
| Wertemengen beim Threading | 119 |
| Store-Sinking, 2-Befehls-Suche, punktweise Wertemengen, Gleichheitsfakten für Bools | 119 (Muster aus `examples/` werden kürzer: `branches` 9 → 7, `counter` 15 → 14, `rooms` 18 → 14) |
