# ConveyorPulse — Firmware

Scope: everything under `firmware/`. Root `CLAUDE.md` owns the architecture overview,
the telemetry contract, and the shared glossary. This file owns how firmware code is
written, reviewed, and flashed.

Read the **Non-negotiables** section before changing any file in this directory.

---

#ignore this text

## Target and toolchain

| | |
|---|---|
| Board | ESP32 DevKit V1 (30-pin), dual-core Xtensa LX6 |
| FQBN | `esp32:esp32:esp32doit-devkit-v1` |
| Framework | Arduino-ESP32 core 2.0.x |
| Main sketch | `firmware/motor_guard/motor_guard.ino` |
| Serial | 115200 baud |

FreeRTOS tick rate is assumed to be **1000 Hz**. `safetyTask` yields with
`vTaskDelay(1)`, which costs ~1 ms at 1000 Hz and ~10 ms at 100 Hz. A build
configured at 100 Hz silently collapses the loop rate from ~500 Hz to ~90 Hz.
The `loop_hz` field in telemetry is how you detect this — check it after any
core or board-package upgrade.

### Build and flash

```bash
# from firmware/
arduino-cli compile --fqbn esp32:esp32:esp32doit-devkit-v1 motor_guard
arduino-cli upload  --fqbn esp32:esp32:esp32doit-devkit-v1 -p /dev/ttyUSB0 motor_guard
arduino-cli monitor -p /dev/ttyUSB0 -c baudrate=115200
```

### Library pins

Pin exact versions in `firmware/libraries.txt`. Do not float these — Adafruit
sensor libraries have changed `begin()` signatures between majors, and
ArduinoJson v6 → v7 changed the document API entirely.

| Library | Version | Notes |
|---|---|---|
| Adafruit INA219 | 1.2.x | `begin(TwoWire*)` |
| Adafruit MPU6050 | 2.2.x | `begin(addr, TwoWire*)`; `getEvent()` returns `bool` |
| Adafruit Unified Sensor | 1.1.x | transitive |
| OneWire (Paul Stoffregen) | 2.3.x | 1-Wire bus protocol for DS18B20 |
| DallasTemperature (milesburton) | 3.9.x | `getTempCByIndex()`; call `setWaitForConversion(false)` — the default blocks for the full ~750ms conversion |
| WebSockets (Markus Sattler) | 2.4.x | `WebSocketsServer` |
| ArduinoJson | 7.x | `JsonDocument`, `doc["k"].to<JsonObject>()` |

---

## Non-negotiables

These are not style preferences. Each one exists because violating it produces a
failure that is silent on the bench and dangerous in operation. If a change
requires breaking one of these, stop and raise it rather than working around it.

**N1 — The trip decision is local to Core 1, always.**
`safetyTask` must reach its cutoff decision using only local state and sensor
reads. It may never depend on Core 0, WiFi, the WebSocket server, a connected
client, or the backend — *not even to log the event*. New features attach to
Core 0 as complementary, non-blocking signals. Nothing gets inserted into
Core 1's path.

**N2 — Relay first, then everything else.**
In `executeTrip()`, `assertCutoff()` is the first statement. Physical cutoff must
have already happened before any queue push, serialisation, or network call is
reached. Never reorder these. Never add a statement above `assertCutoff()`.

**N3 — `xQueueSend` from Core 1 uses timeout 0.**
Non-negotiable. A blocking send stalls the real-time loop when Core 0 is wedged
mid-reconnect and the queue is full. Dropping a telemetry packet is acceptable;
Core 1 waiting on anything is not. All Core 1 sends go through `queuePush()` —
do not call `xQueueSend` directly.

**N4 — Fault checks use raw per-loop values, never accumulator output.**
The 250 ms accumulators exist only for telemetry. Averaging a 3 ms current spike
across a 250 ms window dilutes it below threshold and defeats the entire design.
If you see an accumulator referenced anywhere inside the fault-evaluation block,
that is a bug.

**N5 — Vibration telemetry is RMS, not mean.**
Vibration is an oscillation regardless of the motor being DC. A plain average
cancels toward zero. `RmsAccumulator`, always. This has been accidentally
regressed once already when the current-sensing path was simplified for DC —
guard it.

**N6 — Accumulators: read out first, then reset.**
`value()` then `reset()`, in that order, in the same block. Reversing the two
lines reports zero on every packet forever, and the bug presents as a dead sensor.

**N7 — Core 1 does no dynamic allocation.**
No `String`, no `new`, no `malloc`, no `std::vector`, nothing that can touch the
heap inside `safetyTask` or anything it calls. Fixed-size structs and stack
locals only. Heap allocation has unbounded worst-case latency.

**N8 — No remote command surface.**
Inbound WebSocket messages are ignored by design. Nothing off-device may
influence the relay. Do not add a remote reset, a remote threshold override, or
a remote arm/disarm. If someone asks for one, the answer is a physical button
wired to Core 1, not a network message.

---

## Task and core layout

| Task | Core | Priority | Stack | Role |
|---|---|---|---|---|
| `safetyTask` | 1 | 3 | 8192 | Hard real-time. Owns the relay. |
| `networkTask` | 0 | 1 | 12288 | WiFi + WebSocket server. Best-effort. |
| Arduino `loopTask` | — | — | — | Deleted in `loop()` via `vTaskDelete(NULL)` |

Core 1 and Core 0 are physically separate cores executing simultaneously. There
is no scheduler interleaving between them — FreeRTOS only time-slices tasks
sharing a core. Core 0 shares with the ESP32's internal WiFi stack tasks, which
is exactly why it is not allowed near the relay.

Do not pin anything else to Core 1.

### Inter-core communication

Two queues, both created in `setup()`:

- `g_qTelemetry` — 16 slots of `TelemetryPacket`. Best-effort. Overflow increments
  `g_queueDrops` and is reported on the wire.
- `g_qTrip` — 1 slot, written with `xQueueOverwrite`. Never blocks, never fails.
  The trip record is too important to lose to a full queue. Core 0 drains this
  **first and unconditionally**, before touching the telemetry queue.

`TelemetryPacket` is one atomic unit — current, vibration, temperature, rpm and
metadata travel together. Never split a reading across two messages.

Every packet carries a monotonic `seq`, stamped by Core 1 **before** the queue
push. The stamp staying ahead of the drop is the point: it makes a gap at the
dashboard mean "a packet was lost" rather than "nothing was sent". A gap with
`queue_drops` rising means Core 0 could not keep up; a gap with `queue_drops`
flat means the link lost it. The trip packet is stamped once and that same
number goes to both the mailbox and the telemetry queue — two numbers would
break the dashboard's `type` + `t_ms` deduplication. Stamp with `nextSeq()` at
the packet fill site, never inside `queuePush()`.

---

## State machine

```
ST_BOOT ──500ms blanking──► ST_WAITING_PASS_1 ──pass 1──► ST_CALIBRATING
                                    │                            │
                              10s watchdog                    pass 2
                                    ▼                            ▼
                              ST_TRIPPED ◄──any fault──── ST_STEADY_STATE
```

`ST_TRIPPED` is **terminal**. Recovery requires a power cycle. Auto-reclosing
onto an unknown fault destroys equipment; every real motor protection relay
latches for the same reason. Do not add a transition out of `ST_TRIPPED`.

Fail-safe paths that trip *before* any threshold exists — these are deliberate:

- No magnet within 10 s of boot → `SENSOR_FAILURE`
- Second magnet pass never arrives → `CALIBRATION_TIMEOUT`
- `MAX_SENSOR_FAULTS` consecutive bad I2C reads → `SENSOR_FAILURE`
- Sensor `begin()` fails in `setup()` → cutoff held, LED blinks, no motor

---

## Threshold derivation

Thresholds are **derived from this motor's measured baseline at boot**, never
hardcoded. Do not introduce absolute constants for any trip level.

| Threshold | Formula | Config symbol |
|---|---|---|
| Current | `I_avg × 1.75` | `K_CURRENT` |
| Rotation period | `T_nominal × 1.25` | `K_PERIOD` |
| Vibration | `a_avg + 2.5 g` | `OFFSET_VIBRATION_G` |
| Temperature | `Temp_start + 35 °C` | `OFFSET_TEMPERATURE_C` |
| Belt force (v2.3.0) | `F_avg × 1.75` | `K_BELT_FORCE` |
| Thermal resistance (v2.3.0) | `R_th_avg × 2.60` | `K_THERMAL_RESISTANCE` |
| Vibration residual (v2.3.0) | fixed offset, `1.75 g` | `OFFSET_VIB_RESIDUAL_TRIP_G` |
| Belt elongation (v2.3.0) | fixed `%` of baseline gap, `8.0%` | `BELT_ELONGATION_TRIP_PCT` |

The last two are deliberately fixed offsets/percentages rather than multiples
of a per-motor baseline: a residual and a percent-growth are already
normalized quantities (a delta and a ratio, respectively), so multiplying them
by a further per-motor factor would compound two unrelated scales. This
mirrors `OFFSET_VIBRATION_G`/`OFFSET_TEMPERATURE_C` above, which are the same
kind of fixed-offset threshold for the same reason.

**Thermal resistance is not derived at calibration lock like the other four.**
The pass-1/pass-2 window is ~one shaft revolution; thermal time constants are
minutes, so the motor has not heat-soaked by the time that window closes. Its
baseline instead comes from a second, independent warm-up window
(`THERMAL_BASELINE_WINDOW_MS`) that runs quietly inside `ST_STEADY_STATE`,
gated by its own flag (`g_thermalBaselineLocked`) rather than `g_calibrated`.
Before that flag flips, `BEARING_DEGRADATION` cannot trip or warn — this is the
same "not ready yet" posture the rest of the node takes before calibration,
just on a later timer. See `OPT-17` in `motor_guard.ino`.

**Belt elongation shares the existing single hall sensor** with a second
passive magnet on the belt — no new GPIO. See `OPT-19` in `motor_guard.ino` for
the parity-based classification that keeps this from corrupting rpm/stall/
calibration, and the bench-test requirement that both magnets be mounted
before flashing (with only one magnet present, rpm/stall timing silently
degrades to ~half its designed responsiveness).

**Warning tier.** Advisory levels are a *fraction of the derived trip
threshold* (`K_WARN_FRACTION`, `K_WARN_PERIOD_FRACTION`), never independent
numbers — expressed this way a warning level can never be configured above the
level that actually opens the relay. The warning tier is a reporting path only:
it is evaluated in `evaluateWarnings()` **after** the trip decision for that
pass has already been made, it touches no GPIO and no state, and nothing in it
may ever reach the relay. It uses raw per-loop values like the trip check (N4),
latched sticky across the telemetry window so a brief excursion between packets
is not lost, and cleared only after being read out into the packet (N6).

Baselines accumulate between magnet pass 1 and pass 2. `g_cal` is written once at
lock and is read-only thereafter; Core 0 reads it only after observing
`g_calibrated`, so no lock is required. Preserve that write-once discipline.

**Range constraint:** `MPU_ACCEL_RANGE` must exceed `a_avg + OFFSET_VIBRATION_G`.
At the ±2 g default the part saturates at 2.0 g and a 2.5 g threshold is
mathematically unreachable — the vibration trip silently never fires. Currently
`MPU6050_RANGE_8_G`. If `OFFSET_VIBRATION_G` is raised, re-check this.

---

## Sensor timing

| Sensor | Bus | Clock | Cadence | Why |
|---|---|---|---|---|
| INA219 | `Wire` | 400 kHz | every loop | Fast electrical signal |
| MPU6050 | `Wire` | 400 kHz | every loop | Instantaneous shock detection |
| DS18B20 | 1-Wire, single GPIO | — | ~750 ms (two-phase) | 12-bit conversion time; not I2C at all, so it never shares Bus A |

DS18B20 is not on an I2C bus — it's a 1-Wire contact probe on its own GPIO
(`PIN_DS18B20`), so there's no second I2C bus to manage at all (Bus B / `Wire1`
existed only for the MLX90614 this replaced, and is gone entirely now).

Its conversion time (~750 ms at 12-bit) is far longer than the fast loop can
tolerate blocking for, so it runs as an explicit two-phase cycle: call
`requestTemperatures()` (non-blocking, since `setWaitForConversion(false)` was
set in `setup()`), then come back `DS18B20_CONVERSION_MS` later and read the
result with `getTempCByIndex(0)`. Never call it with the library's default
blocking wait — that would stall `safetyTask` for most of a second.

Vibration metric: `| ‖a‖ / g − 1.0 |`, in g. Subtracting the static 1 g field this
way makes it orientation-independent. Residual accelerometer bias cancels because
the threshold is an offset from the measured baseline, not an absolute figure.

---

## Pin map — do not reassign casually

| GPIO | Role | Constraint |
|---|---|---|
| 21 / 22 | I2C bus A (SDA/SCL) | INA219 + MPU6050 |
| 16 | DS18B20 1-Wire data | External 4.7 kΩ pull-up to 3.3V (external-power mode) |
| 17 | — | Free — was I2C bus B / SCL, unused since MLX90614 (1-Wire needs one pin only) |
| 25 | Relay `IN` | External 10 kΩ pull-up to module logic rail |
| 26 | Buzzer (via 2N2222) | ~30 mA exceeds safe direct GPIO drive |
| 27 | Status LED | 330 Ω series |
| 33 | Hall sensor, IRQ | `INPUT_PULLUP`, `FALLING` edge |

**Never use GPIO 0, 2, 12 or 15** for any of the above. These are strapping pins
sampled at reset. GPIO 12 (MTDI) held high at boot selects a 1.8 V flash rail and
the board will not start — which presents as a dead ESP32.

The 10 kΩ pull-up on GPIO 25 is load-bearing, not optional: ESP32 GPIOs are
high-impedance from power-on until `pinMode()` runs, and again during brownout.
Without it, the motor can run while nothing is supervising it.

---

## Code conventions

- **Globals** shared across cores: `g_` prefix, `volatile`, and a comment naming
  which core writes and which reads.
- **ISRs**: `IRAM_ATTR`, no allocation, no `Serial`, no I2C, no floating point.
  Multi-word ISR state is published through a `portMUX` critical section —
  reading a counter and a timestamp non-atomically can tear and produce a
  rotation period that never happened.
- **Safety-path statements** are tagged `// [SAFETY-PATH]`. Treat these as
  append-only; do not reorder or insert above them.
- **Invariant sites** are tagged `// [I1]` … `// [I8]` matching the
  Non-negotiables above. Keep the tags when refactoring — they are how a reviewer
  finds these in a 900-line file.
- **Deliberate deviations** from the spec are tagged `// [OPT-n]` with a comment
  explaining the reasoning. Add to this scheme rather than silently changing
  behaviour.
- **Timer comparisons** use unsigned subtraction — `(uint32_t)(now - then) >= X`
  — never `now >= then + X`. The latter breaks on `millis()` rollover at ~49.7 days.
- **JSON** serialises into the static `g_jsonBuffer`, never a `String`. Long-lived
  network tasks that concatenate Strings fragment the heap and eventually fail to
  allocate at the worst moment.
- Config constants live **only** in the `USER CONFIGURATION` block at the top.
  No magic numbers in function bodies.

---

## Things that look like bugs but are not

Do not "fix" these:

- **Stall detection polls elapsed time rather than reacting to the hall ISR.**
  A jam produces no further magnet edges, so an edge-driven period check could
  never fire on the one fault it exists to catch.
- **Core 0 blocks on `xQueueReceive` with a 10 ms timeout, not indefinitely.**
  `webSocket.loop()` needs periodic servicing. The task still sleeps and still
  wakes instantly on a packet; the cap only guarantees a wake during silence.
- **`ST_TRIPPED` re-asserts the relay every pass.** Cheap, and it survives a
  glitch on the GPIO line.
- **The trip packet is pushed to both the mailbox and the telemetry queue.**
  Deliberate redundancy; the dashboard deduplicates by `type` + `t_ms`.
- **`ST_TRIPPED` yields one tick instead of sleeping 50 ms while the post-event
  buffer is filling.** The 20 ms capture cadence is unreachable at a 50 ms
  sleep. It reverts to the 50 ms sleep the moment `g_pbFrozen` is set.
  `assertCutoff()` still runs first on every pass either way.
- **`confirm_mA` is read 2 ms *after* the cutoff.** That delay is the point — it
  lets the bus settle so the reading is meaningful. It is not in the trip path;
  the relay is already open.
- **`thermal_resistance_c_per_w` reads `0.0` for the first `THERMAL_BASELINE_WINDOW_MS`
  of every run (60 s by default), even on a perfectly healthy motor.** This is
  the separate warm-up baseline, not a dead sensor — `g_thermalBaselineLocked`
  gates it, independent of `g_calibrated`. Check that flag (mirrored as
  `metrics.thermal_baseline_locked` on the wire) before reading anything into
  a `0.0`.
- **`rpm` reads roughly half the expected value, or `BELT_ELONGATION` never
  activates (`belt_gap_ms` stays 0 in `CALIBRATION_LOCKED`).** This means the
  second belt-elongation magnet isn't mounted or isn't triggering the sensor —
  it is a bench/hardware state, not a firmware bug. See `OPT-19`.

---

## Before committing firmware changes

1. Does the change touch `safetyTask` or anything it calls? If yes, re-read the
   Non-negotiables and state which ones the change interacts with in the commit
   message.
2. `grep` for `xQueueSend` — every Core 1 call site goes through `queuePush()`.
3. `grep` for accumulator names inside the fault-evaluation block — there should
   be zero hits.
4. Confirm `assertCutoff()` is still the first statement in `executeTrip()`.
5. Flash and check `loop_hz` in telemetry. A drop below ~300 Hz means something
   blocking got added to the loop.
6. Physically trigger one fault and confirm the relay opens with WiFi disabled.
   This is the only test that actually validates N1.

---

## Open items

- Hardware watchdog IC on the relay line, so a missing kick opens the contacts
  without the ESP32's cooperation. Currently the relay holds its last state if
  the MCU crashes — the weakest point in the design.
- mDNS (`ESPmDNS`) so the dashboard can reach `conveyorpulse.local` instead of a
  DHCP-assigned IP. Android browsers resolve `.local` unreliably; keep an IP
  override path.
- INA219 shunt sizing. Stock 0.1 Ω + `setCalibration_32V_2A()` clips near 3.2 A.
  Measure actual motor stall current; fit 0.01 Ω if it exceeds that.
- Multi-magnet rotation sensing (3 at 120°) to cut stall detection time — note
  a *2-magnet* variant now exists (v2.3.0, `OPT-19`), but it exists for belt
  elongation, not to speed up stall detection; primary-pass timing is
  deliberately kept identical to the single-magnet case rather than sped up.
- Vibration bandwidth is limited to ~250 Hz by loop rate and 94 Hz by the MPU's
  DLPF. Real bearing-defect frequencies need FIFO burst reads at 1 kHz+.

---

## Firmware glossary

Terms used in this directory. Shared project terms live in the root `CLAUDE.md`.

- **Blanking** — the 500 ms window after boot during which motor inrush current
  is ignored.
- **Calibration lock** — the moment the second **primary** pass completes and
  `g_cal` becomes read-only. Emits `CALIBRATION_LOCKED`. (v2.3.0: with the
  optional second belt-elongation magnet installed, a secondary pulse may
  physically occur between the two primary passes — see **Primary / secondary
  pulse** — but calibration still locks on primary-pass #2, unchanged.)
- **Black box** — the 100-point circular buffer of raw samples at 20 ms
  (2.0 s of history), frozen on trip and dumped by Core 0.
- **Post-event black box** — a second, *linear* 50-point buffer (`g_postBox`,
  1.0 s at 20 ms) that starts recording where the pre-incident buffer freezes.
  It captures the current collapsing to zero after the contacts are commanded
  open: `confirm_mA` is one instant of evidence, this is the whole decay curve,
  and a chattering or welded contact cannot hide in it. Fills once, then
  freezes itself via `g_pbFrozen`. Core 0 must wait on that flag before
  dumping — reading a buffer Core 1 is still filling gives a torn record.
- **Freeze handshake** — `g_bbFrozen` set by Core 1 at trip, after which Core 1
  never writes the buffer again. This is what makes a lock-free dump by Core 0
  correct. `g_pbFrozen` is the same handshake for the post-event buffer.
- **Rotation CV** — `rpm_cv_pct`, the coefficient of variation of the last 8
  measured shaft periods. Scale-free, so it stays comparable across motors and
  speeds. Telemetry only — it never trips. A failing bearing or a slipping belt
  makes the period wobble long before the mean RPM reaches the stall threshold.
- **Fast loop / real-time loop** — one iteration of `safetyTask`. Target ~500 Hz.
- **Trip mailbox** — `g_qTrip`, the 1-slot `xQueueOverwrite` queue carrying the
  trip record.
- **Cutoff verification** — reading the INA219 after the relay opens. Its logic
  rail bypasses the relay, so a non-zero reading means welded contacts.
- **Pass** — a **primary** magnet transit past the hall sensor; one shaft
  revolution. (v2.3.0: with the optional second belt-elongation magnet
  installed, only odd-parity raw pulses count as a "pass" — see **Primary /
  secondary pulse** below.)
- **Primary / secondary pulse** (v2.3.0, `OPT-19`) — with two magnets sharing
  one hall sensor, raw pulses are classified by arrival parity, not by which
  magnet triggered them (the sensor can't tell). Odd pulses are "primary" and
  reproduce the original one-pulse-per-revolution timing exactly (rpm, stall,
  calibration); even pulses are "secondary" and feed only belt elongation.
- **Belt gap** — the time between a primary pulse and the following secondary
  pulse, i.e. the two magnets' physical separation expressed as a duration at
  the current belt speed. Its value at calibration lock is the healthy
  baseline; growth against that baseline is belt elongation.
- **Thermal baseline lock** (v2.3.0, `OPT-17`) — `g_thermalBaselineLocked`, set
  once a warm-up window inside `ST_STEADY_STATE` closes and
  `baseline_thermal_resistance`/`thresh_thermal_resistance` are written. A
  second, later lock on top of `g_calibrated`, needed because thermal time
  constants are far longer than the pass-1/pass-2 calibration window.
