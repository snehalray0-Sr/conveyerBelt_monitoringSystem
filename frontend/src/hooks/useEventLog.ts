// Small derived log of notable state changes, for the Event Log panel.
// Nothing here rides the wire — it's purely a client-side view built by
// watching rigState/lastTrip transitions, since the contract has no
// dedicated "log entry" message type.
import { useEffect, useRef, useState } from "react"
import type { EmergencyTripMessage, RigState, WarningInfo } from "@/lib/telemetry-types"

export interface EventLogEntry {
  id: string
  timestamp: number
  message: string
  level: "info" | "warning" | "critical"
}

const MAX_ENTRIES = 100

export function useEventLog(rigState: RigState, lastTrip: EmergencyTripMessage | null, warning: WarningInfo) {
  const [entries, setEntries] = useState<EventLogEntry[]>([])
  const lastStateRef = useRef<RigState | null>(null)
  const lastTripTMsRef = useRef<number | null>(null)
  const lastWarningLevelRef = useRef<WarningInfo["level"] | null>(null)

  useEffect(() => {
    if (lastStateRef.current === rigState) return
    const previous = lastStateRef.current
    lastStateRef.current = rigState
    if (previous === null) return // don't log the very first observed state
    const entry: EventLogEntry = {
      id: `state-${Date.now()}`,
      timestamp: Date.now(),
      message: `State changed: ${previous} → ${rigState}`,
      level: rigState === "TRIPPED" ? "critical" : "info",
    }
    setEntries((prev) => [entry, ...prev].slice(0, MAX_ENTRIES))
  }, [rigState])

  useEffect(() => {
    if (!lastTrip || lastTripTMsRef.current === lastTrip.t_ms) return
    lastTripTMsRef.current = lastTrip.t_ms
    const entry: EventLogEntry = {
      id: `trip-${lastTrip.t_ms}`,
      timestamp: Date.now(),
      message: lastTrip.cutoff_verified
        ? `EMERGENCY TRIP: ${lastTrip.cause} — relay opened in ${(lastTrip.response_us / 1000).toFixed(2)}ms`
        : `HARDWARE FAILURE: ${lastTrip.cause} trip commanded but contacts did not open`,
      level: "critical",
    }
    setEntries((prev) => [entry, ...prev].slice(0, MAX_ENTRIES))
  }, [lastTrip])

  // [OPT-14] Log the advisory tier's NONE<->ALERT transitions. TRIP-level
  // warnings are already covered by the EMERGENCY_TRIP effect above, so this
  // only fires for the report-only band.
  useEffect(() => {
    if (lastWarningLevelRef.current === warning.level) return
    const previous = lastWarningLevelRef.current
    lastWarningLevelRef.current = warning.level
    if (previous === null || warning.level === "TRIP") return
    const entry: EventLogEntry =
      warning.level === "ALERT"
        ? {
            id: `warn-${Date.now()}`,
            timestamp: Date.now(),
            message: `Advisory: ${warning.channels.join(", ")} crossed ${Math.round(warning.k_fraction * 100)}% of trip threshold (report only)`,
            level: "warning",
          }
        : {
            id: `warn-clear-${Date.now()}`,
            timestamp: Date.now(),
            message: "Advisory cleared — all channels back under the warn band",
            level: "info",
          }
    setEntries((prev) => [entry, ...prev].slice(0, MAX_ENTRIES))
  }, [warning])

  return entries
}
