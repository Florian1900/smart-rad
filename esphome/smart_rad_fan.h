// SMART RAD – Funkstation: zweite Sicherung gegen doppelte Power-Drücke. Reines C++, ohne ESP getestet
// (esphome/tests/fan_test.cpp, ./dev.sh firmware).
//
// Zwei Power-Drücke kurz nacheinander schalten den Lüfter aus und gleich wieder an (oder umgekehrt) – SMART RAD
// weiß danach nicht mehr, ob er läuft. SMART RAD hält selbst mindestens 5 s Abstand; diese Sperre fängt alles
// andere ab (Doppelklick im Webinterface des ESP, zwei Clients gleichzeitig).
#pragma once
#include <cstdint>

namespace smart_rad_fan {

constexpr uint32_t POWER_GUARD_MS = 2000;

struct PowerGuard {
  bool pressed = false;
  uint32_t last_ms = 0;
  // true: senden. false: zweiter Druck innerhalb von POWER_GUARD_MS nach dem letzten gesendeten – verwerfen.
  // Ein verworfener Druck verlängert die Sperre nicht. Rechnet mit now - last (übersteht den millis()-Überlauf).
  bool allow(uint32_t now) {
    if (pressed && now - last_ms < POWER_GUARD_MS) return false;
    pressed = true;
    last_ms = now;
    return true;
  }
};

inline PowerGuard &power_guard() {
  static PowerGuard guard;
  return guard;
}

}  // namespace smart_rad_fan
