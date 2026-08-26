// Single WebSocket client for the whole dashboard, per the frontend
// architecture in CLAUDE.md: one connection, one place that parses incoming
// JSON by `type` and fans it out to every consumer.
//
// ============================= BACKEND WIRING ==============================
// Right now this hook runs entirely against a local simulator
// (see mockTelemetry.ts) because there is no backend yet. To wire up the
// real backend once it exists:
//   1. Create frontend/.env with:  VITE_WS_URL=ws://<backend-host>:<port>
//   2. That's it — once WS_URL is set, the branch below skips the mock
//      source entirely and opens a real WebSocket instead. Nothing in the
//      reducer, or any component consuming this hook, needs to change.
// ============================================================================
import { useCallback, useEffect, useReducer, useRef, useState } from "react"
import { createMockTelemetrySource } from "@/lib/mockTelemetry"
import type {
  AiSummaryMessage,
  Baseline,
  BlackboxDumpMessage,
  BlackboxReplay,
  CalibrationFactors,
  EmergencyTripMessage,
  HistorySample,
  PosttripDumpMessage,
  PosttripReplay,
  RigState,
  TelemetryWireMessage,
  Thresholds,
  TripCause,
  WarnThresholds,
  WarningChannel,
  WarningInfo,
} from "@/lib/telemetry-types"

const WS_URL = import.meta.env.VITE_WS_URL as string | undefined

// Bounded client-side ring buffer for the charts — CLAUDE.md calls for
// "last 100-300 samples" so the demo doesn't grow memory unbounded over a
// long run.
const HISTORY_CAPACITY = 200

// If no TELEMETRY/HELLO packet has arrived in this long, the connection is
// treated as stale in the UI (mirrors the firmware's own loop_hz heartbeat
// concept, just from the frontend's point of view).
const STALE_AFTER_MS = 3000

const NO_WARNING: WarningInfo = { level: "NONE", channels: [], k_fraction: 0.8 }

export type ConnectionStatus = "connecting" | "open" | "closed" | "mock"

type DumpMessage = BlackboxDumpMessage | PosttripDumpMessage

interface TelemetryState {
  connectionStatus: ConnectionStatus
  node: string | null
  fw: string | null
  rigState: RigState
  loopHz: number
  relayOpen: boolean
  calibrated: boolean
  thresholds: Thresholds | null
  warnThresholds: WarnThresholds | null
  baseline: Baseline | null
  factors: CalibrationFactors | null
  /** [OPT-14] Current advisory state from the most recent enveloped message
   * (TELEMETRY/CALIBRATION_LOCKED/EMERGENCY_TRIP). Report-only — the relay
   * is never touched by this. */
  warning: WarningInfo
  latest: HistorySample | null
  history: HistorySample[]
  queueDrops: number
  /** [OPT-12] seq of the last enveloped packet accepted, used as the
   * baseline for gap detection — seeded from HELLO's seq so the first real
   * packet isn't mistaken for a gap. */
  lastSeq: number | null
  /** True when the most recent enveloped packet's seq wasn't lastSeq+1 —
   * per CLAUDE.md, paired with queue_drops this distinguishes "Core 0 fell
   * behind" (queue_drops rising) from "link lost a frame in flight"
   * (queue_drops flat). Purely diagnostic, not a fault. */
  seqGap: boolean
  lastTrip: EmergencyTripMessage | null
  /** In-flight BLACKBOX_DUMP chunks awaiting reassembly, keyed by node then
   * chunk index. See applyDumpChunk for why this lives in state. */
  blackboxPending: Record<string, Record<number, DumpMessage>>
  blackboxReplay: BlackboxReplay | null
  /** [OPT-15] Same reassembly shape as blackboxPending/blackboxReplay, kept
   * as a separate accumulator since POSTTRIP_DUMP is a distinct chunk
   * stream that arrives ~1s after BLACKBOX_DUMP, not a continuation of it. */
  posttripPending: Record<string, Record<number, DumpMessage>>
  posttripReplay: PosttripReplay | null
  aiSummary: { text: string; windowS: number; generatedAt: number } | null
  aiSummaryLoading: boolean
  lastPacketAt: number | null
}

const initialState: TelemetryState = {
  connectionStatus: "connecting",
  node: null,
  fw: null,
  rigState: "BOOT",
  loopHz: 0,
  relayOpen: false,
  calibrated: false,
  thresholds: null,
  warnThresholds: null,
  baseline: null,
  factors: null,
  warning: NO_WARNING,
  latest: null,
  history: [],
  queueDrops: 0,
  lastSeq: null,
  seqGap: false,
  lastTrip: null,
  blackboxPending: {},
  blackboxReplay: null,
  posttripPending: {},
  posttripReplay: null,
  aiSummary: null,
  aiSummaryLoading: false,
  lastPacketAt: null,
}

type Action =
  | { kind: "STATUS"; status: ConnectionStatus }
  | { kind: "MESSAGE"; message: TelemetryWireMessage }
  | { kind: "DISMISS_TRIP" }
  | { kind: "AI_SUMMARY_START" }
  | { kind: "AI_SUMMARY_RESULT"; message: AiSummaryMessage }

/** [OPT-12] seq bookkeeping shared by every enveloped message type. Must be
 * called exactly once per ACCEPTED packet — EMERGENCY_TRIP's duplicate
 * stream copy is dropped before reaching this, since the mailbox and stream
 * copies share one seq and would otherwise look like a stall (no gap) rather
 * than a genuine duplicate. */
function trackSeq(state: TelemetryState, seq: number): Pick<TelemetryState, "lastSeq" | "seqGap"> {
  const seqGap = state.lastSeq !== null && seq !== state.lastSeq + 1
  return { lastSeq: seq, seqGap }
}

// Chunks of an in-flight BLACKBOX_DUMP live outside React state (a plain
// module-level-per-hook-instance map keyed by chunk index) since they're
// write-heavy intermediate data with no UI of their own until reassembled —
// promoting them into the reducer would just mean diffing an object nobody
// renders. See the BLACKBOX_DUMP branch below for reassembly.
function reducer(state: TelemetryState, action: Action): TelemetryState {
  switch (action.kind) {
    case "STATUS":
      return { ...state, connectionStatus: action.status }

    case "DISMISS_TRIP":
      return { ...state, lastTrip: null }

    case "AI_SUMMARY_START":
      return { ...state, aiSummaryLoading: true }

    case "AI_SUMMARY_RESULT":
      return {
        ...state,
        aiSummaryLoading: false,
        aiSummary: {
          text: action.message.summary,
          windowS: action.message.window_s,
          generatedAt: Date.now(),
        },
      }

    case "MESSAGE": {
      const message = action.message
      const now = Date.now()

      switch (message.type) {
        // Sent on connect so a late-joining dashboard doesn't have to wait
        // for the next CALIBRATION_LOCKED to learn the thresholds. NO
        // envelope on this type — no seq-gap tracking, no `warning`.
        // `thresholds`/`warn_thresholds` are absent entirely unless
        // `calibrated` is true; `seq` here is the CURRENT counter value, so
        // it seeds the gap-detection baseline rather than being tracked as
        // a received packet itself.
        case "HELLO":
          return {
            ...state,
            node: message.node,
            fw: message.fw,
            rigState: message.state,
            calibrated: message.calibrated,
            relayOpen: message.relay_open,
            loopHz: message.loop_hz,
            thresholds: message.calibrated ? (message.thresholds ?? null) : state.thresholds,
            warnThresholds: message.calibrated ? (message.warn_thresholds ?? null) : state.warnThresholds,
            lastSeq: message.seq,
            lastPacketAt: now,
          }

        // The ONLY frame that carries thresholds/warn_thresholds on the
        // normal stream — cache everything here for the lifetime of the
        // session.
        case "CALIBRATION_LOCKED":
          return {
            ...state,
            node: message.node,
            fw: message.fw,
            rigState: message.state,
            calibrated: true,
            relayOpen: message.relay_open,
            loopHz: message.loop_hz,
            warning: message.warning,
            thresholds: message.thresholds,
            warnThresholds: message.warn_thresholds,
            baseline: message.baseline,
            factors: message.factors,
            ...trackSeq(state, message.seq),
            lastPacketAt: now,
          }

        case "TELEMETRY": {
          const sample: HistorySample = {
            t_ms: message.t_ms,
            receivedAt: now,
            current_mA: message.metrics.current_mA,
            vib_rms_g: message.metrics.vib_rms_g,
            temperature_c: message.metrics.temperature_c,
            rpm: message.metrics.rpm,
            rpm_cv_pct: message.metrics.rpm_cv_pct,
          }
          // Fixed-size ring buffer: append then drop from the front once
          // over capacity, rather than letting history grow unbounded.
          const history = [...state.history, sample]
          if (history.length > HISTORY_CAPACITY) history.shift()

          return {
            ...state,
            rigState: message.state,
            relayOpen: message.relay_open,
            loopHz: message.loop_hz,
            warning: message.warning,
            queueDrops: message.queue_drops,
            latest: sample,
            history,
            ...trackSeq(state, message.seq),
            lastPacketAt: now,
          }
        }

        // Sent TWICE, deliberately (1-slot trip mailbox + normal telemetry
        // stream) — both copies byte-identical, including `seq`. Drop the
        // duplicate here rather than re-clearing blackbox/posttrip state and
        // re-logging the event a second time.
        case "EMERGENCY_TRIP": {
          if (state.lastTrip?.seq === message.seq) return state
          return {
            ...state,
            rigState: message.state,
            relayOpen: message.relay_open,
            loopHz: message.loop_hz,
            warning: message.warning,
            lastTrip: message,
            blackboxPending: {},
            blackboxReplay: null,
            posttripPending: {},
            posttripReplay: null,
            ...trackSeq(state, message.seq),
            lastPacketAt: now,
          }
        }

        // Reassembly handled by a dedicated helper below, since it needs to
        // accumulate chunks across multiple MESSAGE actions before it has
        // anything renderable. Neither dump type carries the envelope (no
        // seq, no warning) — no gap tracking here.
        case "BLACKBOX_DUMP":
          return applyDumpChunk(state, message, "blackboxPending", "blackboxReplay")

        case "POSTTRIP_DUMP":
          return applyDumpChunk(state, message, "posttripPending", "posttripReplay")

        default:
          return state
      }
    }

    default:
      return state
  }
}

// Chunk accumulator shared by BLACKBOX_DUMP and POSTTRIP_DUMP, keyed by node
// so multiple incidents (in principle, multiple nodes) don't cross-
// contaminate. `pendingKey`/`replayKey` select which pair of state fields to
// update, since the two dump types are separate chunk streams that must not
// be merged into one accumulator.
//
// This MUST live inside reducer state, not a module-level mutable Map — a
// module-level accumulator makes the reducer impure (its output depends on
// hidden external state, and it has side effects beyond computing the next
// state). React intentionally double-invokes reducers in StrictMode dev
// builds to catch exactly this: the second invocation of the "final" chunk
// would find the module-level map already cleared by the first invocation's
// side effect, silently drop the completed dump, and the replay would never
// resolve — which is exactly the bug this used to have.
function applyDumpChunk(
  state: TelemetryState,
  message: DumpMessage,
  pendingKey: "blackboxPending" | "posttripPending",
  replayKey: "blackboxReplay" | "posttripReplay"
): TelemetryState {
  const pending = state[pendingKey]
  const chunksForNode = pending[message.node] ?? {}
  const updatedChunksForNode = { ...chunksForNode, [message.chunk]: message }

  // Chunk arrival order isn't guaranteed on a lossy link (per contract) —
  // only reassemble once every chunk index up to `chunks` has actually
  // arrived, not just once we've seen `chunks` messages.
  if (Object.keys(updatedChunksForNode).length < message.chunks) {
    return {
      ...state,
      [pendingKey]: { ...pending, [message.node]: updatedChunksForNode },
    }
  }

  const orderedRows = Array.from({ length: message.chunks })
    .flatMap((_, i) => updatedChunksForNode[i]?.samples ?? [])
    .sort((a, b) => a[0] - b[0]) // sort by t_ms

  const { [message.node]: _completed, ...remainingPending } = pending

  const replay: BlackboxReplay = {
    columns: message.columns,
    samples: orderedRows,
    // No shared trip ID exists yet between EMERGENCY_TRIP and either dump
    // type (see CLAUDE.md open items) — pair by t_ms proximity to the most
    // recent trip as the documented workaround.
    pairedTripTMs: state.lastTrip?.t_ms ?? null,
  }

  return { ...state, [pendingKey]: remainingPending, [replayKey]: replay }
}

export function useTelemetrySocket() {
  const [state, dispatch] = useReducer(reducer, initialState)
  const mockControlsRef = useRef<ReturnType<typeof createMockTelemetrySource> | null>(null)

  // `isStale` below is derived from "now" vs lastPacketAt. Reading Date.now()
  // directly during render would be an impure render (React flags this) and
  // would also only ever recompute when a new packet triggers a render —
  // which is exactly the case where the connection ISN'T stale. Instead,
  // `now` is sampled into state on a 1s ticker, giving a stalled/dead
  // connection a render to actually surface as stale in the UI rather than
  // freezing on the last-good value.
  //
  // Note: per the contract, ST_TRIPPED is terminal and no more TELEMETRY
  // ever follows a trip — a dashboard sitting on a TRIPPED state will
  // correctly go "stale" a few seconds later, which is expected, not a bug.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [])

  useEffect(() => {
    if (!WS_URL) {
      // --------------------------- MOCK MODE ---------------------------
      dispatch({ kind: "STATUS", status: "mock" })
      const source = createMockTelemetrySource((message) => dispatch({ kind: "MESSAGE", message }))
      mockControlsRef.current = source
      return () => {
        source.stop()
        mockControlsRef.current = null
      }
    }

    // --------------------------- REAL WEBSOCKET ---------------------------
    let socket: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let cancelled = false

    function connect() {
      dispatch({ kind: "STATUS", status: "connecting" })
      socket = new WebSocket(WS_URL!)

      socket.onopen = () => {
        dispatch({ kind: "STATUS", status: "open" })
      }

      socket.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data) as TelemetryWireMessage
          dispatch({ kind: "MESSAGE", message })
        } catch {
          // Malformed frame — drop it rather than crash the dashboard.
          // Consider surfacing a small "bad frame" counter here later.
        }
      }

      socket.onclose = () => {
        dispatch({ kind: "STATUS", status: "closed" })
        if (!cancelled) reconnectTimer = setTimeout(connect, 2000)
      }

      socket.onerror = () => {
        socket?.close()
      }
    }

    connect()

    return () => {
      cancelled = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      socket?.close()
    }
  }, [])

  // Dev/demo-only affordance — see mockTelemetry.ts. Components should gate
  // rendering the "simulate trip" control on `connectionStatus === "mock"`
  // so it disappears automatically once a real backend is wired in.
  const simulateTrip = useCallback((cause: TripCause, weldedContacts?: boolean) => {
    mockControlsRef.current?.simulateTrip(cause, weldedContacts)
  }, [])

  // Dev/demo-only affordance for the [OPT-14] advisory tier — forces an
  // ALERT-level warning on one channel for a few seconds without a trip.
  const simulateWarning = useCallback((channel: WarningChannel) => {
    mockControlsRef.current?.simulateWarning(channel)
  }, [])

  const dismissTrip = useCallback(() => dispatch({ kind: "DISMISS_TRIP" }), [])

  // Placeholder for the not-yet-finalized ai_summary wire format (see
  // CLAUDE.md open items). Backend wiring TODO:
  //   - Real impl:  POST /api/ai-summary  (or send a request over this same
  //     socket) and await the resulting AI_SUMMARY message/response instead
  //     of the canned text below.
  const requestAiSummary = useCallback(async () => {
    dispatch({ kind: "AI_SUMMARY_START" })
    const windowS = 30
    const summaryText = await new Promise<string>((resolve) => {
      setTimeout(() => {
        resolve(
          state.rigState === "TRIPPED"
            ? `Fault detected: ${state.lastTrip?.cause ?? "unknown cause"}. Relay opened in ${
                state.lastTrip ? (state.lastTrip.response_us / 1000).toFixed(1) : "?"
              }ms. Recommend inspecting the affected subsystem before reset.`
            : "All metrics nominal and within calibrated thresholds. Vibration and temperature show a slight upward drift over the last few minutes, consistent with normal warm-up rather than an emerging fault."
        )
      }, 900)
    })
    dispatch({
      kind: "AI_SUMMARY_RESULT",
      message: { type: "AI_SUMMARY", t_ms: Date.now(), summary: summaryText, window_s: windowS },
    })
  }, [state.rigState, state.lastTrip])

  const isStale =
    state.lastPacketAt !== null &&
    now - state.lastPacketAt > STALE_AFTER_MS &&
    state.connectionStatus !== "connecting"

  return { ...state, isStale, simulateTrip, simulateWarning, dismissTrip, requestAiSummary }
}
