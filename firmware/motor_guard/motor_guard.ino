/* =============================================================================
 *  MOTOR GUARD  v2.2
 *  Industrial Motor Protection & Predictive Maintenance Edge Node
 *  ESP32 (dual-core) · Arduino Core + FreeRTOS
 * -----------------------------------------------------------------------------
 *  CORE 1  (prio 3)  safetyTask   — hard real-time. Deterministic <20 ms cutoff.
 *  CORE 0  (prio 1)  networkTask  — WiFi + WebSocket server. Best-effort only.
 *
 *  GOVERNING PRINCIPLE
 *  ───────────────────
 *  The relay trip is a purely local Core 1 decision. It never depends on Core 0,
 *  WiFi, the WebSocket server, a connected client, or the dashboard — not even
 *  to log the event. Every statement that can open the contactor is tagged
 *  [SAFETY-PATH]. Nothing may be inserted into that path that can block.
 *
 *  INVARIANTS (verify these survive every future edit)
 *  ───────────────────────────────────────────────────
 *  I1  xQueueSend from Core 1 always uses timeout 0.          → queuePush()
 *  I2  Vibration telemetry is true RMS over the window.       → RmsAccumulator
 *  I3  Fault checks use RAW per-loop values, never averages.  → evaluateFaults()
 *  I4  Accumulators are read out FIRST, then reset.           → publishTelemetry()
 *  I5  Relay GPIO is written BEFORE any queue or network call. → executeTrip()
 *
 *  ENGINEERING CHANGES MADE UNDER DISCRETION (each tagged [OPT-n] inline)
 *  ─────────────────────────────────────────────────────────────────────
 *  OPT-1  DS18B20 on its own GPIO (1-Wire), not I2C. It is a contact probe
 *         seated in the motor casing — replaces the MLX90614's non-contact IR
 *         read of the belt. 1-Wire needs no second bus, so Wire1/Bus B is gone
 *         entirely; conversion takes ~750 ms at 12-bit, so it runs as an
 *         explicit two-phase non-blocking request/read cycle, never a delay().
 *  OPT-2  MPU6050 range forced to ±8 g. At the ±2 g default the part saturates
 *         at 2.0 g and an "a_avg + 2.5 g" threshold is mathematically
 *         unreachable — the vibration trip would silently never fire.
 *  OPT-3  Hall ISR state is published through a portMUX critical section. The
 *         ISR writes a timestamp and a counter; reading them non-atomically on
 *         Core 1 can tear and yield a bogus rotation period.
 *  OPT-4  Rotation faults are detected by ELAPSED TIME since the last pass,
 *         polled every loop — not on the ISR edge. A jammed belt produces no
 *         further edges, so an edge-driven check can never fire on the one
 *         fault it exists to catch.
 *  OPT-5  The trip event gets a dedicated 1-slot mailbox written with
 *         xQueueOverwrite. A 0-timeout send on a full queue silently drops the
 *         packet; that is fine for telemetry, unacceptable for the trip record.
 *         xQueueOverwrite never blocks and never fails.
 *  OPT-6  Black box freezes on trip, so Core 0 can read it with no mutex and
 *         Core 1's hot path takes no synchronisation cost at all.
 *  OPT-7  Trip state is LATCHED. Auto-reclosing onto an unknown fault destroys
 *         equipment; every real motor protection relay latches.
 *  OPT-8  Sensor-health supervision: consecutive I2C read failures, or a
 *         missing magnet, fail SAFE (trip) rather than fail silent.
 *  OPT-9  Core 0 falls back to SoftAP if the station never associates, so the
 *         dashboard still works with no router present.
 *  OPT-10 JSON is serialised into a static char buffer, not a String, to keep
 *         the network task off the heap and avoid long-run fragmentation.
 *  OPT-11 Measured firmware response time (sample instant → contacts commanded
 *         open) is captured in microseconds and reported in the trip packet.
 *         The <20 ms claim becomes an observation, not an assertion.
 *  OPT-12 Every outbound packet carries a monotonic sequence number stamped by
 *         Core 1 BEFORE the queue push. Because the stamp happens ahead of the
 *         drop, a gap in `seq` at the dashboard is proof of loss and tells you
 *         where it happened: seq gap + queue_drops rising means Core 0 was too
 *         slow; seq gap with queue_drops flat means the WebSocket/WiFi link
 *         lost it. A dropped packet is silent otherwise.
 *  OPT-13 Rotation stability is reported as a coefficient of variation over the
 *         last N measured shaft periods, not just the instantaneous RPM. A worn
 *         bearing or a slipping belt shows up as period jitter long before the
 *         mean RPM moves far enough to hit the stall threshold. Telemetry only
 *         — it never trips.
 *  OPT-14 WARNING TIER. Advisory thresholds at K_WARN_FRACTION of each trip
 *         threshold, evaluated on the same RAW per-loop values as the trip
 *         check and latched sticky across the 250 ms telemetry window so a
 *         brief excursion between packets is not lost. This is a REPORTING
 *         path only: it cannot open, hold, or influence the relay in any way,
 *         and it is evaluated strictly AFTER the trip decision has been made.
 *  OPT-15 POST-EVENT BLACK BOX. The pre-incident buffer freezes at the trip;
 *         a second, separate buffer then records POSTTRIP_CAPACITY samples of
 *         what happened AFTER the contacts were commanded open. Current
 *         collapsing to zero across those samples is the recorded proof that
 *         the cutoff physically worked — `confirm_mA` is one instant, this is
 *         the curve. The post buffer has its own freeze handshake
 *         (`g_pbFrozen`), so Core 0's dump stays lock-free exactly like the
 *         pre-incident one.
 *
 *  BUGS FOUND IN REVIEW AND FIXED (each tagged [BUGFIX-n] inline)
 *  ────────────────────────────────────────────────────────────────
 *  BUGFIX-1  Rotation code seeded `lastPassMs` with a boot timestamp (not a
 *            real magnet pass) at the ST_BOOT -> ST_WAITING_PASS_1 transition.
 *            The rpm calc's guard only tested "non-zero," so the very first
 *            real hall pass computed a period against that fake reference and
 *            reported a garbage RPM for one telemetry cycle. Fixed by seeding
 *            0 (no-prior-pass sentinel) instead of nowMs.
 *  BUGFIX-2  Magic numbers inside function bodies (MLX90614 valid range,
 *            cutoff-verification leakage threshold, post-trip settle delay)
 *            violated this project's own "no magic numbers outside the
 *            USER CONFIGURATION block" convention. Extracted to named config
 *            constants.
 *  BUGFIX-3  BLACKBOX_DUMP chunks (25 rows x 4 numeric fields + JSON wrapper)
 *            ran close to the 1024-byte serialise buffer; a slightly longer
 *            float representation could truncate `serializeJson()` output into
 *            invalid JSON the dashboard can't parse. Buffer size increased for
 *            headroom.
 * ========================================================================== */

#include <Wire.h>
#include <WiFi.h>
#include <math.h>
#include <Adafruit_Sensor.h>
#include <Adafruit_INA219.h>
#include <Adafruit_MPU6050.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <WebSocketsServer.h>
#include <ArduinoJson.h>

// ============================= USER CONFIGURATION ==========================

// ---- Identity -------------------------------------------------------------
#define NODE_ID                 "conveyor-01"
#define FIRMWARE_VERSION        "2.2.0"

// ---- Network --------------------------------------------------------------
#define WIFI_SSID               "YOUR_WIFI_SSID"
#define WIFI_PASSWORD           "YOUR_WIFI_PASSWORD"
#define WS_PORT                 81            // WebSocket server port
#define WIFI_CONNECT_TIMEOUT_MS 15000         // then fall back to SoftAP [OPT-9]
#define AP_FALLBACK_SSID        "MotorGuard-01"
#define AP_FALLBACK_PASSWORD    "motorguard"  // >= 8 chars

// ---- GPIO map -------------------------------------------------------------
// Deliberately avoids the ESP32 strapping pins (GPIO 0, 2, 12, 15). GPIO 12
// (MTDI) is the dangerous one: held high at reset it selects a 1.8 V flash
// rail and the board will not boot at all.
#define PIN_I2C_SDA             21    // Bus A @ 400 kHz : INA219 + MPU6050
#define PIN_I2C_SCL             22
#define PIN_DS18B20              16    // 1-Wire data — needs a 4.7 kΩ pull-up
                                        // to 3.3V (external-power mode) [OPT-1]
#define PIN_RELAY               25    // relay module IN
#define PIN_BUZZER              26
#define PIN_LED                 27
#define PIN_HALL                33    // A3144 / reed switch, interrupt capable

// Relay drive polarity. VERIFY ON THE BENCH with a multimeter across the
// contacts BEFORE the motor is ever in the circuit.
//   RELAY_LEVEL_CUT = the level that OPENS the power path (motor de-energised)
#define RELAY_LEVEL_CUT         HIGH
#define RELAY_LEVEL_RUN         LOW

// ---- Threshold derivation (multiples/offsets of THIS motor's baseline) -----
#define K_CURRENT               1.75f   // I_thresh    = I_avg      * 1.75
#define K_PERIOD                1.25f   // T_thresh    = T_nominal  * 1.25
#define OFFSET_VIBRATION_G      2.50f   // a_thresh    = a_avg      + 2.5 g
#define OFFSET_TEMPERATURE_C    35.0f   // Temp_thresh = Temp_start + 35.0 C

// ---- Warning tier [OPT-14] ------------------------------------------------
// Advisory band, expressed as a fraction of the derived TRIP threshold. It is
// deliberately a fraction of the trip level rather than an independent number,
// so it can never be configured above the level that actually opens the relay.
// Reporting only — nothing in this block reaches the relay.
#define K_WARN_FRACTION         0.80f   // warn at 80 % of each trip threshold
// Rotation warns when the period has stretched past this fraction of the stall
// period, i.e. the shaft is slowing but has not yet stalled.
#define K_WARN_PERIOD_FRACTION  0.80f

// ---- Rotation stability [OPT-13] ------------------------------------------
#define RPM_VARIATION_WINDOW    8       // shaft periods retained for the CV calc
                                        // (fixed-size, stack/static only — N7)
#define RPM_VARIATION_MIN_N     3       // fewer samples than this -> report 0

// ---- Timing ---------------------------------------------------------------
#define BOOT_BLANKING_MS        500     // ignore motor inrush
#define PASS1_WATCHDOG_MS       10000   // no magnet at all -> fail safe
#define PASS2_WATCHDOG_MS       10000   // calibration never completed
#define TELEMETRY_PERIOD_MS     250
#define DS18B20_CONVERSION_MS   750     // 12-bit conversion time (datasheet);
                                        // two-phase request/read, never delay()
#define HALL_DEBOUNCE_US        3000    // reed-switch bounce guard
#define BLACKBOX_SAMPLE_MS      20      // 100 pts * 20 ms = 2.0 s of history
#define POSTTRIP_SAMPLE_MS      20      // [OPT-15] same cadence as the pre-buffer
                                        //          so the two splice into one trace
#define CUTOFF_VERIFY_DELAY_US  2000    // settle time before reading confirm_mA [BUGFIX-2]

// ---- Sizing ---------------------------------------------------------------
#define BLACKBOX_CAPACITY       100     // instantaneous data points retained
#define POSTTRIP_CAPACITY       50      // [OPT-15] 50 pts * 20 ms = 1.0 s recorded
                                        //          AFTER the contacts are commanded
#define TELEMETRY_QUEUE_LEN     16
#define MAX_SENSOR_FAULTS       5       // consecutive bad reads -> fail safe
#define JSON_BUFFER_BYTES       1536    // [BUGFIX-3] was 1024; BLACKBOX_DUMP
                                         // chunks ran close to that margin
#define BLACKBOX_CHUNK          25      // samples per dump frame

// ---- Sensor configuration -------------------------------------------------
#define I2C_BUS_A_HZ             400000UL
#define MPU_ACCEL_RANGE          MPU6050_RANGE_8_G   // must exceed a_avg + 2.5 g [OPT-2]
#define MPU_FILTER_BW            MPU6050_BAND_94_HZ
#define GRAVITY_MS2              9.80665f
#define DS18B20_TEMP_MIN_C       -55.0f   // sensor's rated span (also excludes the
#define DS18B20_TEMP_MAX_C       125.0f   // -127 DEVICE_DISCONNECTED_C sentinel)
#define CUTOFF_LEAKAGE_THRESH_MA 50.0f    // [BUGFIX-2] confirm_mA below this after a
                                           //            trip means contacts truly opened

// ========================= END USER CONFIGURATION ==========================


// ---------------------------------------------------------------------------
//  TYPES
// ---------------------------------------------------------------------------
enum SysState : uint8_t {
  ST_BOOT = 0,
  ST_WAITING_PASS_1,
  ST_CALIBRATING,
  ST_STEADY_STATE,
  ST_TRIPPED
};

enum PacketType : uint8_t {
  PKT_TELEMETRY = 0,
  PKT_CALIBRATION_LOCKED,
  PKT_EMERGENCY_TRIP
};

enum TripCause : uint8_t {
  CAUSE_NONE = 0,
  CAUSE_OVERCURRENT,
  CAUSE_VIBRATION,
  CAUSE_OVERTEMPERATURE,
  CAUSE_ROTATION_STALL,
  CAUSE_SENSOR_FAILURE,
  CAUSE_CALIBRATION_TIMEOUT
};

// [OPT-14] Warning severity. Strictly a reporting classification — no value in
// this enum has any effect on the relay. WARN_TRIP appears only on a packet
// whose cutoff has ALREADY happened; it describes the event, it does not cause it.
enum WarnLevel : uint8_t {
  WARN_NONE = 0,
  WARN_ALERT,       // raw value crossed K_WARN_FRACTION of a trip threshold
  WARN_TRIP         // the trip threshold itself was crossed; relay already open
};

// [OPT-14] Which channel raised the advisory. Bitfield, because more than one
// can be in the warning band at once and the operator wants to see all of them.
enum WarnFlag : uint8_t {
  WARNF_CURRENT     = 1 << 0,
  WARNF_VIBRATION   = 1 << 1,
  WARNF_TEMPERATURE = 1 << 2,
  WARNF_ROTATION    = 1 << 3
};

// One atomic unit crossing the queue. Never split apart.
struct TelemetryPacket {
  uint32_t seq;             // [OPT-12] monotonic, stamped by Core 1 pre-push
  uint32_t t_ms;
  uint32_t uptime_s;
  float    current_mA;      // window MEAN   | raw trigger value on a trip
  float    vibration_g;     // window RMS    | raw trigger value on a trip
  float    temperature_C;   // window MEAN   | raw trigger value on a trip
  float    rpm;
  float    rpm_cv_pct;      // [OPT-13] shaft-period coefficient of variation, %
  float    confirm_mA;      // post-trip INA219 reading (cutoff verification)
  uint32_t response_us;     // sample instant -> contacts commanded [OPT-11]
  uint16_t loop_hz;         // Core 1 heartbeat; 0 means the loop died
  uint16_t queue_drops;
  uint8_t  type;            // PacketType
  uint8_t  state;           // SysState
  uint8_t  cause;           // TripCause
  uint8_t  relay_open;
  uint8_t  warn_level;      // [OPT-14] WarnLevel — advisory only
  uint8_t  warn_flags;      // [OPT-14] WarnFlag bitfield
};

// Written once by Core 1 at calibration lock, then strictly read-only.
// Core 0 only ever reads it after observing g_calibrated, so no lock is needed.
struct CalibrationSet {
  float    baseline_current_mA;
  float    baseline_vibration_g;
  float    baseline_temperature_C;
  uint32_t nominal_period_ms;
  float    nominal_rpm;

  float    thresh_current_mA;
  float    thresh_vibration_g;
  float    thresh_temperature_C;
  uint32_t thresh_period_ms;
};

struct BlackBoxSample {
  uint32_t t_ms;
  float    current_mA;
  float    vibration_g;
  float    temperature_C;
};

// ---------------------------------------------------------------------------
//  ACCUMULATORS
//  Both follow the same shape: add() every fast-loop pass; value() and reset()
//  executed together, IN THAT ORDER, once per 250 ms window. Reversing those
//  two lines reports zero on every packet forever, and the bug presents as a
//  dead sensor. [I4]
// ---------------------------------------------------------------------------
class MeanAccumulator {
public:
  inline void  add(float v)   { _sum += v; _n++; }
  inline float mean() const   { return _n ? (float)(_sum / _n) : 0.0f; }
  inline void  reset()        { _sum = 0.0; _n = 0; }
  inline uint32_t count() const { return _n; }
private:
  double   _sum = 0.0;
  uint32_t _n   = 0;
};

class RmsAccumulator {
  // TRUE RMS, not a mean. [I2]
  // Vibration is a mechanical oscillation whether the motor is AC or DC. A
  // plain average of a symmetric oscillation cancels toward zero, and a single
  // instantaneous sample can land on a zero crossing of a violent vibration.
  // Squaring before averaging is what makes magnitude survive the window.
public:
  inline void  add(float v)   { _sumSq += (double)v * (double)v; _n++; }
  inline float rms() const    { return _n ? (float)sqrt(_sumSq / _n) : 0.0f; }
  inline void  reset()        { _sumSq = 0.0; _n = 0; }
private:
  double   _sumSq = 0.0;
  uint32_t _n     = 0;
};

// ---------------------------------------------------------------------------
//  ROTATION STABILITY  [OPT-13]
//  A fixed-size ring of the last N measured shaft periods. Reports the
//  coefficient of variation (stddev / mean, as a percent) — a scale-free
//  jitter figure that stays comparable across motors and speeds, unlike a raw
//  stddev in milliseconds.
//
//  Why this exists: the stall check only fires once a single period has
//  stretched past T_nominal * K_PERIOD. A bearing starting to fail, a belt
//  starting to slip, or a load binding intermittently all show up as the
//  period WOBBLING while its mean is still perfectly healthy. That is the
//  predictive-maintenance signal; the stall trip is the emergency one.
//
//  N7: fixed array, no heap, no String, nothing that allocates. The CV is
//  computed only in the 250 ms telemetry block, never in the fault path.
// ---------------------------------------------------------------------------
class PeriodTracker {
public:
  inline void push(uint32_t period_ms) {
    if (period_ms == 0) return;
    _buf[_head] = (float)period_ms;
    _head = (uint8_t)((_head + 1) % RPM_VARIATION_WINDOW);
    if (_n < RPM_VARIATION_WINDOW) _n++;
  }

  // Coefficient of variation of the retained periods, in percent.
  // Returns 0 until there are enough samples for the figure to mean anything.
  inline float cvPercent() const {
    if (_n < RPM_VARIATION_MIN_N) return 0.0f;
    float sum = 0.0f;
    for (uint8_t i = 0; i < _n; i++) sum += _buf[i];
    const float mean = sum / (float)_n;
    if (mean <= 0.0f) return 0.0f;
    float sumSq = 0.0f;
    for (uint8_t i = 0; i < _n; i++) {
      const float d = _buf[i] - mean;
      sumSq += d * d;
    }
    const float sd = sqrtf(sumSq / (float)_n);
    return (sd / mean) * 100.0f;
  }

  inline void reset() { _head = 0; _n = 0; }

private:
  float   _buf[RPM_VARIATION_WINDOW] = {0.0f};
  uint8_t _head = 0;
  uint8_t _n    = 0;
};

// ---------------------------------------------------------------------------
//  BLACK BOX RECORDER  (pre-incident circular buffer)
//  Core 1 is the only writer. On a trip the buffer is FROZEN — Core 1 stops
//  writing permanently — and only then does Core 0 read it. That freeze is
//  what makes a lock-free dump correct, and keeps synchronisation cost out of
//  the real-time path entirely. [OPT-6]
// ---------------------------------------------------------------------------
static BlackBoxSample   g_blackBox[BLACKBOX_CAPACITY];
static volatile uint16_t g_bbHead   = 0;   // next write index
static volatile uint16_t g_bbCount  = 0;   // valid samples, saturates at capacity
static volatile bool     g_bbFrozen = false;
static volatile bool     g_bbDumpPending = false;

static inline void blackBoxPush(uint32_t t, float mA, float g, float c) {
  if (g_bbFrozen) return;                  // never overwrite the incident record
  g_blackBox[g_bbHead] = { t, mA, g, c };
  g_bbHead = (uint16_t)((g_bbHead + 1) % BLACKBOX_CAPACITY);
  if (g_bbCount < BLACKBOX_CAPACITY) g_bbCount++;
}

// ---------------------------------------------------------------------------
//  POST-EVENT BLACK BOX  [OPT-15]
//  A SEPARATE, linear (non-circular) buffer that starts recording the moment
//  the pre-incident buffer freezes. It captures POSTTRIP_CAPACITY samples of
//  what the machine did AFTER the contacts were commanded open, then freezes
//  itself and is never touched again.
//
//  What it proves: `confirm_mA` is a single reading 2 ms after the cutoff. If
//  it comes back clean, that is one instant of evidence. This buffer records
//  the whole decay — current falling to zero and staying there, vibration
//  ringing down as the shaft coasts to a stop. A welded contact, a relay that
//  chatters back closed, or a load that keeps drawing shows up here and cannot
//  hide in a single sample.
//
//  Same freeze handshake as the pre-incident buffer, for the same reason:
//  Core 1 stops writing and only then does Core 0 read, so the dump needs no
//  mutex and the real-time path pays no synchronisation cost. Core 0 waits on
//  g_pbFrozen — it must never dump a buffer Core 1 is still filling.
// ---------------------------------------------------------------------------
static BlackBoxSample    g_postBox[POSTTRIP_CAPACITY];
static volatile uint16_t g_pbCount  = 0;
static volatile bool     g_pbFrozen = false;

static inline void postBoxPush(uint32_t t, float mA, float g, float c) {
  if (g_pbFrozen) return;
  g_postBox[g_pbCount] = { t, mA, g, c };
  g_pbCount++;
  if (g_pbCount >= POSTTRIP_CAPACITY) {
    // Publish every sample write BEFORE the flag Core 0 gates on, so Core 0
    // can never observe g_pbFrozen while a sample store is still in flight.
    __sync_synchronize();
    g_pbFrozen = true;
  }
}

// ---------------------------------------------------------------------------
//  GLOBALS
// ---------------------------------------------------------------------------
Adafruit_INA219    ina219;
Adafruit_MPU6050   mpu;
OneWire            oneWireDS(PIN_DS18B20);
DallasTemperature  ds18b20(&oneWireDS);
WebSocketsServer   webSocket(WS_PORT);

static QueueHandle_t g_qTelemetry = NULL;   // N-slot best-effort stream
static QueueHandle_t g_qTrip      = NULL;   // 1-slot guaranteed mailbox [OPT-5]

static CalibrationSet   g_cal = {0};
static volatile bool    g_calibrated  = false;
static volatile uint8_t g_state       = ST_BOOT;
static volatile uint16_t g_loopHz     = 0;
static volatile uint16_t g_queueDrops = 0;
static volatile bool    g_relayOpen   = false;

// [OPT-12] Outbound packet counter. Written ONLY by Core 1, read by Core 0
// solely to report the last value on HELLO. Stamped onto the packet before the
// queue push, so the number survives the drop that loses the packet — which is
// exactly what makes a gap at the dashboard detectable.
static volatile uint32_t g_txSeq = 0;

// [OPT-13] Last computed shaft-period CV. Written by Core 1 in the telemetry
// block, read by Core 1 in executeTrip() and by Core 0 for the HELLO frame.
// A single 32-bit float; the worst case is a reader seeing the previous
// window's figure, which is harmless — it is a diagnostic, not a threshold.
static volatile float g_rpmCvPct = 0.0f;

// ---- Hall ISR shared state, guarded by a spinlock [OPT-3] -----------------
static portMUX_TYPE      g_hallMux      = portMUX_INITIALIZER_UNLOCKED;
static volatile uint32_t g_hallLastUs   = 0;   // debounce reference
static volatile uint32_t g_hallStampMs  = 0;   // ms timestamp of last valid pass
static volatile uint32_t g_hallCount    = 0;   // monotonic pass counter

void IRAM_ATTR hallISR() {
  uint32_t nowUs = micros();
  portENTER_CRITICAL_ISR(&g_hallMux);
  if ((uint32_t)(nowUs - g_hallLastUs) >= HALL_DEBOUNCE_US) {
    g_hallLastUs  = nowUs;
    g_hallStampMs = nowUs / 1000UL;
    g_hallCount++;
  }
  portEXIT_CRITICAL_ISR(&g_hallMux);
}

// Atomic snapshot of the ISR state. Without the critical section the counter
// and the timestamp can be read from either side of an interrupt and produce a
// rotation period that never happened.
static inline void hallSnapshot(uint32_t* count, uint32_t* stampMs) {
  portENTER_CRITICAL(&g_hallMux);
  *count   = g_hallCount;
  *stampMs = g_hallStampMs;
  portEXIT_CRITICAL(&g_hallMux);
}

static inline void hallReset() {
  portENTER_CRITICAL(&g_hallMux);
  g_hallCount   = 0;
  g_hallStampMs = 0;
  portEXIT_CRITICAL(&g_hallMux);
}

// ---------------------------------------------------------------------------
//  FORWARD DECLARATIONS
//  The Arduino builder's auto-prototype pass does not reliably handle
//  functions taking file-scope enums, so they are declared explicitly.
// ---------------------------------------------------------------------------
void safetyTask(void* pv);
void networkTask(void* pv);
void executeTrip(TripCause cause, uint32_t nowMs, uint32_t sampleUs,
                 float cur_mA, float vib_g, float temp_C, float rpm);
const char* causeToString(uint8_t c);
const char* stateToString(uint8_t s);
const char* typeToString(uint8_t t);

// ===========================================================================
//  SAFETY PRIMITIVES
// ===========================================================================

// [SAFETY-PATH] The only function that opens the power path. It drives pins and
// nothing else: no allocation, no blocking I/O, no queue, no network. It is
// callable from any state, at any time, and cannot fail.
static inline void assertCutoff() {
  digitalWrite(PIN_RELAY,  RELAY_LEVEL_CUT);
  digitalWrite(PIN_BUZZER, HIGH);
  digitalWrite(PIN_LED,    LOW);
  g_relayOpen = true;
}

// [I1] Timeout 0, always, without exception. If Core 0 has stalled mid-WiFi
// reconnect and the queue has filled, this fails and Core 1 walks on. Losing a
// telemetry packet is acceptable. Core 1 waiting on anything is not.
static inline bool queuePush(const TelemetryPacket& p) {
  if (xQueueSend(g_qTelemetry, &p, 0) != pdTRUE) {
    if (g_queueDrops < 0xFFFF) g_queueDrops++;
    return false;
  }
  return true;
}

// [OPT-5] The trip record is too important to lose to a full queue.
// xQueueOverwrite on a length-1 queue never blocks and never fails.
static inline void tripMailboxPush(const TelemetryPacket& p) {
  xQueueOverwrite(g_qTrip, &p);
}

// [OPT-12] Core 1 is the only caller, so a plain increment is atomic enough —
// there is no second writer to race with. Stamp the packet with this BEFORE
// pushing it, never after, and never inside queuePush(): the trip packet goes
// to two destinations and both copies must carry the same number so the
// dashboard's type+t_ms deduplication still collapses them into one event.
static inline uint32_t nextSeq() {
  g_txSeq++;
  return g_txSeq;
}

// [OPT-14] WARNING TIER — advisory classification, evaluated on the same RAW
// per-loop values the trip check uses (never accumulator output; that would
// dilute the excursion exactly as it would for a trip [I3]).
//
// This function returns a bitfield and does nothing else. It touches no GPIO,
// no queue, no state variable. It is called only AFTER the trip decision for
// this pass has already been made and come back clean, so a warning can never
// sit between a fault and its cutoff.
static inline uint8_t evaluateWarnings(float cur_mA, float vib_g, float temp_C,
                                       uint32_t nowMs, uint32_t lastPassMs) {
  uint8_t flags = 0;
  if (cur_mA  >= g_cal.thresh_current_mA     * K_WARN_FRACTION) flags |= WARNF_CURRENT;
  if (vib_g   >= g_cal.thresh_vibration_g    * K_WARN_FRACTION) flags |= WARNF_VIBRATION;
  if (temp_C  >= g_cal.thresh_temperature_C  * K_WARN_FRACTION) flags |= WARNF_TEMPERATURE;
  if (g_cal.thresh_period_ms > 0 && lastPassMs &&
      (float)(uint32_t)(nowMs - lastPassMs) >=
      (float)g_cal.thresh_period_ms * K_WARN_PERIOD_FRACTION)   flags |= WARNF_ROTATION;
  return flags;
}

// [OPT-14] The trip packet reports the warning bit matching its own cause, so
// the dashboard can render escalation on one consistent axis (advisory -> trip)
// instead of two unrelated fields.
static inline uint8_t causeToWarnFlag(uint8_t cause) {
  switch (cause) {
    case CAUSE_OVERCURRENT:     return WARNF_CURRENT;
    case CAUSE_VIBRATION:       return WARNF_VIBRATION;
    case CAUSE_OVERTEMPERATURE: return WARNF_TEMPERATURE;
    case CAUSE_ROTATION_STALL:  return WARNF_ROTATION;
    default:                    return 0;
  }
}

// ===========================================================================
//  CORE 1 — SAFETY & REAL-TIME ENGINE
// ===========================================================================
void safetyTask(void* pv) {
  (void)pv;

  // Task-local state. Nothing here is shared, so nothing here needs a lock.
  MeanAccumulator accCurrent, accTemperature;
  RmsAccumulator  accVibration;                    // [I2]
  MeanAccumulator calCurrent, calVibration;
  PeriodTracker   periodTracker;                   // [OPT-13]

  const uint32_t tBoot   = millis();
  uint32_t tLastTelemetry = tBoot;
  uint32_t tLastTemp      = 0;
  bool     dsConversionPending = false;  // DS18B20 two-phase request/read state
  uint32_t tLastBlackBox  = 0;
  uint32_t tLastPostBox   = 0;      // [OPT-15] post-event capture cadence
  uint32_t tLastHzMark    = tBoot;
  uint32_t loopsThisWindow = 0;

  uint32_t t1 = 0, t2 = 0;
  uint32_t lastPassCount = 0;
  uint32_t lastPassMs    = 0;      // [BUGFIX-1] 0 == "no real pass observed yet"
  uint32_t calEntryMs    = tBoot;

  float rawCurrent_mA   = 0.0f;
  float rawVibration_g  = 0.0f;
  float rawTemperature_C = 0.0f;
  float baselineTemp_C  = 0.0f;
  float rpm             = 0.0f;
  float rpmCv_pct       = 0.0f;    // [OPT-13] recomputed once per telemetry window

  uint8_t sensorFaults  = 0;
  // [OPT-14] Sticky across the 250 ms window: any raw sample that entered the
  // warning band is reported on the next packet even if the instant the packet
  // is built happens to be quiet. Cleared at publish, not at read.
  uint8_t warnSticky    = 0;

  g_state = ST_BOOT;

  for (;;) {
    const uint32_t sampleUs = micros();          // [OPT-11] response-time origin
    const uint32_t nowMs    = millis();

    // ---------------------------------------------------------------------
    // 1. ACQUIRE — tiered by how fast each physical signal actually changes
    // ---------------------------------------------------------------------

    // INA219: DC bus current. Magnitude only; direction is irrelevant to a
    // protection threshold and the H-bridge may reverse the motor.
    float mA = ina219.getCurrent_mA();
    if (isnan(mA) || isinf(mA)) {
      sensorFaults++;
    } else {
      rawCurrent_mA = fabsf(mA);
      if (sensorFaults) sensorFaults--;
    }

    // MPU6050: instantaneous peak shock, expressed in g.
    //   shock = | ‖a‖ / g − 1.0 |
    // Subtracting the 1 g static field this way keeps the metric independent
    // of mounting orientation. Any residual accelerometer bias cancels out,
    // because the threshold is an offset from the measured baseline, not an
    // absolute figure.
    sensors_event_t accel, gyro, mpuTemp;
    if (mpu.getEvent(&accel, &gyro, &mpuTemp)) {
      const float ax = accel.acceleration.x;
      const float ay = accel.acceleration.y;
      const float az = accel.acceleration.z;
      const float magnitude_g = sqrtf(ax * ax + ay * ay + az * az) / GRAVITY_MS2;
      rawVibration_g = fabsf(magnitude_g - 1.0f);
      if (sensorFaults) sensorFaults--;
    } else {
      sensorFaults++;
    }

    // DS18B20: contact probe on the motor casing. Conversion takes ~750 ms at
    // 12-bit — an order of magnitude too slow to block the fast loop for, so
    // this is an explicit two-phase cycle instead of one blocking call:
    // kick off a conversion, then come back DS18B20_CONVERSION_MS later to
    // read it. setWaitForConversion(false) in setup() is what makes
    // requestTemperatures() return immediately rather than blocking for the
    // full conversion itself.
    if (!dsConversionPending) {
      if (tLastTemp == 0 || (uint32_t)(nowMs - tLastTemp) >= DS18B20_CONVERSION_MS) {
        ds18b20.requestTemperatures();
        tLastTemp = nowMs;
        dsConversionPending = true;
      }
    } else if ((uint32_t)(nowMs - tLastTemp) >= DS18B20_CONVERSION_MS) {
      const float t = ds18b20.getTempCByIndex(0);
      if (t > DS18B20_TEMP_MIN_C && t < DS18B20_TEMP_MAX_C) {
        rawTemperature_C = t;
        if (sensorFaults) sensorFaults--;
      } else {
        sensorFaults++;
      }
      dsConversionPending = false;
    }

    // [OPT-8] Sustained I2C failure means the node cannot protect anything.
    // Fail SAFE, not silent.
    if (sensorFaults >= MAX_SENSOR_FAULTS && g_state != ST_TRIPPED) {
      executeTrip(CAUSE_SENSOR_FAILURE, nowMs, sampleUs,
                  rawCurrent_mA, rawVibration_g, rawTemperature_C, rpm);
      continue;
    }

    // ---------------------------------------------------------------------
    // 2. ROTATION — consume the ISR snapshot atomically [OPT-3]
    // ---------------------------------------------------------------------
    uint32_t passCount, passStampMs;
    hallSnapshot(&passCount, &passStampMs);
    const bool newPass = (passCount != lastPassCount);
    if (newPass) {
      lastPassCount = passCount;
      // [BUGFIX-1] lastPassMs is 0 until a REAL pass has been seen, so the
      // very first pass never computes a period against a stale boot-time
      // reference — it only starts timing from here.
      if (lastPassMs && passStampMs > lastPassMs) {
        const uint32_t period = passStampMs - lastPassMs;
        rpm = period ? (60000.0f / (float)period) : 0.0f;
        periodTracker.push(period);        // [OPT-13] jitter history
      }
      lastPassMs = passStampMs;
    }

    // ---------------------------------------------------------------------
    // 3. BLACK BOX — decimated raw history, recorded continuously
    // ---------------------------------------------------------------------
    if ((uint32_t)(nowMs - tLastBlackBox) >= BLACKBOX_SAMPLE_MS) {
      blackBoxPush(nowMs, rawCurrent_mA, rawVibration_g, rawTemperature_C);
      tLastBlackBox = nowMs;
    }

    // ---------------------------------------------------------------------
    // 4. STATE MACHINE
    // ---------------------------------------------------------------------
    switch (g_state) {

      // -- Inrush blanking. A cold motor's starting surge is not a fault. ----
      case ST_BOOT:
        if ((uint32_t)(nowMs - tBoot) >= BOOT_BLANKING_MS) {
          baselineTemp_C = rawTemperature_C;
          hallReset();
          lastPassCount = 0;
          lastPassMs    = 0;      // [BUGFIX-1] was `nowMs`; see rotation block above
          g_state       = ST_WAITING_PASS_1;
        }
        break;

      // -- Wide watchdog. Runs before any threshold exists — that is the point.
      case ST_WAITING_PASS_1:
        if ((uint32_t)(nowMs - tBoot) >= PASS1_WATCHDOG_MS) {
          // No magnet in 10 s: the shaft is not turning, the magnet has come
          // off, or the hall sensor is dead. All three are unsafe.
          executeTrip(CAUSE_SENSOR_FAILURE, nowMs, sampleUs,
                      rawCurrent_mA, rawVibration_g, rawTemperature_C, rpm);
          break;
        }
        if (newPass) {
          t1 = passStampMs;
          calCurrent.reset();
          calVibration.reset();
          calEntryMs = nowMs;
          g_state    = ST_CALIBRATING;
        }
        break;

      // -- Accumulate this motor's own baseline between pass 1 and pass 2. ---
      case ST_CALIBRATING:
        calCurrent.add(rawCurrent_mA);
        calVibration.add(rawVibration_g);

        if ((uint32_t)(nowMs - calEntryMs) >= PASS2_WATCHDOG_MS) {
          executeTrip(CAUSE_CALIBRATION_TIMEOUT, nowMs, sampleUs,
                      rawCurrent_mA, rawVibration_g, rawTemperature_C, rpm);
          break;
        }

        if (newPass) {
          t2 = passStampMs;
          const uint32_t nominalPeriod = (t2 > t1) ? (t2 - t1) : 0;

          g_cal.baseline_current_mA     = calCurrent.mean();
          g_cal.baseline_vibration_g    = calVibration.mean();
          g_cal.baseline_temperature_C  = baselineTemp_C;
          g_cal.nominal_period_ms       = nominalPeriod;
          g_cal.nominal_rpm             = nominalPeriod ? 60000.0f / (float)nominalPeriod : 0.0f;

          // Thresholds are multiples/offsets of THIS motor's measured
          // behaviour — never universal constants.
          g_cal.thresh_current_mA       = g_cal.baseline_current_mA  * K_CURRENT;
          g_cal.thresh_vibration_g      = g_cal.baseline_vibration_g + OFFSET_VIBRATION_G;
          g_cal.thresh_temperature_C    = g_cal.baseline_temperature_C + OFFSET_TEMPERATURE_C;
          g_cal.thresh_period_ms        = (uint32_t)(nominalPeriod * K_PERIOD);

          g_calibrated = true;

          // [OPT-13] Start the jitter window clean at lock: the single
          // pass-1 -> pass-2 period is the nominal reference, not a sample of
          // steady-state variation.
          periodTracker.reset();
          rpmCv_pct = 0.0f;

          TelemetryPacket p = {};
          p.seq           = nextSeq();                         // [OPT-12]
          p.t_ms          = nowMs;
          p.uptime_s      = nowMs / 1000UL;
          p.type          = PKT_CALIBRATION_LOCKED;
          p.state         = ST_STEADY_STATE;
          p.cause         = CAUSE_NONE;
          p.current_mA    = g_cal.baseline_current_mA;
          p.vibration_g   = g_cal.baseline_vibration_g;
          p.temperature_C = g_cal.baseline_temperature_C;
          p.rpm           = g_cal.nominal_rpm;
          p.rpm_cv_pct    = 0.0f;
          p.warn_level    = WARN_NONE;                         // [OPT-14]
          p.warn_flags    = 0;
          p.loop_hz       = g_loopHz;
          p.queue_drops   = g_queueDrops;
          queuePush(p);                                        // [I1]

          warnSticky = 0;
          accCurrent.reset();
          accVibration.reset();
          accTemperature.reset();
          tLastTelemetry = nowMs;

          digitalWrite(PIN_LED, HIGH);
          g_state = ST_STEADY_STATE;
        }
        break;

      // -- Main operating loop ---------------------------------------------
      case ST_STEADY_STATE: {

        // =================================================================
        // [I3] THE SAFETY CHECK.
        // Every comparison below uses the RAW value acquired on THIS pass.
        // The 250 ms accumulators are never consulted here: averaging would
        // dilute a genuine 3 ms spike below threshold and defeat the entire
        // purpose of the fast loop. This block is the reason the node exists.
        // =================================================================
        TripCause cause = CAUSE_NONE;

        if (rawCurrent_mA >= g_cal.thresh_current_mA) {
          cause = CAUSE_OVERCURRENT;
        } else if (rawVibration_g >= g_cal.thresh_vibration_g) {
          cause = CAUSE_VIBRATION;
        } else if (rawTemperature_C >= g_cal.thresh_temperature_C) {
          cause = CAUSE_OVERTEMPERATURE;
        } else if (g_cal.thresh_period_ms > 0 &&
                   (uint32_t)(nowMs - lastPassMs) >= g_cal.thresh_period_ms) {
          // [OPT-4] Elapsed-time stall detection. A jam produces no further
          // magnet edges, so an ISR-driven period check could never fire on
          // the very fault it is meant to catch.
          cause = CAUSE_ROTATION_STALL;
        }

        if (cause != CAUSE_NONE) {
          executeTrip(cause, nowMs, sampleUs,
                      rawCurrent_mA, rawVibration_g, rawTemperature_C, rpm);
          break;
        }

        // =================================================================
        // [OPT-14] WARNING TIER — everything below this line is REPORTING.
        // The trip decision for this pass is already made and came back
        // clean. Nothing from here on can open, hold, or delay the relay;
        // if it ever appears to, that is a bug, not a feature.
        // Raw values, same as the trip check — an average would dilute the
        // excursion out of the warning band just as it would out of the
        // trip band [I3].
        // =================================================================
        warnSticky |= evaluateWarnings(rawCurrent_mA, rawVibration_g,
                                       rawTemperature_C, nowMs, lastPassMs);

        // -----------------------------------------------------------------
        // No violation: accumulate, and publish once per window.
        // -----------------------------------------------------------------
        accCurrent.add(rawCurrent_mA);
        accVibration.add(rawVibration_g);                       // [I2]
        accTemperature.add(rawTemperature_C);

        if ((uint32_t)(nowMs - tLastTelemetry) >= TELEMETRY_PERIOD_MS) {
          // [OPT-13] The CV is computed here, once per 250 ms window — never
          // in the fault path. It is a read over a fixed 8-element array, so
          // its cost is bounded and it allocates nothing [N7].
          rpmCv_pct  = periodTracker.cvPercent();
          g_rpmCvPct = rpmCv_pct;

          TelemetryPacket p = {};
          p.seq         = nextSeq();                            // [OPT-12]
          p.t_ms        = nowMs;
          p.uptime_s    = nowMs / 1000UL;
          p.type        = PKT_TELEMETRY;
          p.state       = ST_STEADY_STATE;
          p.cause       = CAUSE_NONE;
          p.rpm         = rpm;
          p.rpm_cv_pct  = rpmCv_pct;                            // [OPT-13]
          p.loop_hz     = g_loopHz;
          p.queue_drops = g_queueDrops;
          p.relay_open  = 0;

          // [OPT-14] Report the sticky window flags, then clear for the next
          // window — same read-out-first-then-reset discipline as the
          // accumulators [I4]. Clearing before the copy loses every warning.
          p.warn_flags  = warnSticky;
          p.warn_level  = warnSticky ? WARN_ALERT : WARN_NONE;
          warnSticky    = 0;

          // [I4] Read the accumulators out FIRST ...
          p.current_mA    = accCurrent.mean();
          p.vibration_g   = accVibration.rms();                 // RMS, not mean
          p.temperature_C = accTemperature.mean();
          // ... and only THEN reset them.
          accCurrent.reset();
          accVibration.reset();
          accTemperature.reset();

          queuePush(p);                                          // [I1]
          tLastTelemetry = nowMs;
        }
      } break;

      // -- Latched. Recovery requires a power cycle. [OPT-7] ----------------
      case ST_TRIPPED:
        assertCutoff();                       // [SAFETY-PATH] re-assert every pass

        // [OPT-15] POST-EVENT BLACK BOX. For the first POSTTRIP_CAPACITY
        // samples after the trip, Core 1 keeps sampling and recording. The
        // sensors are still alive — the INA219's logic rail bypasses the
        // relay — so this captures the current actually collapsing to zero,
        // which is the evidence that the contacts opened rather than welded.
        //
        // The loop keeps yielding one tick during capture so the 20 ms
        // cadence is achievable; the 50 ms idle sleep resumes once the buffer
        // is full. Nothing here can reopen the relay: assertCutoff() above
        // runs first and unconditionally on every single pass.
        if (!g_pbFrozen) {
          if (tLastPostBox == 0 ||
              (uint32_t)(nowMs - tLastPostBox) >= POSTTRIP_SAMPLE_MS) {
            postBoxPush(nowMs, rawCurrent_mA, rawVibration_g, rawTemperature_C);
            tLastPostBox = nowMs;
          }
          vTaskDelay(1);
        } else {
          vTaskDelay(pdMS_TO_TICKS(50));
        }
        break;
    }

    // ---------------------------------------------------------------------
    // 5. HEARTBEAT — lets the dashboard prove Core 1 is alive, independently
    //    of anything the network is doing.
    // ---------------------------------------------------------------------
    loopsThisWindow++;
    if ((uint32_t)(nowMs - tLastHzMark) >= 1000) {
      g_loopHz        = (uint16_t)loopsThisWindow;
      loopsThisWindow = 0;
      tLastHzMark     = nowMs;
    }

    // Yield exactly one tick so Core 1's IDLE task can run and feed the task
    // watchdog. This is a yield, not a delay: it costs ~1 ms at the default
    // 1000 Hz tick and prevents a WDT panic reboot, which would be far worse
    // than 1 ms of added latency. If the build is configured for a 100 Hz
    // tick this single line costs 10 ms — watch the reported loop_hz.
    vTaskDelay(1);
  }
}

// [SAFETY-PATH][I5] Trip sequence. The ORDER of the statements is the design.
void executeTrip(TripCause cause, uint32_t nowMs, uint32_t sampleUs,
                 float cur_mA, float vib_g, float temp_C, float rpm) {

  assertCutoff();          // <-- FIRST, unconditionally. Physical cutoff has
                           //     already happened by the time any queue or
                           //     network statement below is even reached. If
                           //     the queue is full and WiFi is dead, power is
                           //     still off.

  const uint32_t response_us = (uint32_t)(micros() - sampleUs);   // [OPT-11]

  g_bbFrozen = true;       // [OPT-6] freeze the incident record
  g_state    = ST_TRIPPED;

  // Independent verification of the cutoff. The INA219's logic rail is wired
  // straight to the ESP32's 3.3 V — NOT through the relay — so the sensor
  // survives the trip and can be asked whether current is still flowing.
  // A non-zero reading here means welded contacts: the machine is still live.
  delayMicroseconds(CUTOFF_VERIFY_DELAY_US);
  float confirm = ina219.getCurrent_mA();
  if (isnan(confirm) || isinf(confirm)) confirm = -1.0f;
  else confirm = fabsf(confirm);

  TelemetryPacket p = {};
  // [OPT-12] One sequence number, stamped once, carried by BOTH the mailbox
  // copy and the telemetry-stream copy. Two numbers here would look like two
  // separate events to a dashboard deduplicating on type + t_ms.
  p.seq           = nextSeq();
  p.t_ms          = nowMs;
  p.uptime_s      = nowMs / 1000UL;
  p.type          = PKT_EMERGENCY_TRIP;
  p.state         = ST_TRIPPED;
  p.cause         = (uint8_t)cause;
  p.current_mA    = cur_mA;        // the RAW values that caused the trip,
  p.vibration_g   = vib_g;         // never the window averages
  p.temperature_C = temp_C;
  p.rpm           = rpm;
  p.rpm_cv_pct    = g_rpmCvPct;    // [OPT-13] last full window; how unstable
                                   //          rotation was going into the trip
  p.confirm_mA    = confirm;
  p.response_us   = response_us;
  p.loop_hz       = g_loopHz;
  p.queue_drops   = g_queueDrops;
  p.relay_open    = 1;

  // [OPT-14] Escalation reported on the same axis as the advisories. This is a
  // description of an event that has already happened — the contacts were
  // commanded open at the top of this function.
  p.warn_level    = WARN_TRIP;
  p.warn_flags    = causeToWarnFlag((uint8_t)cause);

  tripMailboxPush(p);      // never blocks, never fails
  queuePush(p);            // [I1] best-effort duplicate on the normal stream
  g_bbDumpPending = true;
}

// ===========================================================================
//  CORE 0 — NETWORK TASK  (strictly complementary; permitted to fail freely)
// ===========================================================================
const char* causeToString(uint8_t c) {
  switch (c) {
    case CAUSE_OVERCURRENT:        return "OVERCURRENT";
    case CAUSE_VIBRATION:          return "VIBRATION";
    case CAUSE_OVERTEMPERATURE:    return "OVERTEMPERATURE";
    case CAUSE_ROTATION_STALL:     return "ROTATION_STALL";
    case CAUSE_SENSOR_FAILURE:     return "SENSOR_FAILURE";
    case CAUSE_CALIBRATION_TIMEOUT:return "CALIBRATION_TIMEOUT";
    default:                       return "NONE";
  }
}

const char* stateToString(uint8_t s) {
  switch (s) {
    case ST_BOOT:            return "BOOT";
    case ST_WAITING_PASS_1:  return "WAITING_PASS_1";
    case ST_CALIBRATING:     return "CALIBRATING";
    case ST_STEADY_STATE:    return "STEADY_STATE";
    case ST_TRIPPED:         return "TRIPPED";
    default:                 return "UNKNOWN";
  }
}

// [OPT-14] Warning tier, rendered for the dashboard. The web layer decides how
// to present an ALERT (banner, colour, notification); the firmware only states
// what it saw. No level here implies any relay action.
const char* warnLevelToString(uint8_t w) {
  switch (w) {
    case WARN_ALERT: return "ALERT";
    case WARN_TRIP:  return "TRIP";
    default:         return "NONE";
  }
}

// [OPT-14] Expand the bitfield into named channels so the dashboard never has
// to know the bit positions.
static void warnFlagsToJson(JsonArray arr, uint8_t flags) {
  if (flags & WARNF_CURRENT)     arr.add("CURRENT");
  if (flags & WARNF_VIBRATION)   arr.add("VIBRATION");
  if (flags & WARNF_TEMPERATURE) arr.add("TEMPERATURE");
  if (flags & WARNF_ROTATION)    arr.add("ROTATION");
}

const char* typeToString(uint8_t t) {
  switch (t) {
    case PKT_CALIBRATION_LOCKED: return "CALIBRATION_LOCKED";
    case PKT_EMERGENCY_TRIP:     return "EMERGENCY_TRIP";
    default:                     return "TELEMETRY";
  }
}

// [OPT-10] Serialise into a static buffer. String concatenation in a
// long-running network task fragments the heap and eventually fails to
// allocate at the worst possible moment.
static char g_jsonBuffer[JSON_BUFFER_BYTES];

static void broadcastPacket(const TelemetryPacket& p) {
  JsonDocument doc;

  doc["node"]     = NODE_ID;
  doc["fw"]       = FIRMWARE_VERSION;
  doc["type"]     = typeToString(p.type);
  doc["seq"]      = p.seq;          // [OPT-12] monotonic; a gap means a lost packet
  doc["t_ms"]     = p.t_ms;
  doc["uptime_s"] = p.uptime_s;
  doc["state"]    = stateToString(p.state);
  doc["loop_hz"]  = p.loop_hz;
  doc["relay_open"] = (bool)p.relay_open;

  // [OPT-14] Advisory tier travels on every packet type, so the dashboard has
  // one field to watch rather than a special case per packet.
  JsonObject w = doc["warning"].to<JsonObject>();
  w["level"] = warnLevelToString(p.warn_level);
  warnFlagsToJson(w["channels"].to<JsonArray>(), p.warn_flags);
  w["k_fraction"] = K_WARN_FRACTION;

  if (p.type == PKT_TELEMETRY) {
    JsonObject m = doc["metrics"].to<JsonObject>();
    m["current_mA"]    = p.current_mA;      // window MEAN
    m["vib_rms_g"]     = p.vibration_g;     // window RMS
    m["temperature_c"] = p.temperature_C;   // window MEAN
    m["rpm"]           = p.rpm;
    m["rpm_cv_pct"]    = p.rpm_cv_pct;      // [OPT-13] shaft-period jitter, %
    doc["queue_drops"] = p.queue_drops;

  } else if (p.type == PKT_CALIBRATION_LOCKED) {
    JsonObject b = doc["baseline"].to<JsonObject>();
    b["current_mA"]    = g_cal.baseline_current_mA;
    b["vib_g"]         = g_cal.baseline_vibration_g;
    b["temperature_c"] = g_cal.baseline_temperature_C;
    b["period_ms"]     = g_cal.nominal_period_ms;
    b["rpm"]           = g_cal.nominal_rpm;

    JsonObject th = doc["thresholds"].to<JsonObject>();
    th["current_mA"]    = g_cal.thresh_current_mA;
    th["vib_g"]         = g_cal.thresh_vibration_g;
    th["temperature_c"] = g_cal.thresh_temperature_C;
    th["period_ms"]     = g_cal.thresh_period_ms;

    // [OPT-14] The advisory band, published once at lock so the dashboard can
    // draw the warning line on its gauges without recomputing it per packet.
    JsonObject wt = doc["warn_thresholds"].to<JsonObject>();
    wt["current_mA"]    = g_cal.thresh_current_mA    * K_WARN_FRACTION;
    wt["vib_g"]         = g_cal.thresh_vibration_g   * K_WARN_FRACTION;
    wt["temperature_c"] = g_cal.thresh_temperature_C * K_WARN_FRACTION;
    wt["period_ms"]     = (uint32_t)(g_cal.thresh_period_ms * K_WARN_PERIOD_FRACTION);

    JsonObject k = doc["factors"].to<JsonObject>();
    k["k_current"]   = K_CURRENT;
    k["k_period"]    = K_PERIOD;
    k["offset_vib_g"]= OFFSET_VIBRATION_G;
    k["offset_temp_c"]= OFFSET_TEMPERATURE_C;

  } else { // PKT_EMERGENCY_TRIP
    doc["cause"] = causeToString(p.cause);

    JsonObject tr = doc["trigger"].to<JsonObject>();
    tr["current_mA"]    = p.current_mA;      // RAW instantaneous, not averaged
    tr["vib_g"]         = p.vibration_g;
    tr["temperature_c"] = p.temperature_C;
    tr["rpm"]           = p.rpm;
    tr["rpm_cv_pct"]    = p.rpm_cv_pct;      // [OPT-13] jitter entering the trip

    JsonObject th = doc["thresholds"].to<JsonObject>();
    th["current_mA"]    = g_cal.thresh_current_mA;
    th["vib_g"]         = g_cal.thresh_vibration_g;
    th["temperature_c"] = g_cal.thresh_temperature_C;
    th["period_ms"]     = g_cal.thresh_period_ms;

    doc["response_us"]  = p.response_us;     // measured, not claimed
    doc["confirm_mA"]   = p.confirm_mA;      // -1 = sensor unreadable
    doc["cutoff_verified"] = (p.confirm_mA >= 0.0f && p.confirm_mA < CUTOFF_LEAKAGE_THRESH_MA); // [BUGFIX-2]
    // [OPT-15] Tells the dashboard a POSTTRIP_DUMP is coming and how much of it
    // to expect, so a missing dump is visibly missing rather than ambiguous.
    doc["post_capture_ms"] = (uint32_t)POSTTRIP_CAPACITY * POSTTRIP_SAMPLE_MS;
  }

  const size_t n = serializeJson(doc, g_jsonBuffer, sizeof(g_jsonBuffer));
  webSocket.broadcastTXT(g_jsonBuffer, n);
}

// Dump the frozen pre-incident history. Correct without a mutex only because
// Core 1 has already stopped writing (g_bbFrozen). Chunked so no single
// document is large enough to fragment the heap. [OPT-6]
static void broadcastBlackBox() {
  const uint16_t count = g_bbCount;
  if (count == 0) return;
  const uint16_t start = (uint16_t)((g_bbHead + BLACKBOX_CAPACITY - count) % BLACKBOX_CAPACITY);
  const uint16_t chunks = (uint16_t)((count + BLACKBOX_CHUNK - 1) / BLACKBOX_CHUNK);

  for (uint16_t off = 0, idx = 0; off < count; off += BLACKBOX_CHUNK, idx++) {
    const uint16_t n = (uint16_t)((count - off < BLACKBOX_CHUNK) ? (count - off) : BLACKBOX_CHUNK);

    JsonDocument doc;
    doc["node"]    = NODE_ID;
    doc["type"]    = "BLACKBOX_DUMP";
    doc["chunk"]   = idx;
    doc["chunks"]  = chunks;
    doc["interval_ms"] = BLACKBOX_SAMPLE_MS;
    JsonArray cols = doc["columns"].to<JsonArray>();
    cols.add("t_ms"); cols.add("current_mA"); cols.add("vib_g"); cols.add("temperature_c");

    JsonArray rows = doc["samples"].to<JsonArray>();
    for (uint16_t i = 0; i < n; i++) {
      const BlackBoxSample& s = g_blackBox[(start + off + i) % BLACKBOX_CAPACITY];
      JsonArray r = rows.add<JsonArray>();
      r.add(s.t_ms);
      r.add(s.current_mA);
      r.add(s.vibration_g);
      r.add(s.temperature_C);
    }

    const size_t len = serializeJson(doc, g_jsonBuffer, sizeof(g_jsonBuffer));
    webSocket.broadcastTXT(g_jsonBuffer, len);
    vTaskDelay(pdMS_TO_TICKS(10));       // let the TCP stack drain between frames
  }
}

// [OPT-15] Dump the post-event buffer. Callable ONLY once g_pbFrozen is true —
// Core 1 has finished writing by then, which is what makes this lock-free read
// correct, exactly as with the pre-incident buffer. The buffer is linear, not
// circular: it fills once and stops, so index 0 is the first sample after the
// contacts were commanded open.
static void broadcastPostBox() {
  const uint16_t count = g_pbCount;
  if (count == 0) return;
  const uint16_t chunks = (uint16_t)((count + BLACKBOX_CHUNK - 1) / BLACKBOX_CHUNK);

  for (uint16_t off = 0, idx = 0; off < count; off += BLACKBOX_CHUNK, idx++) {
    const uint16_t n = (uint16_t)((count - off < BLACKBOX_CHUNK) ? (count - off) : BLACKBOX_CHUNK);

    JsonDocument doc;
    doc["node"]        = NODE_ID;
    doc["type"]        = "POSTTRIP_DUMP";
    doc["chunk"]       = idx;
    doc["chunks"]      = chunks;
    doc["interval_ms"] = POSTTRIP_SAMPLE_MS;
    JsonArray cols = doc["columns"].to<JsonArray>();
    cols.add("t_ms"); cols.add("current_mA"); cols.add("vib_g"); cols.add("temperature_c");

    JsonArray rows = doc["samples"].to<JsonArray>();
    for (uint16_t i = 0; i < n; i++) {
      const BlackBoxSample& s = g_postBox[off + i];
      JsonArray r = rows.add<JsonArray>();
      r.add(s.t_ms);
      r.add(s.current_mA);
      r.add(s.vibration_g);
      r.add(s.temperature_C);
    }

    const size_t len = serializeJson(doc, g_jsonBuffer, sizeof(g_jsonBuffer));
    webSocket.broadcastTXT(g_jsonBuffer, len);
    vTaskDelay(pdMS_TO_TICKS(10));       // let the TCP stack drain between frames
  }
}

void onWebSocketEvent(uint8_t clientNum, WStype_t type, uint8_t* payload, size_t length) {
  (void)payload; (void)length;
  switch (type) {
    case WStype_CONNECTED: {
      // Bring a newly-connected dashboard up to date immediately. This is a
      // Core 0 courtesy and has no effect whatsoever on Core 1.
      JsonDocument doc;
      doc["node"]  = NODE_ID;
      doc["fw"]    = FIRMWARE_VERSION;
      doc["type"]  = "HELLO";
      doc["state"] = stateToString(g_state);
      doc["calibrated"] = (bool)g_calibrated;
      doc["relay_open"] = (bool)g_relayOpen;
      doc["loop_hz"]    = g_loopHz;
      // [OPT-12] A client joining mid-run learns where the sequence is now, so
      // its first observed packet is not mistaken for a gap.
      doc["seq"]        = g_txSeq;
      doc["rpm_cv_pct"] = g_rpmCvPct;              // [OPT-13]
      if (g_calibrated) {
        JsonObject th = doc["thresholds"].to<JsonObject>();
        th["current_mA"]    = g_cal.thresh_current_mA;
        th["vib_g"]         = g_cal.thresh_vibration_g;
        th["temperature_c"] = g_cal.thresh_temperature_C;
        th["period_ms"]     = g_cal.thresh_period_ms;

        // [OPT-14] Advisory band, so a late-joining dashboard can draw the
        // warning line immediately instead of waiting for the next lock.
        JsonObject wt = doc["warn_thresholds"].to<JsonObject>();
        wt["current_mA"]    = g_cal.thresh_current_mA    * K_WARN_FRACTION;
        wt["vib_g"]         = g_cal.thresh_vibration_g   * K_WARN_FRACTION;
        wt["temperature_c"] = g_cal.thresh_temperature_C * K_WARN_FRACTION;
        wt["period_ms"]     = (uint32_t)(g_cal.thresh_period_ms * K_WARN_PERIOD_FRACTION);
      }
      const size_t n = serializeJson(doc, g_jsonBuffer, sizeof(g_jsonBuffer));
      webSocket.sendTXT(clientNum, g_jsonBuffer, n);
      break;
    }
    default:
      // Inbound messages are deliberately ignored. There is no remote command
      // surface: nothing off-device may influence the relay, by design.
      break;
  }
}

void networkTask(void* pv) {
  (void)pv;

  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);                    // latency over power on a mains node
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  const uint32_t tStart = millis();
  while (WiFi.status() != WL_CONNECTED &&
         (uint32_t)(millis() - tStart) < WIFI_CONNECT_TIMEOUT_MS) {
    vTaskDelay(pdMS_TO_TICKS(250));
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print(F("[NET] STA connected, dashboard at ws://"));
    Serial.print(WiFi.localIP());
    Serial.printf(":%d\n", WS_PORT);
  } else {
    // [OPT-9] No router, no problem. The node hosts its own network so the
    // demo works on a bare table. Core 1 never knew any of this happened.
    WiFi.mode(WIFI_AP);
    WiFi.softAP(AP_FALLBACK_SSID, AP_FALLBACK_PASSWORD);
    Serial.print(F("[NET] STA failed; SoftAP up, dashboard at ws://"));
    Serial.print(WiFi.softAPIP());
    Serial.printf(":%d\n", WS_PORT);
  }

  webSocket.begin();
  webSocket.onEvent(onWebSocketEvent);

  TelemetryPacket p;
  bool blackBoxSent = false;
  bool postBoxSent  = false;      // [OPT-15]

  for (;;) {
    webSocket.loop();

    // The trip mailbox is drained FIRST and unconditionally, so a trip can
    // never sit behind a backlog of routine telemetry.
    if (xQueueReceive(g_qTrip, &p, 0) == pdTRUE) {
      broadcastPacket(p);
    }

    if (g_bbDumpPending && !blackBoxSent) {
      broadcastBlackBox();
      blackBoxSent = true;
    }

    // [OPT-15] The post-event record goes out only after Core 1 has frozen it.
    // Waiting on g_pbFrozen is the whole handshake: read a buffer still being
    // written and the dump is torn. Core 0 simply keeps looping until then —
    // it never blocks Core 1 and never asks it for anything.
    if (blackBoxSent && !postBoxSent && g_pbFrozen) {
      broadcastPostBox();
      postBoxSent = true;
    }

    // Core 0 SLEEPS here — it is not polling on a timer. It wakes the instant
    // a packet is queued and consumes no CPU while blocked. The 10 ms ceiling
    // exists solely so webSocket.loop() keeps getting serviced during quiet
    // periods; it is the one deliberate deviation from an unbounded block.
    if (xQueueReceive(g_qTelemetry, &p, pdMS_TO_TICKS(10)) == pdTRUE) {
      broadcastPacket(p);
      // With no client connected, broadcastTXT is a no-op and the packet is
      // simply discarded. Core 1 does not know and must never be made to care.
    }
  }
}

// ===========================================================================
//  SETUP
// ===========================================================================
void setup() {
  // [SAFETY-PATH] Outputs are defined before anything that can fail runs.
  // NOTE: ESP32 GPIOs are high-impedance from power-on until this line
  // executes, and again during a brownout dip. Fit a 10 kΩ pull-up from the
  // relay IN pin to the module's logic rail so the line idles at
  // RELAY_LEVEL_CUT whenever the ESP32 is not actively driving it.
  pinMode(PIN_RELAY, OUTPUT);
  digitalWrite(PIN_RELAY, RELAY_LEVEL_RUN);   // belt must run to self-calibrate
  pinMode(PIN_BUZZER, OUTPUT); digitalWrite(PIN_BUZZER, LOW);
  pinMode(PIN_LED,    OUTPUT); digitalWrite(PIN_LED,    LOW);

  Serial.begin(115200);
  delay(50);
  Serial.println();
  Serial.println(F("=== MOTOR GUARD " FIRMWARE_VERSION " / " NODE_ID " ==="));

  // Bus A: the loop-critical I2C sensors, at full speed. DS18B20 is 1-Wire on
  // its own GPIO [OPT-1] — no second I2C bus needed for it at all.
  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  Wire.setClock(I2C_BUS_A_HZ);

  bool ok = true;
  if (!ina219.begin(&Wire))                       { Serial.println(F("[FAIL] INA219"));   ok = false; }
  if (!mpu.begin(MPU6050_I2CADDR_DEFAULT, &Wire)) { Serial.println(F("[FAIL] MPU6050"));  ok = false; }
  ds18b20.begin();
  if (ds18b20.getDeviceCount() == 0)              { Serial.println(F("[FAIL] DS18B20")); ok = false; }

  if (!ok) {
    // A sensor that never initialised cannot protect anything. Fail safe and
    // stay failed — do not run the motor unsupervised.
    Serial.println(F("[FATAL] Sensor init failed. Holding cutoff."));
    assertCutoff();
    for (;;) {
      digitalWrite(PIN_LED, !digitalRead(PIN_LED));
      delay(200);
    }
  }

  ina219.setCalibration_32V_2A();      // ~3.2 A ceiling with the stock 0.1 Ω shunt
  mpu.setAccelerometerRange(MPU_ACCEL_RANGE);   // [OPT-2]
  mpu.setGyroRange(MPU6050_RANGE_500_DEG);
  mpu.setFilterBandwidth(MPU_FILTER_BW);
  ds18b20.setWaitForConversion(false);  // non-blocking — see the two-phase read in safetyTask
  ds18b20.setResolution(12);            // explicit, not the library default: fixes the
                                        // conversion time DS18B20_CONVERSION_MS assumes

  pinMode(PIN_HALL, INPUT_PULLUP);     // A3144 is open-collector
  attachInterrupt(digitalPinToInterrupt(PIN_HALL), hallISR, FALLING);

  g_qTelemetry = xQueueCreate(TELEMETRY_QUEUE_LEN, sizeof(TelemetryPacket));
  g_qTrip      = xQueueCreate(1, sizeof(TelemetryPacket));
  if (!g_qTelemetry || !g_qTrip) {
    Serial.println(F("[FATAL] Queue allocation failed. Holding cutoff."));
    assertCutoff();
    for (;;) delay(1000);
  }

  // Core 1: real-time. Higher priority, dedicated core, nothing else on it.
  xTaskCreatePinnedToCore(safetyTask,  "safety",   8192, NULL, 3, NULL, 1);
  // Core 0: network. Shares the core with the ESP32's own WiFi stack tasks,
  // which is precisely why it is not allowed anywhere near the relay.
  xTaskCreatePinnedToCore(networkTask, "network", 12288, NULL, 1, NULL, 0);

  Serial.println(F("[BOOT] Tasks pinned. Core 1 has the motor."));
}

void loop() {
  // Arduino's loopTask is pinned to Core 1 and would compete with safetyTask
  // for the core that must never share. Delete it outright.
  vTaskDelete(NULL);
}
