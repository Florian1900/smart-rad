// SMART RAD – Bluetooth-Geräte in der Nähe (für die Sensorstation).
// Sammelt Pulsgurte (Heart Rate Service 0x180D) und Trainer (Fitness Machine Service 0x1826 oder Name
// „KICKR…“) aus den Werbepaketen und liefert sie als kurze JSON-Liste für SMART RAD.
#pragma once
#include <cstdio>
#include <cstdint>
#include <map>
#include <string>
#include "esphome/core/hal.h"

namespace smart_rad {

struct Seen {
  std::string name;
  int rssi;
  uint32_t last_ms;
  char kind;  // 'h' = Pulsgurt, 't' = Trainer
};

inline std::map<uint64_t, Seen> &seen() {
  static std::map<uint64_t, Seen> devices;
  return devices;
}

inline std::string mac_str(uint64_t mac) {
  char buf[18];
  snprintf(buf, sizeof(buf), "%02X:%02X:%02X:%02X:%02X:%02X", (unsigned) ((mac >> 40) & 0xFF),
           (unsigned) ((mac >> 32) & 0xFF), (unsigned) ((mac >> 24) & 0xFF), (unsigned) ((mac >> 16) & 0xFF),
           (unsigned) ((mac >> 8) & 0xFF), (unsigned) (mac & 0xFF));
  return buf;
}

// "AA:BB:CC:DD:EE:FF" → 48-Bit-Adresse; 0 bei ungültigem Text.
inline uint64_t parse_mac(const std::string &text) {
  if (text.size() != 17) return 0;
  uint64_t mac = 0;
  for (int i = 0; i < 6; i++) {
    unsigned byte;
    if (i < 5 && text[i * 3 + 2] != ':') return 0;
    if (sscanf(text.c_str() + i * 3, "%2x", &byte) != 1) return 0;
    mac = (mac << 8) | byte;
  }
  return mac;
}

// Merkt ein Gerät aus einem Werbepaket (kind: 'h' oder 't').
inline void remember(uint64_t mac, const std::string &name, int rssi, char kind) {
  auto &d = seen()[mac];
  if (!name.empty()) d.name = name.substr(0, 24);
  d.rssi = rssi;
  d.last_ms = esphome::millis();
  d.kind = kind;
}

// Entfernt Geräte, die seit 30 s nicht mehr gesendet haben.
inline void forget_old() {
  const uint32_t now = esphome::millis();
  for (auto it = seen().begin(); it != seen().end();) {
    if (now - it->second.last_ms > 30000)
      it = seen().erase(it);
    else
      ++it;
  }
}

// Hat das Gerät in den letzten ms Millisekunden ein Werbepaket gesendet? Nur dann lohnt ein
// Verbindungsversuch: ein Versuch zu einem stummen Gerät blockiert die Suche bis zu 20 s.
inline bool seen_within(uint64_t mac, uint32_t ms) {
  auto it = seen().find(mac);
  return it != seen().end() && esphome::millis() - it->second.last_ms < ms;
}

// Stärkstes Gerät einer Art, das in den letzten 10 s gesendet hat (0 = keins).
inline uint64_t strongest(char kind) {
  const uint32_t now = esphome::millis();
  uint64_t best = 0;
  int best_rssi = -1000;
  for (auto &e : seen())
    if (e.second.kind == kind && now - e.second.last_ms < 10000 && e.second.rssi > best_rssi) {
      best = e.first;
      best_rssi = e.second.rssi;
    }
  return best;
}

// Kurze JSON-Liste, höchstens 8 Einträge, z. B. [{"k":"h","m":"AA:…","n":"COROS","r":-61,"a":3}]
// k: Art, m: Adresse, n: Name, r: Signal in dBm, a: Alter in Sekunden.
inline std::string json() {
  forget_old();
  const uint32_t now = esphome::millis();
  std::string out = "[";
  int count = 0;
  for (auto &e : seen()) {
    if (count == 8) break;
    std::string name;
    for (char c : e.second.name)
      if (c != '"' && c != '\\' && (unsigned char) c >= 0x20) name += c;
    char buf[96];
    snprintf(buf, sizeof(buf), "%s{\"k\":\"%c\",\"m\":\"%s\",\"n\":\"%s\",\"r\":%d,\"a\":%u}", count ? "," : "",
             e.second.kind, mac_str(e.first).c_str(), name.c_str(), e.second.rssi,
             (unsigned) ((now - e.second.last_ms) / 1000));
    out += buf;
    count++;
  }
  return out + "]";
}

}  // namespace smart_rad
