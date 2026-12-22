// Tests für smart_rad_ble.h (Bluetooth der Sensorstation), ohne ESP.
// Lauf: ./dev.sh firmware   (g++ im ESPHome-Container; ohne Docker: g++ -std=c++17 -Wall -Wextra -Werror -O1)
#include <cstdio>
#include <string>
#include <vector>

#include "../smart_rad_ble.h"

using namespace smart_rad;

static int failures = 0;
#define CHECK(cond, msg)                                         \
  do {                                                           \
    if (!(cond)) {                                               \
      std::printf("FEHLER %s:%d  %s\n", __FILE__, __LINE__, msg); \
      failures++;                                                \
    }                                                            \
  } while (0)

static const uint64_t HR_A = 0xAABBCC000001ULL, HR_B = 0xAABBCC000002ULL, KICKR = 0xC0FFEE000010ULL;

static void reset() { seen().clear(); }

static void test_parse_mac() {
  CHECK(parse_mac("AA:BB:CC:00:00:01") == HR_A, "Großbuchstaben");
  CHECK(parse_mac("aa:bb:cc:00:00:01") == HR_A, "Kleinbuchstaben");
  CHECK(mac_str(HR_A) == "AA:BB:CC:00:00:01", "zurück in Text");
  CHECK(parse_mac("") == 0, "leer");
  CHECK(parse_mac("auto") == 0, "auto ist keine Adresse");
  CHECK(parse_mac("AA:BB:CC:00:00:0") == 0, "zu kurz");
  CHECK(parse_mac("AA:BB:CC:00:00:011") == 0, "zu lang");
  CHECK(parse_mac("C4-2A-11-00-00-01") == 0, "falsches Trennzeichen");
  CHECK(parse_mac("-1:2A:11:00:00:01") == 0, "Vorzeichen (sscanf %x hätte es angenommen)");
  CHECK(parse_mac("+1:2A:11:00:00:01") == 0, "Plus");
  CHECK(parse_mac(" 1:2A:11:00:00:01") == 0, "Leerzeichen");
  CHECK(parse_mac("0x:2A:11:00:00:01") == 0, "0x");
  CHECK(parse_mac("G4:2A:11:00:00:01") == 0, "keine Hex-Ziffer");
  CHECK(parse_mac("00:00:00:00:00:00") == 0, "Null-Adresse");
  CHECK(parse_mac("FF:FF:FF:FF:FF:FF") == 0, "Broadcast");
}

static void test_clean_name() {
  CHECK(clean_name("COROS HRM 4F1A") == "COROS HRM 4F1A", "normaler Name");
  CHECK(clean_name("  Polar H10  ") == "Polar H10", "Rand-Leerzeichen weg");
  CHECK(clean_name("a\"b\\c\nd\x7f") == "abcd", "JSON-Sonderzeichen und Steuerzeichen weg");
  CHECK(clean_name("Pulsgurt Jörg") == "Pulsgurt Jörg", "Umlaut bleibt");
  // 23 ASCII + „ö“ (2 Byte) = 25 Byte: das „ö“ passt nicht mehr ganz und fällt weg statt halb abgeschnitten.
  const std::string n = clean_name("abcdefghijklmnopqrstuvwö");
  CHECK(n == "abcdefghijklmnopqrstuvw", "nie mitten im UTF-8-Zeichen abschneiden");
  CHECK(clean_name(std::string(40, 'x')).size() == MAX_NAME, "höchstens MAX_NAME Bytes");
  CHECK(clean_name("ab\xc3") == "ab", "abgeschnittene UTF-8-Folge weg");
  CHECK(clean_name("a\x80\xff" "b") == "ab", "ungültige Bytes weg");
  CHECK(clean_name("\x01\x02") == "", "nur Steuerzeichen → leer");
}

static void test_classify() {
  CHECK(classify(false, true, "") == 't', "FTMS-Dienst = Trainer");
  CHECK(classify(true, true, "KICKR BIKE") == 't', "FTMS geht vor Puls");
  CHECK(classify(false, false, "KICKR CORE 5A1B") == 't', "KICKR am Namen erkannt");
  CHECK(classify(false, false, "KICKR HEADWIND 1234") == 0, "Wahoo-Lüfter ist kein Trainer");
  CHECK(classify(false, false, "KICKR CLIMB 1234") == 0, "Steigungssimulator ist kein Trainer");
  CHECK(classify(true, false, "COROS HRM") == 'h', "Puls-Dienst = Pulsgurt");
  CHECK(classify(false, false, "Kopfhörer") == 0, "anderes Gerät uninteressant");
  CHECK(classify(false, false, "kickr core") == 0, "Name nur in Großbuchstaben (so funkt Wahoo)");
}

static void test_remember_and_list() {
  reset();
  remember(HR_A, "COROS HRM", -60, 'h', 1000);
  remember(KICKR, "KICKR CORE", -70, 't', 1000);
  remember(0x112233445566ULL, "Fremd", -50, 0, 1000);
  CHECK(seen().size() == 2, "nur Pulsgurte und Trainer gemerkt");
  remember(HR_A, "", -80, 'h', 2000);
  CHECK(seen()[HR_A].name == "COROS HRM", "Paket ohne Namen löscht den Namen nicht");
  CHECK(seen()[HR_A].rssi == -65, "Signal geglättet (3/4 alt, 1/4 neu)");
  remember(HR_A, "", 0, 'h', 2500);
  CHECK(seen()[HR_A].rssi == -65, "RSSI 0 = unbekannt, ändert nichts");
  remember(HR_A, "", -90, 'h', 20000);
  CHECK(seen()[HR_A].rssi == -90, "nach langer Pause zählt der neue Wert allein");

  CHECK(seen_within(HR_A, 15000, 30000), "Werbepaket vor 10 s");
  CHECK(!seen_within(HR_A, 15000, 36000), "Werbepaket vor 16 s ist zu alt");
  CHECK(!seen_within(HR_B, 15000, 30000), "unbekanntes Gerät");

  // Liste: zuerst das gewählte Gerät, dann nach Signal; vergessen nach 30 s Stille.
  reset();
  remember(HR_A, "Gurt A", -80, 'h', 1000);
  remember(HR_B, "Gurt B", -50, 'h', 1000);
  remember(KICKR, "KICKR", -60, 't', 1000);
  std::string j = json(4000);
  CHECK(j.find("Gurt B") < j.find("KICKR") && j.find("KICKR") < j.find("Gurt A"), "nach Signalstärke");
  j = json(4000, HR_A);
  CHECK(j.find("Gurt A") < j.find("Gurt B"), "gewähltes Gerät zuerst");
  CHECK(j.rfind("[{\"k\":\"h\",\"m\":\"AA:BB:CC:00:00:01\",\"n\":\"Gurt A\",\"r\":-80,\"a\":3}", 0) == 0, "Format");
  CHECK(json(40000) == "[]", "nach 30 s Stille vergessen");
  CHECK(seen().empty(), "und aus dem Speicher entfernt");
}

static void test_memory_limit() {
  reset();
  for (uint64_t i = 1; i <= MAX_SEEN + 10; i++) remember(0xA00000000000ULL + i, "G", -60, 'h', (uint32_t) (i * 10));
  CHECK(seen().size() == MAX_SEEN, "nie mehr als MAX_SEEN Geräte");
  CHECK(seen().count(0xA00000000001ULL) == 0, "das älteste fällt heraus");
  CHECK(seen().count(0xA00000000000ULL + MAX_SEEN + 10) == 1, "das neueste bleibt");
  std::string j = json(400);
  size_t entries = 0;
  for (size_t p = j.find("{\"k\""); p != std::string::npos; p = j.find("{\"k\"", p + 1)) entries++;
  CHECK(entries == MAX_LISTED, "Liste auf MAX_LISTED Einträge begrenzt");
}

static void test_connected_device_stays_listed() {
  reset();
  remember(HR_A, "Gurt A", -60, 'h', 1000);
  // Verbunden: der Gurt wirbt nicht mehr, bleibt aber in der Liste …
  for (uint32_t t = 6000; t <= 60000; t += 5000) touch(HR_A, 'h', t);
  CHECK(json(60000).find("Gurt A") != std::string::npos, "verbundener Gurt bleibt in der Liste");
  // … zählt aber nicht als „funkt gerade“: Verbindungsversuche nur nach echten Werbepaketen.
  CHECK(!seen_within(HR_A, ADVERT_MS, 60000), "touch ist kein Werbepaket");
  CHECK(pick('h', 60000) == 0, "Automatik wählt ihn ohne Werbepaket nicht");
  touch(HR_B, 'h', 60000);
  CHECK(seen().count(HR_B) == 1 && json(60000).find("AA:BB:CC:00:00:02") != std::string::npos,
        "auch ein nie gesehenes, verbundenes Gerät erscheint");
}

static void test_pick() {
  reset();
  remember(HR_A, "A", -70, 'h', 1000);
  remember(HR_B, "B", -60, 'h', 1000);
  remember(KICKR, "K", -40, 't', 1000);
  CHECK(pick('h', 2000) == HR_B, "stärkster Pulsgurt");
  CHECK(pick('t', 2000) == KICKR, "Trainer getrennt von Pulsgurten");
  CHECK(pick('h', 2000, HR_A) == HR_A, "zuletzt genutzter Gurt geht vor, auch wenn schwächer");
  CHECK(pick('h', 2000, HR_A, HR_A) == HR_B, "except schließt aus – auch den bevorzugten");
  CHECK(pick('h', 12000) == 0, "nur Geräte der letzten 10 s");
  reset();
  remember(HR_A, "Nachbar", -92, 'h', 1000);
  CHECK(pick('h', 2000) == 0, "zu schwach (Nachbar) wird nie neu gewählt");
  remember(HR_B, "Brustgurt durch den Körper", -88, 'h', 1000);
  CHECK(pick('h', 2000) == HR_B, "-88 dBm (eigener Gurt, schlecht ausgerichtet) gilt noch");
  CHECK(pick('h', 2000, HR_A) == HR_A, "… außer er war schon der eigene");
  reset();
  remember(HR_A, "A", -60, 'h', 1000);
  remember(HR_B, "B", -70, 'h', 1000);
  block(HR_A, 1000, 5000);
  CHECK(pick('h', 2000, HR_A) == HR_B, "gesperrt: weder bevorzugt noch stärkster");
  remember(HR_A, "", -60, 'h', 6500);
  remember(HR_B, "", -70, 'h', 6500);
  CHECK(pick('h', 7000) == HR_A, "Sperre läuft ab");
  // Gesperrt und still: bleibt gemerkt, bis die Sperre abläuft (sonst wäre sie mit dem Vergessen weg).
  reset();
  remember(HR_A, "A", -60, 'h', 1000);
  block(HR_A, 1000, BLOCK_MS);
  forget_old(1000 + FORGET_MS + 1000);
  CHECK(seen().count(HR_A) == 1, "gesperrtes Gerät wird nicht vergessen");
  forget_old(1000 + BLOCK_MS + 1);
  CHECK(seen().count(HR_A) == 0, "nach Ablauf der Sperre schon");
}

static void test_supervise_fixed() {
  reset();
  SlotState s;
  s.auto_mode = false;
  s.addr = HR_A;
  Step st = supervise('h', s, 1000);
  CHECK(st.action == Act::KEEP && st.status == "nicht_gefunden", "fest gewählt, funkt nicht");
  remember(HR_A, "A", -95, 'h', 1000);
  st = supervise('h', s, 2000);
  CHECK(st.action == Act::CONNECT && st.target == HR_A && st.status == "verbinde",
        "fest gewählt: verbinden, auch bei schwachem Signal");
  s.try_ms = 2000;
  st = supervise('h', s, 20000);
  CHECK(st.action == Act::KEEP && st.status == "verbinde", "Versuch läuft");
  st = supervise('h', s, 27001);
  CHECK(st.action == Act::ABORT && st.status == "verbinde", "hängender Versuch wird abgebrochen");
  count_failure(s, 27001);
  count_failure(s, 30000);
  count_failure(s, 33000);
  remember(HR_A, "", -60, 'h', 34000);
  st = supervise('h', s, 35000);
  CHECK(st.action == Act::KEEP && st.status == "abgelehnt:3", "nach 3 Fehlversuchen Pause");
  st = supervise('h', s, 33000 + PAUSE_MS + 1);
  CHECK(st.action == Act::KEEP && st.status == "nicht_gefunden",
        "nach der Pause, Gerät funkt nicht mehr (aus): „nicht_gefunden“ statt ewig „abgelehnt“");
  remember(HR_A, "", -60, 'h', 33000 + PAUSE_MS + 1);
  st = supervise('h', s, 33000 + PAUSE_MS + 2);
  CHECK(st.action == Act::CONNECT, "nach der Pause neuer Versuch");
  s.connected = true;
  s.alive_ms = 1;
  remember(HR_B, "B", -50, 'h', RECONNECT_MS);
  st = supervise('h', s, RECONNECT_MS);
  CHECK(st.action == Act::KEEP && st.status == "verbunden", "fest gewählt: stumm, aber nie auf einen anderen wechseln");
  st = supervise('h', s, 1 + RECONNECT_MS);
  CHECK(st.action == Act::RECONNECT && st.target == HR_A && st.status == "verbinde",
        "fest gewählt und 30 s stumm: denselben Gurt neu verbinden");
}

static void test_supervise_auto() {
  reset();
  SlotState s;
  Step st = supervise('h', s, 1000);
  CHECK(st.action == Act::KEEP && st.status == "sucht", "Automatik ohne Gerät: sucht");
  remember(HR_A, "A", -60, 'h', 1000);
  remember(HR_B, "B", -55, 'h', 1000);
  s.preferred = HR_A;
  st = supervise('h', s, 2000);
  CHECK(st.action == Act::CONNECT && st.target == HR_A, "Automatik nimmt den zuletzt genutzten Gurt");

  // Verbunden, aber stumm (Gurt A liegt, B wird getragen): nach QUIET_MS auf B wechseln.
  s.addr = HR_A;
  s.connected = true;
  s.alive_ms = 2000;
  remember(HR_B, "", -55, 'h', 10000);
  st = supervise('h', s, 2000 + QUIET_MS - 1);
  CHECK(st.action == Act::KEEP, "noch nicht lange genug stumm");
  remember(HR_B, "", -55, 'h', 2000 + QUIET_MS);
  st = supervise('h', s, 2000 + QUIET_MS);
  CHECK(st.action == Act::SWITCH && st.target == HR_A && st.status == "verbinde", "stumm + anderer da: wechseln");
  // Ohne anderes Gerät bleibt die Verbindung (es gibt nichts Besseres).
  reset();
  remember(HR_A, "A", -60, 'h', 1000);
  st = supervise('h', s, 2000 + RECONNECT_MS - 1);
  CHECK(st.action == Act::KEEP && st.status == "verbunden", "stumm und allein: kurz abwarten");
  st = supervise('h', s, 2000 + RECONNECT_MS);
  CHECK(st.action == Act::RECONNECT && st.target == HR_A, "stumm und allein: trennen und neu verbinden");
  s.alive_ms = 0;
  remember(HR_B, "B", -55, 'h', 100000);
  st = supervise('h', s, 100000);
  CHECK(st.action == Act::KEEP, "ohne bekannten Verbindungszeitpunkt kein Wechsel");

  // Gerät lehnt dreimal ab → gesperrt, das nächste kommt dran.
  reset();
  remember(HR_A, "A", -50, 'h', 1000);
  remember(HR_B, "B", -70, 'h', 1000);
  SlotState t;
  t.addr = HR_A;
  count_failure(t, 1000);
  count_failure(t, 2000);
  CHECK(pick('h', 2500) == HR_A, "nach zwei Fehlversuchen noch nicht gesperrt");
  count_failure(t, 3000);
  CHECK(t.fails == 3 && t.try_ms == 0, "Fehlversuche gezählt");
  remember(HR_A, "", -50, 'h', 3000 + PAUSE_MS);
  remember(HR_B, "", -70, 'h', 3000 + PAUSE_MS);
  st = supervise('h', t, 3000 + PAUSE_MS + 1);
  CHECK(st.action == Act::CONNECT && st.target == HR_B, "nach der Pause das andere Gerät");
  // Nur ein Gerät, und das lehnt ab: Status bleibt „abgelehnt“, nicht „sucht“.
  reset();
  remember(HR_A, "A", -50, 'h', 1000);
  SlotState u;
  u.addr = HR_A;
  for (uint32_t k = 0; k < 3; k++) count_failure(u, 1000 + k);
  remember(HR_A, "", -50, 'h', 1002 + PAUSE_MS);
  st = supervise('h', u, 1002 + PAUSE_MS - 1);
  CHECK(st.action == Act::KEEP && st.status == "abgelehnt:3", "einziger Gurt lehnt ab: Ursache steht da");
  st = supervise('h', u, 1002 + PAUSE_MS + 1);
  CHECK(st.action == Act::CONNECT && st.target == HR_A, "einziger Gurt: nach 60 s wieder versuchen, nicht erst nach 5 min");
  // Der Trainer bleibt 5 min gesperrt (Zwift hält ihn meist die ganze Fahrt).
  reset();
  remember(KICKR, "K", -50, 't', 1000);
  SlotState v;
  v.addr = KICKR;
  for (uint32_t k = 0; k < 3; k++) count_failure(v, 1000 + k);
  remember(KICKR, "", -50, 't', 1002 + PAUSE_MS);
  st = supervise('t', v, 1002 + PAUSE_MS + 1);
  CHECK(st.action == Act::KEEP && st.status == "abgelehnt:3", "Trainer gesperrt und funkt: Ursache bleibt");
  st = supervise('t', v, 1002 + PAUSE_MS + ADVERT_MS + 1);
  CHECK(st.action == Act::KEEP && st.status == "sucht", "gesperrtes Gerät ausgeschaltet: wieder „sucht“");

  // Fehlversuche zählen je Gerät: Wechsel zu einem anderen beginnt bei 0.
  CHECK(fails_for_target(HR_A, HR_B, 3) == 0, "anderes Gerät: neu zählen");
  CHECK(fails_for_target(HR_A, HR_A, 2) == 2, "dasselbe Gerät: weiter zählen");
  // Update von 3.0: der dort gespeicherte Auto-Kandidat wird „zuletzt genutzt“.
  CHECK(initial_preferred(0, HR_A) == HR_A, "3.0-Adresse übernommen");
  CHECK(initial_preferred(HR_B, HR_A) == HR_B, "vorhandenes bleibt");
  CHECK(initial_preferred(0, 0) == 0, "nichts gespeichert");
}

static void test_reconnect() {
  // Bleibt der Gurt auch nach dem Neuverbinden stumm (abgelegt), wächst der Abstand.
  CHECK(reconnect_after(0) == 30000 && reconnect_after(1) == 60000 && reconnect_after(3) == 240000, "30 s, 1, 2, 4 min");
  CHECK(reconnect_after(4) == 480000 && reconnect_after(4000000000u) == 480000, "höchstens 8 min");
  reset();
  remember(HR_A, "A", -60, 'h', 1000);
  SlotState s;
  s.connected = true;
  s.addr = HR_A;
  s.alive_ms = 0xFFFFFFF0u;  // millis() läuft dazwischen über
  s.quiet_tries = 1;
  CHECK(supervise('h', s, 0xFFFFFFF0u + 59999).action == Act::KEEP, "zweites Mal: noch keine Minute");
  CHECK(supervise('h', s, 0xFFFFFFF0u + 60000).action == Act::RECONNECT, "zweites Mal nach 1 min, auch über den Überlauf");
  // Ein stummer Trainer schläft: nie trennen.
  s.addr = KICKR;
  s.quiet_tries = 0;
  CHECK(supervise('t', s, 3000000).action == Act::KEEP, "Trainer: Verbindung bleibt");
}

static void test_quiet_escalation() {
  // Zwei eingeschaltete, nicht angelegte Gurte: die Sperre wächst, statt alle 2 min hin und her zu wechseln.
  reset();
  remember(HR_A, "A", -60, 'h', 0);
  drop_quiet(HR_A, 1000);
  CHECK(is_blocked(seen()[HR_A], 1000 + QUIET_BLOCK_MS - 1) && !is_blocked(seen()[HR_A], 1000 + QUIET_BLOCK_MS),
        "erste Stille: 2 min");
  drop_quiet(HR_A, 200000);
  CHECK(is_blocked(seen()[HR_A], 200000 + 2 * QUIET_BLOCK_MS - 1) && !is_blocked(seen()[HR_A], 200000 + 2 * QUIET_BLOCK_MS),
        "zweite: 4 min");
  for (int k = 0; k < 10; k++) drop_quiet(HR_A, 900000);
  CHECK(is_blocked(seen()[HR_A], 900000 + 8 * QUIET_BLOCK_MS - 1) &&
            !is_blocked(seen()[HR_A], 900000 + 8 * QUIET_BLOCK_MS),
        "höchstens 16 min");
  mark_alive(HR_A);
  drop_quiet(HR_A, 3000000);
  CHECK(!is_blocked(seen()[HR_A], 3000000 + QUIET_BLOCK_MS), "liefert er Werte, beginnt es wieder bei 2 min");
  drop_quiet(HR_B, 1000);
  CHECK(seen().count(HR_B) == 0, "unbekanntes Gerät: nichts anlegen");

  // Volle Liste: gesperrte Geräte werden zuletzt verdrängt (ihre Sperre bliebe sonst nicht erhalten).
  reset();
  remember(HR_A, "A", -60, 'h', 0);
  block(HR_A, 0, BLOCK_MS);
  for (uint64_t i = 1; i <= MAX_SEEN; i++) remember(0xB00000000000ULL + i, "G", -60, 'h', (uint32_t) (i * 10));
  CHECK(seen().count(HR_A) == 1, "gesperrtes, ältestes Gerät bleibt");
  CHECK(seen().count(0xB00000000001ULL) == 0, "stattdessen das älteste freie");

  // Signalstärke: ohne frisches Werbepaket null statt eines veralteten Werts.
  reset();
  remember(HR_A, "A", -60, 'h', 1000);
  touch(HR_A, 'h', 20000);
  CHECK(json(20000).find("\"r\":null") != std::string::npos, "verbunden, wirbt nicht: r = null");
  remember(HR_A, "", -62, 'h', 21000);
  CHECK(json(21000).find("\"r\":-62") != std::string::npos, "frisches Werbepaket: Wert");
}

static void test_clock_overflow() {
  // millis() läuft nach 49 Tagen über: Vergleiche über die Grenze hinweg bleiben richtig.
  reset();
  const uint32_t before = 0xFFFFF000u;
  remember(HR_A, "A", -60, 'h', before);
  const uint32_t after = before + 5000;  // übergelaufen
  CHECK(after < before, "Testaufbau: Überlauf");
  CHECK(seen_within(HR_A, 15000, after), "seen_within über den Überlauf");
  CHECK(pick('h', after) == HR_A, "pick über den Überlauf");
  block(HR_A, before, 10000);
  CHECK(pick('h', after) == 0, "Sperre über den Überlauf");
}

static void test_bike_data() {
  // Flags 0x0044: Geschwindigkeit (Bit 0 = 0), Kadenz (Bit 2), Leistung (Bit 6). 30,00 km/h, 90 1/min, 250 W.
  BikeData d = parse_indoor_bike({0x44, 0x00, 0xB8, 0x0B, 0xB4, 0x00, 0xFA, 0x00});
  CHECK(d.ok && d.speed == 30.0f && d.cadence == 90.0f && d.power == 250.0f, "volles Paket");
  // Mit übersprungenen Feldern: Durchschnittsgeschw. (Bit 1), Strecke (Bit 4, 3 Byte), Widerstand (Bit 5).
  d = parse_indoor_bike({0x76, 0x00, 0x10, 0x27, 0x00, 0x00, 0xA0, 0x00, 1, 2, 3, 5, 0, 0x2C, 0x01});
  CHECK(d.ok && d.speed == 100.0f && d.cadence == 80.0f && d.power == 300.0f, "Felder dazwischen übersprungen");
  d = parse_indoor_bike({0x41, 0x00, 0x9C, 0xFF});
  CHECK(d.ok && std::isnan(d.speed) && d.power == 0.0f, "„More Data“: keine Geschwindigkeit; negative Leistung = 0");
  d = parse_indoor_bike({0x44, 0x00, 0xB8, 0x0B, 0xB4});
  CHECK(!d.ok, "abgeschnittenes Paket ungültig");
  d = parse_indoor_bike({0x44});
  CHECK(!d.ok, "zu kurz");
  d = parse_indoor_bike({});
  CHECK(!d.ok, "leer");
  d = parse_indoor_bike({0x44, 0x00, 0x50, 0xC3, 0xE8, 0x03, 0xB8, 0x0B});
  CHECK(d.ok && std::isnan(d.speed) && std::isnan(d.cadence) && d.power == 3000.0f,
        "unplausibel (500 km/h, 500 1/min) = NaN, 3000 W gilt noch");
  d = parse_indoor_bike({0x41, 0x00, 0xB9, 0x0B});
  CHECK(d.ok && std::isnan(d.power), "3001 W unplausibel");
}

static void test_heart_rate() {
  CHECK(parse_heart_rate({0x00, 72}) == 72.0f, "8 Bit");
  CHECK(parse_heart_rate({0x01, 0x8C, 0x00}) == 140.0f, "16 Bit");
  CHECK(std::isnan(parse_heart_rate({0x01, 0x8C})), "16 Bit, aber abgeschnitten");
  CHECK(std::isnan(parse_heart_rate({0x00, 0})), "0 = kein Puls");
  CHECK(std::isnan(parse_heart_rate({0x00, 24})), "unter 25");
  CHECK(parse_heart_rate({0x00, 25}) == 25.0f, "25 gilt");
  CHECK(std::isnan(parse_heart_rate({0x01, 0xFB, 0x00})), "251 unplausibel");
  CHECK(std::isnan(parse_heart_rate({0x00})), "zu kurz");
  CHECK(parse_heart_rate({0x16, 66, 0x10, 0x03}) == 66.0f, "Kontakt-Bits und RR-Intervalle stören nicht");
}

int main() {
  test_parse_mac();
  test_clean_name();
  test_classify();
  test_remember_and_list();
  test_memory_limit();
  test_connected_device_stays_listed();
  test_pick();
  test_supervise_fixed();
  test_supervise_auto();
  test_reconnect();
  test_quiet_escalation();
  test_clock_overflow();
  test_bike_data();
  test_heart_rate();
  if (failures) {
    std::printf("%d Fehler\n", failures);
    return 1;
  }
  std::printf("Bluetooth-Tests: alle bestanden\n");
  return 0;
}
