# ConveyorPulse — Project Context (SIH26008) — firmware v2.3.0

## Response conventions
- Default to plain text/markdown explanations in chat — do not create HTML files, artifacts, or other output files unless I explicitly ask for one (e.g. "make a file", "save this as").
- Keep answers concise. Don't restate my question, don't add unnecessary preamble/summary sections, don't over-explain unless I ask for depth.

## Overview
- Event: Smart India Hackathon 2026 — Problem Statement SIH26008 (Belt Joint Rupture and Conveyor Belt Damages in Iron Ore Mining, Ministry of Steel / NMDC)
- What it is: table-top proof-of-concept predictive maintenance rig — ESP32 edge sensing + real-time web-based 3D Digital Twin / SCADA dashboard, simulating a mining conveyor belt's health monitoring and fault-response system.
- Motor is an intentional, honest scoping choice: a 12V DC geared motor stands in for a real industrial AC conveyor motor as a safer hackathon-demo substitute — say this explicitly if asked, not a limitation to hide.

## Repo structure
```
conveyorpulse/
├── CLAUDE.md              # root — architecture, glossary, contract summary
├── firmware/
│   ├── CLAUDE.md          # firmware-specific conventions, non-negotiables, pin map
│   ├── TELEMETRY_CONTRACT.md  # CANONICAL wire contract — all three teams implement against this
│   ├── EXECUTION_FLOW.txt
│   └── motor_guard/       # motor_guard.ino
├── backend/
│   ├── CLAUDE.md          # backend-specific conventions
│   └── src/               # Node.js + Express + ws
├── frontend/
│   ├── CLAUDE.md          # frontend-specific conventions
│   └── src/               # React + Vite + TypeScript
└── docs/
    └── pitch.md           # narrative + objection handling
```
Ownership split (6 people): 1–2 per folder (firmware, backend, frontend). `docs/` is low-traffic, anyone touches it as needed. Each subfolder's `CLAUDE.md` stays scoped to that module. Anything shared across all three has exactly one home and is never duplicated: architecture and the glossary live here in the root `CLAUDE.md`; the wire contract lives in `firmware/TELEMETRY_CONTRACT.md`. It sits under `firmware/` because firmware is what emits the frames, but backend and frontend implement against it too — so treat it as a shared document, not firmware's private file, and don't re-document fields anywhere else.

## Hardware (finalized)
| Component | Purpose | Interface |
|---|---|---|
| ESP32 DevKit V1 (dual-core) | Main MCU, FreeRTOS | — |
| INA219 | DC current sensing | I2C — chosen over ACS712/SCT013/ZMCT103C since the motor is DC and current transformers can't sense DC (no changing flux) |
| MPU6050 (or ADXL345) | Vibration | I2C, mounted on the idler pulley's stationary bearing housing, not the spinning shaft — mechanically decoupled from the motor (only connected via the belt), so vibration here reads roller/belt wear with less motor-noise bleed-through |
| DS18B20 | Motor casing temperature | 1-Wire, single GPIO (4.7 kΩ pull-up to 3.3V) — a contact probe seated in a small drilled boss in the motor end-bell, not a non-contact read. 12-bit conversion takes ~750 ms, so firmware polls it with a non-blocking two-phase request/read cycle, never a `delay()`. Replaced the MLX90614 IR sensor; there is no second I2C bus any more |
| A3144 Hall sensor + passive magnet | Rotation/splice timing | GPIO interrupt, fires once per belt revolution |
| Relay module | Hard power cutoff | GPIO, wired upstream of INA219 in the power path: 12V(+) → Relay → INA219 → Motor → Supply(-). The motor runs at one fixed speed, so there's no driver/H-bridge stage — the relay is the only switching element between supply and motor. INA219 logic power (VCC/GND) is permanent and independent of the relay, so a post-trip ~0A reading is an independent confirmation the cutoff worked |
| Buck converter (e.g. LM2596) | Steps 12V down to 5V for the ESP32 | Taps the 12V rail upstream of the relay — deliberately unswitched, so the MCU (and the safety loop that commands the relay) stays powered through a trip |
| Buzzer + status LED | HMI | GPIO only — no on-board display; the web dashboard is the actual status readout |

One motor, one node, in this build — no second motor or multi-node fan-out is in scope.

**Zero moving wires principle:** nothing electronic moves with the belt. Only a passive, unpowered magnet rides the belt — no wires, no chip. Every real sensor is bolted to a stationary point and wired to the ESP32 with fixed cables. (Hall sensor: magnet sweeps past it. Accelerometer: on the stationary bearing housing. Temperature: contact probe on the motor casing — stationary, since only the motor's shaft turns, not its body. Current sensor: on stationary motor wiring.) Document this explicitly — it pre-empts an evaluator's obvious question.

## Software architecture — dual-core, true parallel execution
Core 1 and Core 0 are physically separate cores with no scheduler interleaving between them; only Core 0 time-shares with the WiFi stack.

- **Core 1 — `safetyTask`, priority 3** — sensing, calibration, trip decision, black box.
- **Core 0 — `networkTask`, priority 1** — WiFi, WebSocket, JSON serialization, broadcast.
- `loop() { vTaskDelete(NULL); }` — the Arduino `loopTask` deletes itself at first entry, so Core 1 is dedicated to `safetyTask` and nothing can steal cycles from the real-time path.

### Boot order — `setup()` (order is load-bearing, do not reorder)
1. `pinMode(PIN_RELAY, OUTPUT)` driven to RUN — **the literal first statement on boot**, before serial, buses or sensors. Nothing else runs until the power path is in a known state.
2. `Wire.begin()` @ **400 kHz** — the single I2C bus, INA219 + MPU6050. The DS18B20 is 1-Wire on its own GPIO, so there is no second bus to bring up.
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
| PASS 2 — **calibration lock** | `T_nominal = t2 − t1`; derive trip thresholds; derive warn band = trip × 0.80; `periodTracker.reset()`, `warnSticky = 0`; `g_calibrated = true` (write-once lock), LED solid; `p.seq = nextSeq()` stamped *before* the push; `queuePush(CALIBRATION_LOCKED)` | — |
| `ST_STEADY_STATE` | the fast loop below | any raw threshold crossed → `executeTrip(...)` |
| `ST_TRIPPED` | latched, power-cycle only | — |

Thresholds are computed as multiples/offsets of this motor's own measured baseline, not hardcoded constants:
- `T_thresh = T_nominal × 1.25`
- `I_thresh = I_avg × 1.75`
- `a_thresh = a_avg + 2.5g`
- `Temp_thresh = Temp_start + 35.0°C`
- `warn_thresh = trip_thresh × 0.80` (`K_WARN_FRACTION`)

### `ST_STEADY_STATE` fast loop (~500 Hz, non-blocking)
- `sampleUs = micros()` at the top of the pass — this is what `response_us` is measured against.
- INA219 raw mA — every pass.
- MPU6050 `|‖a‖/g − 1.0|` raw g — every pass.
- DS18B20 raw °C — non-blocking two-phase request/read; a 12-bit conversion takes ~750 ms, so the loop issues the request and comes back for the value later. Never a `delay()`, never a blocking read.
- Hall: `hallSnapshot()` → `periodTracker.push()`.
- Black box: `blackBoxPush()` every 20 ms → 100 samples / 2.0 s of pre-incident history.
- **Sensor integrity:** `sensorFaults >= 5` consecutive → `executeTrip(SENSOR_FAILURE)`.
- Heartbeat: `loopsThisWindow++`, reported as `loop_hz` in every packet.
- Yield: `vTaskDelay(1)` — one tick, feeds the Task Watchdog without meaningfully slowing the loop.

#### Raw threshold evaluation — the trip decision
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
6. `p.seq = nextSeq()` — stamped **once**, so both copies of the packet share it.
7. `warn_level = TRIP`.
8. `xQueueOverwrite(qTrip)` — the 1-slot mailbox copy.
9. `queuePush(..., timeout 0)` — the normal-stream copy (deliberately duplicated; see wire contract).
10. `bbDumpPending = true`.

Relay behaviour must never depend on queue or network state — by the time anything is serialized, the contacts are already open.

#### `ST_TRIPPED` — latched
- `assertCutoff()` is re-asserted **every pass**, forever.
- Post-event black box: `while (!g_pbFrozen)` → `postBoxPush()` every 20 ms (50 points / 1.0 s), `vTaskDelay(1)` between pushes (one tick, *not* 50 ms); when the buffer fills → `__sync_synchronize()` then `g_pbFrozen = true`, which is what unblocks Core 0's `POSTTRIP_DUMP`. After that, `vTaskDelay(50 ms)` lockdown idle.
- HARD LOCK — recovery is a power cycle. **No `TELEMETRY` is published after a trip.**

### Warning tier — advisory only, never touches the relay
- Every steady-state pass: `warnSticky |= evaluateWarnings(RAW values)` against `0.80 ×` each trip threshold (current, vibration, temperature, elapsed period).
- Sticky across the 250 ms window; cleared **only** when that window's `TELEMETRY` packet is built (`warn_flags = warnSticky; warnSticky = 0`).
- Purely a report: never sets a GPIO, never blocks, logically separate from the trip decision. `warning.level = "TRIP"` is reserved for `EMERGENCY_TRIP` itself.
- The web layer owns what to *do* with a warning (banner, colour, notification) — firmware only states what it saw.

### Rotation jitter (`rpm_cv_pct`) — predictive, never trips
- `periodTracker` keeps the last 8 shaft periods and reports their coefficient of variation (stddev/mean) as a percentage — the belt-slip/bearing-wear signature, rising well before a hard stall. Reads 0 until at least 3 periods have been measured since calibration lock.
- This number **never** feeds the trip decision — `ROTATION_STALL` is decided purely on `now − lastPassMs` vs `T_thresh`. `rpm_cv_pct` is the earlier-warning companion signal, not a replacement.

### 250ms telemetry averaging (separate from the safety check)
- Accumulate every pass: `accCurrent`, `accVib` (RMS), `accTemp`.
- Current & temperature: simple running mean (steady/slow-drifting signals).
- Vibration: **must** be RMS (square samples → average → sqrt), never a plain mean or a single instantaneous snapshot — a mean cancels toward zero and one sample can land on a near-zero point of the oscillation regardless of real severity.
- Every 250 ms, in **exactly** this order:
  1. `rpm_cv_pct = periodTracker.cvPercent()`
  2. `p.seq = nextSeq()`
  3. `warn_flags = warnSticky; warnSticky = 0`
  4. **Read FIRST**: `mean()`, `rms()`, `mean()`
  5. **THEN** reset the accumulators (reversing 4 and 5 reports zero every time)
  6. `queuePush(TELEMETRY, timeout 0)`
- Every enveloped packet (`TELEMETRY`, `CALIBRATION_LOCKED`, `EMERGENCY_TRIP`) is stamped with a monotonic `seq` **before** the queue push — it's the packet's identity, not a byte offset.

### Core 1 → Core 0 queues
- FreeRTOS queues, fixed-size struct per slot (current + vibration + temp + timestamp as one atomic unit).
- `xQueueSend` from Core 1 uses a **0 timeout**, non-negotiable — a blocking send would stall the real-time loop if Core 0 ever stalls (e.g. mid-WiFi-reconnect). Losing one packet is fine; Core 1 ever waiting is not.
- Core 0's `xQueueReceive` blocks (sleeps at 0% CPU) until a packet arrives — not polling.
- The trip mailbox (`xQueueOverwrite`, 1 slot) is drained by Core 0 unconditionally, first, ahead of the normal telemetry queue every iteration — that's the "sent twice" mechanism: once from the mailbox, once when that same packet also rides the normal stream.

### Core 0 — Network Task (priority 1)
Boot: `WiFi.begin(STA)` with a **15 s timeout** → **STA mode** (`ws://<ip>:81`) or **SoftAP fallback** (`ws://192.168.4.1:81`). Then `webSocket.begin()`; on each client CONNECT, send `HELLO` (carrying `seq`, `thresholds`, `warn_thresholds`, `rpm_cv_pct`) to that client only.

Event loop, strictly in this order:
1. `qTrip` `receive(0)` — drained **first, unconditionally**.
2. if `bbDumpPending` → `BLACKBOX_DUMP` (pre-incident ring, 4 chunks × 25 rows).
3. if `bbSent && !pbSent && g_pbFrozen` → `POSTTRIP_DUMP` — gated on the freeze flag, so the decay curve that proves the 0 A cutoff is never sent half-filled.
4. `qTelemetry` `receive(10 ms)` — blocks/sleeps at 0% CPU, wakes on a packet.

Serializes to JSON (ArduinoJson) and broadcasts.

## Telemetry JSON Contract — summary

**The full contract lives in [`firmware/TELEMETRY_CONTRACT.md`](firmware/TELEMETRY_CONTRACT.md).**
That file is canonical: every field, type, example frame and parsing gotcha. It
is the one both backend and frontend implement against, and if it ever disagrees
with this summary, it wins. What follows is only enough to orient someone
reading this document.

Every message is JSON text over `ws://<ip>:81`. Six message types. The node
**never accepts inbound commands** — inbound frames are read and discarded by
design; the contract is one-way, firmware → dashboard. `type` is what every
consumer switches on.

| `type` | When | Recipient |
|---|---|---|
| `HELLO` | once, on each client connect | that client only (`sendTXT`, not broadcast) |
| `TELEMETRY` | every 250ms in `STEADY_STATE` | broadcast |
| `CALIBRATION_LOCKED` | once, at the second magnet pass | broadcast |
| `EMERGENCY_TRIP` | once per trip, but **sent twice** — dedupe on `seq` | broadcast |
| `BLACKBOX_DUMP` | after a trip, chunked — the 2.0s before | broadcast |
| `POSTTRIP_DUMP` | ~1s after a trip, chunked — the 1.0s after | broadcast |

The handful of rules the rest of this document depends on:

- `TELEMETRY`, `CALIBRATION_LOCKED` and `EMERGENCY_TRIP` share a common
  envelope (`node`, `fw`, `type`, `seq`, `t_ms`, `uptime_s`, `state`,
  `loop_hz`, `relay_open`, `warning`). `HELLO` and the two dump types do not —
  each is its own literal shape.
- `warning.level` is `NONE` · `ALERT` · `TRIP`, with `channels` drawn from
  `CURRENT` · `VIBRATION` · `TEMPERATURE` · `ROTATION`. `ALERT` is **report
  only** — the relay is never touched by it. `TRIP` appears only on
  `EMERGENCY_TRIP`.
- `HELLO` and `CALIBRATION_LOCKED` are the **only** frames carrying
  `thresholds` / `warn_thresholds`. Cache them on receipt; they never repeat.
  Both keys are absent, not zeroed, until `calibrated` is true.
- `relay_open: true` on any packet means the motor is cut — the single field a
  status widget should key on. `loop_hz == 0` means the real-time loop died.
- `current_mA` / `vib_g` / `temperature_c` sit under `metrics` on `TELEMETRY`
  (window statistics) but under `trigger` on `EMERGENCY_TRIP` (raw
  instantaneous). Same names, different parent, different meaning.
- Threshold and baseline values in any example are **illustrative** — measured
  per-motor at boot, read from the wire, never hardcoded.
- `ST_TRIPPED` is terminal: no `TELEMETRY` follows a trip, recovery is a power
  cycle.

**`ai_summary`** (frontend section below) — not yet finalized as a wire format;
needs its own `type` value and shape before backend/frontend integration, see
open items.

## Web / Frontend Architecture
Stack: React + Three.js (digital twin scene) + a dashboard layer (recharts/Chart.js-style graphs), talking to the backend over the same WebSocket connection the backend uses to ingest firmware telemetry.

### WebSocket client (single hook, e.g. `useTelemetrySocket`)
- One connection, one place that parses incoming JSON by message `type` and fans it out: `TELEMETRY` (250ms), `CALIBRATION_LOCKED` (once, on boot), `EMERGENCY_TRIP` (immediate, sent twice — dedupe on `seq`), `BLACKBOX_DUMP` (chunked, pre-trip), `POSTTRIP_DUMP` (chunked, ~1s post-trip), `HELLO` (on connect), and `ai_summary` (see below).
- On connect, expect a `HELLO` first — treat it like `CALIBRATION_LOCKED` for caching `thresholds`/`warn_thresholds`, but gate on `calibrated: true` before trusting them. Seed the `seq` gap-detection baseline from `HELLO.seq`.
- Buffer `BLACKBOX_DUMP` and `POSTTRIP_DUMP` chunks separately (two distinct chunk streams, not a continuation of each other), each by its own `chunk` index until its own `chunks` total have arrived (order isn't guaranteed within either), then splice pre- and post- into one continuous trace for the fault replay. A fresh `EMERGENCY_TRIP` clears any prior in-flight or completed replay of both kinds.
- Keep a bounded client-side ring buffer (e.g. last 100–300 samples) per metric for the graphs — don't let it grow unbounded over a demo run.
- Track a "last telemetry timestamp" separately from the data itself, so the UI can show a stale/disconnected state if packets stop arriving (mirrors the loop-completion heartbeat on the firmware side). Note `ST_TRIPPED` is terminal — no more `TELEMETRY` follows a trip, so going stale after one is expected, not a bug.
- Track the current `warning` object (from whichever enveloped message arrived last) as its own piece of state — `level: "ALERT"` should read as a distinct, amber, report-only tier, separate from both the healthy state and an actual `EMERGENCY_TRIP`.

### 3D Digital Twin (Three.js)
- Belt + pulley + motor geometry, with the **motor mesh** (not the belt) color-mapped to temperature on a heatmap gradient (cool → hot) driven by `metrics.temperature_c` from `TELEMETRY`. This changed from an earlier belt-surface heatmap design when the temperature sensor moved from a non-contact IR read of the belt (MLX90614) to a DS18B20 contact probe on the motor casing — the reading is motor temperature now, not belt temperature, so it belongs on the motor mesh.
- There is still only **one** temperature reading, one physical point (the probe's contact point on the casing), not a thermal field across the whole motor. Apply it as a uniform tint across the motor mesh (simplest, most honest), or a localized "hot zone" falloff centered at the probe's mounting point as an illustrative device — if you do the latter, note in the UI/pitch that it's illustrative, not multi-point sensing, so it doesn't read as an overclaim to evaluators.
- `metrics.vib_rms_g` can drive a small procedural jitter/shake on the pulley or belt mesh — cheap, effective demo signal, and reinforces the "digital twin reacts live" story.
- `metrics.rpm` drives the belt texture's UV scroll speed, so belt motion in the 3D view visually matches the rig's actual current speed, and visibly stops on a trip (`relay_open: true` / `state: "TRIPPED"`).
- `warning.level === "ALERT"` gets its own amber visual state, distinct from both healthy and tripped — that separation is the whole point of the advisory tier.
- On `EMERGENCY_TRIP`: freeze motion, snap the belt/pulley material to a fault color, and surface `cause` directly in the scene, not just a side panel. Treat `cutoff_verified: false` as a distinct, more alarming visual state (different color/persistent banner) — that's a welded-contacts hardware failure, not a normal trip.
- Use the cached `thresholds` to drive where the heatmap/jitter scale "maxes out," so the visual intensity is scaled to this specific motor's actual calibrated limits, not an arbitrary fixed range.

### Dashboard graphs
- Rolling time-series line charts for `current_mA`, `vib_rms_g`, and `temperature_c`, fed from the same ring buffer as the 3D view so both stay in sync.
- Draw **two** reference lines per chart: the red `thresholds` value and the amber `warn_thresholds` value, both cached from whichever of `HELLO` / `CALIBRATION_LOCKED` arrived first — those are the only frames that carry them.
- A dedicated `rpm_cv_pct` chart is the predictive-maintenance story: steady mean RPM with rising jitter is the "we saw it coming" narrative, and it never trips on its own.
- Mark `EMERGENCY_TRIP` events as vertical annotations with their `cause` label, so judges can see cause → effect against the live telemetry. Show `response_us` next to the marker — it's a strong number for the demo (sub-20ms goal).
- Post-trip replay view: `BLACKBOX_DUMP` + `POSTTRIP_DUMP` on one axis with the cutoff instant marked — current dropping to zero *and staying there* is the proof, in a way one `confirm_mA` reading can't be.
- DS18B20 only produces a fresh reading roughly every ~750ms (12-bit conversion time), slower than the 250ms telemetry rate — don't expect it to visibly step on every packet; that's the sensor, not a dashboard bug.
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
- **No shared trip ID across `EMERGENCY_TRIP`, its `BLACKBOX_DUMP`, and its `POSTTRIP_DUMP`** — currently only pairable by `t_ms` proximity, and the two dump types don't even carry `t_ms` at the top level (only inside `samples` rows). Worth adding a `trip_id` to all three if there's time; otherwise document the proximity-matching approach frontend uses.
- **WebSocket-direct vs MQTT+broker** — current design is a direct ESP32→backend WebSocket client; not revisited since.
- Confirm relay module trigger logic level matches ESP32's 3.3V GPIO output (some boards expect 5V and need a logic-level shifter/transistor).
- SoftAP fallback address (`ws://192.168.4.1:81`) should be printed somewhere physical on the rig — if venue WiFi fails, judges' dashboards need to know where to point.
