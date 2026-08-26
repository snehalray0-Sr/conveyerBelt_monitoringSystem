// Wire-format types for the firmware -> backend -> frontend telemetry contract.
// Mirrors the JSON contract documented in the root CLAUDE.md 1:1 — field names,
// nesting, and enum values are CONTRACT (fixed). Do not rename anything here
// without also updating CLAUDE.md and the firmware/backend sides in lockstep.
// Contract version: firmware v2.1.0.

/** State machine values reported in the `state` field of every message. */
export type RigState =
  | "BOOT"
  | "WAITING_PASS_1"
  | "CALIBRATING"
  | "STEADY_STATE"
  | "TRIPPED"

/** Root cause enum carried on EMERGENCY_TRIP. */
export type TripCause =
  | "OVERCURRENT"
  | "VIBRATION"
  | "OVERTEMPERATURE"
  | "ROTATION_STALL"
  | "SENSOR_FAILURE"
  | "CALIBRATION_TIMEOUT"
  | "NONE"

/** [OPT-14] Advisory tier. `TRIP` only ever appears on EMERGENCY_TRIP. */
export type WarningLevel = "NONE" | "ALERT" | "TRIP"

/** Which raw channel(s) were in the warning band. Empty when level is NONE. */
export type WarningChannel = "CURRENT" | "VIBRATION" | "TEMPERATURE" | "ROTATION"

/** [OPT-14] Report-only advisory tier carried on every enveloped message.
 * A raw sample crossing `k_fraction` (currently 0.8) of its trip threshold
 * during the last 250ms window sets `level: "ALERT"` — the relay is
 * untouched, this is purely informational. `channels` is STICKY across the
 * window: a channel appears if it was in-band at ANY point in those 250ms,
 * not only at the instant the packet was built. The web layer owns
 * escalation policy (banner/colour/notification) — firmware only reports
 * what it saw. */
export interface WarningInfo {
  level: WarningLevel
  channels: WarningChannel[]
  k_fraction: number
}

/** Shared shape of the calibrated safety thresholds — appears on
 * CALIBRATION_LOCKED, EMERGENCY_TRIP, and HELLO. */
export interface Thresholds {
  current_mA: number
  vib_g: number
  temperature_c: number
  period_ms: number
}

/** [OPT-14] `thresholds * warning.k_fraction` (currently 0.8) — the amber
 * reference line for each gauge/chart. `period_ms` is truncated by the
 * firmware, not rounded. Same shape as Thresholds, kept as a distinct alias
 * so call sites read as intentional rather than a copy-paste of the trip
 * value. */
export type WarnThresholds = Thresholds

/** Per-motor baseline captured during the two-pass calibration routine. */
export interface Baseline {
  current_mA: number
  vib_g: number
  temperature_c: number
  period_ms: number
  rpm: number
}

/** Configurable multiplier/offset factors used to derive thresholds from
 * the baseline. Echoed on the wire so the dashboard never has to assume them. */
export interface CalibrationFactors {
  k_current: number
  k_period: number
  offset_vib_g: number
  offset_temp_c: number
}

/** Envelope shared by TELEMETRY, CALIBRATION_LOCKED and EMERGENCY_TRIP only.
 * HELLO and the two *_DUMP types do NOT use this envelope — each is typed
 * separately below to match its own literal wire shape. */
interface CommonFields {
  node: string
  fw: string
  /** [OPT-12] Monotonic, stamped by Core 1 before the queue push. EMERGENCY_TRIP
   * is sent twice (mailbox copy + stream copy) with an identical `seq` —
   * dedupe on it rather than assuming one packet per trip. */
  seq: number
  t_ms: number
  uptime_s: number
  state: RigState
  loop_hz: number
  relay_open: boolean
  warning: WarningInfo
}

/** Normal 250ms cadence packet. `metrics` are window statistics (mean/RMS) —
 * NOT what the firmware's safety check evaluates. Safety trips are decided on
 * Core 1 from raw instantaneous samples; this packet is telemetry only. */
export interface TelemetryMessage extends CommonFields {
  type: "TELEMETRY"
  metrics: {
    current_mA: number
    vib_rms_g: number
    temperature_c: number
    rpm: number
    /** [OPT-13] Coefficient of variation (stddev/mean) of the last 8 shaft
     * periods, in %. Reads 0 until at least 3 periods have been measured
     * since calibration lock. NEVER trips — it's the belt-slip/bearing-wear
     * predictive signature; the stall trip is the backstop that fires much
     * later on a raw period timeout. */
    rpm_cv_pct: number
  }
  /** Non-zero = Core 0 fell behind the queue. Not a fault — Core 1 is unaffected. */
  queue_drops: number
}

/** Sent once, at the second magnet pass on boot. This is the ONLY frame that
 * carries `thresholds`/`warn_thresholds` on the normal stream — cache both
 * client-side on receipt and draw reference lines on charts from then on. */
export interface CalibrationLockedMessage extends CommonFields {
  type: "CALIBRATION_LOCKED"
  baseline: Baseline
  thresholds: Thresholds
  warn_thresholds: WarnThresholds
  factors: CalibrationFactors
}

/** Sent TWICE, deliberately (1-slot trip mailbox + normal telemetry stream) —
 * both copies byte-identical, including `seq`. Deduplicate on `seq` (or
 * `type` + `t_ms`). By the time this is serialized the relay has ALREADY
 * opened — this packet reports history, it does not cause the cutoff. */
export interface EmergencyTripMessage extends CommonFields {
  type: "EMERGENCY_TRIP"
  cause: TripCause
  /** RAW instantaneous readings at the moment of trip — never averages. */
  trigger: {
    current_mA: number
    vib_g: number
    temperature_c: number
    rpm: number
    /** [OPT-13] Rotation jitter over the last completed window, i.e. how
     * unstable rotation was going INTO the trip. */
    rpm_cv_pct: number
  }
  /** All zeros when this trip (SENSOR_FAILURE / CALIBRATION_TIMEOUT) fired
   * before any CALIBRATION_LOCKED ever happened — the fail-safe working as
   * designed, not a data error. */
  thresholds: Thresholds
  /** Measured sample-instant -> relay-commanded latency, in microseconds. An
   * observation, not a claim. */
  response_us: number
  /** Post-trip INA219 read, 2ms after cutoff. -1 means unreadable. */
  confirm_mA: number
  /** `confirm_mA >= 0 && confirm_mA < 50mA`. false = WELDED CONTACTS — a
   * hardware failure state, distinct from (and more severe than) a normal
   * trip. Must be visually treated differently. */
  cutoff_verified: boolean
  /** [OPT-15] How much POSTTRIP_DUMP data to expect, in ms. If none follows,
   * it is visibly missing rather than ambiguous. */
  post_capture_ms: number
}

/** Shared row shape for BLACKBOX_DUMP and POSTTRIP_DUMP. Rows are POSITIONAL
 * per `columns`, not keyed objects. Chunk arrival order is not guaranteed on
 * a lossy link — buffer by `chunk` index until `chunks` total have arrived
 * before reassembling/rendering. Sample spacing is nominal: use each row's
 * own `t_ms`, not `index * interval_ms`.
 *
 * Neither dump type carries the common envelope — no `fw`, no `seq`, no
 * `warning`. */
interface DumpFields {
  node: string
  chunk: number
  chunks: number
  interval_ms: number
  columns: ["t_ms", "current_mA", "vib_g", "temperature_c"]
  samples: [number, number, number, number][]
}

/** The 2.0s BEFORE the trip: 100-sample circular buffer frozen at the
 * instant of cutoff so it's never overwritten, chunked ~10ms apart. */
export interface BlackboxDumpMessage extends DumpFields {
  type: "BLACKBOX_DUMP"
}

/** [OPT-15] The 1.0s AFTER the trip: 50 samples, same columns/cadence as
 * BLACKBOX_DUMP so the two splice into one continuous trace across the
 * instant of cutoff. Arrives ~1s after EMERGENCY_TRIP (Core 1 must finish
 * filling and freezing the post buffer before Core 0 may read it). Proves
 * the decay to zero and stays there — a welded contact or chattering relay
 * can't hide in 50 samples the way it can in one `confirm_mA` reading. */
export interface PosttripDumpMessage extends DumpFields {
  type: "POSTTRIP_DUMP"
}

/** Connection handshake / current-state snapshot sent to a single client the
 * moment it connects (`sendTXT`, not broadcast), so a late-joining dashboard
 * doesn't have to wait for the next CALIBRATION_LOCKED to get thresholds.
 * NO envelope — no `t_ms`, no `uptime_s`, no `warning`. Treat like
 * CALIBRATION_LOCKED for caching thresholds, EXCEPT gate on `calibrated`
 * first: `thresholds`/`warn_thresholds` are present ONLY if `calibrated` is
 * true — before lock, both keys are absent entirely (not zeroed). */
export interface HelloMessage {
  node: string
  fw: string
  type: "HELLO"
  state: RigState
  calibrated: boolean
  relay_open: boolean
  loop_hz: number
  /** The CURRENT counter value, not a packet number — use it as the seq
   * baseline so the first real packet received isn't mistaken for a gap. */
  seq: number
  rpm_cv_pct: number
  thresholds?: Thresholds
  warn_thresholds?: WarnThresholds
}

/** NOT YET FINALIZED on the wire (see CLAUDE.md "Open items"). Shape below
 * follows the suggested format so the frontend has something concrete to
 * code against; adjust when the backend nails down the real contract. */
export interface AiSummaryMessage {
  type: "AI_SUMMARY"
  t_ms: number
  summary: string
  window_s: number
}

/** Discriminated union of every message the WebSocket can deliver. Switch on
 * `.type` to narrow. */
export type TelemetryWireMessage =
  | TelemetryMessage
  | CalibrationLockedMessage
  | EmergencyTripMessage
  | BlackboxDumpMessage
  | PosttripDumpMessage
  | HelloMessage
  | AiSummaryMessage

/** One reassembled sample used for client-side ring buffers / charts.
 * Flattened out of TELEMETRY.metrics for convenience when feeding recharts. */
export interface HistorySample {
  t_ms: number
  /** Wall-clock time this sample was received, used for stale-connection detection. */
  receivedAt: number
  current_mA: number
  vib_rms_g: number
  temperature_c: number
  rpm: number
  rpm_cv_pct: number
}

/** A fully reassembled BLACKBOX_DUMP or POSTTRIP_DUMP (all chunks merged,
 * sorted by t_ms). Same shape for both — POSTTRIP_DUMP is meant to be
 * spliced onto the end of the BLACKBOX_DUMP replay on the same axes. */
export interface BlackboxReplay {
  columns: DumpFields["columns"]
  samples: DumpFields["samples"]
  /** t_ms of the EMERGENCY_TRIP this replay is paired with (proximity match
   * — see CLAUDE.md open items, neither dump type carries a shared trip ID). */
  pairedTripTMs: number | null
}

/** POSTTRIP_DUMP's reassembled shape — identical to BlackboxReplay, kept as
 * a distinct alias so call sites read as intentional. */
export type PosttripReplay = BlackboxReplay
