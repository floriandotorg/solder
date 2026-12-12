# Solder

Solder ist eine funktionale Programmiersprache für den programmierbaren IC10-Chip aus **Stationeers**. Der Compiler übersetzt nach IC10-Assembly und optimiert dabei aggressiv auf **möglichst wenige Zeilen**, denn ein IC fasst nur 128 Zeilen.

Der Name kommt vom Lötzinn-Barren (Solder Ingot) aus dem Spiel.

**Im Browser ausprobieren:** Die Webseite (GitHub Pages dieses Repositorys) hat einen Editor mit Autovervollständigung und kompiliert beim Tippen. Rechts erscheint das IC10 zum Kopieren. Alle Typen und Eigenschaften basieren auf den Spieldaten von Stationeers 0.2.6429.27802.

```solder
// Hält einen Raum zwischen zwei Temperaturen.
enum Mode { Idle, Heating, Cooling }

device room: GasSensor at d0
device heater: WallHeater at d1
device cooler: WallCooler at d2
devices lights: WallLight

fn next(mode: Mode, t: num): Mode = match mode {
  Idle if t < 290.15 => Heating,
  Idle if t > 296.15 => Cooling,
  Heating if t >= 293.15 => Idle,
  Cooling if t <= 293.15 => Idle,
  _ => mode,
}

fn main(mode: Mode = Idle) {
  let m = next(mode, room.Temperature)
  heater.On <- m == Heating
  cooler.On <- m == Cooling
  lights.On <- m != Idle
  yield
  main(m)
}
```

ergibt 17 Zeilen IC10. Der Compiler hat die Enum-Kodierung selbst gewählt (`Idle=0, Heating=2, Cooling=1`), sodass "zu heiß" direkt als Folgezustand dient, und `sp` als garantiert nullinitialisiertes Register für den Zustand genutzt:

```
l r2 d0 Temperature
slt r1 r2 290.15
sgt r3 r2 296.15
select r1 r1 2 r3
beqz sp 9
sgt r1 r2 293.15
bne sp 2 9
sge sp r2 293.15
select r1 sp 0 2
seq sp r1 2
s d1 On sp
seq sp r1 1
s d2 On sp
sb -1860064656 On r1
move sp r1
yield
j 0
```

## Schnellstart

```fish
bun install
bun run dev                                              # Webseite lokal auf http://localhost:5173
bun src/cli.ts examples/thermostat.solder              # IC10 auf stdout
bun src/cli.ts examples/thermostat.solder -o out.ic10 --stats
bun test                                                 # Tests inkl. Äquivalenz-Fuzzing
bun bench/run.ts --show                                  # Benchmarks gegen Handoptimum
```

Die Ausgabe genau so in den IC-Editor einfügen: Sprungziele sind absolute Zeilennummern, zusätzliche Zeilen davor würden sie verschieben. Ein negatives Sprungziel wie `j -3` ist Absicht (Pause bis zum nächsten Tick, dann weiter in Zeile 3).

CLI-Optionen: `--stats` (Zeilen, Zeichen, Suchstatistik), `--effort <n>` (Anzahl probierter Enum-Kodierungen, Standard 120; die Suche ist deterministisch), `--fast` (schnelle, schmalere Suche), `--ir` (optimiertes IR ausgeben), `--O0` (ohne Optimierung). Der Compiler warnt, wenn ein Programm die Grenzen des Spiels überschreitet (128 Zeilen, 90 Zeichen pro Zeile, 4096 Zeichen insgesamt).

## Sprache

### Geräte und Typen aus dem Spiel

Alle Gerätetypen und ihre Logik-Eigenschaften stammen direkt aus den Spieldateien (siehe [Spieldaten](#spieldaten)). Ein Gerätetyp heißt wie das Prefab ohne Präfix (`WallLight`, `SolarPanel`, `GasSensor`, `DaylightSensor`, ...) oder mit vollem Prefab-Namen (`StructureWallLight`).

```solder
device sensor: GasSensor at d0           // Gerät an Pin d0..d5
device remote: LogicMemory id 4242       // Gerät über Referenz-ID (ld/sd)
devices panels: SolarPanel               // alle Geräte dieses Typs im Netz (lb/sb)
devices lobby: WallLight named "Lobby"   // alle mit diesem Namen (lbn/sbn)
// self ist das IC-Gehäuse (db)
```

Der Typ legt fest, was gelesen und geschrieben werden darf. `light.Temperature` auf einer `WallLight` ist ein Compilerfehler mit Liste der erlaubten Eigenschaften:

```
3:8: WallLight (Wall Light) cannot write Temperature; writeable: Lock, On
```

| Ausdruck | Bedeutung | IC10 |
|---|---|---|
| `sensor.Temperature` | Eigenschaft lesen | `l` |
| `heater.On <- t < 290` | Eigenschaft schreiben | `s` |
| `panels.Charge.sum` (`.avg`, `.min`, `.max`) | Batch lesen | `lb` |
| `panels.count` | Anzahl im Netz | `lb ... Count` |
| `panels.Horizontal <- h` | Batch schreiben | `sb` |
| `sorter.slot(0).OccupantHash` | Slot lesen | `ls` |
| `pumps.slot(0).Quantity.sum` | Batch-Slot lesen | `lbs` |
| `self.mem(3) <- x`, `self.mem(3)` | Speicher (Stack des ICs) | `put`, `get` |
| `sensor.present` | Gerät angeschlossen? | `sdse` |
| `WallLight.hash`, `hash("ItemIronOre")` | Prefab-Hash als Konstante | |

Eigenschaften wie `On`, `Open`, `Lock`, `Activate`, `Power`, `Error` sind `bool`, `Color` ist das Spiel-Enum `Color`, alles andere `num`.

### Werte und Typen

* `num` (Gleitkommazahl), `bool`, Enums, Tupel, Funktionen und Geräte.
* Eigene Enums: `enum Mode { Idle, Heating, Cooling }`, auch mit Werten `enum Level { Low = 10, High = 20 }`.
* Spiel-Enums sind eingebaut: `Color.Red`, `GasType.Oxygen`, `SortingClass.Ores`, `SlotClass.Ore`, `Vent.Outward`, `AirCon.Cold`, `Sound.Alarm2`, ... (26 Enums, direkt aus dem Spiel).
* Enums sind nur mit `==`/`!=` vergleichbar und per `match` zerlegbar. `num(e)` wandelt in eine Zahl.
* Vergleiche liefern `bool`, `and`/`or`/`not` verlangen `bool`. `bool` darf überall stehen, wo `num` erwartet wird (0/1).

### Funktionen, Schleifen und Zustandsautomaten

Es gibt keine Schleifen-Anweisung. Wiederholung ist **Endrekursion**: ein Aufruf in Endposition wird zum Sprung. Damit sind Funktionen direkt die Zustände eines Automaten:

```solder
fn lit(n: num) {
  light.On <- true
  yield
  if n > 1 { lit(n - 1) } else { dark(3) }
}

fn dark(n: num) {
  light.On <- false
  yield
  if n > 1 { dark(n - 1) } else { lit(5) }
}

fn main() = lit(5)
```

Alle anderen Aufrufe werden inline expandiert. Rekursion, die nicht in Endposition steht, ist ein Fehler. `main` ist der Einstieg; seine Parameter brauchen Startwerte und bilden den Zustand der Hauptschleife.

Weitere Ausdrücke:

```solder
let (hundreds, rest) = (p / 100, p % 100)        // Tupel und Destrukturierung
let inc = fn(v) => v + 1                          // Lambdas
fn twice(f, x) = f(f(x))                          // Funktionen höherer Ordnung
let c = if p > 5000 { Color.Red } else { Color.Green }
let band = match round(p / 1000) {                // Zahlen, Bereiche, Enums, Tupel, Guards
  0 => 1,
  1..=3 => 2,
  _ => 3,
}
```

Anweisungen in Blöcken: `let`, Zuweisungen an Geräte (`<-`), `yield` (einen Tick warten), `sleep s` (Sekunden), `wait bedingung` (warten bis wahr), `halt`.

Eingebaute Funktionen: `abs sqrt round trunc ceil floor exp log sin cos tan asin acos atan atan2 pow sgn min max clamp lerp isnan approx rand num bits hash str`. Operatoren: `+ - * / % **`, Vergleiche, `and or not`, bitweise `& | ^ ~ << >> >>>`.

### Semantik

* Jede Schreiboperation wird ausgeführt, so oft sie im Programm steht. Der Compiler fasst keine Writes über Ticks hinweg zusammen, denn Spieler oder andere Chips könnten Werte zwischendurch ändern.
* Reihenfolge von Lese- und Schreibzugriffen bleibt erhalten. Reine Berechnungen dürfen beliebig verschoben werden, auch über `yield` hinweg.
* Lesezugriffe dürfen spekulativ ausgeführt werden, außer bei Geräten, die mit `.present` geprüft werden.
* Ergebnisse von Vergleichen mit `nan` sind unspezifiziert. Das erlaubt dem Compiler, Bedingungen frei zu invertieren.
* Die Zahlenwerte eigener Enums sind unbeobachtbar, solange das Programm `num(...)` nicht auf das Enum anwendet. Der Compiler wählt die Kodierung deshalb selbst.

## Spieldaten

Die Typen werden aus der installierten Spielversion extrahiert (`tools/extract/extract.sh`, Ergebnis in `src/game/gamedata.json`, aktuell Version 0.2.6429.27802):

1. `english.xml` liefert Prefab-Namen und Anzeigenamen.
2. Die Prefabs in `resources.assets` werden mit UnityPy und einem Typetree-Generator aus den Managed-DLLs gelesen. So kommen die Klassen (`Assets.Scripts.Objects.Electrical.SolarPanel`) und die serialisierten Felder (`HasOnOffState`, `HasColorState`, `PrefabHash`, Slots, ...) jedes Prefabs heraus.
3. Die eigentlichen Logik-Fähigkeiten stecken in C#-Code (`CanLogicRead`/`CanLogicWrite`, vererbt und von den Feldern abhängig). Statt sie nachzubauen, lädt `Probe.cs` die Spiel-DLL in Mono, entfernt per Mono.Cecil die statischen Konstruktoren, erzeugt pro Prefab ein uninitialisiertes Objekt, setzt die extrahierten Felder und **ruft den echten Spielcode** für alle 358 LogicTypes auf.
4. Enums (`LogicType`, `LogicSlotType`, `Color`, `GasType`, `SortingClass`, ...) werden per Reflection gelesen.

Ergebnis: 1177 Geräte mit exakten Lese- und Schreibrechten, 783 Items mit Hashes, 358 LogicTypes, 26 Spiel-Enums.

## Projektstruktur

| Pfad | Inhalt |
|---|---|
| `src/lang` | Lexer, Parser, AST |
| `src/lower` | Typprüfung und Übersetzung in SSA-IR mit Inlining, Endrekursion und Zustandsautomaten |
| `src/opt` | IR-Optimierungen (siehe [docs/optimierung.md](docs/optimierung.md)) |
| `src/search.ts`, `src/compiler.ts` | Messgetriebene Strahlsuche über Transformationen und Enum-Kodierungen |
| `src/backend` | Instruktionsauswahl, Registerallokation, Layout, Peephole, Ausgabe |
| `src/ic10` | Exakter IC10-Emulator, nachgebaut aus dem dekompilierten Spielcode |
| `src/interp` | IR-Interpreter (Referenzsemantik) und differentieller Fuzzing-Harness |
| `bench` | Benchmark-Programme, handoptimierte Referenzlösungen, Runner |
| `src/service` | Sprachdienst für den Editor: Autovervollständigung aus den Spieldaten, Fehlerpositionen |
| `web` | Webseite: CodeMirror-Editor, Compiler im Web Worker, IC10-Ansicht mit Kopierknopf |
| `tools` | Spieldaten-Extraktion, Pass-Bisektion |
| `.github/workflows/pages.yml` | Tests, Build und Deploy auf GitHub Pages |

## Tests

* `tests/machine.test.ts`: Emulator gegen bekannte Spielsemantik.
* `tests/equivalence.test.ts`: Jedes Beispiel und jeder Benchmark wird kompiliert und Tick für Tick gegen den IR-Interpreter gefuzzt (zufällige Sensorwerte, Grenzwerte rund um Programmkonstanten).
* `tests/passes.test.ts`: Jeder einzelne Optimierungspass und jede Suchtransformation wird für sich gegen die Referenzsemantik geprüft.
* `tests/service.test.ts`: Autovervollständigung und Fehlerpositionen des Editors.
* `bun tools/bisect.ts datei.solder` findet den Pass, der ein Programm verändert.

## Webseite

`bun run dev` startet die Seite lokal, `bun run build` erzeugt sie in `dist/`. Der Compiler läuft unverändert im Browser, in einem Web Worker:

* Beim Tippen kommt nach etwa 0,1 Sekunden ein schneller Entwurf (schmale Suche, ohne Enum-Kodierungssuche), danach das vollständig optimierte Ergebnis. Neue Eingaben brechen eine laufende Optimierung ab.
* Die Autovervollständigung kennt alle Gerätetypen und zeigt pro Gerät nur die Eigenschaften, die der Typ lesen oder schreiben kann. Links von `<-` stehen nur schreibbare. Dazu kommen Enum-Varianten, Batch-Modi, Slot-Eigenschaften, Funktionen und lokale Namen. `Strg+Leertaste` öffnet sie jederzeit.
* Fehler werden im Editor unterstrichen. Ein Klick auf die Meldung unten springt zur Stelle.
* Das Raster über der Ausgabe zeigt die 128 Zeilen eines ICs. Die Zeilennummern der Ausgabe beginnen wie im Spiel bei 0.
* "Link kopieren" packt den Quelltext komprimiert in die URL. Ohne Link merkt sich die Seite den letzten Stand im Browser.

### Auf GitHub veröffentlichen

1. Repository auf GitHub anlegen und den Code auf den Branch `main` pushen.
2. In den Repository-Einstellungen unter **Settings, Pages, Build and deployment** als Quelle **GitHub Actions** wählen.
3. Jeder Push auf `main` startet `.github/workflows/pages.yml`: Typprüfung und Tests, Build der Seite, Deploy auf GitHub Pages. Pull Requests werden nur getestet und gebaut. Die Adresse steht danach unter **Settings, Pages** und im Workflow-Lauf.
