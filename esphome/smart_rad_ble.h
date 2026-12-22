// SMART RAD – Bluetooth der Sensorstation: Geräte in der Nähe, Automatik-Wahl, Messpakete.
//
// Erkennt Pulsgurte (Heart Rate Service 0x180D) und Trainer (Fitness Machine Service 0x1826 oder Name „KICKR…“)
// in den Werbepaketen, entscheidet für jeden Platz (Trainer, Puls), ob und womit verbunden wird, und wertet die
// Messpakete aus. Reines C++ ohne ESPHome: Zeiten kommen als Parameter `now` (millis()), damit alles ohne ESP
// testbar ist (esphome/tests/ble_test.cpp, ./dev.sh firmware). Alle Zeitvergleiche rechnen mit `now - t`
// (uint32_t) und überstehen so den Überlauf von millis() nach 49 Tagen.
#pragma once
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <map>
#include <string>
#include <utility>
#include <vector>

namespace smart_rad {

constexpr size_t MAX_SEEN = 24;            // gemerkte Geräte – begrenzt den Speicher in voller Umgebung
constexpr size_t MAX_LISTED = 8;           // Einträge in „BLE Geräte in der Nähe“
constexpr size_t MAX_NAME = 24;            // Bytes je Gerätename
constexpr uint32_t FORGET_MS = 30000;      // ohne Lebenszeichen nach 30 s vergessen
constexpr uint32_t FRESH_MS = 10000;       // Automatik wählt nur Geräte, die in den letzten 10 s gefunkt haben
constexpr uint32_t ADVERT_MS = 15000;      // feste Wahl: verbinden nur nach einem Werbepaket in den letzten 15 s
// Automatik: schwächere Geräte (Nachbarn, Nebenraum) nie neu wählen. Das zuletzt genutzte Gerät gilt auch darunter;
// ein neues, schwaches eigenes Gerät lässt sich in SMART RAD fest wählen.
constexpr int AUTO_MIN_RSSI = -90;
constexpr uint32_t TRY_TIMEOUT_MS = 25000; // hängender Verbindungsversuch wird abgebrochen
constexpr uint32_t MAX_FAILS = 3;          // so viele Fehlversuche in Folge, dann Pause …
constexpr uint32_t PAUSE_MS = 60000;       // … von 60 s (und in der Automatik: Gerät gesperrt)
constexpr uint32_t BLOCK_MS = 300000;      // Automatik: Gerät, das dreimal ablehnt, 5 min nicht wählen
constexpr uint32_t QUIET_MS = 20000;       // Automatik: so lange verbunden ohne Messwerte → anderes Gerät nehmen
constexpr uint32_t QUIET_BLOCK_MS = 120000; // … und das stumme Gerät 2 min nicht wieder wählen; jeder weitere
constexpr uint8_t QUIET_MAX_DOUBLINGS = 3;  //   stumme Wechsel verdoppelt die Sperre (höchstens 16 min)
// Pulsgurt verbunden, aber stumm und kein anderer da: trennen und neu verbinden. Bleibt er stumm (abgelegt), wird
// die Wartezeit jedes Mal doppelt so lang: 30 s, 1, 2, 4, höchstens 8 min.
constexpr uint32_t RECONNECT_MS = 30000;
constexpr uint8_t RECONNECT_MAX_DOUBLINGS = 4;

// ---------------------------------------------------------------------------------------------------------------
// Adressen und Namen

// "AA:BB:CC:DD:EE:FF" (auch klein geschrieben) → 48-Bit-Adresse. 0 bei allem anderen – auch bei 00:00:… und
// FF:FF:… (keine echten Geräte). Streng: nur Hex-Ziffern und Doppelpunkte, kein Vorzeichen, kein „0x“.
inline uint64_t parse_mac(const std::string &text) {
  if (text.size() != 17) return 0;
  uint64_t mac = 0;
  for (size_t i = 0; i < 17; i++) {
    const char c = text[i];
    if (i % 3 == 2) {
      if (c != ':') return 0;
      continue;
    }
    int v;
    if (c >= '0' && c <= '9')
      v = c - '0';
    else if (c >= 'A' && c <= 'F')
      v = c - 'A' + 10;
    else if (c >= 'a' && c <= 'f')
      v = c - 'a' + 10;
    else
      return 0;
    mac = (mac << 4) | static_cast<uint64_t>(v);
  }
  if (mac == 0 || mac == 0xFFFFFFFFFFFFULL) return 0;
  return mac;
}

inline std::string mac_str(uint64_t mac) {
  char buf[18];
  std::snprintf(buf, sizeof(buf), "%02X:%02X:%02X:%02X:%02X:%02X", (unsigned) ((mac >> 40) & 0xFF),
                (unsigned) ((mac >> 32) & 0xFF), (unsigned) ((mac >> 24) & 0xFF), (unsigned) ((mac >> 16) & 0xFF),
                (unsigned) ((mac >> 8) & 0xFF), (unsigned) (mac & 0xFF));
  return buf;
}

// Gerätename für die Liste (JSON): höchstens MAX_NAME Bytes, nie mitten in einem UTF-8-Zeichen abgeschnitten, ohne
// kaputte UTF-8-Folgen, Steuerzeichen, Anführungszeichen und Backslash, ohne Leerzeichen am Rand.
inline std::string clean_name(const std::string &raw) {
  std::string out;
  size_t i = 0;
  while (i < raw.size()) {
    const unsigned char c = static_cast<unsigned char>(raw[i]);
    const size_t len = c < 0x80 ? 1 : (c >> 5) == 0x06 ? 2 : (c >> 4) == 0x0E ? 3 : (c >> 3) == 0x1E ? 4 : 0;
    bool ok = len != 0 && i + len <= raw.size();
    for (size_t k = 1; ok && k < len; k++)
      if ((static_cast<unsigned char>(raw[i + k]) & 0xC0) != 0x80) ok = false;
    if (ok && len == 1 && (c < 0x20 || c == 0x7F || c == '"' || c == '\\')) ok = false;
    if (!ok) {
      i++;
      continue;
    }
    if (out.size() + len > MAX_NAME) break;
    out.append(raw, i, len);
    i += len;
  }
  const size_t a = out.find_first_not_of(' ');
  if (a == std::string::npos) return "";
  return out.substr(a, out.find_last_not_of(' ') - a + 1);
}

// Art eines Geräts aus seinem Werbepaket: 't' Trainer, 'h' Pulsgurt, 0 = uninteressant.
// Trainer: Fitness Machine Service – oder ein Name „KICKR…“ (der Dienst steht manchmal nur in der Scan-Antwort),
// aber nie Wahoos Zubehör ohne Trainerdaten (KICKR HEADWIND ist ein Lüfter, KICKR CLIMB hebt nur das Rad).
inline char classify(bool hr_service, bool ftms_service, const std::string &name) {
  if (ftms_service) return 't';
  if (name.rfind("KICKR", 0) == 0 && name.find("HEADWIND") == std::string::npos &&
      name.find("CLIMB") == std::string::npos)
    return 't';
  if (hr_service) return 'h';
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Geräte in der Nähe

struct Seen {
  std::string name;
  int rssi = -127;          // geglättet (dBm)
  uint32_t advert_ms = 0;   // letztes Werbepaket – nur danach wird verbunden
  uint32_t link_ms = 0;     // zuletzt als verbunden bestätigt (hält ihn in der Liste, auch wenn er nicht mehr wirbt)
  bool linked = false;
  char kind = 0;            // 'h' = Pulsgurt, 't' = Trainer
  bool blocked = false;     // Automatik: vorerst nicht wählen …
  uint32_t blocked_ms = 0;  // … seit
  uint32_t block_for = 0;   // … für so lange
  uint8_t quiet_strikes = 0;  // so oft in Folge wegen Stille getrennt (zurück auf 0, sobald es Werte liefert)
};

inline std::map<uint64_t, Seen> &seen() {
  static std::map<uint64_t, Seen> devices;
  return devices;
}

// Wie lange ist das letzte Lebenszeichen her (Werbepaket oder bestätigte Verbindung)?
inline uint32_t silent_for(const Seen &s, uint32_t now) {
  const uint32_t advert = now - s.advert_ms;
  if (!s.linked) return advert;
  const uint32_t link = now - s.link_ms;
  return advert < link ? advert : link;
}

inline bool is_blocked(const Seen &s, uint32_t now) { return s.blocked && now - s.blocked_ms < s.block_for; }

// Merkt ein Gerät aus einem Werbepaket. Volle Liste: das am längsten stille Gerät fällt heraus.
inline void remember(uint64_t mac, const std::string &name, int rssi, char kind, uint32_t now) {
  if ((kind != 'h' && kind != 't') || mac == 0) return;
  auto &m = seen();
  auto it = m.find(mac);
  // Gültige Signalstärke: ESP-IDF meldet dBm < 0; 0 und +127 heißen „unbekannt“.
  const bool rssi_ok = rssi < 0 && rssi >= -127;
  if (it == m.end()) {
    if (m.size() >= MAX_SEEN) {
      // Gesperrte Geräte zuletzt: mit dem Eintrag ginge ihre Sperre verloren.
      auto oldest = m.end();
      for (auto e = m.begin(); e != m.end(); ++e) {
        if (oldest == m.end()) {
          oldest = e;
          continue;
        }
        const bool eb = is_blocked(e->second, now), ob = is_blocked(oldest->second, now);
        if ((ob && !eb) || (eb == ob && silent_for(e->second, now) > silent_for(oldest->second, now))) oldest = e;
      }
      m.erase(oldest);
    }
    it = m.emplace(mac, Seen{}).first;
    if (rssi_ok) it->second.rssi = rssi;
  } else if (rssi_ok) {
    // Werbepakete schwanken um ±10 dB: glätten, damit die Automatik nicht zwischen zwei Geräten pendelt.
    // Nach längerer Pause zählt der neue Wert allein.
    Seen &s = it->second;
    s.rssi = (now - s.advert_ms > FRESH_MS || s.rssi <= -127) ? rssi : (s.rssi * 3 + rssi) / 4;
  }
  Seen &s = it->second;
  if (!name.empty()) {
    const std::string clean = clean_name(name);
    if (!clean.empty()) s.name = clean;
  }
  s.advert_ms = now;
  s.kind = kind;
}

// Ein verbundenes Gerät bleibt in der Liste, auch wenn es keine Werbepakete mehr sendet (viele Pulsgurte werben
// nicht, solange sie verbunden sind). Verbunden wird trotzdem nur nach einem echten Werbepaket.
inline void touch(uint64_t mac, char kind, uint32_t now) {
  if (mac == 0) return;
  auto &m = seen();
  auto it = m.find(mac);
  if (it == m.end()) {
    if (m.size() >= MAX_SEEN) return;
    it = m.emplace(mac, Seen{}).first;
    it->second.kind = kind;
    it->second.advert_ms = now - FORGET_MS;  // noch kein Werbepaket gesehen
  }
  it->second.link_ms = now;
  it->second.linked = true;
}

// Automatik: Gerät vorerst nicht wählen (lehnt ab oder liefert keine Werte).
inline void block(uint64_t mac, uint32_t now, uint32_t ms) {
  auto it = seen().find(mac);
  if (it == seen().end()) return;
  it->second.blocked = true;
  it->second.blocked_ms = now;
  it->second.block_for = ms;
}

// Automatik: verbunden, aber stumm – trennen und sperren. Wer immer wieder stumm ist (zwei eingeschaltete Gurte,
// keiner angelegt), wird immer länger gesperrt, statt alle zwei Minuten hin und her zu wechseln.
inline void drop_quiet(uint64_t mac, uint32_t now) {
  auto it = seen().find(mac);
  if (it == seen().end()) return;
  const uint8_t n = it->second.quiet_strikes < QUIET_MAX_DOUBLINGS ? it->second.quiet_strikes : QUIET_MAX_DOUBLINGS;
  block(mac, now, QUIET_BLOCK_MS << n);
  if (it->second.quiet_strikes < 255) it->second.quiet_strikes++;
}

// Gerät liefert Messwerte: Stille-Zähler zurück.
inline void mark_alive(uint64_t mac) {
  auto it = seen().find(mac);
  if (it != seen().end()) it->second.quiet_strikes = 0;
}

// Vergisst Geräte ohne Lebenszeichen seit FORGET_MS – gesperrte erst, wenn ihre Sperre abgelaufen ist.
inline void forget_old(uint32_t now) {
  auto &m = seen();
  for (auto it = m.begin(); it != m.end();) {
    if (silent_for(it->second, now) > FORGET_MS && !is_blocked(it->second, now))
      it = m.erase(it);
    else
      ++it;
  }
}

// Hat das Gerät in den letzten ms Millisekunden ein Werbepaket gesendet? Nur dann lohnt ein Verbindungsversuch:
// ein Versuch zu einem stummen Gerät hält die Bluetooth-Suche bis zu 20 s an.
inline bool seen_within(uint64_t mac, uint32_t ms, uint32_t now) {
  auto it = seen().find(mac);
  return it != seen().end() && now - it->second.advert_ms < ms;
}

// Automatik: womit verbinden? Zuerst das zuletzt erfolgreich genutzte Gerät (preferred), wenn es gerade funkt –
// sonst das stärkste in Reichweite (mindestens AUTO_MIN_RSSI). Gesperrte Geräte und `except` nie. 0 = keins.
inline uint64_t pick(char kind, uint32_t now, uint64_t preferred = 0, uint64_t except = 0) {
  auto usable = [&](uint64_t mac, const Seen &s) {
    return mac != except && s.kind == kind && now - s.advert_ms < FRESH_MS && !is_blocked(s, now);
  };
  if (preferred != 0 && preferred != except) {
    auto it = seen().find(preferred);
    if (it != seen().end() && usable(it->first, it->second)) return preferred;
  }
  uint64_t best = 0;
  int best_rssi = AUTO_MIN_RSSI - 1;
  for (auto &e : seen())
    if (usable(e.first, e.second) && e.second.rssi > best_rssi) {
      best = e.first;
      best_rssi = e.second.rssi;
    }
  return best;
}

// Kurze JSON-Liste für SMART RAD, z. B. [{"k":"h","m":"AA:…","n":"COROS","r":-61,"a":3}]
// k: Art, m: Adresse, n: Name, r: Signal in dBm, a: Alter in Sekunden. Höchstens MAX_LISTED Einträge: zuerst die
// gewählten/verbundenen Geräte (first_a, first_b), dann nach Signalstärke – in voller Umgebung fehlt so nie das
// eigene Gerät.
inline std::string json(uint32_t now, uint64_t first_a = 0, uint64_t first_b = 0) {
  forget_old(now);
  std::vector<std::pair<uint64_t, const Seen *>> list;
  for (auto &e : seen())
    if (silent_for(e.second, now) <= FORGET_MS) list.emplace_back(e.first, &e.second);
  auto rank = [&](const std::pair<uint64_t, const Seen *> &e) {
    return (e.first == first_a || e.first == first_b) ? 1 : 0;
  };
  // Einfügesortieren: höchstens MAX_SEEN Einträge, stabil, ohne <algorithm>.
  for (size_t i = 1; i < list.size(); i++)
    for (size_t j = i; j > 0; j--) {
      const auto &a = list[j - 1], &b = list[j];
      const bool swap = rank(b) > rank(a) || (rank(b) == rank(a) && b.second->rssi > a.second->rssi);
      if (!swap) break;
      std::swap(list[j - 1], list[j]);
    }
  std::string out = "[";
  for (size_t i = 0; i < list.size() && i < MAX_LISTED; i++) {
    const Seen &s = *list[i].second;
    // Seit FRESH_MS ohne Werbepaket (meist: verbunden, wirbt nicht mehr): die letzte Signalstärke wäre veraltet –
    // null statt falscher Balken.
    const bool stale_rssi = now - s.advert_ms > FRESH_MS || s.rssi <= -127;
    char num[48];
    if (stale_rssi)
      std::snprintf(num, sizeof(num), "\",\"r\":null,\"a\":%u}", (unsigned) (silent_for(s, now) / 1000));
    else
      std::snprintf(num, sizeof(num), "\",\"r\":%d,\"a\":%u}", s.rssi, (unsigned) (silent_for(s, now) / 1000));
    if (i) out += ',';
    out += "{\"k\":\"";
    out += s.kind;
    out += "\",\"m\":\"" + mac_str(list[i].first) + "\",\"n\":\"" + s.name + num;
  }
  return out + "]";
}

// ---------------------------------------------------------------------------------------------------------------
// Ein Bluetooth-Platz (Trainer oder Puls): was ist alle 5 s zu tun?

struct SlotState {
  bool connected = false;
  bool auto_mode = true;
  uint64_t addr = 0;       // feste Wahl bzw. (Automatik) das zuletzt versuchte/verbundene Gerät
  uint64_t preferred = 0;  // Automatik: zuletzt mit Messwerten genutzt
  uint32_t try_ms = 0;     // Beginn des laufenden Verbindungsversuchs, 0 = keiner
  uint32_t fails = 0;      // gescheiterte Versuche in Folge
  uint32_t fail_ms = 0;    // Zeit des letzten Fehlschlags
  uint32_t alive_ms = 0;   // verbunden: Verbindung oder letzter Messwert, 0 = unbekannt
  uint32_t quiet_tries = 0;  // so oft wegen Stille neu verbunden, seit zuletzt ein Messwert kam
};

enum class Act { KEEP, CONNECT, ABORT, SWITCH, RECONNECT };

struct Step {
  Act action = Act::KEEP;
  uint64_t target = 0;  // CONNECT: womit; SWITCH: das stumme Gerät, das getrennt und gesperrt wird;
                        // RECONNECT: das stumme Gerät, das getrennt und gleich wieder verbunden wird
  std::string status;   // für „Trainer Status“/„Puls Status“ – SMART RAD kennt genau diese Wörter
};

inline std::string refused(uint32_t fails) { return "abgelehnt:" + std::to_string(fails); }

// Wie lange darf ein verbundener Gurt schweigen, bevor neu verbunden wird?
inline uint32_t reconnect_after(uint32_t quiet_tries) {
  return RECONNECT_MS << (quiet_tries < RECONNECT_MAX_DOUBLINGS ? quiet_tries : RECONNECT_MAX_DOUBLINGS);
}

inline Step supervise(char kind, const SlotState &s, uint32_t now) {
  Step step;
  if (s.connected) {
    step.status = "verbunden";
    // Automatik: verbunden, aber stumm (Gurt nicht angelegt, falsches Gerät) – und ein anderes funkt? Wechseln.
    if (s.auto_mode && s.alive_ms != 0 && now - s.alive_ms >= QUIET_MS && pick(kind, now, 0, s.addr) != 0) {
      step.action = Act::SWITCH;
      step.target = s.addr;
      step.status = "verbinde";
      return step;
    }
    // Kein anderer da (oder fest gewählt): Die Verbindung steht, aber es kommt nichts mehr – von selbst wird das
    // nicht besser. Nur der Gurt: Ein stummer Trainer schläft, und sein Platz ginge sonst an eine andere App.
    if (kind == 'h' && s.alive_ms != 0 && now - s.alive_ms >= reconnect_after(s.quiet_tries)) {
      step.action = Act::RECONNECT;
      step.target = s.addr;
      step.status = "verbinde";
    }
    return step;
  }
  if (s.try_ms != 0) {
    if (now - s.try_ms < TRY_TIMEOUT_MS) {
      step.status = "verbinde";
      return step;
    }
    // Versuch hängt: abbrechen, damit die Bluetooth-Suche wieder läuft (zählt als Fehlversuch).
    step.action = Act::ABORT;
    step.target = s.addr;
    step.status = s.fails + 1 >= MAX_FAILS ? refused(s.fails + 1) : "verbinde";
    return step;
  }
  if (s.fails >= MAX_FAILS && now - s.fail_ms < PAUSE_MS) {
    step.status = refused(s.fails);
    return step;
  }
  uint64_t candidate = 0;
  if (s.auto_mode)
    candidate = pick(kind, now, s.preferred);
  else if (s.addr != 0 && seen_within(s.addr, ADVERT_MS, now))
    candidate = s.addr;
  if (candidate == 0) {
    // Lehnt das Gerät ab und funkt es weiter (Automatik: deshalb gesperrt), bleibt das die Ursache. Ist es weg
    // (ausgeschaltet), heißt es wieder „sucht“ bzw. „nicht_gefunden“ – sonst bliebe „abgelehnt“ ewig stehen.
    const bool still_refusing = s.fails >= MAX_FAILS && s.addr != 0 && seen_within(s.addr, ADVERT_MS, now);
    step.status = still_refusing ? refused(s.fails) : (s.auto_mode ? "sucht" : "nicht_gefunden");
    return step;
  }
  step.action = Act::CONNECT;
  step.target = candidate;
  step.status = "verbinde";
  return step;
}

// Neuer Versuch mit target: Fehlversuche zählen je Gerät – wechselt die Automatik zu einem anderen, beginnt sie bei
// 0 (sonst würde ein zweites Gerät schon nach seinem ersten Fehlversuch gesperrt).
inline uint32_t fails_for_target(uint64_t current, uint64_t target, uint32_t fails) {
  return target == current ? fails : 0;
}

// Beim Start: Firmware 3.0 kannte kein „zuletzt genutzt“, hatte im Modus „auto“ aber den letzten Kandidaten in der
// Adresse gespeichert – den übernehmen, damit nach dem Update dasselbe Gerät wieder zuerst kommt.
inline uint64_t initial_preferred(uint64_t preferred, uint64_t addr) { return preferred != 0 ? preferred : addr; }

// Fehlversuch zählen; in der Automatik ein Gerät, das immer wieder ablehnt, für BLOCK_MS sperren – dann kommt ein
// anderes in Reichweite dran. Ist kein anderer Pulsgurt da, bringt die lange Sperre nichts: nur die Pause von 60 s.
inline void count_failure(SlotState &s, uint32_t now) {
  s.fails += 1;
  s.fail_ms = now;
  s.try_ms = 0;
  if (!s.auto_mode || s.fails < MAX_FAILS) return;
  const auto it = seen().find(s.addr);
  const bool only_strap = it != seen().end() && it->second.kind == 'h' && pick('h', now, 0, s.addr) == 0;
  block(s.addr, now, only_strap ? PAUSE_MS : BLOCK_MS);
}

// ---------------------------------------------------------------------------------------------------------------
// Messpakete

// FTMS Indoor Bike Data (0x2AD2, Bluetooth SIG Fitness Machine Service 1.0, 4.9). Felder fehlen je nach Flag-Bits;
// gemeldet wird nur, was im Paket steht. Ein abgeschnittenes Paket ist ganz ungültig (ok = false), unplausible
// Einzelwerte (Übertragungsfehler) werden NaN.
struct BikeData {
  bool ok = false;
  float speed = NAN;    // km/h
  float cadence = NAN;  // 1/min
  float power = NAN;    // W
};

inline BikeData parse_indoor_bike(const std::vector<uint8_t> &x) {
  BikeData d;
  const size_t n = x.size();
  if (n < 2) return d;
  const unsigned flags = x[0] | (x[1] << 8);
  size_t i = 2;
  auto u16 = [&](size_t at) { return static_cast<unsigned>(x[at] | (x[at + 1] << 8)); };
  // Bit 0 „More Data“ = 0 → Momentangeschwindigkeit vorhanden (uint16, 0,01 km/h)
  if (!(flags & 0x0001)) {
    if (i + 2 > n) return d;
    d.speed = u16(i) / 100.0f;
    i += 2;
  }
  if (flags & 0x0002) i += 2;  // Durchschnittsgeschwindigkeit
  if (flags & 0x0004) {        // Momentankadenz (uint16, 0,5 1/min)
    if (i + 2 > n) return d;
    d.cadence = u16(i) / 2.0f;
    i += 2;
  }
  if (flags & 0x0008) i += 2;  // Durchschnittskadenz
  if (flags & 0x0010) i += 3;  // Gesamtstrecke (uint24)
  if (flags & 0x0020) i += 2;  // Widerstandsstufe
  if (flags & 0x0040) {        // Momentanleistung (sint16, W)
    if (i + 2 > n) return d;
    const int p = static_cast<int16_t>(u16(i));
    d.power = p < 0 ? 0.0f : static_cast<float>(p);
    i += 2;
  }
  if (d.speed > 100.0f) d.speed = NAN;
  if (d.cadence > 250.0f) d.cadence = NAN;
  if (d.power > 3000.0f) d.power = NAN;
  d.ok = true;
  return d;
}

// Heart Rate Measurement (0x2A37): Bit 0 der Flags = 16-Bit-Wert, sonst 8 Bit. Unter 25 oder über 250 bpm ist kein
// Puls (Gurt legt sich an, Übertragungsfehler): NaN.
inline float parse_heart_rate(const std::vector<uint8_t> &x) {
  if (x.size() < 2) return NAN;
  const bool wide = x[0] & 0x01;
  if (wide && x.size() < 3) return NAN;
  const int bpm = wide ? (x[1] | (x[2] << 8)) : x[1];
  if (bpm < 25 || bpm > 250) return NAN;
  return static_cast<float>(bpm);
}

}  // namespace smart_rad
