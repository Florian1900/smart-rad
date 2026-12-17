// Tests für smart_rad_fan.h (Power-Sperre der Funkstation), ohne ESP.
// Lauf: ./dev.sh firmware   (g++ im ESPHome-Container; ohne Docker: g++ -std=c++17 -Wall -Wextra -Werror -O1)
#include <cstdio>

#include "../smart_rad_fan.h"

using namespace smart_rad_fan;

static int failures = 0;
#define CHECK(cond, msg)                                         \
  do {                                                           \
    if (!(cond)) {                                               \
      std::printf("FEHLER %s:%d  %s\n", __FILE__, __LINE__, msg); \
      failures++;                                                \
    }                                                            \
  } while (0)

static void test_power_guard() {
  PowerGuard g;
  CHECK(g.allow(0), "erster Druck direkt nach dem Start (millis 0) geht durch");
  CHECK(!g.allow(1999), "zweiter innerhalb von 2 s verworfen");
  CHECK(g.allow(2000), "nach 2 s wieder erlaubt");
  CHECK(!g.allow(2500), "Sperre zählt ab dem letzten gesendeten");
  CHECK(!g.allow(3999), "verworfene Drücke verlängern die Sperre nicht …");
  CHECK(g.allow(4000), "… nach 2 s ab dem gesendeten geht es wieder");
  CHECK(g.allow(100000), "lange danach erlaubt");
}

static void test_clock_overflow() {
  PowerGuard g;
  CHECK(g.allow(0xFFFFFC00u), "kurz vor dem Überlauf");
  CHECK(!g.allow(0x00000100u), "1,3 s später, nach dem Überlauf: verworfen");
  CHECK(g.allow(0x00000400u), "2 s später: erlaubt");
}

static void test_shared_instance() {
  CHECK(&power_guard() == &power_guard(), "eine Sperre für alle Aufrufer");
}

int main() {
  test_power_guard();
  test_clock_overflow();
  test_shared_instance();
  if (failures) {
    std::printf("%d Fehler\n", failures);
    return 1;
  }
  std::printf("Funkstation-Tests: alle bestanden\n");
  return 0;
}
