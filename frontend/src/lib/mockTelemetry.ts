// Self-contained telemetry SIMULATOR — stands in for the ESP32 + backend
// WebSocket feed so the dashboard is fully demoable before the real rig (or
// even the backend) exists. useTelemetrySocket.ts only reaches for this file
// when VITE_WS_URL is not set (see that file for the switch-over point).
//
// DELETE THIS FILE (and its import in useTelemetrySocket.ts) once the real
// backend WebSocket is wired up and no longer needed for local dev/demos —
// everything downstream (reducer, components) already speaks the same
// TelemetryWireMessage union, so nothing else has to change.
import type {
  BlackboxDumpMessage,
  CalibrationLockedMessage,
  EmergencyTripMessage,
  HelloMessage,
  PosttripDumpMessage,
  TelemetryMessage,
  TelemetryWireMessage,
  TripCause,
  WarningChannel,
} from "./telemetry-types"

const NODE = "conveyor-01"
const FW = "2.1.0-mock"

// Reused straight from the CLAUDE.md wire-contract example. Baselines are
// per-motor and measured at boot in the real system — these are just
// plausible illustrative numbers to simulate against.
const BASELINE = {
  current_mA: 806.1,
  vib_g: 0.0682,
  temperature_c: 29.4,
  period_ms: 1024,
  rpm: 58.59,
}

const FACTORS = {
  k_current: 1.75,
  k_period: 1.25,
  offset_vib_g: 2.5,
  offset_temp_c: 35.0,
}

const THRESHOLDS = {
  current_mA: BASELINE.current_mA * FACTORS.k_current,
  vib_g: BASELINE.vib_g + FACTORS.offset_vib_g,
  temperature_c: BASELINE.temperature_c + FACTORS.offset_temp_c,
  period_ms: BASELINE.period_ms * FACTORS.k_period,
}

// [OPT-14] K_WARN_FRACTION. warn_thresholds.period_ms is TRUNCATED by the
// firmware, not rounded — mirrored here so the mock matches the real wire
// value exactly rather than just being close.
const K_WARN_FRACTION = 0.8
const WARN_THRESHOLDS = {
  current_mA: THRESHOLDS.current_mA * K_WARN_FRACTION,
  vib_g: THRESHOLDS.vib_g * K_WARN_FRACTION,
  temperature_c: THRESHOLDS.temperature_c * K_WARN_FRACTION,
  period_ms: Math.trunc(THRESHOLDS.period_ms * K_WARN_FRACTION),
}

const RAW_SAMPLE_INTERVAL_MS = 20 // matches BLACKBOX_DUMP/POSTTRIP_DUMP's interval_ms
const TELEMETRY_INTERVAL_MS = 250 // matches the firmware's 250ms averaging window
const RAW_BUFFER_CAPACITY = 150 // 3s of pre-incident history at 20ms/sample, feeds BLACKBOX_DUMP
const POST_TRIP_SAMPLES = 50 // 1.0s at 20ms/sample, feeds POSTTRIP_DUMP
const POST_CAPTURE_MS = POST_TRIP_SAMPLES * RAW_SAMPLE_INTERVAL_MS

function uniformNoise(magnitude: number) {
  return (Math.random() - 0.5) * 2 * magnitude
}

interface RawSample {
  t_ms: number
  current_mA: number
  vib_g: number
  temperature_c: number
  rpm: number
}

/** The "true" instantaneous signal at a given time-since-calibration, in
 * seconds. Slow temperature drift is intentional — it gives the AI summary
 * feature something plausible to narrate ("vibration/temperature trending
 * up") during a demo without ever crossing a threshold on its own. */
function sampleRawSignal(elapsedS: number): Omit<RawSample, "t_ms"> {
  return {
    current_mA: BASELINE.current_mA + 15 * Math.sin(elapsedS * 0.5) + uniformNoise(8),
    vib_g: Math.max(0, BASELINE.vib_g + Math.abs(0.01 * Math.sin(elapsedS * 3)) + uniformNoise(0.005)),
    temperature_c: BASELINE.temperature_c + 4 * Math.min(elapsedS / 120, 1) + uniformNoise(0.15),
    rpm: BASELINE.rpm + uniformNoise(0.3),
  }
}

/** [OPT-13] Coefficient of variation of the last few shaft periods, in %.
 * Real firmware derives this from period_ms jitter; the mock derives an
 * equivalent proxy straight from the rpm signal's own noise so it still
 * reads as a small, stable number in normal operation and visibly climbs
 * during a ROTATION_STALL ramp (the belt-slip/bearing-wear signature this
 * field exists to show). */
function estimateRpmCvPct(rpm: number): number {
  const deviationFraction = Math.abs(rpm - BASELINE.rpm) / BASELINE.rpm
  return Math.max(0, deviationFraction * 100 + Math.abs(uniformNoise(1.2)))
}

/** [OPT-14] Which raw channels are inside the 80% warn band for one raw
 * sample. Approximates the firmware's ROTATION check (elapsed-since-last-
 * pulse vs 0.8 * T_thresh) from the mock's rpm signal, since there's no real
 * hall-pulse timer here: period scales inversely with rpm off the baseline. */
function evaluateWarningChannels(sample: RawSample): WarningChannel[] {
  const channels: WarningChannel[] = []
  if (sample.current_mA >= WARN_THRESHOLDS.current_mA) channels.push("CURRENT")
  if (sample.vib_g >= WARN_THRESHOLDS.vib_g) channels.push("VIBRATION")
  if (sample.temperature_c >= WARN_THRESHOLDS.temperature_c) channels.push("TEMPERATURE")
  const estimatedPeriodMs = sample.rpm > 0 ? BASELINE.period_ms * (BASELINE.rpm / sample.rpm) : Infinity
  if (estimatedPeriodMs >= WARN_THRESHOLDS.period_ms) channels.push("ROTATION")
  return channels
}

export interface MockTelemetrySource {
  stop(): void
  /** Dev/demo affordance: force an EMERGENCY_TRIP so judges can see the
   * fault -> cutoff -> blackbox-replay flow on demand, without waiting for
   * a real fault. `weldedContacts` simulates the rarer cutoff_verified:false
   * hardware-failure case. */
  simulateTrip(cause: TripCause, weldedContacts?: boolean): void
  /** Dev/demo affordance: force the [OPT-14] advisory tier into ALERT for a
   * given channel for a few seconds WITHOUT tripping the relay, so judges can
   * see the amber "report only" tier distinct from a red EMERGENCY_TRIP. */
  simulateWarning(channel: WarningChannel): void
}

export function createMockTelemetrySource(
  onMessage: (message: TelemetryWireMessage) => void
): MockTelemetrySource {
  const bootTime = Date.now()
  let tripped = false
  const rawBuffer: RawSample[] = []

  // [OPT-12] Monotonic seq, stamped before every enveloped packet — mirrors
  // "stamped by Core 1 before the queue push" in the real firmware.
  let seq = 0
  const nextSeq = () => ++seq

  // [OPT-14] Sticky across the current 250ms window: a channel is added the
  // instant any raw sample lands in-band, and only cleared once the window's
  // TELEMETRY packet has been built (read first, then reset — same ordering
  // rule as the mean/RMS accumulators).
  let warnSticky = new Set<WarningChannel>()
  // Demo-only forced channels (see simulateWarning), each with its own
  // expiry so multiple can be forced independently.
  const forcedWarningUntil: Partial<Record<WarningChannel, number>> = {}

  const elapsedMs = () => Date.now() - bootTime
  const elapsedS = () => elapsedMs() / 1000

  // --- Boot sequence -------------------------------------------------
  // Mirrors BOOT -> WAITING_PASS_1 -> ... -> STEADY_STATE at a demo-friendly
  // pace (a few seconds instead of the real two-belt-revolution wait).
  const helloTimer = setTimeout(() => {
    // Uncalibrated HELLO: `thresholds`/`warn_thresholds` are absent
    // entirely per the contract, not zeroed — omit the keys rather than
    // sending placeholder numbers.
    const hello: HelloMessage = {
      node: NODE,
      fw: FW,
      type: "HELLO",
      state: "WAITING_PASS_1",
      calibrated: false,
      relay_open: false,
      loop_hz: 0,
      seq,
      rpm_cv_pct: 0,
    }
    onMessage(hello)
  }, 200)

  const calibrationTimer = setTimeout(() => {
    const calibration: CalibrationLockedMessage = {
      node: NODE,
      fw: FW,
      type: "CALIBRATION_LOCKED",
      seq: nextSeq(),
      t_ms: elapsedMs(),
      uptime_s: Math.floor(elapsedS()),
      state: "STEADY_STATE",
      // Often 0 in the real firmware too — the first heartbeat window
      // hasn't closed yet at the instant this packet is built.
      loop_hz: 0,
      relay_open: false,
      warning: { level: "NONE", channels: [], k_fraction: K_WARN_FRACTION },
      baseline: BASELINE,
      thresholds: THRESHOLDS,
      warn_thresholds: WARN_THRESHOLDS,
      factors: FACTORS,
    }
    onMessage(calibration)
  }, 1800)

  // --- Raw sampling (20ms) --------------------------------------------
  // Feeds the blackbox pre-incident ring buffer, the 250ms telemetry
  // reducer below, and the [OPT-14] warning-band check, the same way Core
  // 1's fast loop feeds the safety check and the averaging window at once
  // in the real firmware.
  const rawTimer = setInterval(() => {
    if (tripped) return
    const sample: RawSample = { t_ms: elapsedMs(), ...sampleRawSignal(elapsedS()) }
    rawBuffer.push(sample)
    if (rawBuffer.length > RAW_BUFFER_CAPACITY) rawBuffer.shift()
    evaluateWarningChannels(sample).forEach((c) => warnSticky.add(c))
  }, RAW_SAMPLE_INTERVAL_MS)

  // --- 250ms telemetry averaging ---------------------------------------
  // current/temperature: plain mean. vibration: TRUE RMS. Both read from the
  // same raw window, per the firmware's averaging contract in CLAUDE.md.
  const telemetryTimer = setInterval(() => {
    if (tripped) return
    const windowSamples = rawBuffer.slice(-Math.round(TELEMETRY_INTERVAL_MS / RAW_SAMPLE_INTERVAL_MS))
    if (windowSamples.length === 0) return

    const mean = (pick: (s: RawSample) => number) =>
      windowSamples.reduce((sum, s) => sum + pick(s), 0) / windowSamples.length
    const rms = (pick: (s: RawSample) => number) =>
      Math.sqrt(windowSamples.reduce((sum, s) => sum + pick(s) ** 2, 0) / windowSamples.length)

    const now = Date.now()
    const activeChannels = new Set(warnSticky)
    for (const [channel, expiry] of Object.entries(forcedWarningUntil) as [WarningChannel, number][]) {
      if (expiry > now) activeChannels.add(channel)
      else delete forcedWarningUntil[channel]
    }
    // Read the sticky set FIRST, then reset it — reversing the order would
    // report NONE every time, same pitfall as the mean/RMS accumulators.
    warnSticky = new Set()

    const meanRpm = mean((s) => s.rpm)

    const telemetry: TelemetryMessage = {
      node: NODE,
      fw: FW,
      type: "TELEMETRY",
      seq: nextSeq(),
      t_ms: elapsedMs(),
      uptime_s: Math.floor(elapsedS()),
      state: "STEADY_STATE",
      loop_hz: 500 + Math.round(uniformNoise(10)),
      relay_open: false,
      warning: {
        level: activeChannels.size > 0 ? "ALERT" : "NONE",
        channels: Array.from(activeChannels),
        k_fraction: K_WARN_FRACTION,
      },
      metrics: {
        current_mA: mean((s) => s.current_mA),
        vib_rms_g: rms((s) => s.vib_g),
        temperature_c: mean((s) => s.temperature_c),
        rpm: meanRpm,
        rpm_cv_pct: estimateRpmCvPct(meanRpm),
      },
      queue_drops: Math.random() < 0.03 ? 1 : 0,
    }
    onMessage(telemetry)
  }, TELEMETRY_INTERVAL_MS)

  function simulateWarning(channel: WarningChannel) {
    if (tripped) return
    forcedWarningUntil[channel] = Date.now() + 3000
  }

  function simulateTrip(cause: TripCause, weldedContacts = false) {
    if (tripped) return
    tripped = true

    // Craft a raw "trigger" reading that clearly exceeds the relevant
    // threshold, and retroactively ramp the last ~1s of the raw buffer
    // toward it so the blackbox replay chart shows a believable escalation
    // instead of a flat line followed by a step.
    const last = rawBuffer[rawBuffer.length - 1] ?? {
      t_ms: elapsedMs(),
      ...sampleRawSignal(elapsedS()),
    }
    const trigger = { ...last }
    const rampSamples = rawBuffer.slice(-50) // ~1s at 20ms
    rampSamples.forEach((sample, index) => {
      const progress = (index + 1) / rampSamples.length // 0 (oldest) -> 1 (most recent)
      switch (cause) {
        case "OVERCURRENT":
          sample.current_mA += progress * (THRESHOLDS.current_mA * 1.2 - BASELINE.current_mA)
          break
        case "VIBRATION":
          sample.vib_g += progress * (THRESHOLDS.vib_g * 1.2 - BASELINE.vib_g)
          break
        case "OVERTEMPERATURE":
          sample.temperature_c += progress * (THRESHOLDS.temperature_c * 1.1 - BASELINE.temperature_c)
          break
        case "ROTATION_STALL":
          sample.rpm *= 1 - progress
          break
        default:
          break
      }
    })
    switch (cause) {
      case "OVERCURRENT":
        trigger.current_mA = THRESHOLDS.current_mA * 1.2
        break
      case "VIBRATION":
        trigger.vib_g = THRESHOLDS.vib_g * 1.2
        break
      case "OVERTEMPERATURE":
        trigger.temperature_c = THRESHOLDS.temperature_c * 1.1
        break
      case "ROTATION_STALL":
        trigger.rpm = 0
        break
      default:
        break
    }

    const tripCauseChannel: Record<TripCause, WarningChannel | null> = {
      OVERCURRENT: "CURRENT",
      VIBRATION: "VIBRATION",
      OVERTEMPERATURE: "TEMPERATURE",
      ROTATION_STALL: "ROTATION",
      SENSOR_FAILURE: null,
      CALIBRATION_TIMEOUT: null,
      NONE: null,
    }
    const channel = tripCauseChannel[cause]
    const tripSeq = nextSeq()
    const tripTMs = elapsedMs()
    const confirmMA = weldedContacts ? trigger.current_mA : Math.random() * 0.6

    const trip: EmergencyTripMessage = {
      node: NODE,
      fw: FW,
      type: "EMERGENCY_TRIP",
      seq: tripSeq,
      t_ms: tripTMs,
      uptime_s: Math.floor(elapsedS()),
      state: "TRIPPED",
      loop_hz: 509,
      relay_open: true,
      warning: { level: "TRIP", channels: channel ? [channel] : [], k_fraction: K_WARN_FRACTION },
      cause,
      trigger: {
        current_mA: trigger.current_mA,
        vib_g: trigger.vib_g,
        temperature_c: trigger.temperature_c,
        rpm: trigger.rpm,
        rpm_cv_pct: estimateRpmCvPct(trigger.rpm),
      },
      thresholds: THRESHOLDS,
      response_us: 900 + Math.round(Math.random() * 1500),
      confirm_mA: confirmMA,
      cutoff_verified: !weldedContacts,
      post_capture_ms: POST_CAPTURE_MS,
    }
    // Sent TWICE, deliberately (1-slot trip mailbox, then the normal
    // telemetry stream) — both copies byte-identical, including `seq`.
    // Downstream must dedupe on `seq` rather than assume one packet per trip.
    onMessage(trip)
    onMessage({ ...trip })

    // BLACKBOX_DUMP arrives shortly after the trip, chunked, in
    // deliberately shuffled order — the contract explicitly says chunk
    // arrival order isn't guaranteed on a lossy link, so the reassembly
    // logic downstream needs to actually handle that rather than assume
    // chunk 0 arrives first.
    setTimeout(() => {
      const rows: BlackboxDumpMessage["samples"] = rawBuffer.map((s) => [
        s.t_ms,
        s.current_mA,
        s.vib_g,
        s.temperature_c,
      ])
      const CHUNK_SIZE = 25
      const chunks = Math.max(1, Math.ceil(rows.length / CHUNK_SIZE))
      const chunkIndexes = Array.from({ length: chunks }, (_, i) => i).sort(() => Math.random() - 0.5)
      chunkIndexes.forEach((chunkIndex, order) => {
        setTimeout(() => {
          const dump: BlackboxDumpMessage = {
            node: NODE,
            type: "BLACKBOX_DUMP",
            chunk: chunkIndex,
            chunks,
            interval_ms: RAW_SAMPLE_INTERVAL_MS,
            columns: ["t_ms", "current_mA", "vib_g", "temperature_c"],
            samples: rows.slice(chunkIndex * CHUNK_SIZE, (chunkIndex + 1) * CHUNK_SIZE),
          }
          onMessage(dump)
        }, order * 120)
      })
    }, 400)

    // [OPT-15] POSTTRIP_DUMP: the 1.0s decay curve, sent ~1s after the trip
    // (Core 1 must finish filling and freezing the post buffer first). The
    // motor is de-energised by now, so this is synthesized straight from
    // the trip's trigger values rather than continued raw sampling.
    setTimeout(() => {
      const samples: PosttripDumpMessage["samples"] = []
      for (let i = 0; i < POST_TRIP_SAMPLES; i++) {
        const stepMs = (i + 1) * RAW_SAMPLE_INTERVAL_MS
        const stepS = stepMs / 1000
        const currentDecay = weldedContacts
          ? trigger.current_mA * 0.9 + uniformNoise(20) // stays live — contacts welded
          : Math.max(0, trigger.current_mA * Math.exp(-stepS * 6)) + uniformNoise(0.3)
        const vibRingdown = Math.abs(trigger.vib_g * Math.exp(-stepS * 4) * Math.cos(stepS * 20)) + Math.abs(uniformNoise(0.01))
        const tempSettle = trigger.temperature_c + uniformNoise(0.05)
        samples.push([tripTMs + stepMs, currentDecay, vibRingdown, tempSettle])
      }
      const CHUNK_SIZE = 25
      const chunks = Math.max(1, Math.ceil(samples.length / CHUNK_SIZE))
      for (let chunk = 0; chunk < chunks; chunk++) {
        const dump: PosttripDumpMessage = {
          node: NODE,
          type: "POSTTRIP_DUMP",
          chunk,
          chunks,
          interval_ms: RAW_SAMPLE_INTERVAL_MS,
          columns: ["t_ms", "current_mA", "vib_g", "temperature_c"],
          samples: samples.slice(chunk * CHUNK_SIZE, (chunk + 1) * CHUNK_SIZE),
        }
        onMessage(dump)
      }
    }, 1000)

    // Simulate an operator power-cycling the rig so the demo can be
    // replayed without a page reload. This is a MOCK-ONLY convenience: per
    // the real contract, ST_TRIPPED is latched and recovery genuinely
    // requires a power cycle — a real dashboard should never expect
    // TELEMETRY to resume on its own after a trip.
    setTimeout(() => {
      tripped = false
      rawBuffer.length = 0
    }, 8000)
  }

  return {
    stop() {
      clearTimeout(helloTimer)
      clearTimeout(calibrationTimer)
      clearInterval(rawTimer)
      clearInterval(telemetryTimer)
    },
    simulateTrip,
    simulateWarning,
  }
}
