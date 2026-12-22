// Tests für smart_rad_temp.h (Eigenwärme-Korrektur), ohne ESP.
// Lauf: ./dev.sh firmware   (g++ im ESPHome-Container; ohne Docker: g++ -std=c++17 -Wall -Wextra -Werror -O1)
#include <cstdio>
#include <cstdlib>

#include "../smart_rad_temp.h"

using namespace smart_rad_temp;

static int failures = 0;
#define CHECK(cond, msg)                                         \
  do {                                                           \
    if (!(cond)) {                                               \
      std::printf("FEHLER %s:%d  %s\n", __FILE__, __LINE__, msg); \
      failures++;                                                \
    }                                                            \
  } while (0)
static bool near(float a, float b, float eps) { return std::fabs(a - b) <= eps; }

// Kalte Box: Rohwert = Raum + Eigenwärme nach Modell.
static float raw_for(float room, float minutes, const Params &p) {
  return room + p.delta_end * (1.0f - std::exp(-minutes / p.tau_min));
}

static void test_model_step() {
  // Ungleichmäßige Schritte ergeben dasselbe wie ein großer Schritt.
  float a = 0, b = 0;
  a = model_step(a, 600, 4.3f, 60);
  for (int i = 0; i < 6; i++) b = model_step(b, 100, 4.3f, 60);
  CHECK(near(a, b, 1e-4f), "Modell unabhängig von der Schrittweite");
  CHECK(near(a, 4.3f * (1 - std::exp(-10.0f / 60)), 1e-4f), "Modell exakt");
  CHECK(model_step(1.0f, 0, 4.3f, 60) == 1.0f, "dt 0 ändert nichts");
  CHECK(model_step(1.0f, 10, 4.3f, 0) == 1.0f, "tau 0 ändert nichts");
  CHECK(model_step(1.0f, -5, 4.3f, 60) == 1.0f, "negatives dt ändert nichts");
}

static void test_humidity() {
  // 25,4 °C / 41,8 % gemessen, Raum 22,7 °C → gleicher Dampfdruck, höhere relative Feuchte.
  float rh = corrected_humidity(41.8f, 25.4f, 22.7f);
  CHECK(rh > 48.0f && rh < 50.5f, "Feuchte steigt passend bei kühlerer Temperatur");
  CHECK(near(corrected_humidity(50, 20, 20), 50, 1e-4f), "ohne Korrektur gleich");
  CHECK(corrected_humidity(99, 30, 10) == 100.0f, "auf 100 % begrenzt");
  CHECK(std::isnan(corrected_humidity(NAN, 20, 20)), "NaN bleibt NaN");
  CHECK(std::isnan(corrected_humidity(120, 20, 20)), "unplausible Feuchte → NaN");
}

static void test_cold_start() {
  Corrector c;
  c.begin(Boot::POWER_ON, nullptr, 0);
  CHECK(c.op() == Op::RESIDUAL_UNKNOWN, "Strom-An: Restwärme unbekannt");
  const float room = 22.7f;
  float t = NAN;
  for (int s = 10; s <= 40 * 60; s += 10) t = c.on_raw(raw_for(room, s / 60.0f, c.params), s * 1000u);
  CHECK(c.op() == Op::WARMUP, "kalte Box erkannt, Aufwärmen");
  CHECK(near(t, room, 0.05f), "korrigiert trifft den Raum");
  CHECK(c.quality() == Quality::LIMITED, "unkalibriert: eingeschränkt");
  for (int s = 40 * 60 + 10; s <= 6 * 3600; s += 10) t = c.on_raw(raw_for(room, s / 60.0f, c.params), s * 1000u);
  CHECK(c.op() == Op::STABLE, "nach Stunden stabil");
  CHECK(near(t, room, 0.05f), "stabil korrekt");
  c.params.calibrated = true;
  CHECK(c.quality() == Quality::GOOD, "kalibriert + stabil: gut");
}

static void test_warm_box_after_short_unplug() {
  Corrector c;
  c.begin(Boot::POWER_ON, nullptr, 0);
  const float room = 22.7f, warm_raw = room + Params{}.delta_end;
  float t = NAN;
  float biggest = 0.0f;
  for (int s = 10; s <= 26 * 60; s += 10) {  // flach
    const float before = t;
    t = c.on_raw(warm_raw, s * 1000u);
    if (s > 10) biggest = std::fmax(biggest, std::fabs(t - before));
  }
  CHECK(c.op() == Op::STABLE, "warme Box erkannt");
  CHECK(near(t, room, 0.2f), "korrigiert nach Erkennung richtig");
  CHECK(biggest < 0.07f, "die Anzeige gleitet dorthin, kein Sprung");
}

// Kalte Box in einem Raum, der auskühlt: Der Rohwert fällt, obwohl sich die Box erwärmt.
static void test_cooling_room() {
  Corrector c;
  c.begin(Boot::POWER_ON, nullptr, 0);
  float worst = 0.0f, biggest = 0.0f, t = NAN;
  for (int s = 10; s <= 60 * 60; s += 10) {
    const float room = 13.0f - 4.0f * (s / 3600.0f);  // 4 K in einer Stunde
    const float before = t;
    t = c.on_raw(raw_for(room, s / 60.0f, c.params), s * 1000u);
    worst = std::fmax(worst, std::fabs(t - room));
    if (s > 10) biggest = std::fmax(biggest, std::fabs(t - before));
  }
  CHECK(c.op() != Op::RESIDUAL_UNKNOWN, "Beobachtung abgeschlossen");
  CHECK(worst < 0.1f, "auskühlender Raum: Anzeige trifft den Raum");
  CHECK(biggest < 0.05f, "auskühlender Raum: kein Sprung nach 10 min");
}

static void test_soft_reset_keeps_delta() {
  Corrector a;
  a.begin(Boot::POWER_ON, nullptr, 0);
  for (int s = 10; s <= 30 * 60; s += 10) a.on_raw(raw_for(22.7f, s / 60.0f, a.params), s * 1000u);
  Persist p = a.snapshot();
  CHECK(persist_valid(p), "Schnappschuss gültig");
  Corrector b;
  b.begin(Boot::SOFT, &p, 5);  // millis() beginnt nach Neustart neu
  CHECK(near(b.delta(), a.delta(), 1e-5f), "Software-Neustart: Δ bleibt");
  CHECK(b.op() == Op::WARMUP, "Software-Neustart: kein Restwärme-unbekannt");
  Corrector c;
  c.begin(Boot::POWER_ON, &p, 5);
  CHECK(c.delta() == 0.0f && c.op() == Op::RESIDUAL_UNKNOWN, "Strom-An ignoriert RTC");
  p.delta += 1.0f;  // CRC passt nicht mehr
  Corrector d;
  d.begin(Boot::SOFT, &p, 5);
  CHECK(d.op() == Op::RESIDUAL_UNKNOWN, "kaputter Speicher → unbekannt");
}

static void test_sensor_error_and_recovery() {
  Corrector c;
  c.begin(Boot::SOFT, nullptr, 0);
  c.on_raw(23.0f, 1000);
  c.tick(20000);
  CHECK(c.op() != Op::ERROR, "20 s ohne Wert: noch kein Fehler");
  c.tick(32000);
  CHECK(c.op() == Op::ERROR && std::isnan(c.corrected()), "über 30 s stumm: Fehler, NaN");
  CHECK(c.quality() == Quality::UNKNOWN, "Fehler: Qualität unbekannt");
  CHECK(std::isnan(c.on_raw(NAN, 33000)), "NaN wird verworfen");
  CHECK(std::isnan(c.on_raw(90.0f, 34000)), "90 °C wird verworfen");
  CHECK(std::isfinite(c.on_raw(23.1f, 35000)) && c.op() != Op::ERROR, "gültiger Wert hebt Fehler auf");
  Corrector fresh;
  fresh.begin(Boot::POWER_ON, nullptr, 0);
  fresh.tick(31000);
  CHECK(fresh.op() == Op::ERROR, "nach Start nie ein Wert: Fehler");
}

static void test_switch_off_and_airflow() {
  Corrector c;
  c.begin(Boot::SOFT, nullptr, 0);
  c.params.enabled = false;
  CHECK(near(c.on_raw(25.0f, 1000), 25.0f, 1e-5f), "Korrektur aus: Rohwert");
  CHECK(near(c.humidity(40.0f), 40.0f, 1e-5f), "Korrektur aus: Rohfeuchte");
  c.params.enabled = true;
  Corrector a, b;
  a.begin(Boot::SOFT, nullptr, 0);
  b.begin(Boot::SOFT, nullptr, 0);
  b.params.airflow = 0.5f;  // Faktor gesetzt, aber Luftstrom-Korrektur aus
  for (int s = 10; s <= 3600; s += 10) {
    a.on_raw(25.0f, s * 1000u, true);
    b.on_raw(25.0f, s * 1000u, true);
  }
  CHECK(near(a.delta(), b.delta(), 1e-5f), "Luftstrom aus: Faktor wirkungslos");
  b.params.airflow_enabled = true;
  for (int s = 3610; s <= 6 * 3600; s += 10) b.on_raw(25.0f, s * 1000u, true);
  CHECK(near(b.delta(), Params{}.delta_end * 0.5f, 0.1f), "Luftstrom an: kleineres Δ∞");
}

static void test_clock_overflow() {
  Corrector c;
  c.begin(Boot::SOFT, nullptr, 0xFFFFF000u);
  c.on_raw(23.0f, 0xFFFFF000u + 1000u);
  float before = c.delta();
  c.on_raw(23.0f, 5000u);  // millis() übergelaufen, dt ≈ 9 s
  CHECK(c.delta() > before && c.delta() - before < 0.02f, "Überlauf von millis() rechnet richtig");
}

static void test_reference() {
  Corrector c;
  c.begin(Boot::SOFT, nullptr, 0);  // ohne gültigen Speicher: Restwärme unbekannt
  CHECK(!c.set_reference(22.7f), "ohne Rohwert kein Abgleich");
  c.on_raw(25.4f, 10000);
  CHECK(c.set_reference(22.7f), "Abgleich angenommen");
  CHECK(near(c.corrected(), 22.7f, 1e-4f), "danach stimmt der Wert");
  CHECK(c.op() == Op::WARMUP, "Restwärme ist damit bekannt");
  CHECK(!c.set_reference(NAN), "NaN abgelehnt");
  c.params.offset = 0.2f;
  c.set_reference(22.7f);
  CHECK(near(c.corrected(), 22.7f, 1e-4f), "Offset bleibt berücksichtigt");
  CHECK(c.set_reference(30.0f) && c.delta() == 0.0f, "Δ nie negativ");
}

int main() {
  test_reference();
  test_model_step();
  test_humidity();
  test_cold_start();
  test_warm_box_after_short_unplug();
  test_cooling_room();
  test_soft_reset_keeps_delta();
  test_sensor_error_and_recovery();
  test_switch_off_and_airflow();
  test_clock_overflow();
  if (failures) {
    std::printf("%d Fehler\n", failures);
    return 1;
  }
  std::printf("Firmware-Tests: alle bestanden\n");
  return 0;
}
