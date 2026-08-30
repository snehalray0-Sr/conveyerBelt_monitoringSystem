# ConveyorPulse — Wire Contract (firmware v2.3.0)

**Canonical.** This file is the single source of truth for the telemetry wire
format across firmware, backend and frontend. The root `CLAUDE.md` carries only
a summary and points here — if the two ever disagree, this file wins.

Every message the node sends over the WebSocket (`ws://<ip>:81`), exactly as
`motor_guard.ino` v2.3.0 emits it. Six message types, all JSON text frames.

**v2.3.0 change note.** Added four predictive signals — belt force, thermal
resistance, vibration residual, belt elongation — as new fields on the existing
`TELEMETRY` / `CALIBRATION_LOCKED` / `EMERGENCY_TRIP` / `HELLO` frames and four
new `cause` / `warning.channels` values. No message type, existing field name,
or existing field meaning changed. Relay behaviour is unchanged: cutoff is
still instant and unconditional on any trip cause, old or new — nothing about
these additions delays or gates `assertCutoff()`.

The node **never accepts inbound commands** — inbound frames are read and
discarded by design. This document is one-way: firmware → dashboard.

| `type` | When | Recipient |
|---|---|---|
| `HELLO` | once, on each client connect | that client only (`sendTXT`) |
| `TELEMETRY` | every 250 ms in `STEADY_STATE` | broadcast |
| `CALIBRATION_LOCKED` | once, at the second magnet pass | broadcast |
| `EMERGENCY_TRIP` | once per trip (sent **twice**, see below) | broadcast |
| `BLACKBOX_DUMP` | after a trip, N chunks | broadcast |
| `POSTTRIP_DUMP` | ~1 s after a trip, N chunks | broadcast |

---

## What is fixed, what is not

Settle this before arguing about it mid-build.

- **CONTRACT** (fixed — don't rename, don't restructure, don't assume a
  different meaning): field names and nesting exactly as written; the
  `type` / `cause` / `state` / `warning.level` / `warning.channels` enum value
  sets; data types (floats are single-precision, booleans stay booleans,
  `t_ms` / `uptime_s` / `seq` are unsigned integers).
- **ILLUSTRATIVE** (values in the examples below are made up — never hardcode
  them): all sensor readings, baselines, thresholds and `warn_thresholds`
  (measured per-motor at boot, read from the wire), and runtime numbers
  (`loop_hz` depends on the build, `response_us` only appears on a fault).
- **CONFIGURABLE**: the multiplier factors (`k_current` etc.) and
  `warning.k_fraction` live in the firmware config block and are echoed on the
  wire — display them, don't assume them.

**Watch the parent.** `current_mA`, `vib_g` and `temperature_c` appear under
`metrics` on `TELEMETRY` (window statistics) and under `trigger` on
`EMERGENCY_TRIP` (raw instantaneous). Same names, different parent, different
meaning. Never mix them.

---

## Envelope

`TELEMETRY`, `CALIBRATION_LOCKED` and `EMERGENCY_TRIP` share this envelope.
`HELLO` and the two dump types **do not** — they are listed separately below.

```json
{
  "node": "conveyor-01",
  "fw": "2.3.0",
  "type": "TELEMETRY",
  "seq": 1234,
  "t_ms": 48250,
  "uptime_s": 48,
  "state": "STEADY_STATE",
  "loop_hz": 512,
  "relay_open": false,
  "warning": { "level": "NONE", "channels": [], "k_fraction": 0.80 }
}
```

| Field | Type | Notes |
|---|---|---|
| `node` | string | `NODE_ID` |
| `fw` | string | firmware version |
| `type` | string | see table above |
| `seq` | uint32 | monotonic, stamped by Core 1 *before* the queue push. **Absent on both dump types** — they don't go through the shared packet path |
| `t_ms` | uint32 | `millis()` at the packet, wraps at ~49.7 days. **Absent on `HELLO`** (a snapshot, not a stamped event) and on both dump types |
| `uptime_s` | uint32 | `t_ms / 1000`. Same absences as `t_ms` |
| `state` | string | `BOOT` · `WAITING_PASS_1` · `CALIBRATING` · `STEADY_STATE` · `TRIPPED` |
| `loop_hz` | uint16 | Core 1 heartbeat. **0 means the real-time loop died.** Healthy ≈ 300–500 |
| `relay_open` | bool | `true` = power path open (motor de-energised) |
| `warning` | object | advisory tier, see below. Absent on `HELLO` and both dump types |

### `warning` — advisory tier

```json
"warning": { "level": "ALERT", "channels": ["CURRENT", "TEMPERATURE"], "k_fraction": 0.80 }
```

| Field | Type | Values |
|---|---|---|
| `level` | string | `NONE` · `ALERT` · `TRIP` |
| `channels` | string[] | any of `CURRENT` `VIBRATION` `TEMPERATURE` `ROTATION` `BELT_FORCE` `BEARING_THERMAL` `BEARING_VIBRATION` `BELT_ELONGATION`; `[]` when level is `NONE` |
| `k_fraction` | float | `K_WARN_FRACTION`, currently `0.80`, echoed so the frontend never hardcodes it |

The four new channels (v2.3.0) are **predictive-maintenance signals** derived
from the same three sensors the node already has (INA219, MPU6050, DS18B20) —
no new hardware for `BELT_FORCE`/`BEARING_THERMAL`/`BEARING_VIBRATION`. See
§2/§3/§4 below for what each one means and how its threshold is derived.
`BELT_ELONGATION` is the one exception: it requires a **second passive magnet**
on the belt, sharing the existing hall sensor (see §3 "Belt elongation").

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
  "fw": "2.3.0",
  "type": "HELLO",
  "state": "STEADY_STATE",
  "calibrated": true,
  "relay_open": false,
  "loop_hz": 511,
  "seq": 1234,
  "rpm_cv_pct": 1.8,
  "thresholds": {
    "current_mA": 1410.67,
    "vib_g": 2.5682,
    "temperature_c": 64.40,
    "period_ms": 1280,
    "belt_force_n": 101.11,
    "vib_residual_trip_g": 1.75,
    "belt_elongation_trip_pct": 8.0,
    "thermal_resistance_c_per_w": 0.0,
    "thermal_baseline_locked": false
  },
  "warn_thresholds": {
    "current_mA": 1128.54,
    "vib_g": 2.1546,
    "temperature_c": 51.52,
    "period_ms": 1024,
    "belt_force_n": 80.89,
    "belt_elongation_pct": 3.0
  }
}
```

- `seq` is the **current** counter value, not a packet number — use it as the
  baseline so the first real packet you receive isn't mistaken for a gap.
- `thresholds` and `warn_thresholds` are present **only if `calibrated` is
  true**. Before calibration lock, both keys are absent entirely — check
  `calibrated` before trusting either.
- Together with `CALIBRATION_LOCKED`, this is the only frame that carries
  thresholds. Cache them client-side on receipt; they never repeat on the
  normal stream.
- `thresholds.thermal_resistance_c_per_w` / `thresholds.thermal_baseline_locked`
  (v2.3.0) are a **second, independent lock** on top of `calibrated` — see §3
  "Thermal resistance" below. `calibrated: true` does **not** imply the thermal
  figure is ready; gate on `thermal_baseline_locked` specifically. Until it
  flips true, treat `thermal_resistance_c_per_w` as not-yet-meaningful (it
  reads `0.0`), not as "healthy."

---

## 2. `TELEMETRY` — every 250 ms

```json
{
  "node": "conveyor-01",
  "fw": "2.3.0",
  "type": "TELEMETRY",
  "seq": 1234,
  "t_ms": 48250,
  "uptime_s": 48,
  "state": "STEADY_STATE",
  "loop_hz": 512,
  "relay_open": false,
  "warning": { "level": "NONE", "channels": [], "k_fraction": 0.80 },
  "metrics": {
    "current_mA": 812.44,
    "vib_rms_g": 0.0714,
    "temperature_c": 41.19,
    "rpm": 58.62,
    "rpm_cv_pct": 1.8,
    "belt_force_n": 62.30,
    "belt_speed_mps": 0.26,
    "thermal_resistance_c_per_w": 1.42,
    "thermal_baseline_locked": true,
    "vib_residual_g": 0.02,
    "vib_predicted_g": 0.051,
    "belt_elongation_pct": 0.6
  },
  "queue_drops": 0
}
```

| Field | Type | Meaning |
|---|---|---|
| `metrics.current_mA` | float | window **MEAN**, mA, absolute value |
| `metrics.vib_rms_g` | float | window **TRUE RMS**, g — never a mean |
| `metrics.temperature_c` | float | window **MEAN**, °C |
| `metrics.rpm` | float | from the most recent shaft period |
| `metrics.rpm_cv_pct` | float | coefficient of variation (stddev/mean) of the last 8 shaft periods, in % |
| `metrics.belt_force_n` | float | window **MEAN** `F = (V×I)/v_belt`, Newtons. `0.0` while the shaft is stopped/near-stopped (that condition is `ROTATION_STALL`'s job, not this one's) |
| `metrics.belt_speed_mps` | float | instantaneous, updates once per revolution like `rpm` |
| `metrics.thermal_resistance_c_per_w` | float | window **MEAN** `R_th = (T_bearing − T_ambient)/(V×I)`, °C/W. **Not meaningful until `thermal_baseline_locked` is `true`** — see below |
| `metrics.thermal_baseline_locked` | bool | gates `thermal_resistance_c_per_w` and the `BEARING_THERMAL` warning/trip. `false` for a fixed warm-up window after calibration lock (default 60 s bench value), independent of `calibrated` |
| `metrics.vib_residual_g` | float | window **MEAN** vibration **not explained by load**: `measured − predicted`, clamped at 0 |
| `metrics.vib_predicted_g` | float | window **MEAN** of what this motor's own baseline load/vibration ratio predicts for the current draw right now |
| `metrics.belt_elongation_pct` | float | instantaneous, updates once per revolution — % growth of the magnet-to-magnet gap time vs. the gap measured at calibration lock |
| `queue_drops` | uint16 | cumulative packets Core 1 could not queue (saturates at 65535) |

**These are window statistics, not trip inputs.** The trip decision uses raw
per-loop values; never reconstruct thresholds from these numbers.

`rpm_cv_pct` is a *predictive* signal and **never trips**. It reads 0 until at
least 3 shaft periods have been measured since calibration lock. Rising CV at a
steady mean RPM is the belt-slip / bearing-wear signature; the stall trip is the
emergency backstop that fires much later.

### v2.3.0 predictive signals — what each one is for

- **Belt force** (`belt_force_n`) distinguishes a heavily *loaded but healthy*
  belt (high power, high speed → moderate force) from a *soft jam* (elevated
  current but collapsing speed → high force). Threshold is derived from this
  motor's own baseline current + nominal RPM at calibration lock — never a
  hardcoded Newton figure. Trips as `BELT_JAM`, distinct from `ROTATION_STALL`.
- **Thermal resistance** (`thermal_resistance_c_per_w`) is a load- and
  ambient-swing-independent bearing-health figure, but only meaningful at
  thermal steady state — the ~one-revolution calibration window is far too
  short for it (thermal time constants are minutes, not seconds). It is
  baselined separately, inside `STEADY_STATE`, over a warm-up window
  (`THERMAL_BASELINE_WINDOW_MS`, 60 s by default on the bench rig — tune up for
  a real shift). **Always check `thermal_baseline_locked` before trusting or
  displaying this figure**; before it locks the field reads `0.0`, which means
  "not ready," not "cold." Trips as `BEARING_DEGRADATION`.
- **Vibration residual** (`vib_residual_g` / `vib_predicted_g`) isolates
  vibration that this motor's own current-vs-vibration baseline does *not*
  explain — the bearing-wear signature a fixed vibration threshold can't see
  because raw vibration legitimately rises with load too. Trips as
  `BEARING_WEAR`.
- **Belt elongation** (`belt_elongation_pct`) — see the dedicated note under
  §3 `CALIBRATION_LOCKED` below; it needs a second magnet on the belt.

The DS18B20 needs ~750 ms for a 12-bit conversion — slower than the 250 ms
telemetry cadence — so `temperature_c` will not visibly step on every packet.
That is the sensor, not a bug.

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
  "fw": "2.3.0",
  "type": "CALIBRATION_LOCKED",
  "seq": 1,
  "t_ms": 3184,
  "uptime_s": 3,
  "state": "STEADY_STATE",
  "loop_hz": 498,
  "relay_open": false,
  "warning": { "level": "NONE", "channels": [], "k_fraction": 0.80 },
  "baseline": {
    "current_mA": 806.10,
    "vib_g": 0.0682,
    "temperature_c": 29.40,
    "period_ms": 1024,
    "rpm": 58.59,
    "belt_force_n": 57.78,
    "belt_gap_ms": 214,
    "vib_to_current_g_per_a": 0.0846
  },
  "thresholds": {
    "current_mA": 1410.67,
    "vib_g": 2.5682,
    "temperature_c": 64.40,
    "period_ms": 1280,
    "belt_force_n": 101.11,
    "vib_residual_warn_g": 1.0,
    "vib_residual_trip_g": 1.75,
    "belt_elongation_warn_pct": 3.0,
    "belt_elongation_trip_pct": 8.0,
    "thermal_resistance_c_per_w": 0.0,
    "thermal_baseline_locked": false
  },
  "warn_thresholds": {
    "current_mA": 1128.54,
    "vib_g": 2.1546,
    "temperature_c": 51.52,
    "period_ms": 1024,
    "belt_force_n": 80.89
  },
  "factors": {
    "k_current": 1.75,
    "k_period": 1.25,
    "offset_vib_g": 2.5,
    "offset_temp_c": 35.0,
    "k_belt_force": 1.75,
    "k_thermal_resistance": 2.60
  }
}
```

- `state` reads `STEADY_STATE` — the packet is built as the transition happens.
- `loop_hz` may read low or `0` here: the first heartbeat window has not
  necessarily closed yet.
- `thresholds` are derived from **this motor's** measured baseline, never
  hardcoded. `warn_thresholds` are `thresholds × 0.80` — the same numbers the
  dashboard should draw as the amber line on each gauge, with `thresholds` as
  the red line.
- `warn_thresholds.period_ms` is an integer (truncated, not rounded).
- `thresholds.thermal_resistance_c_per_w` is **always `0.0` on this packet** —
  it always arrives before the separate thermal warm-up window has had time to
  close (see the TELEMETRY section above). Poll `metrics.thermal_baseline_locked`
  on the `TELEMETRY` stream instead of expecting a second `CALIBRATION_LOCKED`.
- `baseline.belt_gap_ms` is the healthy magnet-to-magnet interval, in ms,
  measured once during this same calibration window. **`0` means the second
  magnet never triggered the sensor during calibration** — either it isn't
  mounted yet or it's mounted somewhere the timing didn't catch. `0` here means
  `BELT_ELONGATION` monitoring stays silently inactive (same "not ready"
  posture as everything else pre-lock) — it is not an error frame.
- `baseline.vib_to_current_g_per_a` is this motor's own vibration-per-amp
  slope; `metrics.vib_predicted_g` on `TELEMETRY` is this multiplied by the
  live current draw.

### Belt elongation — requires a second magnet, shares the existing hall sensor

`BELT_ELONGATION` (v2.3.0) reuses the **same** hall sensor/pin the node has
always had for rotation sensing — no new GPIO, no new interrupt on the wire or
in firmware. A second passive magnet rides the belt at a fixed point (e.g. near
the splice); the sensor cannot tell the two magnets apart, so firmware
classifies pulses by arrival parity. This has one hardware precondition that
matters to anyone consuming this field: **both magnets must physically be
mounted**. With only the original single magnet present, every other pulse is
misclassified, `rpm`/stall timing degrades to roughly half its designed
responsiveness, and `belt_gap_ms` stays `0` (elongation monitoring simply never
activates — it fails quiet, not wrong). If `belt_elongation_pct` looks flat at
0 across a long run and `belt_gap_ms` in the `CALIBRATION_LOCKED` baseline was
`0`, that is the second magnet not being seen, not a healthy belt.

---

## 4. `EMERGENCY_TRIP`

**Sent twice, deliberately** — once from the 1-slot trip mailbox, once on the
normal telemetry stream. Both copies are byte-identical, including `seq`.
Deduplicate on `seq` (or on `type` + `t_ms`).

```json
{
  "node": "conveyor-01",
  "fw": "2.3.0",
  "type": "EMERGENCY_TRIP",
  "seq": 1235,
  "t_ms": 61903,
  "uptime_s": 61,
  "state": "TRIPPED",
  "loop_hz": 509,
  "relay_open": true,
  "warning": { "level": "TRIP", "channels": ["CURRENT"], "k_fraction": 0.80 },
  "cause": "OVERCURRENT",
  "trigger": {
    "current_mA": 1687.20,
    "vib_g": 0.0931,
    "temperature_c": 43.88,
    "rpm": 41.30,
    "rpm_cv_pct": 2.4,
    "belt_force_n": 58.10,
    "belt_speed_mps": 0.18,
    "thermal_resistance_c_per_w": 1.51,
    "vib_residual_g": 0.03,
    "vib_predicted_g": 0.11,
    "belt_elongation_pct": 0.9
  },
  "thresholds": {
    "current_mA": 1410.67,
    "vib_g": 2.5682,
    "temperature_c": 64.40,
    "period_ms": 1280,
    "belt_force_n": 101.11,
    "thermal_resistance_c_per_w": 3.51,
    "vib_residual_trip_g": 1.75,
    "belt_elongation_trip_pct": 8.0
  },
  "response_us": 1842,
  "confirm_mA": 0.42,
  "cutoff_verified": true,
  "post_capture_ms": 1000
}
```

| Field | Type | Meaning |
|---|---|---|
| `cause` | string | `OVERCURRENT` · `VIBRATION` · `OVERTEMPERATURE` · `ROTATION_STALL` · `SENSOR_FAILURE` · `CALIBRATION_TIMEOUT` · `BELT_JAM` · `BEARING_DEGRADATION` · `BEARING_WEAR` · `BELT_ELONGATION` · `NONE` |
| `trigger.*` | float | the **RAW instantaneous** values that caused the trip — never window averages |
| `trigger.rpm_cv_pct` | float | jitter over the last completed window, i.e. how unstable rotation was going *into* the trip |
| `trigger.belt_force_n` / `belt_speed_mps` | float | RAW, present on every trip regardless of `cause` (v2.3.0 fields) |
| `trigger.thermal_resistance_c_per_w` | float | RAW; `0.0` if the thermal baseline window had not closed at the moment of the trip — a trip can still be caused by something else while this reads `0.0` |
| `trigger.vib_residual_g` / `vib_predicted_g` | float | RAW |
| `trigger.belt_elongation_pct` | float | last computed value (updates once per revolution, so may be up to one revolution stale relative to the trip instant) |
| `thresholds.thermal_resistance_c_per_w` | float | `0.0` if the thermal baseline never locked before this trip — irrelevant unless `cause` is `BEARING_DEGRADATION` |
| `response_us` | uint32 | **measured** µs from sample instant to contacts commanded open — an observation, not a claim |
| `confirm_mA` | float | INA219 read 2 ms **after** the cutoff. `-1` = sensor unreadable |
| `cutoff_verified` | bool | `confirm_mA >= 0 && confirm_mA < 50 mA`. **`false` means the contacts may be welded and the machine may still be live** |
| `post_capture_ms` | uint32 | how much post-event data to expect (`POSTTRIP_CAPACITY × POSTTRIP_SAMPLE_MS`, currently 1000 ms). If no `POSTTRIP_DUMP` follows, it is visibly missing rather than ambiguous |

By the time this frame is serialized the relay has already opened — the packet
reports history, it does not cause the cutoff.

`cutoff_verified: false` is a **more severe UI state than a normal trip** and
should look different: a distinct alarm colour and a persistent banner, not just
another red trip card. It is a hardware failure, not a fault the rig handled.

`warning.channels` on a trip carries the single bit matching `cause`, so the
dashboard can render advisory → trip on one axis.

`SENSOR_FAILURE` and `CALIBRATION_TIMEOUT` can arrive **before** any
`CALIBRATION_LOCKED`. In that case `thresholds` are all zeros — the node tripped
before any threshold existed, which is the fail-safe working as designed.

---

## 5. `BLACKBOX_DUMP` — the 2.0 s before the trip

Chunked, `ceil(count / 25)` frames, ~10 ms apart. **No envelope** — no `fw`,
no `seq`, no `t_ms`/`uptime_s`, no `warning`.

```json
{
  "node": "conveyor-01",
  "type": "BLACKBOX_DUMP",
  "chunk": 0,
  "chunks": 4,
  "interval_ms": 20,
  "columns": ["t_ms", "current_mA", "vib_g", "temperature_c"],
  "samples": [
    [59920, 809.11, 0.070, 43.1],
    [59940, 815.63, 0.072, 43.1],
    [59960, 848.20, 0.079, 43.2]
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
- Buffer every chunk by its `chunk` index before rendering — arrival order is
  not guaranteed on a lossy link.

---

## 6. `POSTTRIP_DUMP` — the 1.0 s after the trip

Identical shape to `BLACKBOX_DUMP`, same columns and cadence, so the two splice
into one continuous trace across the instant of cutoff. 50 samples → 2 chunks.
It is a **separate** chunk stream, not a continuation of the black box: buffer
the two independently, each to its own `chunks` total.

```json
{
  "node": "conveyor-01",
  "type": "POSTTRIP_DUMP",
  "chunk": 0,
  "chunks": 2,
  "interval_ms": 20,
  "columns": ["t_ms", "current_mA", "vib_g", "temperature_c"],
  "samples": [
    [61903, 1680.40, 0.09, 43.9],
    [61923, 210.70,  0.06, 43.8],
    [61943, 0.40,    0.04, 43.8]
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

A fresh `EMERGENCY_TRIP` invalidates any earlier replay still being assembled —
clear both dump buffers when one arrives.

There is no shared trip ID yet. `EMERGENCY_TRIP`, its `BLACKBOX_DUMP` and its
`POSTTRIP_DUMP` are pairable only by `t_ms` proximity, and the dumps carry
`t_ms` only inside their `samples` rows.

---

## Parsing notes

- **Floats are single-precision.** Expect values like `1488.375` and
  `0.09099999815` — round for display, never compare for equality.
- **`NaN`/`Infinity` never appear.** Bad sensor reads are filtered upstream;
  the one sentinel is `confirm_mA: -1` for an unreadable INA219.
- **Unknown keys will appear** as the firmware grows. Ignore what you don't
  know; never fail the parse on an unexpected field.
- **Frames are ≤ 2048 bytes** (`JSON_BUFFER_BYTES`, raised from 1536 in v2.3.0
  for the new metrics/thresholds fields). A dump chunk is the largest message;
  raising `BLACKBOX_CHUNK` without raising the buffer truncates the JSON into
  something unparseable.
- **`t_ms` wraps** at ~49.7 days of uptime. Compare with unsigned subtraction.
- **`relay_open: true` on any packet means the motor is cut.** It is the single
  field a status widget should key on.
