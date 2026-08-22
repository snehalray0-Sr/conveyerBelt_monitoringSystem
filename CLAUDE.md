# ConveyorPulse — Project Context (SIH26008)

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
| INA219 | DC current sensing | I2C — chosen over ACS712/SCT013/ZMCT103C since the motor is DC and current transformers can't sense DC (no changing flux) |
| MPU6050 (or ADXL345) | Vibration | I2C, mounted on stationary bearing housing, not the spinning shaft |
| MLX90614 | Non-contact IR temperature | I2C, aimed across an air gap at belt/roller — has its own ~100s-of-ms internal refresh; polling faster gives no new data |
| A3144 Hall sensor + passive magnet | Rotation/splice timing | GPIO interrupt, fires once per belt revolution |
| Relay module | Hard power cutoff | GPIO, wired upstream of INA219 in the power path: 12V(+) → Relay → INA219 → Motor driver → Motor → Supply(-). INA219 logic power (VCC/GND) is permanent and independent of the relay, so a post-trip ~0A reading is an independent confirmation the cutoff worked |
| L298N (or similar H-bridge) | PWM speed/direction control | Sits between ESP32 and motor, downstream of relay so cutoff removes power regardless of driver state |
| SSD1306 OLED + buzzer + LEDs | HMI | I2C / GPIO |

**Zero moving wires principle:** nothing electronic moves with the belt. Only a passive, unpowered magnet rides the belt — no wires, no chip. Every real sensor is bolted to a stationary point and wired to the ESP32 with fixed cables. (Hall sensor: magnet sweeps past it. Accelerometer: on the stationary bearing housing. IR sensor: non-contact across an air gap. Current sensor: on stationary motor wiring.) Document this explicitly — it pre-empts an evaluator's obvious question.

## Software architecture — dual-core, true parallel execution
Core 1 and Core 0 are physically separate cores with no scheduler interleaving between them; only Core 0 time-shares with the WiFi stack.

### Core 1 — Safety & Real-Time Loop (priority 2)
State machine: `BOOT → WAITING_PASS_1 (10s watchdog) → PASS_1 (t1, begin baseline accumulation) → CALIBRATING → PASS_2 (t2, T_nominal = t2 − t1) → STEADY_STATE`.

Thresholds are computed as multiples/offsets of this motor's own measured baseline, not hardcoded constants:
- `T_thresh = T_nominal × 1.25`
- `I_thresh = I_avg × 1.75`
- `a_thresh = a_avg + 2.5g`
- `Temp_thresh = Temp_start + 35.0°C`

Steady-state loop (non-blocking, as fast as possible):
- Read INA219 current, MPU6050 vibration, MLX90614 temp (throttled to its own refresh rate).
- Safety check always uses the **raw instantaneous** value from that pass — never an averaged/RMS value, which would dilute a real spike below threshold.
- Any value ≥ threshold → relay GPIO set HIGH **before** anything else, buzzer/LED, then an `EMERGENCY_TRIP` packet is queued immediately, bypassing the normal 250ms schedule. Relay behavior must never depend on queue/network state.
- Stall/breakage: never check timing inside the Hall ISR itself (an absent event can't be caught there). ISR only records `last_pulse_time`; a separate periodic watchdog task checks `now() - last_pulse_time > T_thresh`.
- CRITICAL state = logical OR across independent fault sources (stall, overcurrent, overtemp, excess vibration), each vs. its own threshold — any one alone trips the cutoff.

### 250ms telemetry averaging (separate from the safety check)
- Current & temperature: simple running mean (steady/slow-drifting signals).
- Vibration: **must** be RMS (square samples → average → sqrt), never a plain mean or a single instantaneous snapshot — a mean cancels toward zero and one sample can land on a near-zero point of the oscillation regardless of real severity.
- Both patterns: `add(sample)` every fast loop pass; once per 250ms, read out mean()/rms() **first**, then reset (reversing the order reports zero every time).

### Core 1 → Core 0 queue
- FreeRTOS queue, fixed-size struct per slot (current + vibration + temp + timestamp as one atomic unit).
- `xQueueSend` from Core 1 uses a **0 timeout**, non-negotiable — a blocking send would stall the real-time loop if Core 0 ever stalls (e.g. mid-WiFi-reconnect). Losing one packet is fine; Core 1 ever waiting is not.
- Core 0's `xQueueReceive` blocks (sleeps) until a packet arrives — not polling.

### Core 0 — Network Task (priority 1)
Connects WiFi → WebSocket, dequeues packets, serializes to JSON (ArduinoJson), broadcasts to the dashboard.

## Telemetry JSON Contract (canonical — firmware ↔ backend ↔ frontend)
All message types share `node`, `fw`, `type`, `t_ms`, `uptime_s`, `state`, `loop_hz`, `relay_open`. `type` is what every consumer should switch on.

### Common fields (every message type)
| Field | Type | Meaning |
|---|---|---|
| `node` | string | Node identifier, e.g. `"conveyor-01"` |
| `fw` | string | Firmware version |
| `type` | string | `TELEMETRY` · `CALIBRATION_LOCKED` · `EMERGENCY_TRIP` · `BLACKBOX_DUMP` · `HELLO` |
| `t_ms` | uint32 | Device `millis()` at capture. Wraps at ~49.7 days — treat as relative, not wall clock |
| `uptime_s` | uint32 | Seconds since boot |
| `state` | string | `BOOT` · `WAITING_PASS_1` · `CALIBRATING` · `STEADY_STATE` · `TRIPPED` |
| `loop_hz` | uint16 | Core 1 heartbeat. Zero or stale means the real-time loop died — surface this prominently |
| `relay_open` | bool | Firmware's belief about the contactor |

### Contract stability, so the team doesn't argue about it mid-build
- **CONTRACT** (fixed — don't rename, don't restructure, don't assume a different meaning): field names and nesting exactly as written — note `current_mA` sits under `metrics` on `TELEMETRY` but under `trigger` on `EMERGENCY_TRIP`, same name, different parent, different meaning; the `type`/`cause`/`state` enum value sets above; data types (floats stay floats, booleans stay booleans, `t_ms`/`uptime_s` are unsigned integers).
- **ILLUSTRATIVE** (values shown in examples are made up — don't hardcode them): sensor readings (current, vibration, temperature, rpm — live, different every frame), baselines/thresholds (measured per-motor at boot, read from the wire, never hardcoded), runtime timestamps (`loop_hz` depends on the build, `response_us` only appears on a fault).
- **CONFIGURABLE**: multiplier factors (`k_current` etc.) are set in the firmware config block and echoed on the wire — display them, don't assume them.

**`TELEMETRY`** — every 250ms, normal cadence.
```json
{
  "node": "conveyor-01", "fw": "2.0.0", "type": "TELEMETRY",
  "t_ms": 48250, "uptime_s": 48, "state": "STEADY_STATE",
  "loop_hz": 512, "relay_open": false,
  "metrics": {
    "current_mA": 812.44,   // mean over the 250ms window
    "vib_rms_g": 0.0714,    // TRUE RMS over the window
    "temperature_c": 41.19, // mean over the window
    "rpm": 58.62
  },
  "queue_drops": 0          // non-zero = Core 0 fell behind; Core 1 unaffected
}
```
`current_mA`/`temperature_c`/`vib_rms_g` are window statistics, **not** what the safety check evaluates — the safety engine runs on raw instantaneous values on Core 1, this packet is telemetry only.

**`CALIBRATION_LOCKED`** — once, at the second magnet pass on boot.
```json
{
  "node": "conveyor-01", "fw": "2.0.0", "type": "CALIBRATION_LOCKED",
  "t_ms": 3184, "uptime_s": 3, "state": "STEADY_STATE", "loop_hz": 498, "relay_open": false,
  "baseline": { "current_mA": 806.10, "vib_g": 0.0682, "temperature_c": 29.40, "period_ms": 1024, "rpm": 58.59 },
  "thresholds": { "current_mA": 1410.67, "vib_g": 2.5682, "temperature_c": 64.40, "period_ms": 1280 },
  "factors": { "k_current": 1.75, "k_period": 1.25, "offset_vib_g": 2.5, "offset_temp_c": 35.0 }
}
```
This is the **only** frame that carries the thresholds — frontend must cache them client-side on receipt and draw them as reference lines on every chart from then on; they never repeat on the normal stream.

**`EMERGENCY_TRIP`** — immediate, bypasses the 250ms cadence entirely.
```json
{
  "node": "conveyor-01", "fw": "2.0.0", "type": "EMERGENCY_TRIP",
  "t_ms": 61903, "uptime_s": 61, "state": "TRIPPED", "loop_hz": 509, "relay_open": true,
  "cause": "OVERCURRENT",  // OVERCURRENT | VIBRATION | OVERTEMPERATURE | ROTATION_STALL | SENSOR_FAILURE | CALIBRATION_TIMEOUT | NONE
  "trigger": { "current_mA": 1687.20, "vib_g": 0.0931, "temperature_c": 43.88, "rpm": 41.30 }, // RAW instantaneous, never averages
  "thresholds": { "current_mA": 1410.67, "vib_g": 2.5682, "temperature_c": 64.40, "period_ms": 1280 },
  "response_us": 1842,     // MEASURED sample-instant → relay commanded
  "confirm_mA": 0.42,      // post-trip INA219 read; -1 = unreadable
  "cutoff_verified": true  // false here = WELDED CONTACTS — alarm loudly, this is a hardware failure state, not a normal trip
}
```
By the time this is serialized the relay has already opened — the packet reports history, it does not cause the cutoff. `cutoff_verified: false` is a distinct, more severe UI state from a normal trip and should be visually treated as such (e.g. a different alarm color/persistent banner, not just another red trip card). Note `current_mA`/`vib_g`/`temperature_c` live under `trigger` here — same field names as `TELEMETRY`, different parent, raw instantaneous rather than windowed.

**`BLACKBOX_DUMP`** — the pre-incident circular buffer, sent chunked after a trip.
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
Rows are positional per `columns`, not keyed objects — parse by index. Frontend must buffer all `chunks` (keyed by `chunk` index) before rendering, since order of arrival isn't guaranteed on a lossy link. This is what feeds the "seconds leading up to the fault" replay view — pair it with the `EMERGENCY_TRIP` that triggered it via matching `t_ms` proximity, there's no shared trip ID yet (see open items).

**`HELLO`** — connection handshake / current-state snapshot, sent on client connect (and available on request) so a late-joining dashboard doesn't have to wait for the next `CALIBRATION_LOCKED` to get thresholds.
```json
{
  "node": "conveyor-01", "fw": "2.0.0", "type": "HELLO",
  "state": "STEADY_STATE", "calibrated": true,
  "relay_open": false, "loop_hz": 511,
  "thresholds": { "current_mA": 1410.67, "vib_g": 2.5682, "temperature_c": 64.40, "period_ms": 1280 }
}
```
Frontend should send/expect this immediately on WebSocket open and treat it exactly like a `CALIBRATION_LOCKED` for the purpose of caching thresholds — except it also carries `calibrated`, which the dashboard should check before trusting `thresholds` at all (a rig that hasn't finished calibrating yet has no real thresholds to show).

**`ai_summary`** (frontend section below) — not yet finalized as a wire format; needs its own `type` value and shape before backend/frontend integration, see open items.

## Web / Frontend Architecture
Stack: React + Three.js (digital twin scene) + a dashboard layer (recharts/Chart.js-style graphs), talking to the backend over the same WebSocket connection the backend uses to ingest firmware telemetry.

### WebSocket client (single hook, e.g. `useTelemetrySocket`)
- One connection, one place that parses incoming JSON by message `type` and fans it out: `TELEMETRY` (250ms), `CALIBRATION_LOCKED` (once, on boot), `EMERGENCY_TRIP` (immediate), `BLACKBOX_DUMP` (chunked, post-trip), `HELLO` (on connect), and `ai_summary` (see below).
- On connect, expect (or explicitly request) a `HELLO` first — treat it like `CALIBRATION_LOCKED` for caching thresholds, but gate on `calibrated: true` before trusting them.
- Buffer `BLACKBOX_DUMP` chunks by `chunk` index until `chunks` total have arrived (order isn't guaranteed), then reassemble before rendering the pre-fault replay.
- Keep a bounded client-side ring buffer (e.g. last 100–300 samples) per metric for the graphs — don't let it grow unbounded over a demo run.
- Track a "last telemetry timestamp" separately from the data itself, so the UI can show a stale/disconnected state if packets stop arriving (mirrors the loop-completion heartbeat on the firmware side).

### 3D Digital Twin (Three.js)
- Belt + pulley geometry, with the belt surface color-mapped to temperature on a heatmap gradient (cool → hot) driven by `metrics.temperature_c` from `TELEMETRY`.
- Important constraint to design around: there is **one** IR sensor reading one point, not a thermal field across the whole belt. Realistic options:
  - Apply the single reading as a uniform tint across the whole belt mesh (simplest, most honest).
  - Or render a localized "hot zone" falloff centered at the sensor's physical mounting point, purely as a visual device — if you do this, note in the UI/pitch that it's an illustrative gradient, not multi-point sensing, so it doesn't read as an overclaim to evaluators.
- `metrics.vib_rms_g` can drive a small procedural jitter/shake on the pulley or belt mesh — cheap, effective demo signal, and reinforces the "digital twin reacts live" story.
- `metrics.rpm` drives the belt texture's UV scroll speed, so belt motion in the 3D view visually matches the rig's actual current speed, and visibly stops on a trip (`relay_open: true` / `state: "TRIPPED"`).
- On `EMERGENCY_TRIP`: freeze motion, snap the belt/pulley material to a fault color, and surface `cause` directly in the scene, not just a side panel. Treat `cutoff_verified: false` as a distinct, more alarming visual state (different color/persistent banner) — that's a welded-contacts hardware failure, not a normal trip.
- Use the cached `CALIBRATION_LOCKED.thresholds` to drive where the heatmap/jitter scale "maxes out," so the visual intensity is scaled to this specific motor's actual calibrated limits, not an arbitrary fixed range.

### Dashboard graphs
- Rolling time-series line charts for `current_mA`, `vib_rms_g`, and `temperature_c`, fed from the same ring buffer as the 3D view so both stay in sync.
- Draw each `CALIBRATION_LOCKED.thresholds` value as a static reference line on its matching chart the moment that message arrives — it's the only frame that carries them.
- Mark `EMERGENCY_TRIP` events as vertical annotations with their `cause` label, so judges can see cause → effect against the live telemetry. Show `response_us` next to the marker — it's a strong number for the demo (sub-20ms goal).
- Since MLX90614 only updates ~every 100ms internally, don't over-plot it — sampling the graph at the 250ms telemetry rate already matches, no need to poll faster client-side.
- Surface `queue_drops` somewhere small/unobtrusive (e.g. a connection-health indicator) — non-zero means Core 0 fell behind, not a fault, but worth knowing if the dashboard looks laggy during rehearsal.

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
- **No shared trip ID between `EMERGENCY_TRIP` and its `BLACKBOX_DUMP`** — currently only pairable by `t_ms` proximity. Worth adding a `trip_id` to both if there's time; otherwise document the proximity-matching approach frontend uses.
- **WebSocket-direct vs MQTT+broker**: current design is a direct ESP32→backend WebSocket client. 
- Confirm relay module trigger logic level matches ESP32's 3.3V GPIO output (some boards expect 5V and need a logic-level shifter/transistor).