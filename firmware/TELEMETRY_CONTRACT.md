# ConveyorPulse — Wire Contract (firmware v2.1.0)

Every message the node sends over the WebSocket (`ws://<ip>:81`), exactly as
`motor_guard.ino` v2.1.0 emits it. Six message types, all JSON text frames.

The node **never accepts inbound commands** — inbound frames are read and
discarded by design (N8). This document is one-way: firmware → dashboard.

| `type` | When | Recipient |
|---|---|---|
| `HELLO` | once, on each client connect | that client only (`sendTXT`) |
| `TELEMETRY` | every 250 ms in `STEADY_STATE` | broadcast |
| `CALIBRATION_LOCKED` | once, at the second magnet pass | broadcast |
| `EMERGENCY_TRIP` | once per trip (sent **twice**, see below) | broadcast |
| `BLACKBOX_DUMP` | after a trip, N chunks | broadcast |
| `POSTTRIP_DUMP` | ~1 s after a trip, N chunks | broadcast |

---

## Envelope

`TELEMETRY`, `CALIBRATION_LOCKED` and `EMERGENCY_TRIP` share this envelope.
`HELLO` and the two dump types **do not** — they are listed separately below.

```json
{
  "node": "conveyor-01",
  "fw": "2.1.0",
  "type": "TELEMETRY",
  "seq": 412,
  "t_ms": 103250,
  "uptime_s": 103,
  "state": "STEADY_STATE",
  "loop_hz": 487,
  "relay_open": false,
  "warning": { "level": "NONE", "channels": [], "k_fraction": 0.8 }
}
```

| Field | Type | Notes |
|---|---|---|
| `node` | string | `NODE_ID` |
| `fw` | string | firmware version |
| `type` | string | see table above |
| `seq` | uint32 | **[OPT-12]** monotonic, stamped by Core 1 *before* the queue push |
| `t_ms` | uint32 | `millis()` at the packet, wraps at ~49.7 days |
| `uptime_s` | uint32 | `t_ms / 1000` |
| `state` | string | `BOOT` · `WAITING_PASS_1` · `CALIBRATING` · `STEADY_STATE` · `TRIPPED` |
| `loop_hz` | uint16 | Core 1 heartbeat. **0 means the real-time loop died.** Healthy ≈ 300–500 |
| `relay_open` | bool | `true` = power path open (motor de-energised) |
| `warning` | object | **[OPT-14]** see below |

### `warning` — advisory tier [OPT-14]

```json
"warning": { "level": "ALERT", "channels": ["CURRENT", "TEMPERATURE"], "k_fraction": 0.8 }
```

| Field | Type | Values |
|---|---|---|
| `level` | string | `NONE` · `ALERT` · `TRIP` |
| `channels` | string[] | any of `CURRENT` `VIBRATION` `TEMPERATURE` `ROTATION`; `[]` when level is `NONE` |
| `k_fraction` | float | `K_WARN_FRACTION`, currently `0.8` |

- `ALERT` = a raw sample crossed 80 % of a trip threshold during the last
  250 ms window. **It is a report, not an action** — the relay is untouched.
- `channels` is *sticky across the window*: a channel appears if it was in the
  band at any point in those 250 ms, not only at the instant the packet was built.
- `TRIP` appears only on `EMERGENCY_TRIP`, and describes an event whose cutoff
  has already happened.
- The web layer owns escalation policy (banner, colour, notification, e-mail).
  The firmware only states what it saw.

---

## 1. `HELLO`

Sent to a single client the moment it connects, so a late joiner can render
immediately. **No envelope** — no `t_ms`, no `uptime_s`, no `warning` object.

```json
{
  "node": "conveyor-01",
  "fw": "2.1.0",
  "type": "HELLO",
  "state": "STEADY_STATE",
  "calibrated": true,
  "relay_open": false,
  "loop_hz": 487,
  "seq": 412,
  "rpm_cv_pct": 1.83,
  "thresholds": {
    "current_mA": 1488.375,
    "vib_g": 2.58,
    "temperature_c": 66.2,
    "period_ms": 500
  },
  "warn_thresholds": {
    "current_mA": 1190.7,
    "vib_g": 2.064,
    "temperature_c": 52.96,
    "period_ms": 400
  }
}
```

- `seq` is the **current** counter value, not a packet number — use it as the
  baseline so the first real packet you receive isn't mistaken for a gap.
- `thresholds` and `warn_thresholds` are present **only if `calibrated` is
  true**. Before calibration lock, both keys are absent entirely.

---

## 2. `TELEMETRY` — every 250 ms

```json
{
  "node": "conveyor-01",
  "fw": "2.1.0",
  "type": "TELEMETRY",
  "seq": 413,
  "t_ms": 103500,
  "uptime_s": 103,
  "state": "STEADY_STATE",
  "loop_hz": 487,
  "relay_open": false,
  "warning": { "level": "NONE", "channels": [], "k_fraction": 0.8 },
  "metrics": {
    "current_mA": 862.4,
    "vib_rms_g": 0.091,
    "temperature_c": 34.7,
    "rpm": 149.6,
    "rpm_cv_pct": 1.83
  },
  "queue_drops": 0
}
```

| Field | Type | Meaning |
|---|---|---|
| `metrics.current_mA` | float | window **MEAN**, mA, absolute value |
| `metrics.vib_rms_g` | float | window **TRUE RMS**, g — never a mean (I2) |
| `metrics.temperature_c` | float | window **MEAN**, °C |
| `metrics.rpm` | float | from the most recent shaft period |
| `metrics.rpm_cv_pct` | float | **[OPT-13]** coefficient of variation (stddev/mean) of the last 8 shaft periods, in % |
| `queue_drops` | uint16 | cumulative packets Core 1 could not queue (saturates at 65535) |

**These are window statistics, not trip inputs.** The trip decision uses raw
per-loop values; never reconstruct thresholds from these numbers.

`rpm_cv_pct` is a *predictive* signal and **never trips**. It reads 0 until at
least 3 shaft periods have been measured since calibration lock. Rising CV at a
steady mean RPM is the belt-slip / bearing-wear signature; the stall trip is the
emergency backstop that fires much later.

### Reading `seq` and `queue_drops` together

| `seq` gap | `queue_drops` | Diagnosis |
|---|---|---|
| no | flat | healthy |
| yes | rising | Core 0 could not drain the queue — network task starved or wedged |
| yes | flat | the WebSocket/WiFi link lost the frame in flight |

---

## 3. `CALIBRATION_LOCKED` — once, at the second magnet pass

```json
{
  "node": "conveyor-01",
  "fw": "2.1.0",
  "type": "CALIBRATION_LOCKED",
  "seq": 1,
  "t_ms": 4820,
  "uptime_s": 4,
  "state": "STEADY_STATE",
  "loop_hz": 0,
  "relay_open": false,
  "warning": { "level": "NONE", "channels": [], "k_fraction": 0.8 },
  "baseline": {
    "current_mA": 850.5,
    "vib_g": 0.08,
    "temperature_c": 31.2,
    "period_ms": 400,
    "rpm": 150.0
  },
  "thresholds": {
    "current_mA": 1488.375,
    "vib_g": 2.58,
    "temperature_c": 66.2,
    "period_ms": 500
  },
  "warn_thresholds": {
    "current_mA": 1190.7,
    "vib_g": 2.064,
    "temperature_c": 52.96,
    "period_ms": 400
  },
  "factors": {
    "k_current": 1.75,
    "k_period": 1.25,
    "offset_vib_g": 2.5,
    "offset_temp_c": 35.0
  }
}
```

- `state` reads `STEADY_STATE` — the packet is built as the transition happens.
- `loop_hz` is often `0` here: the first heartbeat window has not closed yet.
- `thresholds` are derived from **this motor's** measured baseline, never
  hardcoded. `warn_thresholds` are `thresholds × 0.8` **[OPT-14]** — the same
  numbers the dashboard should draw as the amber line on each gauge.
- `warn_thresholds.period_ms` is an integer (truncated, not rounded).

---

## 4. `EMERGENCY_TRIP`

**Sent twice, deliberately** — once from the 1-slot trip mailbox, once on the
normal telemetry stream. Both copies are byte-identical, including `seq`.
Deduplicate on `type` + `t_ms` (or on `seq`).

```json
{
  "node": "conveyor-01",
  "fw": "2.1.0",
  "type": "EMERGENCY_TRIP",
  "seq": 414,
  "t_ms": 103612,
  "uptime_s": 103,
  "state": "TRIPPED",
  "loop_hz": 487,
  "relay_open": true,
  "warning": { "level": "TRIP", "channels": ["CURRENT"], "k_fraction": 0.8 },
  "cause": "OVERCURRENT",
  "trigger": {
    "current_mA": 1602.8,
    "vib_g": 0.12,
    "temperature_c": 35.1,
    "rpm": 148.9,
    "rpm_cv_pct": 4.62
  },
  "thresholds": {
    "current_mA": 1488.375,
    "vib_g": 2.58,
    "temperature_c": 66.2,
    "period_ms": 500
  },
  "response_us": 1180,
  "confirm_mA": 0.4,
  "cutoff_verified": true,
  "post_capture_ms": 1000
}
```

| Field | Type | Meaning |
|---|---|---|
| `cause` | string | `OVERCURRENT` · `VIBRATION` · `OVERTEMPERATURE` · `ROTATION_STALL` · `SENSOR_FAILURE` · `CALIBRATION_TIMEOUT` · `NONE` |
| `trigger.*` | float | the **RAW instantaneous** values that caused the trip — never window averages |
| `trigger.rpm_cv_pct` | float | **[OPT-13]** jitter over the last completed window, i.e. how unstable rotation was going *into* the trip |
| `response_us` | uint32 | **measured** µs from sample instant to contacts commanded open — an observation, not a claim |
| `confirm_mA` | float | INA219 read 2 ms **after** the cutoff. `-1` = sensor unreadable |
| `cutoff_verified` | bool | `confirm_mA >= 0 && confirm_mA < 50 mA`. **`false` means the contacts may be welded and the machine may still be live** |
| `post_capture_ms` | uint32 | **[OPT-15]** how much post-event data to expect (`POSTTRIP_CAPACITY × POSTTRIP_SAMPLE_MS`, currently 1000 ms). If no `POSTTRIP_DUMP` follows, it is visibly missing rather than ambiguous |

`warning.channels` on a trip carries the single bit matching `cause`, so the
dashboard can render advisory → trip on one axis.

`SENSOR_FAILURE` and `CALIBRATION_TIMEOUT` can arrive **before** any
`CALIBRATION_LOCKED`. In that case `thresholds` are all zeros — the node tripped
before any threshold existed, which is the fail-safe working as designed.

---

## 5. `BLACKBOX_DUMP` — the 2.0 s before the trip

Chunked, `ceil(count / 25)` frames, ~10 ms apart. **No envelope** — no `fw`,
no `seq`, no `warning`.

```json
{
  "node": "conveyor-01",
  "type": "BLACKBOX_DUMP",
  "chunk": 0,
  "chunks": 4,
  "interval_ms": 20,
  "columns": ["t_ms", "current_mA", "vib_g", "temperature_c"],
  "samples": [
    [101632, 851.2, 0.08, 34.6],
    [101652, 848.7, 0.09, 34.6],
    [101672, 903.4, 0.11, 34.7]
  ]
}
```

| Field | Type | Notes |
|---|---|---|
| `chunk` | uint16 | 0-based index of this frame |
| `chunks` | uint16 | total frames in this dump — reassemble before plotting |
| `interval_ms` | uint16 | nominal sample spacing (20 ms) |
| `columns` | string[] | column order for every row; positional, not keyed |
| `samples` | array[] | rows of `[t_ms, current_mA, vib_g, temperature_c]`, **oldest first** |

- 100-sample circular buffer = 2.0 s of raw pre-incident history, frozen at the
  trip so it is never overwritten.
- Rows are raw per-loop values, not window statistics.
- Sample spacing is *nominal*: use each row's own `t_ms`, not `index × 20`.

---

## 6. `POSTTRIP_DUMP` — the 1.0 s after the trip **[OPT-15]**

Identical shape to `BLACKBOX_DUMP`, same columns and cadence, so the two splice
into one continuous trace across the instant of cutoff. 50 samples → 2 chunks.

```json
{
  "node": "conveyor-01",
  "type": "POSTTRIP_DUMP",
  "chunk": 0,
  "chunks": 2,
  "interval_ms": 20,
  "columns": ["t_ms", "current_mA", "vib_g", "temperature_c"],
  "samples": [
    [103632, 41.7, 0.44, 35.1],
    [103652, 3.2,  0.31, 35.1],
    [103672, 0.4,  0.22, 35.1]
  ]
}
```

**What it proves.** `confirm_mA` is a single reading at one instant. This is the
whole decay curve: current falling to zero and *staying* there, vibration ringing
down as the shaft coasts to a stop. A welded contact, a relay that chatters back
closed, or a load that keeps drawing cannot hide in 50 samples the way it can in
one. Plot it immediately after the black box on the same axes — the step down to
zero is the cutoff.

Arrives ~1 s after `EMERGENCY_TRIP`, because Core 1 must finish filling and
freezing the buffer before Core 0 is allowed to read it.

---

## Message order after a trip

```
EMERGENCY_TRIP        (mailbox copy — first, always)
EMERGENCY_TRIP        (stream copy — identical, dedupe it)
BLACKBOX_DUMP  0..N   (~10 ms apart)
POSTTRIP_DUMP  0..N   (~1 s later, once the post buffer freezes)
<silence>             ST_TRIPPED is terminal; no further telemetry is published
```

After a trip the node publishes **no more `TELEMETRY` packets**. `ST_TRIPPED` is
latched and recovery requires a power cycle — a dashboard that waits for the
stream to resume waits forever. Treat the trip packet as the last word until the
socket drops and a fresh `HELLO` arrives.

---

## Parsing notes

- **Floats are single-precision.** Expect values like `1488.375` and
  `0.09099999815` — round for display, never compare for equality.
- **`NaN`/`Infinity` never appear.** Bad sensor reads are filtered upstream;
  the one sentinel is `confirm_mA: -1` for an unreadable INA219.
- **Unknown keys will appear** as the firmware grows. Ignore what you don't
  know; never fail the parse on an unexpected field.
- **Frames are ≤ 1536 bytes** (`JSON_BUFFER_BYTES`). A dump chunk is the largest
  message; raising `BLACKBOX_CHUNK` without raising the buffer truncates the
  JSON into something unparseable.
- **`t_ms` wraps** at ~49.7 days of uptime. Compare with unsigned subtraction.
- **`relay_open: true` on any packet means the motor is cut.** It is the single
  field a status widget should key on.
