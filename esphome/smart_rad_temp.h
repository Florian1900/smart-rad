// SMART RAD 3.0 – Eigenwärme-Korrektur der Sensorstation.
//
// Der ESP32 (WLAN + Bluetooth) heizt die Box, in der auch der SHT3x sitzt. Gemessen am 17.12.2026:
// nach 60 min ~+2,7 K gegenüber einem Thermometer daneben, Verlauf passt zu einem Modell 1. Ordnung
// (τ ≈ 60 min; der erste Fit mit Endwert 4,3 K nahm den Raum als konstant an – falsch, der Raum wurde wärmer). Abgleich am Thermometer: Endwert 1,9 K.
//
//   Δ ← Δ + (Δ∞ − Δ)·(1 − e^(−dt/τ))        (exakt auch bei ungleichen Abständen)
//   T = T_roh − Δ − Offset
//   RH = RH_roh · e_s(T_roh) / e_s(T)        (Wasserdampf-Partialdruck bleibt gleich, Magnus-Formel)
//
// Drei getrennte Angaben (nicht vermischen):
//   Kalibrierung     vorläufig | kalibriert              (vom Kalibrierungsassistenten bestätigt?)
//   Betriebszustand  Aufwärmen | Stabil | Restwärme unbekannt | Fehler
//   Messqualität     gut | eingeschränkt | unbekannt
//
// Restwärme: Δ liegt in RTC-Speicher, der Software-Neustarts (OTA, Neustart-Taste, Absturz, Watchdog)
// übersteht, nicht aber Stromausfall. Nach Strom-An weiß niemand, ob die Box noch warm ist – dann
// „Restwärme unbekannt“, bis der Verlauf der Rohtemperatur es zeigt: steigt wie eine kalte Box → kalt;
// bleibt flach → warm, Δ gleitet in Minuten zum Endwert (3.2: ohne Sprung). Fällt der Rohwert, kühlt der Raum aus –
// das sagt nichts über die Box, also weiter mit dem Modell der kalten Box (3.2; vorher sprang Δ um bis zu 1,7 K).
//
// Alles außerhalb von ESP_PLATFORM ist reines C++ und wird in esphome/tests/temp_test.cpp geprüft.
#pragma once

#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>

#ifdef ESP_PLATFORM
#include "esp_attr.h"
#include "esp_system.h"
#endif

namespace smart_rad_temp {

constexpr float T_MIN = -25.0f, T_MAX = 65.0f;
constexpr float STABLE_BAND = 0.15f;             // |Δ∞ − Δ| darunter gilt als eingeschwungen
constexpr uint32_t SENSOR_TIMEOUT_MS = 30000;    // so lange ohne gültigen Rohwert → Fehler
constexpr uint32_t RESIDUAL_WINDOW_MS = 600000;  // 10 min Beobachtung nach Strom-An
constexpr float RESIDUAL_COLD_SHARE = 0.3f;      // steigt T_roh um ≥30 % des Modells → kalte Box
constexpr float RESIDUAL_FALLING = -0.1f;        // K: fällt T_roh stärker, kühlt der Raum aus → keine Aussage
constexpr float WARM_TAU_MIN = 5.0f;             // min: so schnell gleitet Δ bei warmer Box zum Endwert

enum class Op : uint8_t { WARMUP = 0, STABLE = 1, RESIDUAL_UNKNOWN = 2, ERROR = 3 };
enum class Quality : uint8_t { GOOD = 0, LIMITED = 1, UNKNOWN = 2 };
enum class Boot : uint8_t { POWER_ON = 0, SOFT = 1 };

inline bool plausible_temp(float t) { return std::isfinite(t) && t >= T_MIN && t <= T_MAX; }
inline bool plausible_humidity(float rh) { return std::isfinite(rh) && rh >= 0.0f && rh <= 100.0f; }

/** Ein Modellschritt; dt in Sekunden, τ in Minuten. Ungültiges dt/τ lässt Δ unverändert. */
inline float model_step(float delta, float dt_s, float delta_end, float tau_min) {
  if (!(dt_s > 0.0f) || !(tau_min > 0.0f) || !std::isfinite(delta_end)) return delta;
  return delta + (delta_end - delta) * (1.0f - std::exp(-dt_s / (tau_min * 60.0f)));
}

/** Sättigungsdampfdruck in hPa (Magnus, über Wasser). */
inline float saturation_hpa(float t) { return 6.112f * std::exp(17.62f * t / (243.12f + t)); }

/** Relative Feuchte bei korrigierter Temperatur, gleicher Wasserdampf-Partialdruck. */
inline float corrected_humidity(float rh_raw, float t_raw, float t_corr) {
  if (!plausible_humidity(rh_raw) || !plausible_temp(t_raw) || !std::isfinite(t_corr)) return NAN;
  float rh = rh_raw * saturation_hpa(t_raw) / saturation_hpa(t_corr);
  if (rh < 0.0f) rh = 0.0f;
  if (rh > 100.0f) rh = 100.0f;
  return rh;
}

struct Params {
  float delta_end = 1.9f;    // K, Enderwärmung (Abgleich 17.12.2026: roh 25,4 °C bei 23,5 °C)
  float tau_min = 60.0f;     // min, Zeitkonstante
  float offset = 0.0f;       // K, Grundabweichung des Sensors
  float airflow = 1.0f;      // Faktor auf Δ∞, solange der Lüfter läuft (nur wenn airflow_enabled)
  bool enabled = true;       // Korrektur an
  bool airflow_enabled = false;
  bool calibrated = false;   // vom Assistenten bestätigt
};

/** Über Software-Neustarts gemerkter Zustand (RTC). */
struct Persist {
  uint32_t magic;
  float delta;
  uint8_t op;
  uint8_t pad[3];
  uint32_t crc;
};
constexpr uint32_t PERSIST_MAGIC = 0x53524433;  // "SRD3"

inline uint32_t fnv1a(const void *data, size_t len) {
  const uint8_t *p = static_cast<const uint8_t *>(data);
  uint32_t h = 2166136261u;
  for (size_t i = 0; i < len; i++) h = (h ^ p[i]) * 16777619u;
  return h;
}
inline uint32_t persist_crc(const Persist &p) { return fnv1a(&p, offsetof(Persist, crc)); }
inline bool persist_valid(const Persist &p) {
  return p.magic == PERSIST_MAGIC && p.crc == persist_crc(p) && std::isfinite(p.delta) && p.delta >= -1.0f &&
         p.delta <= 20.0f && p.op <= static_cast<uint8_t>(Op::ERROR);
}

class Corrector {
 public:
  Params params;

  /** Start: nach Software-Neustart mit gültigem Speicher weiter, sonst Restwärme unbekannt. */
  void begin(Boot boot, const Persist *saved, uint32_t now_ms) {
    if (boot == Boot::SOFT && saved != nullptr && persist_valid(*saved)) {
      delta_ = saved->delta;
      residual_ = static_cast<Op>(saved->op) == Op::RESIDUAL_UNKNOWN;  // Beobachtung ggf. neu beginnen
    } else {
      delta_ = 0.0f;
      residual_ = true;
    }
    op_ = residual_ ? Op::RESIDUAL_UNKNOWN : (settled() ? Op::STABLE : Op::WARMUP);
    residual_since_ms_ = now_ms;
    residual_first_raw_ = NAN;
    residual_model_start_ = delta_;
    warm_ = false;
    last_ms_ = now_ms;
    boot_ms_ = now_ms;
    have_raw_ = false;
    started_ = true;
  }

  /** Neuer Rohwert (schon gefiltert). Liefert die korrigierte Temperatur. */
  float on_raw(float t_raw, uint32_t now_ms, bool fan_running = false) {
    if (!started_) begin(Boot::POWER_ON, nullptr, now_ms);
    if (!plausible_temp(t_raw)) return NAN;
    advance(now_ms, fan_running);
    t_raw_ = t_raw;
    last_valid_ms_ = now_ms;
    have_raw_ = true;
    if (residual_) judge_residual(t_raw, now_ms);
    op_ = residual_ ? Op::RESIDUAL_UNKNOWN : (settled() ? Op::STABLE : Op::WARMUP);
    return corrected();
  }

  /** Regelmäßig aufrufen (auch ohne Messwerte): erkennt einen stummen Sensor. */
  void tick(uint32_t now_ms, bool fan_running = false) {
    if (!started_) begin(Boot::POWER_ON, nullptr, now_ms);
    advance(now_ms, fan_running);
    const uint32_t since = have_raw_ ? now_ms - last_valid_ms_ : now_ms - boot_ms_;
    if (since > SENSOR_TIMEOUT_MS) op_ = Op::ERROR;
  }

  /**
   * Abgleich mit einem Thermometer daneben: Δ so setzen, dass jetzt T = Referenz gilt. Beendet
   * „Restwärme unbekannt“ (die Box-Wärme ist damit gemessen statt geschätzt). Ohne Rohwert: false.
   */
  bool set_reference(float t_ref) {
    if (!have_raw_ || !plausible_temp(t_ref) || op_ == Op::ERROR) return false;
    float d = t_raw_ - t_ref - params.offset;
    if (d < 0.0f) d = 0.0f;
    if (d > 20.0f) d = 20.0f;
    delta_ = d;
    residual_ = false;
    warm_ = false;
    op_ = settled() ? Op::STABLE : Op::WARMUP;
    return true;
  }

  float corrected() const {
    if (op_ == Op::ERROR || !have_raw_) return NAN;
    if (!params.enabled) return t_raw_;
    return t_raw_ - delta_ - params.offset;
  }
  float humidity(float rh_raw) const {
    const float t = corrected();
    if (!std::isfinite(t)) return NAN;
    if (!params.enabled) return plausible_humidity(rh_raw) ? rh_raw : NAN;
    return corrected_humidity(rh_raw, t_raw_, t);
  }
  float delta() const { return delta_; }
  Op op() const { return op_; }
  Quality quality() const {
    if (op_ == Op::ERROR || !have_raw_) return Quality::UNKNOWN;
    if (op_ == Op::RESIDUAL_UNKNOWN || !params.calibrated || !params.enabled) return Quality::LIMITED;
    return Quality::GOOD;
  }
  Persist snapshot() const {
    Persist p{};
    p.magic = PERSIST_MAGIC;
    p.delta = delta_;
    p.op = static_cast<uint8_t>(residual_ ? Op::RESIDUAL_UNKNOWN : (settled() ? Op::STABLE : Op::WARMUP));
    p.crc = persist_crc(p);
    return p;
  }

  static const char *op_text(Op op) {
    switch (op) {
      case Op::WARMUP: return "Aufwärmen";
      case Op::STABLE: return "Stabil";
      case Op::RESIDUAL_UNKNOWN: return "Restwärme unbekannt";
      default: return "Fehler";
    }
  }
  static const char *quality_text(Quality q) {
    switch (q) {
      case Quality::GOOD: return "gut";
      case Quality::LIMITED: return "eingeschränkt";
      default: return "unbekannt";
    }
  }
  const char *calibration_text() const { return params.calibrated ? "kalibriert" : "vorläufig"; }

 private:
  float delta_ = 0.0f;
  float t_raw_ = NAN;
  bool have_raw_ = false;
  bool started_ = false;
  bool residual_ = true;
  bool warm_ = false;  // Box war beim Start schon warm: Δ gleitet schnell zum Endwert
  Op op_ = Op::RESIDUAL_UNKNOWN;
  uint32_t last_ms_ = 0;
  uint32_t last_valid_ms_ = 0;
  uint32_t boot_ms_ = 0;
  uint32_t residual_since_ms_ = 0;
  float residual_first_raw_ = NAN;
  float residual_model_start_ = 0.0f;

  float target(bool fan_running) const {
    float end = params.delta_end;
    if (params.airflow_enabled && fan_running) end *= params.airflow;
    return end;
  }
  bool settled() const { return std::fabs(params.delta_end - delta_) < STABLE_BAND; }

  void advance(uint32_t now_ms, bool fan_running) {
    const uint32_t dt = now_ms - last_ms_;  // millis()-Überlauf rechnet unsigned richtig
    last_ms_ = now_ms;
    if (dt == 0 || dt > 3600000u) return;  // Sprünge über 1 h: Uhr unzuverlässig, nichts erfinden
    delta_ = model_step(delta_, dt / 1000.0f, target(fan_running), warm_ ? WARM_TAU_MIN : params.tau_min);
    if (warm_ && settled()) warm_ = false;
  }

  // Strom-An: kalte Box steigt wie das Modell, warme Box bleibt flach, fallend = Raum kühlt aus (keine Aussage).
  void judge_residual(float t_raw, uint32_t now_ms) {
    if (!std::isfinite(residual_first_raw_)) {
      residual_first_raw_ = t_raw;
      residual_model_start_ = delta_;
      residual_since_ms_ = now_ms;
      return;
    }
    if (now_ms - residual_since_ms_ < RESIDUAL_WINDOW_MS) return;
    const float raw_rise = t_raw - residual_first_raw_;
    const float model_rise = delta_ - residual_model_start_;
    const bool cold = model_rise > 0.0f && raw_rise >= RESIDUAL_COLD_SHARE * model_rise;
    warm_ = !cold && raw_rise >= RESIDUAL_FALLING;
    residual_ = false;
  }
};

#ifdef ESP_PLATFORM
// Übersteht Software-Neustarts, nicht Stromausfall (ESP-IDF: RTC slow memory, nicht initialisiert).
static RTC_NOINIT_ATTR Persist rtc_persist;
static Corrector corrector;

inline Boot boot_kind() {
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON:
    case ESP_RST_BROWNOUT:
    case ESP_RST_UNKNOWN:
    case ESP_RST_EXT:
      return Boot::POWER_ON;
    default:
      return Boot::SOFT;  // SW, PANIC, INT_WDT, TASK_WDT, WDT, DEEPSLEEP, SDIO
  }
}
inline void begin(uint32_t now_ms) { corrector.begin(boot_kind(), &rtc_persist, now_ms); }
inline void save() { rtc_persist = corrector.snapshot(); }
#endif

}  // namespace smart_rad_temp
