# ConveyorPulse — Project Context (SIH26008) — firmware v2.1.0

## Response conventions
- Default to plain text/markdown explanations in chat — do not create HTML files, 
  artifacts, or other output files unless I explicitly ask for one (e.g. "make a file", 
  "save this as").
- Keep answers concise. Don't restate my question, don't add unnecessary preamble/summary 
  sections, don't over-explain unless I ask for depth.

## Overview
- Event: Smart India Hackathon 2026 — Problem Statement SIH26008 (Belt Joint Rupture and Conveyor Belt Damages in Iron Ore Mining, Ministry of Steel / NMDC)
- What it is: table-top proof-of-concept predictive maintenance rig — ESP32 edge sensing + real-time web-based 3D Digital Twin / SCADA dashboard, simulating a mining conveyor belt's health monitoring and fault-response system.
- Motor is an intentional, honest scoping choice: a 12V DC geared motor stands in for a real industrial AC conveyor motor as a safer hackathon-demo substitute — say this explicitly if asked, not a limitation to hide.

## Repo structure
```
conveyorpulse/
├── CLAUDE.md              # root — architecture, telemetry contract, glossary
├── firmware/
│   ├── CLAUDE.md          # firmware-specific conventions, state machine notes TBD(rest to be  decided as we go)
├── backend/
│   ├── CLAUDE.md          # backend-specific conventions
│   └── src/               # Node.js + Express + ws
├── frontend/
│   ├── CLAUDE.md          # frontend-specific conventions
│   └── src/               # React — other libraries TBD
└── docs/
    └── pitch.md           # narrative + objection handling
```
Ownership split (6 people): 1–2 per folder (firmware, backend, frontend). `docs/` is low-traffic, anyone touches it as needed. Each subfolder's `CLAUDE.md` should stay scoped to that module — schema/contract/glossary stuff that's shared across all three lives only in the root `CLAUDE.md`, not duplicated.

## Hardware (finalized)
| Component | Purpose | Interface |
|---|---|---|
| ESP32 DevKit V1 (dual-core) | Main MCU, FreeRTOS | — |
| INA219 | DC current sensing | I2C on `Wire` @ 400 kHz — chosen over ACS712/SCT013/ZMCT103C since the motor is DC and current transformers can't sense DC (no changing flux) |
| MPU6050 (or ADXL345) | Vibration | I2C on `Wire` @ 400 kHz, mounted on stationary bearing housing, not the spinning shaft |
| MLX90614 | Non-contact IR temperature | **SMBus on its own bus, `Wire1` @ 100 kHz** (it cannot tolerate 400 kHz); aimed across an air gap at belt/roller — has its own ~100s-of-ms internal refresh, so polling is gated to 100 ms |
| A3144 Hall sensor + passive magnet | Rotation/splice timing | GPIO interrupt, fires once per belt revolution |
| Relay module | Hard power cutoff | GPIO, wired upstream of INA219 in the power path: 12V(+) → Relay → INA219 → Motor driver → Motor → Supply(-). INA219 logic power (VCC/GND) is permanent and independent of the relay, so a post-trip ~0A reading is an independent confirmation the cutoff worked |
| L298N (or similar H-bridge) | PWM speed/direction control | Sits between ESP32 and motor, downstream of relay so cutoff removes power regardless of driver state |
| SSD1306 OLED + buzzer + LEDs | HMI | I2C / GPIO |

**Zero moving wires principle:** nothing electronic moves with the belt. Only a passive, unpowered magnet rides the belt — no wires, no chip. Every real sensor is bolted to a stationary point and wired to the ESP32 with fixed cables. (Hall sensor: magnet sweeps past it. Accelerometer: on the stationary bearing housing. IR sensor: non-contact across an air gap. Current sensor: on stationary motor wiring.) Document this explicitly — it pre-empts an evaluator's obvious question.

## Software architecture — dual-core execution architecture (v2.1.0)
Core 1 and Core 0 are physically separate cores with no scheduler interleaving between them; only Core 0 time-shares with the WiFi stack.

- **Core 1 — `safetyTask`, priority 3** — sensing, calibration, trip decision, black box.
- **Core 0 — `networkTask`, priority 1** — WiFi, WebSocket, JSON serialization, broadcast.
- `loop() { vTaskDelete(NULL); }` — the Arduino `loopTask` deletes itself at first entry, so Core 1 is dedicated to `safetyTask` and nothing can steal cycles from the real-time path.

### Boot order — `setup()` (order is load-bearing, do not reorder)
1. `pinMode(PIN_RELAY, OUTPUT)` driven to RUN — **the literal first statement on boot**, before serial, buses or sensors. Nothing else runs until the power path is in a known state.
2. `Wire.begin()` @ **400 kHz** (INA219 + MPU6050); `Wire1.begin()` @ **100 kHz** (MLX90614 on SMBus — it can't tolerate 400 kHz, hence the separate bus).
3. `begin()` all three sensors.
4. **Fail-safe halt:** if *any* `begin()` fails → `assertCutoff()`, LED blinks a fault pattern, motor halted, no state machine, no network. A rig that can't see is a rig that doesn't run.

### Core 1 state machine
`ST_BOOT → ST_WAITING_PASS_1 → (PASS 1 ISR) → ST_CALIBRATING → (PASS 2 lock) → ST_STEADY_STATE → [ST_TRIPPED]`

| State | What happens | Failure path |
|---|---|---|
| `ST_BOOT` | 500 ms inrush blanking (startup current surge must not read as a fault); capture `Temp_start`; `hallReset()` | — |
| `ST_WAITING_PASS_1` | 10 s wide watchdog armed; fast sampling runs but **no telemetry is queued yet** | watchdog expiry → `executeTrip(SENSOR_FAILURE)` |
| PASS 1 (ISR) | inside `portMUX`: `count++`, `t1 = stamp`; reset `calCurrent` / `calVib` accumulators | — |
| `ST_CALIBRATING` | 10 s watchdog re-armed; `calCurrent.add(mA)` and `calVib.add(g)` on every pass | watchdog expiry → `executeTrip(CALIBRATION_TIMEOUT)` |
| PASS 2 — **calibration lock** | `T_nominal = t2 − t1`; derive trip thresholds; **[OPT-14]** derive warn band = trip × 0.80; **[OPT-13]** `periodTracker.reset()`, `warnSticky = 0`; `g_calibrated = true` (write-once lock), LED solid; **[OPT-12]** `p.seq = nextSeq()` stamped *before* the push; `queuePush(CALIBRATION_LOCKED)` | — |
| `ST_STEADY_STATE` | the fast loop below | any raw threshold crossed → `executeTrip(...)` |
| `ST_TRIPPED` | latched, power-cycle only | — |

Thresholds are computed as multiples/offsets of this motor's own measured baseline, not hardcoded constants:
- `T_thresh = T_nominal × 1.25`
- `I_thresh = I_avg × 1.75`
- `a_thresh = a_avg + 2.5g`
- `Temp_thresh = Temp_start + 35.0°C`
- **[OPT-14]** `warn_thresh = trip_thresh × 0.80` (`K_WARN_FRACTION`)

### `ST_STEADY_STATE` fast loop (~500 Hz, non-blocking)
- `sampleUs = micros()` at the top of the pass — this is what `response_us` is measured against.
- INA219 raw mA — every pass.
- MPU6050 `|‖a‖/g − 1.0|` raw g — every pass.
- MLX90614 raw °C — **gated to 100 ms** (its own internal refresh; polling faster gives no new data).
- Hall: `hallSnapshot()` → **[OPT-13]** `periodTracker.push()`.
- **[PRE]** `blackBoxPush()` every 20 ms → 100 samples / 2.0 s of pre-incident history.
- **Sensor integrity:** `sensorFaults >= 5` consecutive → `executeTrip(SENSOR_FAILURE)`.
- Heartbeat: `loopsThisWindow++`, reported as `loop_hz` in every packet.
- Yield: `vTaskDelay(1)` — one tick, feeds the Task Watchdog without meaningfully slowing the loop.

#### [I3] Raw threshold evaluation — the trip decision
Evaluates **RAW instantaneous** values from *this* pass; never an averaged/RMS value, which would dilute a real spike below threshold.
- `mA >= I_thresh` → `OVERCURRENT`
- `vib_g >= a_thresh` → `VIBRATION`
- `°C >= Temp_thresh` → `OVERTEMPERATURE`
- `(now − lastPassMs) >= T_thresh` → `ROTATION_STALL`

CRITICAL = logical OR across these independent sources; any one alone trips the cutoff.
Stall detection is never done inside the Hall ISR — an *absent* event can't be caught there. The ISR only records the timestamp; the fast loop does the elapsed-time comparison.

#### `executeTrip()` — exact order, do not reorder
1. `assertCutoff()` — **FIRST**, `PIN_RELAY = HIGH`. Nothing runs before it.
2. `response_us = micros() − sampleUs` (a *measured* observation, not a claim).
3. `g_bbFrozen = true` — freeze the pre-incident buffer so it can't be overwritten.
4. `g_state = ST_TRIPPED`.
5. Read `confirm_mA` to verify the 0 A cutoff.
6. **[OPT-12]** `p.seq = nextSeq()` — stamped **once**, so both copies of the packet share it.
7. **[OPT-14]** `warn_level = TRIP`.
8. `xQueueOverwrite(qTrip)` — the 1-slot mailbox copy.
9. `queuePush(..., timeout 0)` — the normal-stream copy (deliberately duplicated; see wire contract).
10. `bbDumpPending = true`.

Relay behaviour must never depend on queue or network state — by the time anything is serialized, the contacts are already open.

#### `ST_TRIPPED` — latched
- `assertCutoff()` is re-asserted **every pass**, forever.
- **[OPT-15]** post-event black box: `while (!g_pbFrozen)` → `postBoxPush()` every 20 ms (50 points / 1.0 s), `vTaskDelay(1)` between pushes (one tick, *not* 50 ms); when the buffer fills → `__sync_synchronize()` then `g_pbFrozen = true`, which is what unblocks Core 0's `POSTTRIP_DUMP`. After that, `vTaskDelay(50 ms)` lockdown idle.
- HARD LOCK — recovery is a power cycle. **No `TELEMETRY` is published after a trip.**

### [OPT-14] Warning tier — advisory only, never touches the relay
- Every steady-state pass: `warnSticky |= evaluateWarnings(RAW values)` against `0.80 ×` each trip threshold (current, vibration, temperature, elapsed period).
- Sticky across the 250 ms window; cleared **only** when that window's `TELEMETRY` packet is built (`warn_flags = warnSticky; warnSticky = 0` — **[I4]**).
- Purely a report: never sets a GPIO, never blocks, logically separate from the trip decision. `warning.level = "TRIP"` is reserved for `EMERGENCY_TRIP` itself.
- The web layer owns what to *do* with a warning (banner, colour, notification) — firmware only states what it saw.

### [OPT-13] Rotation jitter (`rpm_cv_pct`) — predictive, never trips
- `periodTracker` keeps the last 8 shaft periods and reports their coefficient of variation (stddev/mean) as a percentage — the belt-slip/bearing-wear signature, rising well before a hard stall. Reads 0 until at least 3 periods have been measured since calibration lock.
- This number **never** feeds the trip decision — `ROTATION_STALL` is decided purely on `now − lastPassMs` vs `T_thresh`. `rpm_cv_pct` is the earlier-warning companion signal, not a replacement.

### 250ms telemetry averaging (separate from the safety check)
- Accumulate every pass: `accCurrent`, `accVib` (RMS), `accTemp`.
- Current & temperature: simple running mean (steady/slow-drifting signals).
- Vibration: **must** be RMS (square samples → average → sqrt), never a plain mean or a single instantaneous snapshot — a mean cancels toward zero and one sample can land on a near-zero point of the oscillation regardless of real severity.
- Every 250 ms, in **exactly** this order:
  1. `rpm_cv_pct = periodTracker.cvPercent()` **[OPT-13]**
  2. `p.seq = nextSeq()` **[OPT-12]**
  3. `warn_flags = warnSticky; warnSticky = 0` **[I4]**
  4. **Read FIRST**: `mean()`, `rms()`, `mean()`
  5. **THEN** reset the accumulators (reversing 4 and 5 reports zero every time)
  6. `queuePush(TELEMETRY, timeout 0)`
- **[OPT-12]** Every enveloped packet (`TELEMETRY`, `CALIBRATION_LOCKED`, `EMERGENCY_TRIP`) is stamped with a monotonic `seq` **before** the queue push — it's the packet's identity, not a byte offset.

### Core 1 → Core 0 queues
- FreeRTOS queues, fixed-size struct per slot (current + vibration + temp + timestamp as one atomic unit).
- `xQueueSend` from Core 1 uses a **0 timeout**, non-negotiable — a blocking send would stall the real-time loop if Core 0 ever stalls (e.g. mid-WiFi-reconnect). Losing one packet is fine; Core 1 ever waiting is not.
- Core 0's `xQueueReceive` blocks (sleeps at 0 % CPU) until a packet arrives — not polling.
- The trip mailbox (`xQueueOverwrite`, 1 slot) is drained by Core 0 unconditionally, first, ahead of the normal telemetry queue every iteration — that's the "sent twice" mechanism: once from the mailbox, once when that same packet also rides the normal stream.

### Core 0 — Network Task (priority 1)
Boot: `WiFi.begin(STA)` with a **15 s timeout** → **STA mode** (`ws://<ip>:81`) or **SoftAP fallback** (`ws://192.168.4.1:81`). Then `webSocket.begin()`; on each client CONNECT, send `HELLO` (carrying `seq`, `thresholds`, `warn_thresholds`, `rpm_cv_pct`) to that client only.

Event loop, strictly in this order:
1. `qTrip` `receive(0)` — drained **first, unconditionally**.
2. if `bbDumpPending` → `BLACKBOX_DUMP` (pre-incident ring, 4 chunks × 25 rows).
3. if `bbSent && !pbSent && g_pbFrozen` → `POSTTRIP_DUMP` **[OPT-15]** — gated on the freeze flag, so the decay curve that proves the 0 A cutoff is never sent half-filled.
4. `qTelemetry` `receive(10 ms)` — blocks/sleeps at 0 % CPU, wakes on a packet.

Serializes to JSON (ArduinoJson) and broadcasts. Inbound frames from any client are read and discarded by design (N8) — the node never accepts commands; this document is one-way, firmware → dashboard.

## Telemetry JSON Contract (canonical — firmware ↔ backend ↔ frontend, firmware v2.1.0)
Every message the node sends is JSON text over `ws://<ip>:81`. Six message types. The node **never accepts inbound commands** — inbound frames are read and discarded by design; this contract is one-way, firmware → dashboard.

| `type` | When | Recipient |
|---|---|---|
| `HELLO` | once, on each client connect | that client only (`sendTXT`, not broadcast) |
| `TELEMETRY` | every 250ms in `STEADY_STATE` | broadcast |
| `CALIBRATION_LOCKED` | once, at the second magnet pass | broadcast |
| `EMERGENCY_TRIP` | once per trip, but **sent twice** (see below) | broadcast |
| `BLACKBOX_DUMP` | after a trip, chunked | broadcast |
| `POSTTRIP_DUMP` | ~1s after a trip, chunked | broadcast |

### Envelope — `TELEMETRY`, `CALIBRATION_LOCKED`, `EMERGENCY_TRIP` only
`HELLO` and the two `*_DUMP` types do **not** use this envelope — each is a distinct literal shape, documented separately below.

| Field | Type | Meaning |
|---|---|---|
| `node` | string | Node identifier, e.g. `"conveyor-01"` |
| `fw` | string | Firmware version, e.g. `"2.1.0"` |
| `type` | string | `TELEMETRY` · `CALIBRATION_LOCKED` · `EMERGENCY_TRIP` |
| `seq` | uint32 | **[OPT-12]** Monotonic, stamped by Core 1 before the queue push. `EMERGENCY_TRIP`'s two copies share one `seq` — dedupe on it |
| `t_ms` | uint32 | Device `millis()` at capture. Wraps at ~49.7 days — treat as relative, not wall clock |
| `uptime_s` | uint32 | Seconds since boot |
| `state` | string | `BOOT` · `WAITING_PASS_1` · `CALIBRATING` · `STEADY_STATE` · `TRIPPED` |
| `loop_hz` | uint16 | Core 1 heartbeat. Zero or stale means the real-time loop died — surface this prominently |
| `relay_open` | bool | Firmware's belief about the contactor. `true` on any packet = motor is cut — the single field a status widget should key on |
| `warning` | object | **[OPT-14]** advisory tier, see below |

### `warning` — advisory tier [OPT-14]
```json
"warning": { "level": "ALERT", "channels": ["CURRENT", "TEMPERATURE"], "k_fraction": 0.8 }
```
| Field | Type | Values |
|---|---|---|
| `level` | string | `NONE` · `ALERT` · `TRIP` |
| `channels` | string[] | any of `CURRENT` `VIBRATION` `TEMPERATURE` `ROTATION`; `[]` when level is `NONE` |
| `k_fraction` | float | `K_WARN_FRACTION`, currently `0.8` |

`ALERT` = a raw sample crossed `k_fraction` of a trip threshold sometime in the last 250ms window — **report only, the relay is untouched.** `channels` is sticky across the window (present if in-band at *any* point in those 250ms, not just at packet-build instant). `level: "TRIP"` appears only on `EMERGENCY_TRIP`. The web layer owns escalation policy (banner/colour/notification) — firmware only states what it saw.

### Contract stability, so the team doesn't argue about it mid-build
- **CONTRACT** (fixed — don't rename, don't restructure, don't assume a different meaning): field names and nesting exactly as written — note `current_mA` sits under `metrics` on `TELEMETRY` but under `trigger` on `EMERGENCY_TRIP`, same name, different parent, different meaning; the `type`/`cause`/`state`/`warning.level`/`warning.channels` enum value sets above; data types (floats are single-precision, booleans stay booleans, `t_ms`/`uptime_s`/`seq` are unsigned integers).
- **ILLUSTRATIVE** (values shown in examples are made up — don't hardcode them): sensor readings (current, vibration, temperature, rpm, `rpm_cv_pct` — live, different every frame), baselines/thresholds/`warn_thresholds` (measured per-motor at boot, read from the wire, never hardcoded), runtime timestamps (`loop_hz` depends on the build, `response_us` only appears on a fault).
- **CONFIGURABLE**: multiplier factors (`k_current` etc.) and `k_fraction` are set in the firmware config block and echoed on the wire — display them, don't assume them.
- Frames are ≤1536 bytes (`JSON_BUFFER_BYTES`); `NaN`/`Infinity` never appear (the one sentinel is `confirm_mA: -1`); unknown keys may appear as firmware grows — ignore them rather than failing the parse.

**`TELEMETRY`** — every 250ms, normal cadence.
```json
{
  "node": "conveyor-01", "fw": "2.1.0", "type": "TELEMETRY",
  "seq": 413, "t_ms": 103500, "uptime_s": 103, "state": "STEADY_STATE",
  "loop_hz": 487, "relay_open": false,
  "warning": { "level": "NONE", "channels": [], "k_fraction": 0.8 },
  "metrics": {
    "current_mA": 862.4,    // mean over the 250ms window
    "vib_rms_g": 0.091,     // TRUE RMS over the window — never a mean
    "temperature_c": 34.7,  // mean over the window
    "rpm": 149.6,
    "rpm_cv_pct": 1.83      // [OPT-13] see below — NEVER feeds the trip decision
  },
  "queue_drops": 0          // non-zero = Core 0 fell behind; Core 1 unaffected
}
```
`current_mA`/`temperature_c`/`vib_rms_g` are window statistics, **not** what the safety check evaluates — the safety engine runs on raw instantaneous values on Core 1, this packet is telemetry only.

`rpm_cv_pct` is **[OPT-13]** the coefficient of variation (stddev/mean) of the last several shaft periods, in %. It reads `0` until at least 3 periods have been measured since calibration lock. It is a *predictive* signal — rising CV at a steady mean RPM is the belt-slip/bearing-wear signature — and **never trips**; `ROTATION_STALL` remains the emergency backstop, decided purely on elapsed time since the last hall pulse.

Reading `seq` and `queue_drops` together diagnoses the link: a `seq` gap with `queue_drops` rising means Core 0 couldn't drain the queue (network task starved/wedged); a `seq` gap with `queue_drops` flat means the WebSocket/WiFi link lost a frame in flight; neither means healthy.

**`CALIBRATION_LOCKED`** — once, at the second magnet pass on boot.
```json
{
  "node": "conveyor-01", "fw": "2.1.0", "type": "CALIBRATION_LOCKED",
  "seq": 1, "t_ms": 4820, "uptime_s": 4, "state": "STEADY_STATE", "loop_hz": 0, "relay_open": false,
  "warning": { "level": "NONE", "channels": [], "k_fraction": 0.8 },
  "baseline": { "current_mA": 850.5, "vib_g": 0.08, "temperature_c": 31.2, "period_ms": 400, "rpm": 150.0 },
  "thresholds": { "current_mA": 1488.375, "vib_g": 2.58, "temperature_c": 66.2, "period_ms": 500 },
  "warn_thresholds": { "current_mA": 1190.7, "vib_g": 2.064, "temperature_c": 52.96, "period_ms": 400 },
  "factors": { "k_current": 1.75, "k_period": 1.25, "offset_vib_g": 2.5, "offset_temp_c": 35.0 }
}
```
This is the **only** frame that carries `thresholds`/`warn_thresholds` on the normal stream — frontend must cache both client-side on receipt and draw them as reference lines (red trip line, amber warn line) on every chart from then on; they never repeat. `loop_hz` is often `0` here — the first heartbeat window hasn't closed at the instant this packet is built. `warn_thresholds = thresholds × k_fraction` (currently 0.8); `warn_thresholds.period_ms` is **truncated**, not rounded.

**`EMERGENCY_TRIP`** — **sent twice, deliberately**: once from the 1-slot trip mailbox, once on the normal telemetry stream. Both copies are byte-identical, including `seq` — deduplicate on `seq` (or `type` + `t_ms`), don't process it twice.
```json
{
  "node": "conveyor-01", "fw": "2.1.0", "type": "EMERGENCY_TRIP",
  "seq": 414, "t_ms": 103612, "uptime_s": 103, "state": "TRIPPED", "loop_hz": 487, "relay_open": true,
  "warning": { "level": "TRIP", "channels": ["CURRENT"], "k_fraction": 0.8 },
  "cause": "OVERCURRENT",  // OVERCURRENT | VIBRATION | OVERTEMPERATURE | ROTATION_STALL | SENSOR_FAILURE | CALIBRATION_TIMEOUT | NONE
  "trigger": { "current_mA": 1602.8, "vib_g": 0.12, "temperature_c": 35.1, "rpm": 148.9, "rpm_cv_pct": 4.62 }, // RAW instantaneous, never averages
  "thresholds": { "current_mA": 1488.375, "vib_g": 2.58, "temperature_c": 66.2, "period_ms": 500 },
  "response_us": 1180,     // MEASURED sample-instant → relay commanded — an observation, not a claim
  "confirm_mA": 0.4,       // post-trip INA219 read (2ms after cutoff); -1 = unreadable
  "cutoff_verified": true, // confirm_mA >= 0 && < 50mA. false = WELDED CONTACTS — alarm loudly, this is a hardware failure state, not a normal trip
  "post_capture_ms": 1000  // [OPT-15] how much POSTTRIP_DUMP data to expect; if none follows, it's visibly missing, not ambiguous
}
```
By the time this is serialized the relay has already opened — the packet reports history, it does not cause the cutoff. `cutoff_verified: false` is a distinct, more severe UI state from a normal trip and should be visually treated as such (e.g. a different alarm color/persistent banner, not just another red trip card). Note `current_mA`/`vib_g`/`temperature_c` live under `trigger` here — same field names as `TELEMETRY`, different parent, raw instantaneous rather than windowed. `warning.channels` carries the single bit matching `cause`, so escalation can render on one axis.

`SENSOR_FAILURE` and `CALIBRATION_TIMEOUT` can arrive **before** any `CALIBRATION_LOCKED` — in that case `thresholds` are all zeros, which is the fail-safe working as designed, not a data error.

**`BLACKBOX_DUMP`** — the 2.0s **before** the trip: 100-sample circular buffer frozen at the instant of cutoff, chunked ~10ms apart. No envelope — no `fw`, no `seq`, no `warning`.
```json
{
  "node": "conveyor-01", "type": "BLACKBOX_DUMP",
  "chunk": 0, "chunks": 4, "interval_ms": 20,
  "columns": ["t_ms", "current_mA", "vib_g", "temperature_c"],
  "samples": [
    [59920, 809.11, 0.070, 43.1],
    [59940, 815.63, 0.072, 43.1],
    [59960, 848.20, 0.079, 43.2]
    // ... 25 rows per chunk
  ]
}
```
Rows are positional per `columns`, not keyed objects — parse by index; sample spacing is *nominal*, use each row's own `t_ms`, not `index × interval_ms`. Frontend must buffer all `chunks` (keyed by `chunk` index) before rendering, since order of arrival isn't guaranteed on a lossy link. Pair it with the `EMERGENCY_TRIP` that triggered it via matching `t_ms` proximity — there's no shared trip ID yet (see open items).

**`POSTTRIP_DUMP`** — **[OPT-15]** the 1.0s **after** the trip: 50 samples, identical shape/cadence to `BLACKBOX_DUMP` (same `columns`, no envelope) so the two splice into one continuous trace across the instant of cutoff. Arrives ~1s after `EMERGENCY_TRIP` — Core 1 must finish filling and freezing the post buffer before Core 0 may read it.
```json
{
  "node": "conveyor-01", "type": "POSTTRIP_DUMP",
  "chunk": 0, "chunks": 2, "interval_ms": 20,
  "columns": ["t_ms", "current_mA", "vib_g", "temperature_c"],
  "samples": [ [103632, 41.7, 0.44, 35.1], [103652, 3.2, 0.31, 35.1], [103672, 0.4, 0.22, 35.1] ]
}
```
This is what actually *proves* the cutoff — `confirm_mA` is a single reading at one instant; this is the whole decay curve, current falling to zero and *staying* there. A welded contact, a chattering relay, or a load that keeps drawing cannot hide in 50 samples the way it can in one sample. Plot it immediately after the black box on the same axes — the step down to zero is the cutoff.

**Message order after a trip:**
```
EMERGENCY_TRIP        (mailbox copy — first, always)
EMERGENCY_TRIP        (stream copy — identical, dedupe it)
BLACKBOX_DUMP  0..N    (~10ms apart)
POSTTRIP_DUMP  0..N    (~1s later, once the post buffer freezes)
<silence>              ST_TRIPPED is terminal; no further TELEMETRY is published — recovery requires a power cycle
```
A dashboard that waits for the stream to resume waits forever — treat the trip packet as the last word until the socket drops and a fresh `HELLO` arrives.

**`HELLO`** — connection handshake / current-state snapshot, sent to a single client the moment it connects, so a late-joining dashboard doesn't have to wait for the next `CALIBRATION_LOCKED` to get thresholds. No envelope — no `t_ms`, no `uptime_s`, no `warning`.
```json
{
  "node": "conveyor-01", "fw": "2.1.0", "type": "HELLO",
  "state": "STEADY_STATE", "calibrated": true,
  "relay_open": false, "loop_hz": 487, "seq": 412, "rpm_cv_pct": 1.83,
  "thresholds": { "current_mA": 1488.375, "vib_g": 2.58, "temperature_c": 66.2, "period_ms": 500 },
  "warn_thresholds": { "current_mA": 1190.7, "vib_g": 2.064, "temperature_c": 52.96, "period_ms": 400 }
}
```
`seq` here is the **current** counter value, not a packet number — use it as the gap-detection baseline so the first real packet received isn't mistaken for a gap. `thresholds`/`warn_thresholds` are present **only if `calibrated` is true** — before calibration lock, both keys are absent entirely (not zeroed), so gate on `calibrated` before trusting either.

**`ai_summary`** (frontend section below) — not yet finalized as a wire format; needs its own `type` value and shape before backend/frontend integration, see open items.

## Web / Frontend Architecture
Stack: React + Three.js (digital twin scene) + a dashboard layer (recharts/Chart.js-style graphs), talking to the backend over the same WebSocket connection the backend uses to ingest firmware telemetry.

### WebSocket client (single hook, e.g. `useTelemetrySocket`)
- One connection, one place that parses incoming JSON by message `type` and fans it out: `TELEMETRY` (250ms), `CALIBRATION_LOCKED` (once, on boot), `EMERGENCY_TRIP` (immediate, sent twice — dedupe on `seq`), `BLACKBOX_DUMP` (chunked, pre-trip), `POSTTRIP_DUMP` (chunked, ~1s post-trip), `HELLO` (on connect), and `ai_summary` (see below).
- On connect, expect a `HELLO` first — treat it like `CALIBRATION_LOCKED` for caching `thresholds`/`warn_thresholds`, but gate on `calibrated: true` before trusting them (both keys are absent, not zeroed, until then). Seed the `seq` gap-detection baseline from `HELLO.seq`.
- Deduplicate `EMERGENCY_TRIP` on `seq` — the mailbox copy and stream copy are byte-identical and both arrive.
- Buffer `BLACKBOX_DUMP` and `POSTTRIP_DUMP` chunks separately (they are two distinct chunk streams, not a continuation of each other) by `chunk` index until `chunks` total have arrived (order isn't guaranteed), then reassemble before rendering the fault replay. A fresh `EMERGENCY_TRIP` clears any prior in-flight/completed replay of both kinds.
- Keep a bounded client-side ring buffer (e.g. last 100–300 samples) per metric for the graphs — don't let it grow unbounded over a demo run.
- Track a "last telemetry timestamp" separately from the data itself, so the UI can show a stale/disconnected state if packets stop arriving (mirrors the loop-completion heartbeat on the firmware side). Note `ST_TRIPPED` is terminal — no more `TELEMETRY` follows a trip, so going stale after one is expected, not a bug.
- Track the current `warning` object (from whichever enveloped message arrived last) as its own piece of state — `level: "ALERT"` should read as a distinct, amber, report-only tier, separate from both the healthy state and an actual `EMERGENCY_TRIP`.

### 3D Digital Twin (Three.js)
- Belt + pulley geometry, with the belt surface color-mapped to temperature on a heatmap gradient (cool → hot) driven by `metrics.temperature_c` from `TELEMETRY`.
- Important constraint to design around: there is **one** IR sensor reading one point, not a thermal field across the whole belt. Realistic options:
  - Apply the single reading as a uniform tint across the whole belt mesh (simplest, most honest).
  - Or render a localized "hot zone" falloff centered at the sensor's physical mounting point, purely as a visual device — if you do this, note in the UI/pitch that it's an illustrative gradient, not multi-point sensing, so it doesn't read as an overclaim to evaluators.
- `metrics.vib_rms_g` can drive a small procedural jitter/shake on the pulley or belt mesh — cheap, effective demo signal, and reinforces the "digital twin reacts live" story.
- `metrics.rpm` drives the belt texture's UV scroll speed, so belt motion in the 3D view visually matches the rig's actual current speed, and visibly stops on a trip (`relay_open: true` / `state: "TRIPPED"`).
- `warning.level === "ALERT"` gets its own amber visual state, distinct from both healthy and tripped — that separation is the whole point of the advisory tier.
- On `EMERGENCY_TRIP`: freeze motion, snap the belt/pulley material to a fault color, and surface `cause` directly in the scene, not just a side panel. Treat `cutoff_verified: false` as a distinct, more alarming visual state (different color/persistent banner) — that's a welded-contacts hardware failure, not a normal trip.
- Use the cached `CALIBRATION_LOCKED.thresholds` to drive where the heatmap/jitter scale "maxes out," so the visual intensity is scaled to this specific motor's actual calibrated limits, not an arbitrary fixed range.

### Dashboard graphs
- Rolling time-series line charts for `current_mA`, `vib_rms_g`, and `temperature_c`, fed from the same ring buffer as the 3D view so both stay in sync.
- Draw **two** reference lines per chart: the red `thresholds` value and the amber `warn_thresholds` value, both cached from whichever of `HELLO` / `CALIBRATION_LOCKED` arrived first — those are the only frames that carry them.
- A dedicated `rpm_cv_pct` chart is the predictive-maintenance story: steady mean RPM with rising jitter is the "we saw it coming" narrative, and it never trips on its own.
- Mark `EMERGENCY_TRIP` events as vertical annotations with their `cause` label, so judges can see cause → effect against the live telemetry. Show `response_us` next to the marker — it's a strong number for the demo (sub-20ms goal).
- Post-trip replay view: `BLACKBOX_DUMP` + `POSTTRIP_DUMP` on one axis with the cutoff instant marked — current dropping to zero *and staying there* is the proof, in a way one `confirm_mA` reading can't be.
- Since MLX90614 only updates ~every 100ms internally, don't over-plot it — sampling the graph at the 250ms telemetry rate already matches, no need to poll faster client-side.
- Surface `queue_drops` and `loop_hz` in a small connection-health indicator — non-zero drops means Core 0 fell behind (not a fault, but worth knowing if the dashboard looks laggy during rehearsal); `loop_hz == 0` is the loudest possible signal, the real-time loop died.

### AI health summary integration
- Lives in `backend/ai-summary`, not on the frontend and not on the ESP32 — per the core design principle below, this is a Core-0-side/backend-side concern only, never in the firmware's real-time safety path.
- Pattern: backend periodically (e.g. every 10–30s, or on-demand from a dashboard button) takes the recent telemetry window + any fault events, sends a compact summary of that data to an LLM, and gets back a short natural-language health narrative (e.g. "Vibration trending up over the last 2 minutes, consistent with early bearing wear; current and temperature nominal").
- Push the result to the frontend as its own WebSocket message type (`ai_summary`) rather than blocking telemetry delivery, so the AI call's latency never affects the live 250ms stream.
- Keep the prompt/context sent to the LLM small and structured (recent stats, not raw sample dumps) — cheaper, faster, and easier to keep consistent between demo runs.
- For the demo itself, a manual "Generate health summary" button is safer than fully automatic polling — gives you control over exactly when it fires in front of judges.

## Design principle governing all future additions
The relay/safety trip stays a fully local, self-contained decision on Core 1 — never dependent on Core 0, WiFi, the backend, or the dashboard, not even to log the event. Any new feature (AI anomaly detection, extra sensors, cloud integration) is added as a strictly complementary, non-blocking signal on Core 0's side, never inserted into Core 1's real-time path.

## Open items / not yet reconciled
- **`ai_summary` wire format not yet defined** — needs its own `type` value, a shape (e.g. `{ type: "AI_SUMMARY", t_ms, summary: string, window_s: number }`), and a decision on whether it rides the same WebSocket or a separate REST endpoint.
- **No shared trip ID across `EMERGENCY_TRIP` / `BLACKBOX_DUMP` / `POSTTRIP_DUMP`** — the dumps carry no envelope and no `seq`, so they're pairable only by `t_ms` proximity to the trip. Worth adding a `trip_id` to all three if there's time; otherwise document the proximity-matching approach frontend uses.
- **WebSocket-direct vs MQTT+broker**: current design is a direct ESP32→backend WebSocket client. 
- Confirm relay module trigger logic level matches ESP32's 3.3V GPIO output (some boards expect 5V and need a logic-level shifter/transistor).
- SoftAP fallback address (`ws://192.168.4.1:81`) should be printed somewhere physical on the rig — if venue WiFi fails, judges' dashboards need to know where to point.