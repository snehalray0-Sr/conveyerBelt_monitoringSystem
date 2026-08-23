import { TelemetryChart } from "@/components/dashboard/TelemetryChart"
import type { EmergencyTripMessage, HistorySample, Thresholds, WarnThresholds } from "@/lib/telemetry-types"

interface ChartsPanelProps {
  history: HistorySample[]
  thresholds: Thresholds | null
  warnThresholds: WarnThresholds | null
  lastTrip: EmergencyTripMessage | null
}

/** Stacked rolling charts for the three headline metrics, per CLAUDE.md —
 * shown together (not tabbed) so a trip's cause -> effect is visible across
 * all three signals at once. */
export function ChartsPanel({ history, thresholds, warnThresholds, lastTrip }: ChartsPanelProps) {
  return (
    <div className="flex flex-col gap-3">
      <TelemetryChart
        title="Current"
        data={history}
        dataKey="current_mA"
        unit="mA"
        color="var(--chart-1)"
        thresholdValue={thresholds?.current_mA ?? null}
        warnThresholdValue={warnThresholds?.current_mA ?? null}
        tripTMs={lastTrip?.t_ms ?? null}
        tripCause={lastTrip?.cause ?? null}
      />
      <TelemetryChart
        title="Vibration (RMS)"
        data={history}
        dataKey="vib_rms_g"
        unit="g"
        color="var(--chart-2)"
        thresholdValue={thresholds?.vib_g ?? null}
        warnThresholdValue={warnThresholds?.vib_g ?? null}
        tripTMs={lastTrip?.t_ms ?? null}
        tripCause={lastTrip?.cause ?? null}
      />
      <TelemetryChart
        title="Temperature"
        data={history}
        dataKey="temperature_c"
        unit="°C"
        color="var(--chart-3)"
        thresholdValue={thresholds?.temperature_c ?? null}
        warnThresholdValue={warnThresholds?.temperature_c ?? null}
        tripTMs={lastTrip?.t_ms ?? null}
        tripCause={lastTrip?.cause ?? null}
      />
    </div>
  )
}
