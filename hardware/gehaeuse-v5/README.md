# Gehäuse V5 (PETG)

Eine Box für beide ESP32. Ein Kabel raus, keine Schrauben, kein Löten, kein Steckbrett.

| Außen                                      | Innen                                            |
| ------------------------------------------ | ------------------------------------------------ |
| ![Gehäuse](../../docs/bilder/gehaeuse.jpg) | ![Innen](../../docs/bilder/gehaeuse-innen.jpg) |

180 × 156 × 46,8 mm (mit Riegeln 166,5 mm tief) · rund 232 g PETG · knapp 15 h Druck

Die bebilderte Anleitung mit Schablone und Pinbelegung steht in **[START.pdf](START.pdf)**. Kurz:

1. **Passt alles?** Die [Schablone](Passprobe/Schablone_100_Prozent.pdf) auf A4 quer in „Tatsächlicher Größe“
   drucken, die 100-mm-Linie nachmessen und ESP32, Sender, SHT31 und Y-Verteiler auflegen. Für die Höhe der Pins
   gibt's `Passprobe/ESP_Steg.stl`.
2. **Steckprobe** (`Orca/00_Steckprobe.3mf`, 5 g, 30 min): Wand einsetzen, Riegel dreimal rein und raus. Klemmt
   er, nimm `Optional/Riegel_Leicht`, wackelt er, `Optional/Riegel_Straff`.
3. **Drucken:** `Orca/1_Boden`, `2_Deckel` und `3_Zwei_Riegel`, jedes Projekt einzeln. Die Schrift liegt auf dem
   Bett, Stützen braucht's keine. Mit dem Proberiegel hast du drei Riegel.
4. **Strom:** Beide ESP32 hängen innen an einem Micro-USB-Y-Ladeverteiler (z. B. Delock 65440), raus geht nur ein
   Kabel zu einem 5-V-Netzteil mit mindestens 2 A. Boards mit USB-C brauchen einen anderen Verteiler.
5. **Einbauen:** ESP32 auf die Stege, dünne Kabel um die Ovale, das Sensorkabel durch die Trennwand. Erst
   15 min testen (Klima, Bluetooth, Lüfterstufen), dann mit dünnem Schaumklebeband fixieren, Deckel drauf,
   zwei Riegel vorn und einen hinten rein.

| Projekt (Orca)  | PETG  | Druckzeit  |
| --------------- | ----- | ---------- |
| `00_Steckprobe` | 5 g   | 29 min     |
| `1_Boden`       | 87 g  | 5 h 50 min |
| `2_Deckel`      | 138 g | 8 h 22 min |
| `3_Zwei_Riegel` | 1 g   | 7 min      |

Gedruckt hab ich auf einem Sovol SV01 (Klipper, 0,4-mm-Düse) mit PETG auf strukturiertem PEI: 0,20 mm Schichten,
4 Wände, je 4 Deck- und Bodenschichten, 15 % Gyroid, erste Schicht 245/70 °C, danach 240/65 °C. Das Orca-Profil
liegt in `Optional/`, Details im [Druckplan](Orca/Druckplan.pdf). Anderer Drucker? Dann einfach die STLs aus
`Druck/` mit deinem eigenen PETG-Profil slicen.

**Bitte beachten**

- Zum Flashen den Y-Verteiler abziehen und nur den einen ESP32 per Datenkabel an den PC. Nie zwei Stromquellen
  gleichzeitig, keine Brücken zwischen den Strompins der Boards.
- Nur stromlos umstecken. Niemals 5 V an einen GPIO oder an 3V3.
- Bei Neustarts, Abbrüchen oder ungewöhnlicher Wärme: Strom weg und die Boards einzeln versorgen.
- Die Box ist offen belüftet. Trocken, schweißgeschützt und mit Abstand zu beweglichen Teilen aufstellen.

Die Blender-Datei (`Optional/SmartRad_V5.blend`) ist zum Weiterbasteln dabei.
